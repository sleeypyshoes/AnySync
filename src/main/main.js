'use strict';
const host = require('./host');
const { app, BrowserWindow, ipcMain: realIpc, shell } = host;
// --sync <folder>, --project <file> and the like: work with no window, then leave (src/cli.js)
if (app.isPackaged && require('../cli').asked(process.argv)) {
  const dataDir = app.getPath('userData');
  if (app.dock) app.dock.hide();
  require('../cli').main(process.argv.slice(1), { dataDir, cacheDir: require('path').join(dataDir, 'fingerprints') }).then((code) => app.exit(code));
  return;
}
const fs = require('fs');
const path = require('path');
const { Worker } = require('worker_threads');
const engine = require('../engine');
const { multicamOn } = require('../engine/features');
const updates = require('./updates');
const studio = require('./studio');
const carried = require('./carried');
const { startOptions, lastPlace, look } = require('./window');
const pages = require('../page/server');
const practice = require('./practice');   // before anything is read from the settings folder
const ipcMain = practice.guarded(host.page ? pages.over(realIpc) : realIpc);
const dialog = host.page ? { showOpenDialog: (_win, options) => pages.choose(options) } : host.dialog;
if (practice.asked && !practice.on) { app.exit(1); return; }

// one copy at a time: starting AnySync again brings this window forward
const start = startOptions(process.argv);
// the options are sent along ready-made: the argv that second-instance gets can be in another order
if (!app.requestSingleInstanceLock({ ...start, page: host.page })) { app.exit(0); return; }
let openNext = start.folder;   // the folder to open once the page is ready

let win = null;
let lastSynced = null;
let proxyJob = null;
const proxyMap = {};   // original path -> proxy path, for everything found or made
const proxyKind = {};  // original path -> 'made' | 'reused' | 'found' | 'linked'
let edits = { removed: [] };   // clips taken out on the Timeline tab
let project = { id: null, createdAt: null, ui: null, stale: false, folder: null };
const projectsDir = () => path.join(app.getPath('userData'), 'projects');

function createWindow() {
  const place = lastPlace();
  win = new BrowserWindow({
    width: 1320,
    height: 880,
    ...place.bounds,
    ...(start.fullScreen ? { fullscreen: true } : {}),   // false would mean never, on a Mac
    minWidth: 980,
    minHeight: 640,
    backgroundColor: '#0C0B14',   // the Midnight theme's background, until the page has loaded
    title: practice.on ? 'AnySync practice' : 'AnySync',
    autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: false,
      additionalArguments: practice.on ? [`--anysync-practice=${practice.look || ''}`] : [] },
  });
  if (place.maximized && !start.fullScreen) win.maximize();
  look(win, (on) => send('full-screen', on));
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  win.on('closed', () => { win = null; });
}

app.on('second-instance', (_e, _argv, _cwd, sent) => {
  const o = sent || {};
  if (host.page) {      // GORILLAGEAR Studio shows this one: its window comes forward, or one of our own if it has gone
    if (o.folder) { openNext = o.folder; send('open-folder', o.folder); }
    if (!o.page) studio.home(true).then((shown) => { if (!shown && !win) createWindow(); });
    return;
  }
  if (o.page) { servePage(); return; }       // Studio wants the page of an AnySync that is open already
  if (!win) { openNext = o.folder || null; if (app.isReady()) createWindow(); return; }
  if (win.isMinimized()) win.restore();
  win.show(); win.focus();
  if (o.fullScreen != null) win.setFullScreen(o.fullScreen);
  if (o.folder) send('open-folder', o.folder);
});
// an installed copy tells the other studio apps it is here; one run from source keeps quiet
const inStudio = !practice.on && !process.argv.includes('--quiet') && (!!process.env.GORILLAGEAR_STUDIO_DIR || (process.platform === 'win32' ? updates.canSelfUpdate() : app.isPackaged || !host.inElectron));
app.on('will-quit', () => { if (inStudio) studio.stopped(); practice.close(); });
ipcMain.handle('open-practice', (_e, name) => practice.open(name));
ipcMain.handle('start-folder', () => { const f = openNext; openNext = null; return f; });
ipcMain.handle('full-screen', (_e, on) => { if (win) win.setFullScreen(on == null ? !win.isFullScreen() : !!on); });
ipcMain.handle('is-full-screen', () => !!(win && win.isFullScreen()));
ipcMain.handle('studio-home', (_e, show) => (inStudio ? studio.home(!!show) : false));
ipcMain.handle('studio-projects', () => (inStudio ? studio.projects() : null));
/** A whole project of Studio's, with the proxies that were made for its clips in any shoot. */
async function studioProject(id) {
  const flat = inStudio ? await studio.project(id) : null;
  if (!flat || !Array.isArray(flat.tracks)) throw new Error('Studio couldn\'t show that project. Is it still open?');
  const paths = new Set(flat.tracks.flatMap((t) => t.clips.map((c) => c.path))), proxies = {};
  for (const { id: shoot } of engine.projects.listProjects(projectsDir())) {
    let known = {};
    try { known = engine.projects.loadProject(projectsDir(), shoot).proxies || {}; } catch (_) { /* damaged: the others may have them */ }
    for (const [orig, v] of Object.entries(known)) if (paths.has(orig) && v && v.proxy && fs.existsSync(v.proxy)) proxies[orig] = v;
  }
  return { flat, proxies };
}
ipcMain.handle('studio-project', (_e, id) => studioProject(id));
/**
 * That project, as Studio has it now, for these editors: { premiere, resolve, finalcut }. Premiere gets a finished project with a
 * multicam for each part, and the joined timeline as well. options: { autoCut }
 */
