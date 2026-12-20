'use strict';
const { app, BrowserWindow, dialog, ipcMain, shell } = require('electron');
const fs = require('fs');
const path = require('path');
const { Worker } = require('worker_threads');
const engine = require('../engine');
const updates = require('./updates');

let win = null;
let lastSynced = null;
let proxyJob = null;
const proxyMap = {}; // original path -> proxy path, for everything made this session

function createWindow() {
  win = new BrowserWindow({
    width: 1320,
    height: 880,
    minWidth: 980,
    minHeight: 640,
    backgroundColor: '#14161a',
    title: 'AnySync',
    autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: false },
  });
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  win.on('closed', () => { win = null; });
}

app.whenReady().then(() => {
  createWindow();
  updates.init({ onState: (st) => send('update-state', st), isBusy: () => !!(proxyJob || deliverJob || reviewJob) });
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});
app.on('before-quit', () => { if (proxyJob) proxyJob.cancel(); if (deliverJob) deliverJob.cancel(); if (reviewJob) reviewJob.cancel(); });
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });

const send = (channel, payload) => { try { if (win && !win.isDestroyed()) win.webContents.send(channel, payload); } catch (_) { /* window is closing */ } };

// A problem in a background job must never take the whole app down: note it in the
// log, tell the user in the window and carry on.
function logProblem(kind, err) {
  const text = err && err.stack ? err.stack : String(err);
  try { fs.appendFileSync(path.join(app.getPath('userData'), 'anysync.log'), `[${new Date().toISOString()}] ${kind}: ${text}\n`); } catch (_) { /* no log, no problem */ }
  send('app-problem', { message: String(err && err.message ? err.message : err).slice(0, 300) });
}
process.on('uncaughtException', (err) => logProblem('uncaught exception', err));
process.on('unhandledRejection', (err) => logProblem('unhandled rejection', err));
ipcMain.handle('open-log', () => shell.showItemInFolder(path.join(app.getPath('userData'), 'anysync.log')));

ipcMain.handle('version', () => app.getVersion());
ipcMain.handle('update-state', () => updates.getState());
ipcMain.handle('update-check', () => updates.checkNow());
ipcMain.handle('update-install', (_e, force) => {
  const r = updates.installNow(force);
  if (r.ok) { if (proxyJob) proxyJob.cancel(); if (deliverJob) deliverJob.cancel(); if (reviewJob) reviewJob.cancel(); }
  return r;
});
ipcMain.handle('update-download-page', () => updates.openDownloadPage());

ipcMain.handle('pick-folder', async () => {
  const r = await dialog.showOpenDialog(win, { title: 'Choose the shoot folder', properties: ['openDirectory'] });
  return r.canceled ? null : r.filePaths[0];
});

ipcMain.handle('pick-xml', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: 'Choose a timeline you already synced',
    properties: ['openFile'],
    filters: [{ name: 'Editor timelines', extensions: ['xml', 'fcpxml'] }],
  });
  return r.canceled ? null : r.filePaths[0];
});

ipcMain.handle('pick-outdir', async (_e, suggested) => {
  const r = await dialog.showOpenDialog(win, { title: 'Where should the files go?', defaultPath: suggested || undefined, properties: ['openDirectory', 'createDirectory'] });
  return r.canceled ? null : r.filePaths[0];
});

ipcMain.handle('scan', (_e, root) => engine.scanFolder(root, (done, total, name) => send('progress', { stage: 'Reading files', detail: name, fraction: total ? done / total : 0 })));

ipcMain.handle('probe-paths', async (_e, paths) => {
  const { clips, skipped } = await engine.probePaths(paths, (done, total, name) => send('progress', { stage: 'Reading files', detail: name, fraction: total ? done / total : 0 }));
  return { devices: engine.groupIntoDevices(clips, null), skipped };
});

ipcMain.handle('read-anchors', (_e, file) => engine.readAnchors(file));

ipcMain.handle('sync', (_e, project) => new Promise((resolve, reject) => {
  const worker = new Worker(path.join(__dirname, 'worker.js'), {
    workerData: { project, options: { cacheDir: path.join(app.getPath('userData'), 'fingerprints') } },
  });
  worker.on('message', (m) => {
    if (m.type === 'progress') send('progress', m.progress);
    else if (m.type === 'done') {
      lastSynced = m.synced;
      const tl = m.synced.timelines;
      resolve({
        report: m.synced.report,
        sequences: tl.sequences.map((s) => ({ key: s.key, name: s.name, clips: s.items.length, seconds: s.items.reduce((x, it) => Math.max(x, it.startF + it.durF), 0) / tl.rate.fps })),
        rate: tl.rate,
      });
    } else if (m.type === 'error') reject(new Error(m.message));
  });
  worker.on('error', reject);
}));

