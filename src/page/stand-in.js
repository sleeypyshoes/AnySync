'use strict';
// The few parts of Electron that main.js uses, for running on plain Node (a Raspberry Pi, a phone). No window, ever.
const { EventEmitter } = require('events');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const root = path.join(__dirname, '..', '..');
const { version } = require('../../package.json');

/** The settings folder Electron would use, so the same shoots are there either way. */
function settingsFolder() {
  const home = os.homedir();
  if (process.platform === 'win32') return path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'AnySync');
  if (process.platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'AnySync');
  return path.join(process.env.XDG_CONFIG_HOME || path.join(home, '.config'), 'AnySync');
}

const app = new EventEmitter();
let userData = process.env.ANYSYNC_SETTINGS || settingsFolder(), leaving = false;
Object.assign(app, {
  isPackaged: false,
  getPath: (name) => (name === 'userData' ? userData : name === 'temp' ? os.tmpdir() : os.homedir()),
  setPath: (name, dir) => { if (name === 'userData') userData = dir; },
  getVersion: () => version,
  getAppPath: () => root,
  whenReady: () => Promise.resolve(),
  isReady: () => true,
  requestSingleInstanceLock: () => true,       // the port settles it (page/server.js)
  exit: (code) => process.exit(code || 0),
  quit() {
    if (leaving) return;
    leaving = true;
    app.emit('before-quit', {});
    app.emit('will-quit', {});
    process.exit(0);
  },
});
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => app.quit());

// In an app on a phone nothing can be started. There the page opens an address instead (renderer/bridge.js), and on an iPhone or
// iPad a folder has one: the Files app shows it. Android has none for a folder that is the app's own, so the page doesn't offer it.
const phone = ['ios', 'android'].includes(process.platform) ? process.platform : '';
const real = (p) => { try { return fs.realpathSync(p); } catch (_) { return p; } };
const addressOf = (target) => (/^https?:/.test(target) ? target : phone === 'ios' ? `shareddocuments://${real(target).split('/').map(encodeURIComponent).join('/')}` : '');

function openWithSystem(target) {
  if (phone) { const address = addressOf(target); if (address) app.emit('open-address', address); return; }
  const [name, args] = process.platform === 'win32' ? ['explorer', [target]] : process.platform === 'darwin' ? ['open', [target]] : ['xdg-open', [target]];
  try { spawn(name, args, { stdio: 'ignore', detached: true }).on('error', () => {}).unref(); } catch (_) { /* nothing here to open it with */ }
}
const shell = {
  openPath: async (p) => { openWithSystem(p); return ''; },
  openExternal: async (url) => openWithSystem(url),
  showItemInFolder: (p) => openWithSystem(path.dirname(p)),
};

module.exports = { phone, app, shell, dialog: {}, ipcMain: { handle() {} }, BrowserWindow: null, screen: null };
