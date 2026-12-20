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
  proxyOptions: call('proxy-options'),
  pickProxyFolder: call('pick-proxy-folder'),
  startProxies: call('proxies-start'),
  cancelProxies: call('proxies-cancel'),
  pauseProxies: call('proxies-pause'),
  pauseDelivery: call('deliver-pause'),
  pauseReview: call('review-pause'),
  openLog: call('open-log'),
  onProblem: (fn) => ipcRenderer.on('app-problem', (_e, ev) => fn(ev)),
  cloudFolders: call('cloud-folders'),
  planDelivery: call('deliver-plan'),
  startDelivery: call('deliver-start'),
  cancelDelivery: call('deliver-cancel'),
  openPath: call('open-path'),
  onDeliverEvent: (fn) => ipcRenderer.on('deliver-event', (_e, ev) => fn(ev)),
  startReview: call('review-start'),
  cancelReview: call('review-cancel'),
  onReviewEvent: (fn) => ipcRenderer.on('review-event', (_e, ev) => fn(ev)),
  onProxyEvent: (fn) => ipcRenderer.on('proxy-event', (_e, ev) => fn(ev)),
  pathFor: (file) => webUtils.getPathForFile(file),
  onProgress: (fn) => ipcRenderer.on('progress', (_e, p) => fn(p)),
});