ipcMain.handle('studio-project-export', async (_e, id, editors, { autoCut } = {}) => {
  const { flat, proxies } = await studioProject(id);
  const whole = ((await studio.projects()) || []).find((p) => p.id === id);
  if (!whole) throw new Error('Studio couldn\'t show that project. Is it still open?');
  return new Promise((resolve, reject) => {
    syncing++;
    const worker = new Worker(path.join(__dirname, 'worker.js'), {
      workerData: { whole, flat, options: { editors, proxies: Object.fromEntries(Object.entries(proxies).map(([orig, v]) => [orig, v.proxy])), autoCut: autoCut !== false,
        cacheDir: path.join(app.getPath('userData'), 'fingerprints'), appVersion: app.getVersion() } },
    });
    worker.on('message', (m) => { if (m.type === 'progress') send('progress', m.progress); else if (m.type === 'done') resolve(m.made); else reject(new Error(m.message)); });
    worker.on('error', reject);
  }).finally(() => { syncing--; });
});
ipcMain.handle('shared-theme', () => (inStudio ? studio.sharedTheme() : null));
ipcMain.handle('carry-settings', (_e, known) => (inStudio ? carried.together(known) : null));

const working = () => !!(syncing || proxyJob || deliverJob || reviewJob || subtitleJob);
const launch = () => (host.inElectron ? [process.env.APPIMAGE || process.execPath] : null);   // on plain Node the installer said already
/** The same page, for Studio's window to show (src/page). */
let serving = null;
function servePage() {
  if (!serving) {
    serving = (async () => {
      const kept = host.inElectron && !practice.on ? await require('../page/kept').read() : {};
      const port = await pages.start({
        version: app.getVersion(), port: practice.on ? 0 : undefined, busy: () => (working() ? ['working'] : []), quit: () => app.quit(),
        projectsDir: projectsDir(), practice: practice.folder, page: () => ({ kept, phone: host.phone, practice: practice.on, practiceLook: practice.look || '', multicamOn: multicamOn() }),
      });
      if (inStudio) studio.started(launch(), port);
      practice.ready(port);
      return port;
    })();
    serving.catch((e) => { logProblem('serving the page', e); if (host.page) app.exit(1); });
  }
  return serving;
}

app.whenReady().then(() => {
  if (host.page) {
    if (app.dock) app.dock.hide();
    servePage();
    return;
  }
  createWindow();
  if (inStudio) studio.started(launch());
  if (!practice.on) updates.init({ onState: (st) => send('update-state', st), isBusy: () => !!(proxyJob || deliverJob || reviewJob || subtitleJob) });
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});
app.on('before-quit', () => { if (proxyJob) proxyJob.cancel(); if (deliverJob) deliverJob.cancel(); if (reviewJob) reviewJob.cancel(); });
// The practice ends with its window, on a Mac too, and at once: it has nothing to save, and its folder can't go until it has ended
app.on('window-all-closed', () => { if (host.page) return; if (practice.on) app.exit(0); else if (process.platform !== 'darwin') app.quit(); });

