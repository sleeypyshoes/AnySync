'use strict';
const { contextBridge, ipcRenderer, webUtils } = require('electron');

const call = (channel) => (...args) => ipcRenderer.invoke(channel, ...args);

contextBridge.exposeInMainWorld('anysync', {
  pickFolder: call('pick-folder'),
  pickXml: call('pick-xml'),
  pickOutDir: call('pick-outdir'),
  scan: call('scan'),
  probePaths: call('probe-paths'),
  readAnchors: call('read-anchors'),
  sync: call('sync'),
  exportAll: call('export'),
  showInFolder: call('show-in-folder'),
  version: call('version'),
  pathFor: (file) => webUtils.getPathForFile(file),
  onProgress: (fn) => ipcRenderer.on('progress', (_e, p) => fn(p)),
});