ipcMain.handle('export', (_e, outDir, formats) => {
  if (!lastSynced) throw new Error('Sync first, then export.');
  return engine.exportAll(lastSynced, outDir, formats, proxyMap);
});

ipcMain.handle('proxy-options', () => engine.proxyOptions);
ipcMain.handle('default-export-dir', (_e, root, paths) => engine.defaultExportDir(root, paths));

// ---------- delivery to a client (via a Google Drive / Dropbox / OneDrive folder, or anywhere)
let deliverJob = null;
ipcMain.handle('cloud-folders', () => engine.findCloudFolders());
ipcMain.handle('deliver-plan', (_e, options) => {
  if (!lastSynced) throw new Error('Sync first, then deliver.');
  const plan = engine.planDelivery(lastSynced, { ...options, proxies: proxyMap });
  const count = (role) => plan.files.filter((f) => f.role === role).length;
  return { root: plan.root, files: plan.files.length, totalBytes: plan.totalBytes, alreadyBytes: plan.alreadyBytes, freeBytes: plan.freeBytes,
    warnings: plan.warnings, proxies: count('proxy'), originals: count('original'), audio: count('audio') };
});
ipcMain.handle('deliver-start', (_e, options) => {
  if (!lastSynced) throw new Error('Sync first, then deliver.');
  if (deliverJob) throw new Error('A delivery is already running.');
  const job = engine.deliver(lastSynced, { ...options, proxies: proxyMap }, (ev) => send('deliver-event', ev));
  deliverJob = job;
  job.promise.catch((e) => send('deliver-event', { type: 'error', message: e.message })).finally(() => { deliverJob = null; });
  return true;
});
ipcMain.handle('deliver-cancel', () => { if (deliverJob) deliverJob.cancel(); return true; });
ipcMain.handle('deliver-pause', (_e, paused) => (deliverJob ? (paused ? deliverJob.pause() : deliverJob.resume()) : false));
ipcMain.handle('open-path', (_e, p) => shell.openPath(p));

// ---------- review video (low-res render with burned-in timecode and clip names)
let reviewJob = null;
ipcMain.handle('review-start', (_e, opts) => {
  if (!lastSynced) throw new Error('Sync first.');
  if (reviewJob) reviewJob.cancel();
  const name = String(lastSynced.timelines.projectName).replace(/[\\/:*?"<>|]+/g, '_').trim() || 'AnySync';
  const label = opts.sequence === 'full' ? 'Full day' : 'Tight';
  const out = path.join(opts.dir, `${name} - ${label} review.mp4`);
  let job = null;
  job = engine.renderReview(lastSynced.timelines, { ...opts, out, proxies: proxyMap }, (ev) => { if (!job || reviewJob === job) send('review-event', ev); });
  reviewJob = job;
  job.promise.catch((e) => { if (reviewJob === job) send('review-event', { type: 'error', message: e.message }); }).finally(() => { if (reviewJob === job) reviewJob = null; });
  return out;
});
ipcMain.handle('review-cancel', () => { if (reviewJob) reviewJob.cancel(); return true; });
ipcMain.handle('review-pause', (_e, paused) => (reviewJob ? (paused ? reviewJob.pause() : reviewJob.resume()) : false));

ipcMain.handle('pick-proxy-folder', async (_e, title) => {
  const r = await dialog.showOpenDialog(win, { title: title || 'Where should proxies go?', properties: ['openDirectory', 'createDirectory'] });
  return r.canceled ? null : r.filePaths[0];
});

// Proxies run in the background while you arrange tracks and sync. Starting again
// replaces the current run; finished proxies are kept and reused.
ipcMain.handle('proxies-start', async (_e, clips, settings) => {
  if (proxyJob) {
    const old = proxyJob;
    old.cancel();
    await old.promise.catch(() => {});   // let it let go of its files before the next run starts
  }
  const job = engine.makeProxies(clips, settings, (ev) => {
    if (ev.type === 'clip' && ev.result.proxy) proxyMap[ev.result.path] = ev.result.proxy;
    if (proxyJob === job) send('proxy-event', ev);
  });
  proxyJob = job;
  job.promise.catch((e) => { if (proxyJob === job) send('proxy-event', { type: 'error', message: e.message }); }).finally(() => { if (proxyJob === job) proxyJob = null; });
  return true;
});

ipcMain.handle('proxies-cancel', () => { if (proxyJob) proxyJob.cancel(); return true; });
ipcMain.handle('proxies-pause', (_e, paused) => (proxyJob ? (paused ? proxyJob.pause() : proxyJob.resume()) : false));

ipcMain.handle('show-in-folder', (_e, file) => shell.showItemInFolder(file));