const send = (channel, payload) => { pages.send(channel, payload); try { if (win && !win.isDestroyed()) win.webContents.send(channel, payload); } catch (_) { /* window is closing */ } };

// A problem in a background job must never take the whole app down: note it in the
// log, tell the user in the window and carry on.
function logProblem(kind, err) {
  const text = err && err.stack ? err.stack : String(err);
  try { fs.appendFileSync(path.join(app.getPath('userData'), 'anysync.log'), `[${new Date().toISOString()}] ${kind}: ${text}\n`); } catch (_) { /* no log, no problem */ }
  send('app-problem', { message: String(err && err.message ? err.message : err).slice(0, 300) });
}
process.on('uncaughtException', (err) => logProblem('uncaught exception', err));
process.on('unhandledRejection', (err) => logProblem('unhandled rejection', err));
app.on('open-address', (address) => pages.send('open-address', address));   // only on a phone (page/stand-in.js)
ipcMain.handle('open-log', () => shell.showItemInFolder(path.join(app.getPath('userData'), 'anysync.log')));

ipcMain.handle('leave-practice', () => { if (practice.on) setTimeout(() => app.exit(0), 100); });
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

// A shared shoot folder keeps its own copy of the sync, so another machine can carry on from it
let lastScan = null;   // { root, files } of the folder scanned last
ipcMain.handle('scan', async (_e, root) => {
  const scan = await engine.scanFolder(root, (done, total, name) => send('progress', { stage: 'Reading files', detail: name, fraction: total ? done / total : 0 }));
  lastScan = { root, files: scan.files };
  return { ...scan, savedSync: !!engine.readSync(root, scan.files) };
});
/** Opens the sync kept in the shoot folder that was just scanned. */
ipcMain.handle('open-saved-sync', (_e, root) => {
  const saved = lastScan && lastScan.root === root ? engine.readSync(root, lastScan.files) : null;
  if (!saved) return null;
  lastSynced = saved.synced;
  edits = { removed: saved.removed };
  const { result } = lastSynced;
  const devices = result.devices.map((d) => ({ id: d.id, name: d.name, type: d.type, clips: result.clips.filter((c) => c.deviceId === d.id) }));
  return { devices, name: lastSynced.timelines.projectName, machine: saved.machine, at: saved.at, synced: summary() };
});
/**
 * The shoot saved in the app for a folder, unless the folder itself holds a newer sync
 * (made overnight on another machine, say). Returns its id, or null to scan the folder.
 */
ipcMain.handle('find-shoot', (_e, root) => {
  const key = (p) => { const r = path.resolve(p); return process.platform === 'linux' ? r : r.toLowerCase(); };
  const p = engine.projects.listProjects(projectsDir()).find((x) => x.root && key(x.root) === key(root));
  const at = p && engine.syncedAt(root);
  return p && !(at && String(p.updatedAt) < at) ? p.id : null;
});
function saveToShoot() {
  const root = project.ui && project.ui.root;
  if (!root || !lastSynced) return;
  try { engine.writeSync(root, lastSynced, { removed: edits.removed, files: lastScan && lastScan.root === root ? lastScan.files : null, appVersion: app.getVersion() }); }
  catch (e) { logProblem('saving the sync in the shoot folder', e); }
}
/** Says which shoot this window has open, so a sync with no window leaves it alone. */
let toldOpen = null;
function tellOpen(root) {
  if (root === toldOpen) return;
  toldOpen = root;
  try { fs.writeFileSync(path.join(app.getPath('userData'), 'open-shoot.json'), JSON.stringify({ pid: process.pid, root })); } catch (_) { /* only a courtesy */ }
}

ipcMain.handle('probe-paths', async (_e, paths) => {
  const { clips, skipped } = await engine.probePaths(paths, (done, total, name) => send('progress', { stage: 'Reading files', detail: name, fraction: total ? done / total : 0 }));
  return { devices: engine.groupIntoDevices(clips, null), skipped };
});

