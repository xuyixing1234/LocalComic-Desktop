const { app, BrowserWindow, ipcMain, dialog, protocol, shell, globalShortcut } = require('electron');
const fs = require('fs');
const path = require('path');

// Prefer software rendering: avoids GPU-process crashes in locked-down Windows sessions.
if (app && typeof app.disableHardwareAcceleration === 'function') {
  app.disableHardwareAcceleration();
}
if (app && app.commandLine) {
  app.commandLine.appendSwitch('disable-gpu');
  app.commandLine.appendSwitch('disable-gpu-compositing');
}

function storePath() {
  return path.join(app.getPath('userData'), 'store.json');
}

function readStore() {
  try {
    return JSON.parse(fs.readFileSync(storePath(), 'utf8'));
  } catch (_) {
    return {};
  }
}

function writeStore(data) {
  fs.mkdirSync(path.dirname(storePath()), { recursive: true });
  fs.writeFileSync(storePath(), JSON.stringify(data, null, 2), 'utf8');
}

function decodeText(buf) {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return buf.slice(3).toString('utf8');
  }
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(buf.slice(2));
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const swapped = Buffer.from(buf.slice(2));
    for (let i = 0; i < swapped.length; i += 2) {
      const t = swapped[i];
      swapped[i] = swapped[i + 1];
      swapped[i + 1] = t;
    }
    return new TextDecoder('utf-16le').decode(swapped);
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch (_) {
    try {
      return new TextDecoder('gb18030').decode(buf);
    } catch (_2) {
      return buf.toString('utf8');
    }
  }
}

function scanFolder(dir, exts, maxDepth) {
  const wanted = (exts || []).map((e) => String(e).toLowerCase().replace(/^\./, ''));
  const limit = maxDepth || 10;
  const out = [];
  const seen = new Set();

  function walk(current, depth) {
    if (depth > limit) return;
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch (_) {
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      const lower = entry.name.toLowerCase();
      if (entry.isDirectory()) {
        if (entry.name.startsWith('.') || ['node_modules', 'system volume information', '$recycle.bin'].includes(lower)) continue;
        walk(full, depth + 1);
      } else if (entry.isFile()) {
        if (lower.startsWith('thumbs.db') || lower.startsWith('desktop.ini')) continue;
        const ext = path.extname(entry.name).slice(1).toLowerCase();
        if (wanted.length && !wanted.includes(ext)) continue;
        if (seen.has(full)) continue;
        seen.add(full);
        let stat;
        try {
          stat = fs.statSync(full);
        } catch (_) {
          continue;
        }
        out.push({ path: full, name: entry.name, ext, size: stat.size, mtime: stat.mtimeMs });
      }
    }
  }

  walk(dir, 0);
  out.sort((a, b) => a.path.localeCompare(b.path, 'zh-Hans-CN'));
  return out;
}

// 只读文件头判断图片尺寸：JPEG 找 SOF 段，PNG/GIF/BMP/WEBP 直接读固定偏移。
// 漫画长图要靠这个比例撑占位高度，否则图片一张张加载时页高会变、滚动位置会漂。
function readImageSize(buf) {
  if (!buf || buf.length < 24) return null;
  // PNG
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
  }
  // GIF
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) {
    return { w: buf.readUInt16LE(6), h: buf.readUInt16LE(8) };
  }
  // BMP
  if (buf[0] === 0x42 && buf[1] === 0x4d) {
    return { w: Math.abs(buf.readInt32LE(18)), h: Math.abs(buf.readInt32LE(22)) };
  }
  // WEBP（VP8 有损 / VP8L 无损 / VP8X 扩展）
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
    const fmt = buf.toString('ascii', 12, 16);
    if (fmt === 'VP8 ' && buf.length >= 30) {
      return { w: buf.readUInt16LE(26) & 0x3fff, h: buf.readUInt16LE(28) & 0x3fff };
    }
    if (fmt === 'VP8L' && buf.length >= 25) {
      const v = buf.readUInt32LE(21);
      return { w: (v & 0x3fff) + 1, h: ((v >> 14) & 0x3fff) + 1 };
    }
    if (fmt === 'VP8X' && buf.length >= 30) {
      return { w: buf.readUIntLE(24, 3) + 1, h: buf.readUIntLE(27, 3) + 1 };
    }
  }
  // JPEG：逐段找 SOF0..SOF3 / SOF5..SOF7 / SOF9..SOF15
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let off = 2;
    while (off + 9 < buf.length) {
      if (buf[off] !== 0xff) { off++; continue; }
      const marker = buf[off + 1];
      if (marker === 0xff) { off++; continue; }
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { off += 2; continue; }
      const len = buf.readUInt16BE(off + 2);
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { h: buf.readUInt16BE(off + 5), w: buf.readUInt16BE(off + 7) };
      }
      if (len < 2) return null;
      off += 2 + len;
    }
  }
  return null;
}

