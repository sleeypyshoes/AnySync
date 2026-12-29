'use strict';
// Show me how: AnySync started a second time, on a made-up shoot. It has a settings folder of its own in the computer's
// temporary files, so the person's own shoots, settings and proxies are out of its reach, and all of it goes when it is closed.
const { app, page, inElectron } = require('./host');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const FLAG = '--practice=', LOOK = '--look=', START = 'anysync-practice-';
const value = (flag) => { const a = process.argv.find((x) => x.startsWith(flag)); return a ? a.slice(flag.length) : null; };

/** Only a folder that open() made: this one is used for settings, and deleted. */
function ownFolder(dir) {
  if (!dir || !path.basename(dir).startsWith(START)) return null;
  try { return fs.realpathSync(path.dirname(dir)) === fs.realpathSync(os.tmpdir()) && fs.statSync(dir).isDirectory() ? dir : null; } catch (_) { return null; }
}
const folder = ownFolder(value(FLAG));
const asked = value(FLAG) != null;
if (folder) app.setPath('userData', path.join(folder, 'app'));

let making = null;
const shoot = () => (making = making || require('../engine/practice-shoot').makePracticeShoot(folder).catch((e) => { making = null; throw e; }));

const within = (p) => { const r = path.relative(folder, path.resolve(String(p))); return !!r && !r.startsWith('..') && !path.isAbsolute(r); };
const theirs = () => { throw new Error('That is a real folder. Leave the practice first, then use it.'); };
const no = () => { throw new Error('Not in the practice. Leave it first.'); };
/** What is different in the practice: no choosing of real files or folders, and nothing sent anywhere. */
const INSTEAD = {
  'pick-folder': () => shoot(),
  'pick-xml': no, 'pick-outdir': no, 'pick-proxy-folder': no, 'proxies-link': no, 'proxies-relink': no,
  'deliver-plan': no, 'deliver-start': no, 'subtitles-start': no, 'cloud-folders': () => [],
  'update-state': () => ({ status: 'off', current: app.getVersion() }), 'update-check': no, 'update-install': no, 'open-practice': no,
};
const CHECKED = { scan: (root) => [root], 'probe-paths': (paths) => paths, export: (dir) => [dir], 'review-start': (o) => [o.dir], 'read-anchors': (file) => [file],
  'proxies-start': (clips, s) => [...clips.map((c) => c.path), ...(s && s.location === 'folder' && s.folder ? [s.folder] : [])] };

/** ipcMain as the rest of the app uses it, with those differences while practising. */
function guarded(ipcMain) {
  if (!folder) return ipcMain;
  return { handle: (channel, fn) => ipcMain.handle(channel, INSTEAD[channel] || (CHECKED[channel]
    ? (e, ...args) => (CHECKED[channel](...args).every(within) ? fn(e, ...args) : theirs()) : fn)) };
}

// ---------- from the ordinary AnySync
let running = null;   // { dir, proc }
const tidy = (dir) => fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }, () => {});
/** Ones left behind because the computer was switched off, or Windows still held a file. */
function tidyOld() {
  for (const name of fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith(START))) {
    const dir = path.join(os.tmpdir(), name);
    try { if (Date.now() - fs.statSync(dir).mtimeMs > 24 * 3600e3) tidy(dir); } catch (_) { /* gone already */ }
  }
}
function open(look) {
  if (!running) tidyOld();
  const dir = running ? running.dir : fs.mkdtempSync(path.join(os.tmpdir(), START));
  const args = [...(!inElectron ? [path.join(app.getAppPath(), 'src', 'main', 'main.js')] : app.isPackaged ? [] : [app.getAppPath()]), ...(page ? ['--no-window'] : []), ...process.argv.filter((a) => a === '--no-sandbox'), FLAG + dir, ...(/^\w+$/.test(look || '') ? [LOOK + look] : [])];
  if (page && running) return address(dir);      // it is open already
  const proc = spawn(process.execPath, args, { stdio: 'ignore' });
  if (running) { proc.on('error', () => {}); return; }   // it is open already: this brings it forward and leaves
  running = { dir, proc };
  const over = () => { if (running && running.proc === proc) running = null; tidy(dir); };
  proc.on('error', over);
  proc.on('exit', over);
  return page ? address(dir) : undefined;
}

// In Studio's window the practice is a page too, on a port of its own, which it leaves a note of
const note = (dir) => path.join(dir, 'page.json');
function ready(port) { if (folder) fs.writeFileSync(note(folder), JSON.stringify({ port })); }
async function address(dir) {
  for (let i = 0; i < 150; i++) {
    try { return { port: JSON.parse(fs.readFileSync(note(dir), 'utf8')).port }; } catch (_) { await new Promise((r) => setTimeout(r, 100)); }
  }
  throw new Error('The practice did not start. Try again.');
}
function close() {
  if (!running) return;
  const { dir, proc } = running;
  proc.kill();
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch (_) { /* the system clears its temporary files */ }
}

module.exports = { on: !!folder, folder, asked, look: folder ? value(LOOK) : null, guarded, open, close, ready };