ipcMain.handle('read-anchors', (_e, file) => engine.readAnchors(file));

/** The sync with the user's clean-up applied, as deliveries and review videos use it. */
function current() {
  return lastSynced ? engine.applyEdits(lastSynced, { removed: edits.removed }) : null;
}
/** What the window needs to draw a sync. */
function summary() {
  if (!lastSynced) return null;
  const tl = current().timelines;
  return {
    name: lastSynced.timelines.projectName,
    report: lastSynced.report,
    sequences: tl.sequences.map((s) => ({ key: s.key, name: s.name, clips: s.items.length, seconds: s.items.reduce((x, it) => Math.max(x, it.startF + it.durF), 0) / tl.rate.fps })),
    rate: tl.rate,
    removed: edits.removed.slice(),
    recorders: engine.recorders(lastSynced),
  };
}

// ---------- projects, kept inside the app and saved as you work
let saveTimer = null;
function saveSoon() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNow, 600);
}
function saveNow() {
  clearTimeout(saveTimer); saveTimer = null;
  if (!project.ui) return null;
  const clipPaths = new Set((project.ui.devices || []).flatMap((d) => (d.clips || []).map((c) => c.path)));
  if (!clipPaths.size) return null;   // nothing worth keeping yet
  const proxies = {};
  for (const p of clipPaths) if (proxyMap[p]) proxies[p] = { proxy: proxyMap[p], status: proxyKind[p] || 'found' };
  try {
    const saved = engine.projects.saveProject(projectsDir(), {
      id: project.id, createdAt: project.createdAt, ui: project.ui, stale: project.stale, folder: project.folder || null,
      synced: lastSynced ? { result: lastSynced.result, report: lastSynced.report, projectName: lastSynced.timelines.projectName } : null,
      edits, proxies, appVersion: app.getVersion(),
    });
    project.id = saved.id; project.createdAt = saved.createdAt;
    return saved.id;
  } catch (e) { logProblem('saving the project', e); return null; }
}
app.on('before-quit', () => { if (saveTimer) saveNow(); });

ipcMain.handle('projects-list', () => engine.projects.listProjects(projectsDir()));
ipcMain.handle('project-save', (_e, ui, stale) => { project.ui = ui; tellOpen(ui.root || null); project.stale = !!stale; saveSoon(); return project.id; });
/** Gives the sync that is open the shoot's new name. Nothing else about it changes, so it needn't be done again. */
ipcMain.handle('sync-rename', (_e, name) => {
  if (!lastSynced) return null;
  lastSynced = { ...lastSynced, timelines: engine.buildTimelines(lastSynced.result, name || 'Untitled shoot') };
  saveToShoot(); saveSoon();
  return summary();
});
ipcMain.handle('project-new', (_e, folderId) => {
  if (saveTimer) saveNow();
  lastSynced = null; edits = { removed: [] };
  project = { id: null, createdAt: null, ui: null, stale: false, folder: folderId || null };
  tellOpen(null);
  return true;
});
ipcMain.handle('project-open', (_e, id) => {
  if (saveTimer) saveNow();
  const p = engine.projects.loadProject(projectsDir(), id);
  project = { id: p.id, createdAt: p.createdAt, ui: p.ui, stale: !!p.stale, folder: p.folder || null };
  tellOpen((p.ui && p.ui.root) || null);
  edits = { removed: (p.edits && p.edits.removed) || [] };
  lastSynced = null;
  if (p.synced && p.synced.result) {
    const name = p.synced.projectName || (p.ui && p.ui.name) || 'Untitled shoot';
    lastSynced = { result: p.synced.result, report: p.synced.report, timelines: engine.buildTimelines(p.synced.result, name) };
  }
  // proxies whose files are still there
  const proxies = {};
  for (const [orig, v] of Object.entries(p.proxies || {})) {
    if (v && v.proxy && fs.existsSync(v.proxy)) { proxyMap[orig] = v.proxy; proxyKind[orig] = v.status; proxies[orig] = v; }
  }
  return { id: p.id, ui: p.ui, stale: !!p.stale, synced: summary(), proxies };
});
ipcMain.handle('project-delete', (_e, id) => {
  if (id === project.id) { clearTimeout(saveTimer); saveTimer = null; project.id = null; project.createdAt = null; }
  return engine.projects.deleteProject(projectsDir(), id);
});
ipcMain.handle('project-current', () => project.id);
ipcMain.handle('folders-list', () => engine.projects.listFolders(projectsDir()));
ipcMain.handle('folder-create', (_e, name) => engine.projects.createFolder(projectsDir(), name));
ipcMain.handle('folders-reorder', (_e, ids) => engine.projects.reorderFolders(projectsDir(), ids));
ipcMain.handle('folder-rename', (_e, id, name) => engine.projects.renameFolder(projectsDir(), id, name));
ipcMain.handle('folder-delete', (_e, id) => {
  if (project.folder === id) project.folder = null;
  return engine.projects.deleteFolder(projectsDir(), id);
});
ipcMain.handle('project-move', (_e, id, folderId) => {
  if (id === project.id) { if (saveTimer) saveNow(); project.folder = folderId || null; }
  return engine.projects.moveProject(projectsDir(), id, folderId).folder;
});