// ---- MP4/MOV 内嵌封面（moov > udta > meta > ilst > covr）----
// 只按偏移读盒子头，不会把整个视频读进内存
function readBox(fd, pos, end) {
  const head = Buffer.alloc(16);
  const n = fs.readSync(fd, head, 0, 16, pos);
  if (n < 8) return null;
  let size = head.readUInt32BE(0);
  const type = head.toString('latin1', 4, 8);
  let headerLen = 8;
  if (size === 1) {
    if (n < 16) return null;
    size = head.readUInt32BE(8) * 4294967296 + head.readUInt32BE(12);
    headerLen = 16;
  } else if (size === 0) {
    size = end - pos;
  }
  if (!/^[\x20-\x7e]{4}$/.test(type) || size < headerLen) return null;
  return { type, offset: pos, headerLen, end: Math.min(pos + size, end) };
}

function findBox(fd, start, end, type) {
  let pos = start;
  let guard = 0;
  while (pos + 8 <= end && guard++ < 4096) {
    const box = readBox(fd, pos, end);
    if (!box || box.end <= pos) return null;
    if (box.type === type) return box;
    pos = box.end;
  }
  return null;
}

function embeddedCover(file) {
  let fd = null;
  try {
    fd = fs.openSync(file, 'r');
    const total = fs.fstatSync(fd).size;
    const moov = findBox(fd, 0, total, 'moov');
    if (!moov) return null;
    const udta = findBox(fd, moov.offset + moov.headerLen, moov.end, 'udta');
    if (!udta) return null;
    const meta = findBox(fd, udta.offset + udta.headerLen, udta.end, 'meta');
    if (!meta) return null;
    // meta 是 full box，前面多 4 字节 version/flags
    const ilst = findBox(fd, meta.offset + meta.headerLen + 4, meta.end, 'ilst');
    if (!ilst) return null;
    const covr = findBox(fd, ilst.offset + ilst.headerLen, ilst.end, 'covr');
    if (!covr) return null;
    const data = findBox(fd, covr.offset + covr.headerLen, covr.end, 'data');
    if (!data) return null;
    const payload = data.offset + data.headerLen + 8; // 4B 类型 + 4B locale
    const len = data.end - payload;
    if (len <= 16 || len > 12 * 1024 * 1024) return null;
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, payload);
    const isPng = buf[0] === 0x89 && buf[1] === 0x50;
    const isJpg = buf[0] === 0xff && buf[1] === 0xd8;
    if (!isPng && !isJpg) return null;
    return 'data:' + (isPng ? 'image/png' : 'image/jpeg') + ';base64,' + buf.toString('base64');
  } catch (_) {
    return null;
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch (_) {} }
  }
}

function imageSizeOf(file) {
  let fd = null;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, 512 * 1024);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, 0);
    const dim = readImageSize(buf);
    if (!dim || !dim.w || !dim.h) return 0;
    return dim.w / dim.h;
  } catch (_) {
    return 0;
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch (_) {} }
  }
}

