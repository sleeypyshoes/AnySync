'use strict';
// Automatic updates from the project's GitHub Releases.
//
// Windows (installed copy): new versions download in the background and install
// when AnySync closes, or straight away with "Restart now".
// Mac: Apple only lets signed apps replace themselves, so until AnySync is signed a
// Mac copy just says a new version is out and opens the download page.
// The portable zip and copies run from source never update themselves.
const { app, shell, page } = require('./host');

const RELEASES_PAGE = 'https://github.com/sleeypyshoes/AnySync/releases/latest';
const CHECK_EVERY_MS = 4 * 60 * 60 * 1000;

let updater = null;
let state = page ? { status: 'off', current: app.getVersion(), reason: 'Studio updates it' } : { status: 'idle', current: null };
let send = () => {};
let busy = () => false;

function set(patch) {
  state = { ...state, ...patch };
  send(state);
}

/** Can this copy replace itself? */
function canSelfUpdate() {
  if (!app.isPackaged) return false;
  if (process.platform === 'win32') return !process.env.PORTABLE_EXECUTABLE_DIR && !isPortableZip();
  return false;
}

function isPortableZip() {
  // the NSIS installer leaves an uninstaller next to the app; the zip copy has none
  const fs = require('fs');
  const path = require('path');
  try { return !fs.readdirSync(path.dirname(process.execPath)).some((f) => /^Uninstall .*\.exe$/i.test(f)); } catch (_) { return true; }
}

function notesText(info) {
  const n = info && info.releaseNotes;
  if (!n) return '';
  const text = Array.isArray(n) ? n.map((x) => x.note || '').join('\n') : String(n);
  return text.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\s+\n/g, '\n').trim().slice(0, 1200);
}

function init({ onState, isBusy }) {
  send = onState || send;
  busy = isBusy || busy;
  state.current = require('../../package.json').version;
  state.selfUpdate = canSelfUpdate();
  if (!app.isPackaged) { set({ status: 'off', reason: 'running from source' }); return; }
  if (require('./studio').holds()) { set({ status: 'off', reason: 'Studio updates it' }); return; }
  try {
    ({ autoUpdater: updater } = require('electron-updater'));
  } catch (e) { set({ status: 'off', reason: 'updater missing' }); return; }
  updater.autoDownload = state.selfUpdate;
  updater.autoInstallOnAppQuit = state.selfUpdate;
  updater.allowPrerelease = false;
  updater.logger = null;
  updater.on('checking-for-update', () => set({ status: 'checking' }));
  updater.on('update-not-available', () => set({ status: 'latest', checkedAt: Date.now() }));
  updater.on('update-available', (info) => set({ status: state.selfUpdate ? 'downloading' : 'available', version: info.version, notes: notesText(info), percent: 0, checkedAt: Date.now() }));
  updater.on('download-progress', (p) => set({ status: 'downloading', percent: Math.round(p.percent || 0), bytesPerSecond: p.bytesPerSecond }));
  updater.on('update-downloaded', (info) => set({ status: 'ready', version: info.version, notes: notesText(info) || state.notes }));
  updater.on('error', (e) => {
    const msg = String(e && e.message ? e.message : e);
    // a repository that is still private, or no releases yet, looks like "not found"
    const quiet = /404|not found|HttpError: 4\d\d|no published versions|net::ERR_/i.test(msg);
    set({ status: 'error', error: quiet ? 'Could not reach the update server.' : msg.split('\n')[0].slice(0, 200), checkedAt: Date.now() });
  });
  const check = () => { try { updater.checkForUpdates().catch(() => {}); } catch (_) { /* reported through the error event */ } };
  setTimeout(check, 8000);
  const t = setInterval(check, CHECK_EVERY_MS);
  if (t.unref) t.unref();
}

function checkNow() {
  if (!updater) return state;
  try { updater.checkForUpdates().catch(() => {}); } catch (_) { /* reported through the error event */ }
  return state;
}

/** Installs a downloaded update now. Refuses while proxies, a render or a delivery are running. */
function installNow(force) {
  if (!updater || state.status !== 'ready') return { ok: false, reason: 'No update is ready yet.' };
  if (!force && busy()) return { ok: false, busy: true, reason: 'Proxies, a review video or a delivery are still running.' };
  setImmediate(() => updater.quitAndInstall(true, true));
  return { ok: true };
}

function openDownloadPage() { shell.openExternal(RELEASES_PAGE); }

module.exports = { init, canSelfUpdate, checkNow, installNow, openDownloadPage, getState: () => state, RELEASES_PAGE };