// ---------- clean-up on the Timeline tab
ipcMain.handle('edits-set', (_e, removed) => {
  edits = { removed: Array.isArray(removed) ? removed.map(String) : [] };
  saveSoon();
  saveToShoot();
  return summary();
});

let syncing = 0;
ipcMain.handle('sync', (_e, input) => new Promise((resolve, reject) => {
  syncing++;
  const mine = project;
  const worker = new Worker(path.join(__dirname, 'worker.js'), {
    workerData: { project: input, options: { cacheDir: path.join(app.getPath('userData'), 'fingerprints') } },
  });
  worker.on('message', (m) => {
    if (m.type === 'progress') send('progress', m.progress);
    else if (m.type === 'done' && project !== mine) reject(new Error('Another shoot was opened meanwhile, so this sync wasn\'t kept.'));
    else if (m.type === 'done') {
      lastSynced = m.made;
      // clips taken out earlier stay out if they are still part of the shoot
      const still = new Set(m.made.result.clips.map((c) => c.path));
      edits = { removed: edits.removed.filter((p) => still.has(p)) };
      project.stale = false;
      saveSoon();
      saveToShoot();
      resolve(summary());
    } else if (m.type === 'error') reject(new Error(m.message));
  });
  worker.on('error', reject);
}).finally(() => { syncing--; }));

ipcMain.handle('export', async (_e, outDir, formats) => {
  if (!lastSynced) throw new Error('Sync first, then export.');
  const mc = formats.multicam;
  if (multicamOn() && mc && mc.autoCut && (mc.premiere || mc.resolve || mc.finalcut)) {
    // auto cut listens for the pauses first
    mc.levels = await engine.multicamLevels(current(), {
      cacheDir: path.join(app.getPath('userData'), 'fingerprints'),
      onProgress: (done, total, file) => send('progress', { stage: 'Finding the pauses for auto cut', detail: path.basename(file), fraction: done / total }),
    });
  }
  lastExport = engine.exportAll(lastSynced, outDir, formats, proxyMap, edits);
  return lastExport;
});

// ---------- subtitles for the timelines just exported
let lastExport = null, subtitleJob = null;
ipcMain.handle('subtitles-start', (_e, first, listener, names) => {
  if (!lastSynced || !lastExport) throw new Error('Export first.');
  if (subtitleJob) subtitleJob.cancel();
  const job = engine.subtitles(current(), lastExport, { first, engine: listener, names: names !== false }, (ev) => { if (subtitleJob === job) send('subtitles-event', ev); });
  subtitleJob = job;
  job.promise.catch((e) => { if (subtitleJob === job) send('subtitles-event', { type: 'error', message: e.message }); }).finally(() => { if (subtitleJob === job) subtitleJob = null; });
  return true;
});
ipcMain.handle('speech-engines', () => engine.speechEngines());
ipcMain.handle('subtitles-cancel', () => { if (subtitleJob) subtitleJob.cancel(); return true; });
ipcMain.handle('subtitles-pause', (_e, paused) => (subtitleJob ? (paused ? subtitleJob.pause() : subtitleJob.resume()) : false));