function registerIpc(getWindow, cfg) {
  ipcMain.handle('dialog:files', async (event, opts = {}) => {
    const win = getWindow();
    const result = await dialog.showOpenDialog(win, {
      title: opts.title || '选择文件',
      filters: opts.filters || [{ name: '所有文件', extensions: ['*'] }],
      properties: [
        'openFile',
        ...(opts.multi ? ['multiSelections'] : []),
        ...(opts.showHidden ? ['showHiddenFiles'] : [])
      ]
    });
    return result.canceled ? [] : result.filePaths;
  });

  ipcMain.handle('dialog:folder', async (event, opts = {}) => {
    const win = getWindow();
    const result = await dialog.showOpenDialog(win, {
      title: opts.title || '选择文件夹',
      properties: ['openDirectory', ...(opts.multi ? ['multiSelections'] : [])]
    });
    return result.canceled ? [] : result.filePaths;
  });

  ipcMain.handle('fs:scan', async (event, dir, exts, maxDepth) => scanFolder(dir, exts, maxDepth));

  ipcMain.handle('fs:readText', async (event, file, encoding) => {
    const buf = fs.readFileSync(file);
    return encoding && encoding !== 'auto' ? new TextDecoder(encoding).decode(buf) : decodeText(buf);
  });

  ipcMain.handle('fs:readBase64', async (event, file) => fs.readFileSync(file).toString('base64'));

  // 批量取图片长宽比（w/h），失败给 0；只读文件头，几十字节一张
  ipcMain.handle('fs:imageSizes', async (event, files) => {
    if (!Array.isArray(files)) return [];
    return files.map((f) => imageSizeOf(f));
  });

  // 视频自带的内嵌封面（MP4/M4V/MOV 的 moov/udta/meta/ilst/covr），没有就返回 null
  ipcMain.handle('media:embeddedCover', async (event, file) => {
    try { return embeddedCover(file); } catch (_) { return null; }
  });

  ipcMain.handle('fs:stat', async (event, file) => {
    try {
      const s = fs.statSync(file);
      return { size: s.size, mtime: s.mtimeMs, isFile: s.isFile(), isDirectory: s.isDirectory() };
    } catch (_) {
      return null;
    }
  });

  ipcMain.handle('fs:privateWrite', async (event, rel, content, encoding) => {
    const target = path.join(app.getPath('userData'), rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    let data;
    if (encoding === 'base64') data = Buffer.from(String(content), 'base64');
    else data = typeof content === 'string' ? content : JSON.stringify(content);
    fs.writeFileSync(target, data, encoding === 'base64' ? undefined : 'utf8');
    return target;
  });

  ipcMain.handle('fs:privateRead', async (event, rel, encoding) => {
    try {
      const buf = fs.readFileSync(path.join(app.getPath('userData'), rel));
      return encoding === 'base64' ? buf.toString('base64') : buf.toString('utf8');
    } catch (_) {
      return null;
    }
  });

  ipcMain.handle('fs:privateRemove', async (event, rel) => {
    try {
      fs.unlinkSync(path.join(app.getPath('userData'), rel));
      return true;
    } catch (_) {
      return false;
    }
  });

  ipcMain.handle('fs:fileUrl', async (event, file) => {
    const { pathToFileURL } = require('url');
    return pathToFileURL(file).href;
  });

  ipcMain.handle('store:get', async (event, key) => {
    const store = readStore();
    return key === undefined ? store : store[key];
  });

  ipcMain.handle('store:set', async (event, patch) => {
    const store = readStore();
    Object.assign(store, patch);
    writeStore(store);
    return true;
  });

  ipcMain.handle('shell:openPath', async (event, target) => shell.openPath(target));
  ipcMain.handle('shell:showItemInFolder', async (event, target) => shell.showItemInFolder(target));

  ipcMain.handle('window:minimize', async () => getWindow()?.minimize());
  ipcMain.handle('window:maximize', async () => {
    const win = getWindow();
    if (!win) return;
    if (win.isMaximized()) win.unmaximize();
    else win.maximize();
  });
  ipcMain.handle('window:close', async () => getWindow()?.close());

  ipcMain.handle('app:info', async () => ({
    name: app.getName(),
    version: app.getVersion(),
    userData: app.getPath('userData'),
    appPath: app.getAppPath(),
    resourcesPath: process.resourcesPath
  }));
}

function registerMediaKeys(getWindow, cfg) {
  if (!cfg.mediaKeys) return;
  const bindings = [
    ['MediaPlayPause', 'media:playpause'],
    ['MediaNextTrack', 'media:next'],
    ['MediaPrevTrack', 'media:prev']
  ];
  for (const [key, channel] of bindings) {
    try {
      globalShortcut.register(key, () => {
        const win = getWindow();
        if (win) win.webContents.send(channel);
      });
    } catch (_) {}
  }
}

function createApp(cfg) {
  let win = null;

  const gotLock = app.requestSingleInstanceLock();
  if (!gotLock) {
    app.quit();
    return;
  }

  app.on('second-instance', () => {
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });

  app.whenReady().then(() => {
    win = new BrowserWindow({
      width: cfg.width || 1280,
      height: cfg.height || 820,
      minWidth: cfg.minWidth || 900,
      minHeight: cfg.minHeight || 600,
      backgroundColor: cfg.bg || '#ffffff',
      frame: false,
      show: false,
      webPreferences: {
        preload: path.join(__dirname, 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        spellcheck: false
      }
    });

    const menu = require('electron').Menu;
    menu.setApplicationMenu(null);

    win.loadFile(path.join(cfg.appDir, 'index.html'));
    win.once('ready-to-show', () => win.show());
    win.on('closed', () => {
      win = null;
    });

    registerIpc(() => win, cfg);
    registerMediaKeys(() => win, cfg);

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        createWindowAgain();
      }
    });

    function createWindowAgain() {
      // macOS activate path; Windows installers rarely hit it.
      app.relaunch();
      app.exit();
    }
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}

module.exports = { createApp };
