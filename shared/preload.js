const { contextBridge, ipcRenderer, webUtils } = require('electron');

const api = {
  platform: process.platform,

  chooseFiles: (opts) => ipcRenderer.invoke('dialog:files', opts),
  chooseFolder: (opts) => ipcRenderer.invoke('dialog:folder', opts),
  scanFolder: (dir, exts, maxDepth) => ipcRenderer.invoke('fs:scan', dir, exts, maxDepth),
  readText: (file, encoding) => ipcRenderer.invoke('fs:readText', file, encoding),
  readBase64: (file) => ipcRenderer.invoke('fs:readBase64', file),
  imageSizes: (files) => ipcRenderer.invoke('fs:imageSizes', files),
  embeddedCover: (file) => ipcRenderer.invoke('media:embeddedCover', file),
  stat: (file) => ipcRenderer.invoke('fs:stat', file),
  fileUrl: (file) => ipcRenderer.invoke('fs:fileUrl', file),
  privateWrite: (rel, content, encoding) => ipcRenderer.invoke('fs:privateWrite', rel, content, encoding),
  privateRead: (rel, encoding) => ipcRenderer.invoke('fs:privateRead', rel, encoding),
  privateRemove: (rel) => ipcRenderer.invoke('fs:privateRemove', rel),

  storeGet: (key) => ipcRenderer.invoke('store:get', key),
  storeSet: (patch) => ipcRenderer.invoke('store:set', patch),

  openPath: (target) => ipcRenderer.invoke('shell:openPath', target),
  showItemInFolder: (target) => ipcRenderer.invoke('shell:showItemInFolder', target),

  minimize: () => ipcRenderer.invoke('window:minimize'),
  maximize: () => ipcRenderer.invoke('window:maximize'),
  close: () => ipcRenderer.invoke('window:close'),
  appInfo: () => ipcRenderer.invoke('app:info'),

  getPathForFile: (file) => {
    try {
      if (webUtils && webUtils.getPathForFile) return webUtils.getPathForFile(file);
    } catch (_) {}
    return file && file.path ? file.path : '';
  },

  on: (channel, callback) => {
    const listener = (_event, ...args) => callback(...args);
    ipcRenderer.on(channel, listener);
    return () => ipcRenderer.removeListener(channel, listener);
  }
};

window.addEventListener('DOMContentLoaded', () => {
  document.body.classList.remove('native-frame');
  document.body.classList.add('frameless');
});

contextBridge.exposeInMainWorld('desktop', api);
