(function () {
  const $ = (s) => document.querySelector(s);
  const $$ = (s) => Array.from(document.querySelectorAll(s));
  const IMAGE_EXTS = ['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp', 'avif'];
  const ALL_EXTS = [...IMAGE_EXTS, 'cbz', 'zip', 'pdf'];
  const SORT_MODES = [
    { key: 'default', label: '默认排序' },
    { key: 'recent', label: '最近更新' },
    { key: 'reads', label: '阅读次数' }
  ];

  const state = {
    tab: 'home', books: [], query: '', sort: 'default',
    settings: { mode: 'vertical', fit: 'width', night: false, rtl: false, roots: [] },
    info: null
  };
  let session = null;
  let saveTimer = null;
  let wheelLock = false;
  let observer = null;
  let lastRenderAt = 0;
  let lastLayoutAt = 0;
  let idleTimer = null;
  let lastWake = 0;

  // 取第一页的长宽比，仅作兜底（主进程取不到尺寸时才用）
  function probeAspect(ch) {
    return new Promise((resolve) => {
      const first = (ch.files || [])[0];
      if (!first) return resolve(0);
      const im = new Image();
      im.onload = () => resolve(im.naturalWidth && im.naturalHeight ? im.naturalWidth / im.naturalHeight : 0);
      im.onerror = () => resolve(0);
      im.src = ui.mediaUrl(first);
    });
  }

  // 每页的真实长宽比：主进程只读文件头，几十字节一张，比在渲染层解码整章快得多。
  // 没有逐页比例时占位高度会错，漫画里夹着半页 / 长条页就会把续读位置顶偏。
  async function ensureRatios(ch) {
    if (ch.ratios && ch.ratios.length === (ch.files ? ch.files.length : 0)) return ch.ratios;
    if (ch.type !== 'images' || !ch.files || !ch.files.length) return null;
    let list = null;
    try {
      if (typeof desktop.imageSizes === 'function') list = await desktop.imageSizes(ch.files);
    } catch (_) { list = null; }
    if (!Array.isArray(list) || list.length !== ch.files.length || !list.some(Boolean)) {
      const r = await probeAspect(ch);
      list = ch.files.map(() => r || 0);
    }
    ch.ratios = list;
    if (!ch.aspect) ch.aspect = list.find(Boolean) || 0;
    return list;
  }

  // 占位高度直接给像素值：布局在开屏那一刻就定型，之后图片加载不再改变高度，
  // 续读定位一次赋值就到位，不用反复纠正（反复纠正会和用户滚动抢滚动条）。
  function sizePages(scroll, ratios, fallback, width) {
    const pages = scroll.querySelectorAll('.comic-page');
    let changed = false;
    for (const el of pages) {
      const i = Number(el.dataset.i);
      const r = (ratios && ratios[i]) || fallback;
      if (!r) continue;
      const h = Math.max(120, Math.round(width / r));
      if (el.dataset.h !== String(h)) {
        el.dataset.h = String(h);
        el.style.aspectRatio = '';
        el.style.height = h + 'px';
        changed = true;
      }
    }
    return changed;
  }

  // 把某一页贴到阅读区顶端。图片是懒加载的，落点附近刚换上真实图片时会有一次
  // 很小的布局移动；只在落地后的短时间内做几次有界校正，用户一动就停手。
  let settleTimer = null;
  function stopSettle() {
    clearTimeout(settleTimer);
    settleTimer = null;
  }
  function jumpToPage(pageIdx) {
    const scroll = $('#comicScroll');
    const body = $('#readerBody');
    if (!scroll || !body) return;
    const el = scroll.querySelector(`.comic-page[data-i="${pageIdx}"]`);
    if (!el) { body.scrollTop = 0; return; }
    body.scrollTop = el.offsetTop;
    alignUntil = Date.now() + 500;
    stopSettle();
    let tries = 0;
    const check = () => {
      if (!session || state.settings.mode !== 'vertical') { settleTimer = null; return; }
      const t = scroll.querySelector(`.comic-page[data-i="${pageIdx}"]`);
      if (t) {
        const d = t.getBoundingClientRect().top - body.getBoundingClientRect().top;
        if (Math.abs(d) > 4) body.scrollTop += d;
      }
      tries += 1;
      settleTimer = tries < 6 ? setTimeout(check, 140) : null;
    };
    settleTimer = setTimeout(check, 140);
  }

  let alignUntil = 0;

  // 单页加载：IntersectionObserver 和「落点预载」共用，避免重复请求
  async function loadPageEl(el, ch) {
    if (!el || el.dataset.loaded) return;
    el.dataset.loaded = '1';
    const idx = Number(el.dataset.i);
    try {
      const url = await pageUrl(ch, idx);
      el.innerHTML = `<img src="${url}" alt="第${idx + 1}页" />`;
      lastLayoutAt = Date.now();
    } catch (_) {
      el.innerHTML = '<div class="ph"></div>';
      el.dataset.loaded = '';
    }
  }

  // 跳转落点附近先强行加载，别让用户对着黑屏等 IO 触发
  function preloadAround(center, ch, range) {
    const scroll = $('#comicScroll');
    if (!scroll) return;
    const span = range || 1;
    for (let i = center - span; i <= center + span; i++) {
      if (i < 0 || i >= (ch.pageCount || 0)) continue;
      const el = scroll.querySelector(`.comic-page[data-i="${i}"]`);
      if (el) loadPageEl(el, ch);
    }
  }

  // 沉浸阅读：静止一段时间自动收起上下栏，动一下（鼠标/滚轮/按键）就回来
  function wakeReader(hold) {
    const reader = $('#reader');
    if (!reader) return;
    const now = Date.now();
    if (now - lastWake < 100 && reader.classList.contains('idle') === false) { clearTimeout(idleTimer); }
    lastWake = now;
    reader.classList.remove('idle');
    clearTimeout(idleTimer);
    if (!session) return;
    idleTimer = setTimeout(() => {
      if (!session) return;
      if (!$('#tocPanel').classList.contains('hidden')) return;
      reader.classList.add('idle');
    }, hold || 2600);
  }

  function save() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      desktop.storeSet({ comic: { books: state.books, settings: state.settings } }).catch(() => {});
    }, 350);
  }

  function baseName(path) {
    return String(path || '').split(/[\\/]/).pop() || String(path || '');
  }

  function titleOf(path) {
    return baseName(path).replace(/\.[^.]+$/, '');
  }

  function extOf(path) {
    return (baseName(path).split('.').pop() || '').toLowerCase();
  }

  function parentOf(path) {
    return String(path || '').replace(/[\\/][^\\/]*$/, '');
  }

  // 统一路径分隔符，避免同一本书因 / 与 \ 写法不同被当成两本
  function normPath(p) {
    return String(p || '').replace(/\//g, '\\').replace(/\\+$/, '');
  }

  function hiddenName(name) {
    return name.startsWith('.') || name.startsWith('_');
  }

  function relativeTo(path, root) {
    const p = String(path || '');
    const r = String(root || '');
    if (r && p.toLowerCase().startsWith(r.toLowerCase())) return p.slice(r.length).replace(/^[\\/]+/, '');
    return p.replace(/^[\\/]+/, '');
  }

  // 对齐 D:\Web\comicweb\app.py 的 discover_chapters / scan_library
  function chaptersForSeries(files, seriesRoot, seriesTitle) {
    const dirs = new Map();
    const archives = [];
    const directImages = [];
    for (const f of files || []) {
      const rel = relativeTo(f.path, seriesRoot);
      if (!rel || hiddenName(rel.split(/[\\/]/)[0])) continue;
      const ext = String(f.ext || extOf(f.path)).toLowerCase();
      if (!rel.includes('/') && !rel.includes('\\')) {
        if (IMAGE_EXTS.includes(ext)) directImages.push(f.path);
        else if (['cbz', 'zip', 'pdf'].includes(ext)) archives.push(f);
        continue;
      }
      if (!IMAGE_EXTS.includes(ext)) continue;
      const seg = rel.split(/[\\/]/)[0];
      if (!dirs.has(seg)) dirs.set(seg, []);
      dirs.get(seg).push(f.path);
    }
    const chapters = [];
    if (dirs.size) {
      for (const [name, paths] of dirs) {
        chapters.push({ title: name, type: 'images', files: paths.sort((a, b) => naturalCompare(baseName(a), baseName(b))) });
      }
    } else if (archives.length) {
      for (const f of archives) {
        chapters.push({ title: titleOf(f.path), type: extOf(f.path) === 'pdf' ? 'pdf' : 'zip', path: f.path });
      }
    } else if (directImages.length) {
      chapters.push({ title: seriesTitle, type: 'images', files: directImages.sort((a, b) => naturalCompare(baseName(a), baseName(b))) });
    }
    return chapters.sort((a, b) => naturalCompare(a.title, b.title));
  }

  function booksFromWebRoot(files, root) {
    const seriesDirs = new Set();
    for (const f of files || []) {
      const rel = relativeTo(f.path, root);
      if (!rel || (!rel.includes('/') && !rel.includes('\\'))) continue;
      const seg = rel.split(/[\\/]/)[0];
      if (!hiddenName(seg)) seriesDirs.add(seg);
    }
    const books = [];
    for (const dir of seriesDirs) {
      const seriesRoot = root + '\\' + dir;
      const seriesFiles = (files || []).filter((f) => relativeTo(f.path, root).split(/[\\/]/)[0] === dir);
      const chapters = chaptersForSeries(seriesFiles, seriesRoot, dir);
      if (!chapters.length) continue;
      books.push({
        id: ui.uid(root + '|' + dir), path: seriesRoot, title: dir, kind: 'folder',
        chapters, ext: 'folder', addedAt: Date.now(), favorite: false, readCount: 0,
        progress: { chapter: 0, page: 0 }
      });
    }
    if (!books.length) {
      const chapters = chaptersForSeries(files, root, titleOf(root));
      if (chapters.length) {
        books.push({
          id: ui.uid(root), path: root, title: titleOf(root), kind: 'folder',
          chapters, ext: 'folder', addedAt: Date.now(), favorite: false, readCount: 0,
          progress: { chapter: 0, page: 0 }
        });
      }
    }
    return books;
  }

  function base64ToBytes(b64) {
    const bin = atob(b64);
    const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    return arr;
  }

  function normChapter(name) {
    return String(name || '').toLowerCase()
      .replace(/\.[^.]+$/, '')
      .replace(/[\s\-_—（）()\[\]【】·.,，。!！]+/g, '')
      .replace(/(的图片|图片|漫画|原图|高清|打包|全)$/g, '');
  }

  function looksLikeChapter(name) {
    const n = normChapter(name);
    return /(第\d+|第[一二三四五六七八九十百]+|ch\d+|chapter\d+|^\d+$)/i.test(n);
  }

  function naturalCompare(a, b) {
    return ui.collator.compare(String(a), String(b));
  }

  function mergedChapters(chapters) {
    const out = [];
    for (const ch of chapters) {
      if (!looksLikeChapter(ch.title)) { out.push(ch); continue; }
      const key = normChapter(ch.title);
      const idx = out.findIndex((x) => looksLikeChapter(x.title) && normChapter(x.title) === key);
      if (idx < 0) { out.push(ch); continue; }
      const prev = out[idx];
      const prevCount = prev.files ? prev.files.length : 1;
      const curCount = ch.files ? ch.files.length : 1;
      const keep = curCount > prevCount || (curCount === prevCount && ch.type === 'images' && prev.type !== 'images') ? ch : prev;
      out[idx] = { ...keep, title: keep.title.length <= prev.title.length ? keep.title : prev.title };
    }
    return out.sort((a, b) => naturalCompare(a.title, b.title));
  }

  function booksFromFiles(files, root) {
    const base = root || '';
    const archives = files.filter((f) => ['cbz', 'zip', 'pdf'].includes(extOf(f.path)));
    const images = files.filter((f) => IMAGE_EXTS.includes(extOf(f.path)));
    const groups = new Map();

    for (const f of images) {
      const dir = f.path.replace(/[\\/][^\\/]*$/, '');
      let rel = base && dir.toLowerCase().startsWith(base.toLowerCase()) ? dir.slice(base.length) : dir;
      rel = rel.replace(/^[\\/]+/, '');
      const key = rel ? rel.split(/[\\/]/)[0] : '__root__';
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(f.path);
    }

    const chapters = archives.map((f) => ({
      title: titleOf(f.path),
      type: extOf(f.path) === 'pdf' ? 'pdf' : 'zip',
      path: f.path
    }));
    for (const [key, paths] of groups) {
      chapters.push({
        title: key === '__root__' ? (base ? titleOf(base) : '图片合集') : key,
        type: 'images',
        files: paths.sort((a, b) => naturalCompare(baseName(a), baseName(b)))
      });
    }

    const merged = mergedChapters(chapters);
    if (!merged.length) return [];
    if (!base && merged.length === 1) {
      const ch = merged[0];
      return [{
        id: ui.uid(ch.path || ch.files?.[0] || 'comic'),
        path: ch.path || ch.files?.[0],
        title: ch.title,
        kind: ch.type === 'images' ? 'images' : 'file',
        files: ch.files,
        ext: ch.type,
        addedAt: Date.now(), favorite: false, readCount: 0,
        progress: { chapter: 0, page: 0 }
      }];
    }
    return [{
      id: ui.uid(base + '|' + files.length),
      path: base,
      title: base ? titleOf(base) : '漫画合集',
      kind: 'folder',
      chapters: merged,
      ext: 'folder',
      addedAt: Date.now(), favorite: false, readCount: 0,
      progress: { chapter: 0, page: 0 }
    }];
  }

  async function importFiles() {
    const paths = await desktop.chooseFiles({
      title: '选择漫画文件（可多选图片作为一话）',
      multi: true,
      filters: [{ name: '漫画', extensions: ALL_EXTS }, { name: '所有文件', extensions: ['*'] }]
    });
    if (!paths.length) return;
    const files = [];
    for (const p of paths) {
      const st = await desktop.stat(p);
      files.push({ path: p, name: baseName(p), ext: extOf(p), size: st?.size || 0, mtime: st?.mtime || Date.now() });
    }
    addBooks(booksFromFiles(files, ''));
  }

  function rememberRoot(root) {
    if (!root || state.settings.roots.includes(root)) return;
    state.settings.roots.push(root);
    save();
  }

  async function importFolder() {
    const dirs = await desktop.chooseFolder({ title: '选择漫画根目录', multi: true });
    if (!dirs.length) return;
    const created = [];
    for (const d of dirs) {
      rememberRoot(d);
      created.push(...booksFromWebRoot(await desktop.scanFolder(d, ALL_EXTS, 12), d));
    }
    const added = addBooks(created, true);
    ui.toast(added ? `已收录 ${added} 个系列` : '没有找到符合规则的漫画系列');
  }

  async function rescanRoots(silent) {
    const kept = [];
    for (const root of state.settings.roots) {
      if (!(await desktop.stat(root))) continue;
      kept.push(root);
      addBooks(booksFromWebRoot(await desktop.scanFolder(root, ALL_EXTS, 12), root), true);
    }
    state.settings.roots = kept;
    save(); render();
    if (!silent) ui.toast('目录已重新扫描');
  }

  function addBooks(books, silent) {
    let added = 0;
    for (const b of books || []) {
      if (!b) continue;
      const key = normPath(b.path).toLowerCase();
      if (state.books.some((x) => x.id === b.id || normPath(x.path).toLowerCase() === key)) continue;
      state.books.push(b);
      added++;
    }
    save(); render();
    if (!silent) ui.toast(added ? `已导入 ${added} 本漫画` : '没有新增漫画');
    return added;
  }

  // 取一本书的代表路径用于失效判定：优先主路径，其次任意一话的源文件
  function bookPaths(b) {
    const out = [];
    if (b.path) out.push(b.path);
    for (const ch of b.chapters || []) {
      if (ch.path) out.push(ch.path);
      if (ch.files?.length) out.push(ch.files[0]);
    }
    if (b.files?.length) out.push(b.files[0]);
    return out;
  }

  // 对齐 LocalComic Repo.pruneMissing()：源文件已不存在的漫画条目一并清除
  async function pruneMissing() {
    const gone = [];
    for (const b of state.books) {
      const paths = bookPaths(b);
      let ok = false;
      for (const p of paths) {
        if (await desktop.stat(p)) { ok = true; break; }
      }
      if (!ok) gone.push(b.id);
    }
    if (gone.length) {
      const set = new Set(gone);
      state.books = state.books.filter((b) => !set.has(b.id));
      save();
      render();
    }
    return gone.length;
  }

  // 清理历史遗留的重复条目（同一规范路径只保留第一条）
  function dedupeBooks() {
    const seen = new Set();
    let removed = 0;
    state.books = state.books.filter((b) => {
      const key = normPath(b.path).toLowerCase();
      if (seen.has(key)) { removed++; return false; }
      seen.add(key);
      return true;
    });
    return removed;
  }

  function coverHtml(book) {
    let src = book.coverPath;
    if (!src && book.kind === 'file' && IMAGE_EXTS.includes(book.ext)) src = ui.mediaUrl(book.path);
    if (!src && book.kind === 'images' && book.files?.length) src = ui.mediaUrl(book.files[0]);
    // 没有手动封面时，直接用第一话第一页当封面，避免整排都是字母占位
    if (!src) {
      const first = (book.chapters || [])[0];
      if (first && first.type === 'images' && first.files && first.files.length) src = ui.mediaUrl(first.files[0]);
    }
    const p = book.progress || {};
    const chapterCount = book.chapters ? book.chapters.length : 1;
    const pct = p.chapter ? Math.round(((p.chapter + 1) / chapterCount) * 100) : 0;
    return `<div class="comic-thumb">
      ${src ? `<img src="${src}" alt="" />` : `<div class="ph">${ui.escapeHtml(book.title.slice(0, 1))}</div>`}
      <div class="thumb-shade"></div>
      <span class="badge">${chapterCount} 话</span>
      ${book.favorite ? '<span class="fav-badge">★</span>' : ''}
      <span class="card-cta">${p.chapter ? '继续阅读' : '开始阅读'}</span>
      <div class="thumb-bar"><i style="width:${pct}%"></i></div>
    </div>`;
  }

  function cardHtml(book) {
    const p = book.progress || {};
    const chapterCount = book.chapters ? book.chapters.length : 1;
    const pct = p.chapter ? Math.round(((p.chapter + 1) / chapterCount) * 100) : 0;
    // 单话本也有页进度，别一律显示"未读"
    let sub;
    if (p.chapter) sub = `读到第 ${p.chapter + 1} 话 · ${pct}%`;
    else if (p.page) sub = `读到第 ${p.page + 1} 页 · ${chapterCount} 话`;
    else sub = `${chapterCount} 话 · 未读`;
    return `<article class="comic-card" data-id="${book.id}">${coverHtml(book)}
      <div class="meta"><div class="title">${ui.escapeHtml(book.title)}</div><div class="sub">${sub}</div></div></article>`;
  }

  function visibleBooks() {
    let list = state.books.slice();
    if (state.tab === 'favorite') list = list.filter((b) => b.favorite);
    if (state.query.trim()) {
      const q = state.query.trim().toLowerCase();
      list = list.filter((b) => (b.title + ' ' + b.path).toLowerCase().includes(q));
    }
    if (state.sort === 'recent') list.sort((a, b) => (b.lastRead || b.addedAt || 0) - (a.lastRead || a.addedAt || 0));
    else if (state.sort === 'reads') list.sort((a, b) => (b.readCount || 0) - (a.readCount || 0));
    else list.sort(ui.defaultComparator);
    return list;
  }

  function render() {
    const titles = { home: '书架', favorite: '收藏', import: '导入' };
    const pageTitle = $('#pageTitle');
    if (pageTitle) pageTitle.textContent = titles[state.tab];
    document.title = titles[state.tab] + ' · 本地漫画';
    $$('.nav-item').forEach((n) => n.classList.toggle('active', n.dataset.tab === state.tab));
    $('#sortLabel').textContent = SORT_MODES.find((s) => s.key === state.sort).label;
    $('#shelfCount').textContent = state.books.length ? `共 ${state.books.length} 本` : '';
    $('#filterRow').innerHTML = state.tab === 'import'
      ? '<span class="chip active">CBZ / ZIP / PDF / 图片文件夹 / 多图</span>'
      : `<span class="chip ${state.tab === 'home' && state.sort === 'default' ? 'active' : ''}" data-act="all">全部 ${state.books.length}</span>
         <span class="chip ${state.tab === 'home' && state.sort === 'recent' ? 'active' : ''}" data-act="recent">最近阅读 ${state.books.filter((b) => b.lastRead).length}</span>
         <span class="chip ${state.tab === 'favorite' ? 'active' : ''}" data-act="fav">已收藏 ${state.books.filter((b) => b.favorite).length}</span>`;
    // 顶部筛选小标签可以直接点，省得左边切来切去
    $('#filterRow').querySelectorAll('.chip[data-act]').forEach((chip) => {
      chip.onclick = () => {
        const act = chip.dataset.act;
        if (act === 'all') { state.tab = 'home'; state.sort = 'default'; }
        else if (act === 'recent') { state.tab = 'home'; state.sort = 'recent'; }
        else if (act === 'fav') { state.tab = 'favorite'; }
        render();
      };
    });
    const area = $('#listArea');
    if (state.tab === 'import') {
      area.innerHTML = `<div class="empty"><div class="big">＋</div><p>把漫画根目录拖到这里，一级子目录自动识别为系列</p>
        <div class="empty-actions"><button class="btn primary" id="impFiles">选择文件</button><button class="btn" id="impFolder">选择根目录</button><button class="btn" id="rescanRoots">重新扫描</button><button class="btn" id="pruneMissing">清理失效条目</button></div>
        <p class="small muted">已记住 ${state.settings.roots.length} 个目录：图片目录优先，没有图片目录才用 cbz/zip</p>
        <p class="small muted">已收录 ${state.books.length} 个系列 · 失效条目指源文件已被删除或移动的系列</p></div>`;
      $('#impFiles').onclick = importFiles;
      $('#impFolder').onclick = importFolder;
      $('#rescanRoots').onclick = () => rescanRoots(false);
      $('#pruneMissing').onclick = async () => {
        const n = await pruneMissing();
        ui.toast(n ? `已清理 ${n} 本失效条目` : '没有失效条目');
      };
      bindDrop(area);
      return;
    }
    const list = visibleBooks();
    if (!list.length) {
      area.innerHTML = `<div class="empty"><div class="big">▤</div><div>${state.tab === 'favorite' ? '还没有收藏的漫画' : '书架是空的，导入漫画吧'}</div><button class="btn primary" id="emptyImport">导入漫画</button></div>`;
      const b = $('#emptyImport'); if (b) b.onclick = importFiles;
      return;
    }
    area.innerHTML = `<div class="shelf-grid">${list.map(cardHtml).join('')}</div>`;
    area.querySelectorAll('.comic-card').forEach((card) => {
      card.onclick = () => openBook(state.books.find((b) => b.id === card.dataset.id));
      card.oncontextmenu = (e) => { e.preventDefault(); manageBook(card.dataset.id); };
    });
    bindDrop(area);
    const chapters = state.books.reduce((n, b) => n + (b.chapters ? b.chapters.length : 1), 0);
    const pages = state.books.reduce((n, b) => n + (b.pageCount || (b.chapters || []).reduce((m, c) => m + (c.files ? c.files.length : 0), 0)), 0);
    $('#statSeries').textContent = `系列 ${state.books.length}`;
    $('#statChapters').textContent = `章节 ${chapters}`;
    $('#statPages').textContent = `总页数 ${pages}`;
  }

  function bindDrop(el) {
    el.ondragover = (e) => { e.preventDefault(); el.style.outline = '2px dashed var(--accent)'; };
    el.ondragleave = () => { el.style.outline = ''; };
    el.ondrop = async (e) => {
      e.preventDefault(); el.style.outline = '';
      const paths = Array.from(e.dataTransfer.files).map((f) => desktop.getPathForFile(f)).filter(Boolean);
      if (!paths.length) return;
      const dirs = [];
      const loose = [];
      for (const p of paths) {
        const st = await desktop.stat(p);
        if (st?.isDirectory) dirs.push(p);
        else loose.push({ path: p, ext: extOf(p), mtime: st?.mtime || Date.now(), size: st?.size || 0 });
      }
      for (const d of dirs) {
        rememberRoot(d);
        addBooks(booksFromWebRoot(await desktop.scanFolder(d, ALL_EXTS, 12), d), true);
      }
      if (loose.length) addBooks(booksFromFiles(loose, ''), true);
    };
  }

  async function chapterStubsForBook(book) {
    if (book.kind === 'folder') return book.chapters.map((c) => ({ ...c, files: c.files ? c.files.slice() : undefined }));
    if (book.kind === 'images') return [{ title: book.title, type: 'images', files: book.files.slice() }];
    const ext = extOf(book.path);
    if (ext === 'pdf') return [{ title: book.title, type: 'pdf', path: book.path }];
    if (['cbz', 'zip'].includes(ext)) {
      const b64 = await desktop.readBase64(book.path);
      const zip = await JSZip.loadAsync(base64ToBytes(b64));
      const names = Object.keys(zip.files).filter((n) => !zip.files[n].dir && IMAGE_EXTS.includes(extOf(n))).sort(naturalCompare);
      return [{ title: book.title, type: 'zip', path: book.path, entries: names }];
    }
    return [{ title: book.title, type: 'images', files: [book.path] }];
  }

  async function loadChapter(ch) {
    if (ch.loaded) return;
    if (ch.type === 'images') {
      ch.pageCount = ch.files.length;
    } else if (ch.type === 'zip') {
      const b64 = await desktop.readBase64(ch.path);
      ch.zip = await JSZip.loadAsync(base64ToBytes(b64));
      ch.entries = ch.entries || Object.keys(ch.zip.files)
        .filter((n) => !ch.zip.files[n].dir && IMAGE_EXTS.includes(extOf(n)) && (!ch.prefix || n.startsWith(ch.prefix)))
        .sort(naturalCompare);
      ch.pageCount = ch.entries.length;
    } else if (ch.type === 'pdf') {
      pdfjsLib.GlobalWorkerOptions.workerSrc = workerUrl();
      ch.pdf = await pdfjsLib.getDocument({ url: ui.mediaUrl(ch.path) }).promise;
      ch.pageCount = ch.pdf.numPages;
    }
    ch.loaded = true;
    if (!ch.pageCount) ch.pageCount = 0;
  }

  function workerUrl() {
    const base = state.info.appPath.includes('app.asar')
      ? state.info.resourcesPath + '\\app.asar.unpacked'
      : state.info.appPath;
    return ui.mediaUrl(base + '\\shared\\vendor\\pdfjs\\pdf.worker.min.js');
  }

  function mimeOf(path) {
    const e = extOf(path);
    if (e === 'jpg') return 'image/jpeg';
    if (e === 'png') return 'image/png';
    if (e === 'gif') return 'image/gif';
    if (e === 'webp') return 'image/webp';
    return 'image/jpeg';
  }

  async function pageUrl(ch, index) {
    if (ch.type === 'images') return ui.mediaUrl(ch.files[index]);
    if (ch.type === 'zip') {
      const name = ch.entries[index];
      const data = await ch.zip.file(name).async('uint8array');
      const url = URL.createObjectURL(new Blob([data], { type: mimeOf(name) }));
      session.objectUrls.push(url);
      return url;
    }
    if (ch.type === 'pdf') {
      const page = await ch.pdf.getPage(index + 1);
      const viewport = page.getViewport({ scale: 1.6 });
      const canvas = document.createElement('canvas');
      canvas.width = Math.floor(viewport.width);
      canvas.height = Math.floor(viewport.height);
      await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
      return canvas.toDataURL('image/jpeg', 0.86);
    }
    return '';
  }

  async function openBook(book) {
    if (!book) return;
    ui.toast('正在打开《' + book.title + '》…');
    try {
      const stubs = await chapterStubsForBook(book);
      if (!stubs.length) return ui.toast('没有可阅读的页面');
      session = {
        book, chapters: stubs,
        chapter: Math.min(book.progress?.chapter || 0, stubs.length - 1),
        page: book.progress?.page || 0,
        objectUrls: []
      };
      $('#reader').classList.remove('hidden');
      document.body.classList.add('reading');
      $('#reader').classList.toggle('night', state.settings.night);
      $('#readerNight').classList.toggle('on', state.settings.night);
      $('#readerTitle').textContent = book.title;
      $('#readerSub').textContent = `${stubs.length} 话 · 本地漫画`;
      updateModeButtons();
      await showChapter(session.chapter, session.page);
      wakeReader();
    } catch (err) {
      console.error(err);
      ui.toast('打开失败：' + err.message);
    }
  }

  async function showChapter(index, page) {
    if (!session) return;
    session.chapter = Math.max(0, Math.min(index, session.chapters.length - 1));
    const ch = session.chapters[session.chapter];
    await loadChapter(ch);
    session.page = Math.max(0, Math.min(page || 0, Math.max(0, ch.pageCount - 1)));
    renderToc();
    renderPages();
    persist();
  }

  function updateModeButtons() {
    const vertical = state.settings.mode === 'vertical';
    $$('.reader-modes button').forEach((b) => b.classList.toggle('on', b.dataset.mode === state.settings.mode));
    if ($('#readerBody')) {
      $('#readerBody').classList.toggle('horizontal', !vertical);
      $('#readerBody').classList.toggle('rtl', !!state.settings.rtl);
    }
    if ($('#readerRtl')) {
      $('#readerRtl').textContent = state.settings.rtl ? '左→右' : '右→左';
      $('#readerRtl').classList.toggle('active', !!state.settings.rtl);
    }
    // 长图是按宽度铺满的连续阅读，"适应高度"在这里只会把每页缩成一条，
    // 两边留下大黑边——所以长图模式下这个开关直接不可用。
    const fitBtn = $('#readerFit');
    if (fitBtn) {
      fitBtn.disabled = vertical;
      fitBtn.textContent = vertical ? '按宽度' : (state.settings.fit === 'width' ? '适应宽度' : '适应高度');
      fitBtn.title = vertical ? '长图模式固定按宽度铺满' : '切换适应方式';
    }
    if ($('#readerNight')) $('#readerNight').classList.toggle('on', !!state.settings.night);
  }

  async function renderPages() {
    if (!session) return;
    lastRenderAt = Date.now();
    const ch = session.chapters[session.chapter];
    const body = $('#readerBody');
    const scroll = $('#comicScroll');
    updateModeButtons();
    // 长图模式永远按宽度铺满，忽略"适应高度"
    scroll.classList.toggle('fit-height', state.settings.fit === 'height' && state.settings.mode !== 'vertical');
    if (observer) { observer.disconnect(); observer = null; }

    if (state.settings.mode === 'vertical') {
      scroll.innerHTML = Array.from({ length: ch.pageCount }, (_, i) =>
        `<div class="comic-page" data-i="${i}"><div class="ph"></div></div>`).join('');
      observer = new IntersectionObserver((entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          loadPageEl(entry.target, ch);
        }
      }, { root: body, rootMargin: '900px 0px' });
      scroll.querySelectorAll('.comic-page').forEach((el) => observer.observe(el));

      // 窗口最小化 / 刚还原时容器宽度可能是 0，这时算出来的页高全是错的，
      // 会把滚动位置夹到顶部、页码被带去第 1 页。宽度不可信就原地不动。
      const width = scroll.clientWidth || body.clientWidth;
      const cached = ch.ratios && ch.ratios.length === ch.pageCount ? ch.ratios : null;
      if (width >= 80) {
        sizePages(scroll, cached, ch.aspect || 0.7, width);
        jumpToPage(session.page);
        preloadAround(session.page, ch, 1);
      }

      // 拿到逐页真实比例后重排高度，并把落点重新贴一次（夹半页、长条的章节才对得准）
      const ratios = await ensureRatios(ch);
      if (!session || session.chapters[session.chapter] !== ch) return;
      if (ratios) {
        const w = scroll.clientWidth || body.clientWidth;
        if (w >= 80 && sizePages(scroll, ratios, ch.aspect || 0.7, w)) {
          if (state.settings.mode === 'vertical') {
            jumpToPage(session.page);
            preloadAround(session.page, ch, 1);
          }
        }
      }
    } else {
      const count = state.settings.mode === 'double' ? 2 : 1;
      scroll.innerHTML = Array.from({ length: count }, (_, i) =>
        `<div class="comic-page ${i === 0 ? 'active' : ''}" data-p="${session.page + i}"><div class="ph"></div></div>`).join('');
      scroll.querySelectorAll('.comic-page').forEach(async (el) => {
        const idx = Number(el.dataset.p);
        if (idx >= ch.pageCount) { el.classList.add('hidden'); return; }
        try {
          const url = await pageUrl(ch, idx);
          el.innerHTML = `<img src="${url}" alt="第${idx + 1}页" />`;
        } catch (_) { el.innerHTML = '<div class="ph"></div>'; }
      });
    }
    updatePageInfo();
  }

  function updatePageInfo() {
    if (!session) return;
    const ch = session.chapters[session.chapter];
    $('#pageInfo').innerHTML = `<b>${session.page + 1}</b> / ${ch.pageCount || 0} 页`;
    const pct = ch.pageCount ? Math.round(((session.page + 1) / ch.pageCount) * 100) : 0;
    $('#readerProgress').style.width = pct + '%';
    const sub = $('#readerSub');
    if (sub) sub.textContent = `${ch.title} · ${session.chapters.length} 话`;
  }

  // 长图模式下按滚动位置推算当前页。只刷新显示，不落盘：
  // 图片加载过程中高度会变，此时写进度容易写进错误页码。
  function syncPageFromScroll() {
    if (!session || state.settings.mode !== 'vertical') return;
    const body = $('#readerBody');
    if ($('#reader').classList.contains('hidden') || !body.clientHeight) return;
    if (Date.now() - lastRenderAt < 350) return;
    if (Date.now() < alignUntil) return; // 正在钉住落点，别把过渡中的页码写回去
    if (Date.now() - lastLayoutAt < 400) return;
    // 内容还没撑开（宽度为 0 时页高会被算得很小）就别按位置判页，不然会把进度带偏
    if (body.scrollHeight < body.clientHeight + 200) return;
    const pages = Array.from($('#comicScroll').querySelectorAll('.comic-page'));
    if (!pages.length) return;
    const bodyTop = body.getBoundingClientRect().top;
    const line = bodyTop + body.clientHeight * 0.35;
    let idx = 0;
    for (let i = 0; i < pages.length; i++) {
      if (pages[i].getBoundingClientRect().top <= line) idx = i;
      else break;
    }
    if (idx !== session.page) {
      session.page = idx;
      updatePageInfo();
    }
  }
  function turnPage(delta) {
    if (!session) return;
    const ch = session.chapters[session.chapter];
    if (state.settings.mode !== 'vertical') {
      const step = state.settings.mode === 'double' ? 2 : 1;
      const next = session.page + delta * step;
      if (next < 0 || next >= ch.pageCount) return;
      session.page = next;
      renderPages();
      persist();
    } else {
      // 长图模式按页边界跳：页码显示与实际位置一定一致，不会"翻了页但页码没动"
      const next = Math.max(0, Math.min(session.page + delta, Math.max(0, ch.pageCount - 1)));
      if (next === session.page && delta) {
        const body = $('#readerBody');
        const max = body.scrollHeight - body.clientHeight;
        if ((delta > 0 && body.scrollTop >= max - 2) || (delta < 0 && body.scrollTop <= 2)) {
          return ui.toast(delta > 0 ? '已经是最后一页' : '已经是第一页');
        }
      }
      session.page = next;
      jumpToPage(next);
      updatePageInfo();
      persist();
    }
  }

  function switchChapter(delta) {
    if (!session) return;
    const next = session.chapter + delta;
    if (next < 0 || next >= session.chapters.length) return ui.toast(delta > 0 ? '已经是最后一话' : '已经是第一话');
    showChapter(next, 0);
  }

  function renderToc() {
    if (!session) return;
    $('#tocPanel').innerHTML = `<div class="panel-head"><h3>章节目录</h3><span class="small muted">${session.chapters.length} 话</span><div style="flex:1"></div><button class="icon-btn" id="tocClose" title="关闭目录">×</button></div>` +
      session.chapters.map((ch, i) => `<div class="chapter-item ${i === session.chapter ? 'active' : ''}" data-i="${i}">${ui.escapeHtml(ch.title)}</div>`).join('');
    $('#tocClose').onclick = () => $('#tocPanel').classList.add('hidden');
    $('#tocPanel').querySelectorAll('.chapter-item').forEach((el) => {
      el.onclick = () => { showChapter(Number(el.dataset.i), 0); $('#tocPanel').classList.add('hidden'); };
    });
  }

  function persist() {
    if (!session) return;
    session.book.progress = { chapter: session.chapter, page: session.page };
    session.book.lastRead = Date.now();
    session.book.readCount = (session.book.readCount || 0) + (session._counted ? 0 : 1);
    session._counted = true;
    save();
  }

  function closeReader() {
    if (!session) return;
    persist(); // 长图模式是按滚动位置算页的，关闭时落一次盘
    session.objectUrls.forEach((u) => URL.revokeObjectURL(u));
    session = null;
    clearTimeout(idleTimer);
    stopSettle();
    $('#reader').classList.remove('idle');
    if (observer) { observer.disconnect(); observer = null; }
    $('#reader').classList.add('hidden');
    $('#tocPanel').classList.add('hidden');
    document.body.classList.remove('reading');
    render();
  }

  async function manageBook(id) {
    const book = state.books.find((b) => b.id === id);
    if (!book) return;
    const result = await ui.modal(`管理《${book.title}》`, `
      <div class="seg" style="margin-bottom:16px">
        <button data-act="rename">修改书名</button><button data-act="cover">设置封面</button>
        <button data-act="favorite">${book.favorite ? '取消收藏' : '加入收藏'}</button>
        <button data-act="resetProgress">清除进度</button>
        <button data-act="locate">打开文件位置</button><button data-act="remove" style="color:var(--danger)">从书架移除</button>
      </div><div class="small muted">移除只删除书架记录，不会删除原文件。</div>`, {
      buttons: [{ value: 'close', text: '关闭' }],
      onMount(root, done) { root.querySelectorAll('[data-act]').forEach((b) => b.onclick = () => done(b.dataset.act)); }
    });
    if (result === 'rename') {
      let draft = book.title;
      const r = await ui.modal('修改书名', `<div class="field"><label>书名</label><input id="newTitle" value="${ui.escapeHtml(book.title)}"/></div>`, {
        onMount(root) { const i = root.querySelector('#newTitle'); i.oninput = () => { draft = i.value; }; }
      });
      if (r === 'ok' && draft.trim()) { book.title = draft.trim(); save(); render(); }
    } else if (result === 'cover') {
      const paths = await desktop.chooseFiles({ title: '选择封面图片', filters: [{ name: '图片', extensions: IMAGE_EXTS }] });
      if (!paths.length) return;
      const b64 = await desktop.readBase64(paths[0]);
      await desktop.privateWrite(`covers/${book.id}.jpg`, b64, 'base64');
      const info = await desktop.appInfo();
      book.coverPath = info.userData + '\\covers\\' + book.id + '.jpg';
      save(); render();
    } else if (result === 'favorite') {
      book.favorite = !book.favorite; save(); render();
    } else if (result === 'resetProgress') {
      if (await ui.confirm('清除进度', '将这本书的阅读进度清零，确认吗？')) {
        book.progress = { chapter: 0, page: 0 };
        save(); render();
        ui.toast('已清除进度');
      }
    } else if (result === 'locate') {
      desktop.showItemInFolder(book.kind === 'folder' ? book.path : (book.path || book.files?.[0]));
    } else if (result === 'remove') {
      if (await ui.confirm('移除漫画', '只移除书架记录，原文件不会被删除。')) {
        state.books = state.books.filter((b) => b.id !== id);
        save(); render();
      }
    }
  }

  function bind() {
    $('#winMin').onclick = () => desktop.minimize();
    $('#winMax').onclick = () => desktop.maximize();
    $('#winClose').onclick = () => desktop.close();
    $$('.nav-item').forEach((n) => n.onclick = () => { state.tab = n.dataset.tab; render(); });
    $('#importBtn').onclick = importFiles;
    $('#searchInput').oninput = ui.debounce((e) => { state.query = e.target.value; render(); }, 180);
    $('#sortBtn').onclick = () => {
      state.sort = SORT_MODES[(SORT_MODES.findIndex((s) => s.key === state.sort) + 1) % SORT_MODES.length].key;
      render();
    };

    $('#readerBack').onclick = closeReader;
    $('#readerMin').onclick = () => desktop.minimize();
    $('#readerMax').onclick = () => desktop.maximize();
    $('#readerClose').onclick = () => desktop.close();

    // 沉浸阅读的唤醒：鼠标移动 / 点击 / 滚轮 / 按键都让上下栏回来
    ['mousemove', 'mousedown', 'wheel', 'keydown', 'touchstart'].forEach((ev) => {
      $('#reader').addEventListener(ev, () => wakeReader(), { passive: true });
    });
    // 用户一动手就停止落点校正，别跟人抢滚动条
    ['wheel', 'keydown', 'touchstart', 'mousedown'].forEach((ev) => {
      $('#reader').addEventListener(ev, () => stopSettle(), { passive: true });
    });
    $('#readerToc').onclick = () => {
      const panel = $('#tocPanel');
      panel.classList.toggle('hidden');
      if (!panel.classList.contains('hidden')) {
        const active = panel.querySelector('.chapter-item.active');
        if (active) active.scrollIntoView({ block: 'center' });
      }
      wakeReader();
    };
    $$('.reader-modes button').forEach((b) => {
      b.onclick = () => {
        state.settings.mode = b.dataset.mode;
        updateModeButtons();
        save();
        if (session) renderPages();
      };
    });
    $('#readerRtl').onclick = () => {
      state.settings.rtl = !state.settings.rtl;
      updateModeButtons();
      save();
      if (session) renderPages();
    };
    $('#readerFit').onclick = () => {
      if (state.settings.mode === 'vertical') return;
      state.settings.fit = state.settings.fit === 'width' ? 'height' : 'width';
      save();
      if (session) renderPages();
    };
    $('#readerNight').onclick = () => {
      state.settings.night = !state.settings.night;
      $('#reader').classList.toggle('night', state.settings.night);
      $('#readerNight').classList.toggle('on', state.settings.night);
      save();
    };
    $('#prevChapter').onclick = () => switchChapter(-1);
    $('#nextChapter').onclick = () => switchChapter(1);
    $('#prevPage').onclick = () => turnPage(-1);
    $('#nextPage').onclick = () => turnPage(1);

    $('#readerBody').onwheel = (e) => {
      if (state.settings.mode === 'vertical' || wheelLock || Math.abs(e.deltaY) < 10) return;
      wheelLock = true;
      turnPage(e.deltaY > 0 ? 1 : -1);
      setTimeout(() => { wheelLock = false; }, 260);
    };

    // 长图模式滚动时同步页码，进度条与「第几页」不再停在打开时的那一页
    let scrollTick = 0;
    $('#readerBody').addEventListener('scroll', () => {
      if (scrollTick || !session || state.settings.mode !== 'vertical') return;
      scrollTick = requestAnimationFrame(() => {
        scrollTick = 0;
        syncPageFromScroll();
      });
    }, { passive: true });

    window.addEventListener('keydown', (e) => {
      if ($('#reader').classList.contains('hidden')) {
        if (e.key === 'Tab') {
          e.preventDefault();
          const tabs = ['home', 'favorite', 'import'];
          state.tab = tabs[(tabs.indexOf(state.tab) + 1) % tabs.length];
          render();
        }
        return;
      }
      wakeReader();
      if (e.key === 'Escape') {
        if (!$('#tocPanel').classList.contains('hidden')) $('#tocPanel').classList.add('hidden');
        else closeReader();
      } else if (e.key === 'ArrowRight' || e.key === ' ') { e.preventDefault(); turnPage(1); }
      else if (e.key === 'ArrowLeft') { e.preventDefault(); turnPage(-1); }
      else if (e.key === '1' || e.key === '2' || e.key === '3') {
        const mode = { 1: 'vertical', 2: 'horizontal', 3: 'double' }[e.key];
        const btn = document.querySelector(`.reader-modes button[data-mode="${mode}"]`);
        if (btn) btn.click();
      }
      else if (e.key === 'f') $('#readerFit').click();
      else if (e.key === 'n') $('#readerNight').click();
      else if (e.key === 't') $('#readerToc').click();
    });
    window.addEventListener('resize', ui.debounce(() => { if (session) renderPages(); }, 200));
  }

  async function init() {
    state.info = await desktop.appInfo();
    const store = await desktop.storeGet('comic');
    if (store) {
      state.books = store.books || [];
      state.settings = Object.assign(state.settings, store.settings || {});
    }
    if (dedupeBooks()) save();
    ui.setupTopNav();
    bind();
    render();
    if (state.settings.roots.length) rescanRoots(true);
  }

  init();
})();