ipcMain.handle('proxy-options', () => engine.proxyOptions);
ipcMain.handle('default-export-dir', (_e, root, paths) => engine.defaultExportDir(root, paths));
ipcMain.handle('main-folder', (_e, root, paths) => engine.mainFolder(root, paths));

// ---------- delivery to a client (via a Google Drive / Dropbox / OneDrive folder, or anywhere)
let deliverJob = null;
ipcMain.handle('cloud-folders', () => engine.findCloudFolders());
ipcMain.handle('deliver-plan', (_e, options) => {
  if (!lastSynced) throw new Error('Sync first, then deliver.');
  const plan = engine.planDelivery(current(), { ...options, proxies: proxyMap });
  const count = (role) => plan.files.filter((f) => f.role === role).length;
  return { root: plan.root, files: plan.files.length, totalBytes: plan.totalBytes, alreadyBytes: plan.alreadyBytes, freeBytes: plan.freeBytes,
    warnings: plan.warnings, proxies: count('proxy'), originals: count('original'), audio: count('audio'),
    missingProxies: plan.missingProxies, needBytes: plan.needBytes, noSpace: plan.noSpace, media: plan.media };
});
ipcMain.handle('deliver-start', (_e, options) => {
  if (!lastSynced) throw new Error('Sync first, then deliver.');
  if (deliverJob) throw new Error('A delivery is already running.');
  const job = engine.deliver(current(), { ...options, proxies: proxyMap }, (ev) => send('deliver-event', ev));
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
  job = engine.renderReview(current().timelines, { ...opts, out, proxies: proxyMap }, (ev) => { if (!job || reviewJob === job) send('review-event', ev); });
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
    if (ev.type === 'clip' && ev.result.proxy) { proxyMap[ev.result.path] = ev.result.proxy; proxyKind[ev.result.path] = ev.result.status; saveSoon(); }
    if (proxyJob === job) send('proxy-event', ev);
  });
  proxyJob = job;
  job.promise.catch((e) => { if (proxyJob === job) send('proxy-event', { type: 'error', message: e.message }); }).finally(() => { if (proxyJob === job) proxyJob = null; });
  return true;
});

ipcMain.handle('proxies-cancel', () => { if (proxyJob) proxyJob.cancel(); return true; });
ipcMain.handle('proxies-pause', (_e, paused) => (proxyJob ? (paused ? proxyJob.pause() : proxyJob.resume()) : false));

ipcMain.handle('show-in-folder', (_e, file) => shell.showItemInFolder(file));

// ---------- managing proxies that already exist
const proxyEntry = (p) => ({ path: p, proxy: proxyMap[p], status: proxyKind[p] || 'found' });
ipcMain.handle('proxies-list', (_e, paths) => engine.proxyTools.info(paths.filter((p) => proxyMap[p]).map(proxyEntry)));
ipcMain.handle('proxies-delete', async (_e, paths) => {
  if (proxyJob) throw new Error('Stop the proxies that are being made first.');
  const entries = paths.filter((p) => proxyMap[p]).map(proxyEntry);
  const r = await engine.proxyTools.remove(entries);
  for (const e of entries) { delete proxyMap[e.path]; delete proxyKind[e.path]; }
  saveSoon();
  return r;
});
ipcMain.handle('proxies-link', async (_e, clip) => {
  const r = await dialog.showOpenDialog(win, { title: `Choose the proxy for ${clip.name}`, defaultPath: path.dirname(clip.path), properties: ['openFile'],
    filters: [{ name: 'Video', extensions: ['mp4', 'mov', 'm4v', 'mxf', 'lrv', 'lrf'] }] });
  if (r.canceled) return null;
  const linked = await engine.proxyTools.link(clip, r.filePaths[0]);
  proxyMap[clip.path] = linked.proxy; proxyKind[clip.path] = 'linked';
  saveSoon();
  return linked;
});
ipcMain.handle('proxies-relink', async (_e, clips) => {
  const r = await dialog.showOpenDialog(win, { title: 'Choose the folder your proxies are in', properties: ['openDirectory'] });
  if (r.canceled) return null;
  const found = await engine.proxyTools.relink(clips, r.filePaths[0]);
  for (const f of found) { proxyMap[f.path] = f.proxy; proxyKind[f.path] = 'linked'; }
  saveSoon();
  return { folder: r.filePaths[0], found };
});
