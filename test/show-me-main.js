'use strict';
// Show me how in the real app window: the offer, the second AnySync it opens, every step of the practice, and what it leaves behind.
//   xvfb-run -a npx electron --no-sandbox test/show-me-main.js [output folder]
// The practice is this same file started again by the app, so it is seen from inside too.
const { app, BrowserWindow, ipcMain } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');

const inPractice = process.argv.some((a) => a.startsWith('--practice='));
const own = process.env.SHOW_ME_TEST || path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'show-me-test-')));
process.env.SHOW_ME_TEST = own;
const old = path.join(os.tmpdir(), 'anysync-practice-left-behind');
const out = path.resolve(process.env.SHOW_ME_OUT || process.argv.find((a, i) => i > 1 && !a.startsWith('-') && !a.endsWith('.js')) || path.join(__dirname, 'out', 'show-me'));
process.env.SHOW_ME_OUT = out;
fs.mkdirSync(out, { recursive: true });
app.getAppPath = () => __filename;   // so that the app starts this file again, not itself
app.commandLine.appendSwitch('no-sandbox');
app.commandLine.appendSwitch('disable-gpu');
if (!inPractice) app.setPath('userData', path.join(own, 'mine'));
require('../src/main/main.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const failures = [];
const check = (name, ok, detail) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok || detail === undefined ? '' : `  (${JSON.stringify(detail)})`}`); if (!ok) failures.push(name); };
const until = async (fn, ms = 20000) => { for (let t = 0; t < ms; t += 100) { const v = await fn(); if (v) return v; await sleep(100); } return null; };
const files = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true }).map(String).sort() : []);

async function window_() {
  const win = await until(() => BrowserWindow.getAllWindows()[0]);
  const js = (code) => win.webContents.executeJavaScript(code, true);
  await until(() => js('document.readyState === "complete" && typeof ShowMe !== "undefined"').catch(() => false));
  win.webContents.on('console-message', (_e, level, message) => { if (level >= 3) failures.push(message); });
  return { win, js, shot: async (name) => fs.writeFileSync(path.join(out, `${name}.png`), (await win.webContents.capturePage()).toPNG()) };
}
const said = path.join(own, 'practice.json');   // what the practice found, for the test that started it

async function ordinary() {
  const { js, shot } = await window_();
  check('offered the first time', await until(() => js(`!document.querySelector('#showMe').classList.contains('hidden')`)));
  await sleep(500); await shot('1-welcome');
  fs.mkdirSync(old, { recursive: true }); fs.utimesSync(old, 1, 1);
  await js(`Theme.choose('blue'); document.querySelector('#showMe .primary').click()`);
  await until(() => fs.existsSync(said), 60000);
  const r = fs.existsSync(said) ? JSON.parse(fs.readFileSync(said, 'utf8')) : null;
  check('the practice ran', !!r);
  if (r) { for (const x of r.lines) console.log(`  ${x}`); failures.push(...r.failures); check('it is gone from the temporary files', await until(() => !fs.existsSync(r.dir), 15000), r.dir); }
  check('and so is one left behind days ago', !fs.existsSync(old));
  const mine = path.join(own, 'mine');
  check('no shoot of its own appears here', (await js('api.listProjects()')).length === 0);
  check('nothing else of the practice is here', !files(mine).some((f) => /fingerprints|open-shoot|projects/.test(f)), files(mine).filter((f) => /fingerprints|open-shoot|projects/.test(f)));
  await js('location.reload()'); await sleep(1500);
  check('offered once', await js(`document.querySelector('#showMe').classList.contains('hidden')`));
  // the window at its smallest: the new button fits
  BrowserWindow.getAllWindows()[0].setSize(980, 640); await sleep(400);
  await shot('0-smallest');
  check('the header fits the smallest window', await js(`document.querySelector('header').scrollWidth <= document.querySelector('header').clientWidth`));
  check('the new button makes it no taller', await js(`(() => { const h = document.querySelector('header'), b = document.querySelector('#btnShowMe'), tall = h.offsetHeight; b.style.display = 'none'; const was = h.offsetHeight; b.style.display = ''; return tall <= was; })()`));
  // a folder that isn't the practice's own is never taken for its settings
  const { spawnSync } = require('child_process');
  const wrong = spawnSync(process.execPath, ['--no-sandbox', path.join(__dirname, '..'), `--practice=${mine}`], { timeout: 20000 });
  check("only a practice folder can be used", wrong.status === 1, wrong.status);
}

async function practising() {
  const lines = [], log = console.log;
  console.log = (x) => { lines.push(String(x)); log(x); };
  const { win, js, shot } = await window_();
  const dir = path.dirname(app.getPath('userData'));
  const press = async () => {
    // Export's button is pressed only once the choices are there
    await until(() => js(`!!document.querySelector('.sm-want:not(:disabled)')`));
    await js(`document.querySelector('.sm-want').click()`);
  };
  const step = (n) => until(() => js(`ShowMe.at.step === ${n}`), 30000);
  const clear = async (name) => { await sleep(200); check(`${name}: nothing covered`, await js(`(() => { const top = document.querySelector('#coach').getBoundingClientRect().top;
    const w = document.querySelector('.sm-want'); const r = w && w.getBoundingClientRect(); const c = document.querySelector('#coach');
    return !!r && r.top >= 0 && r.bottom <= top + 1 && c.scrollWidth <= c.clientWidth && c.getBoundingClientRect().bottom <= innerHeight + 1; })()`)); };
  try {
    check('in the same colours', await js(`Theme.current()`) === 'blue');
    check('settings of its own', dir.includes('anysync-practice-'), dir);
    await until(() => js(`!!document.querySelector('.sm-want')`)); await clear('scan'); await shot('2-scan');
    await press(); check('scanned', await step(1)); await clear('sync'); await shot('3-sync');
    await press(); check('synced', await step(2)); await clear('estimated'); await shot('4-check');
    check('five by sound, one to check', await js(`state.synced.report.counts.confirmed === 5 && state.synced.report.uncertain === 1`));
    await press(); check('looked at', await step(3)); await clear('timeline tab');
    await press(); await until(() => js(`document.querySelector('.sm-want') && document.querySelector('.sm-want').id === 'tlPlay'`)); await clear('play');
    await press(); check('played', await step(4)); await sleep(1500); await clear('export'); await shot('5-playing');
    await press(); await until(() => js(`document.querySelector('.sm-want') && document.querySelector('.sm-want').id === 'btnExportGo'`)); await clear('export window'); await shot('6-export');
    await press(); check('exported', await step(5)); await sleep(400); await shot('7-end');
    check('the export is in its own folder', files(dir).some((f) => /SYNCS.*\.xml$/.test(f)), files(dir).filter((f) => !f.startsWith('app')));
    // nothing real can be opened from here, and nothing sent
    for (const [name, code] of [['scan', `api.scan(${JSON.stringify(own)})`], ['files', `api.probePaths([${JSON.stringify(path.join(own, 'x.mp4'))}])`], ['export', `api.exportAll(${JSON.stringify(own)}, {})`],
      ['deliver', `api.startDelivery({ dest: ${JSON.stringify(own)} })`], ['choose', 'api.pickOutDir("")'], ['proxies', `api.startProxies([{ path: ${JSON.stringify(path.join(own, 'x.mp4'))} }], {})`], ['update', 'api.installUpdate(true)']])
      check(`refused: ${name}`, /practice/i.test(await js(`${code}.then(() => 'allowed', (e) => e.message)`)));
    check('no cloud folders', (await js('api.cloudFolders()')).length === 0);
    await js(`[...document.querySelectorAll('#showMe button')].find((b) => /again/.test(b.textContent)).click()`);
    check('starts over', await step(0) && await js('clipCount() === 0'));
    await press(); check('and scans again', await step(1));
  } catch (e) { failures.push(String(e && e.stack || e)); }
  fs.writeFileSync(`${said}.tmp`, JSON.stringify({ dir, lines, failures })); fs.renameSync(`${said}.tmp`, said);
  await js(`document.querySelector('#coachLeave').click()`).catch(() => {});
  void win;
}

app.whenReady().then(async () => {
  void ipcMain;
  if (inPractice) return practising();
  try { await ordinary(); } catch (e) { failures.push(String(e && e.stack || e)); }
  console.log(failures.length ? `\nFAILED:\n${failures.join('\n')}` : '\nall passed');
  app.exit(failures.length ? 1 : 0);
});
