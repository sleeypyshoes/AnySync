'use strict';
// How AnySync starts and shares a computer with the other studio apps: --open, --fullscreen,
// one copy at a time, the window's place, and the shared colours.
//   xvfb-run -a npx electron --no-sandbox test/window-main.js
const { app, BrowserWindow } = require('electron');
const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const second = process.argv.includes('--second-copy');
const work = path.join(__dirname, 'out', 'window');
app.setPath('userData', path.join(work, 'data'));
process.env.GORILLAGEAR_STUDIO_DIR = path.join(work, 'studio');
app.commandLine.appendSwitch('no-sandbox');
app.commandLine.appendSwitch('disable-gpu');
const sharedSettings = JSON.stringify({ version: 1, theme: 'blue', other: 'kept' });
const shoot = (n) => path.join(work, n);

if (!second) {
  fs.rmSync(work, { recursive: true, force: true });
  for (const [n, name] of [['one', 'First shoot'], ['two', 'Second shoot']]) {
    fs.mkdirSync(path.join(shoot(n), 'Audio', 'Lav'), { recursive: true });
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'anoisesrc=d=3:a=0.2', path.join(shoot(n), 'Audio', 'Lav', `${n}.wav`)]);
    fs.writeFileSync(path.join(shoot(n), 'shoot.json'), JSON.stringify({ format: 'shoot', version: 1, name }));
  }
  fs.mkdirSync(path.join(work, 'data'));
  fs.writeFileSync(path.join(work, 'data', 'window.json'), JSON.stringify({ bounds: { x: 20, y: 40, width: 1000, height: 660 } }));
  fs.mkdirSync(path.join(work, 'studio'));
  fs.writeFileSync(path.join(work, 'studio', 'settings.json'), sharedSettings);
  process.argv.push('--open', shoot('one'));
}
require('../src/main/main.js');

if (!second) app.whenReady().then(async () => {
  let failed = 0;
  const check = (name, ok, detail) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail != null ? '  (' + detail + ')' : ''}`); if (!ok) failed++; };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const win = BrowserWindow.getAllWindows()[0];
  const js = (code) => win.webContents.executeJavaScript(code, true);
  const until = async (ok) => { for (let i = 0; i < 60; i++) { if (await ok()) return true; await sleep(250); } return false; };
  const name = () => js(`document.querySelector('#projectName').value`).catch(() => '');
  const studio = (f) => { try { return JSON.parse(fs.readFileSync(path.join(work, 'studio', f), 'utf8')); } catch (_) { return null; } };
  try {
    check('--open opens that shoot folder', await until(async () => (await name()) === 'First shoot'), await name());
    const b = win.getNormalBounds();
    check('the window opens where it was left', b.width === 1000 && b.height === 660 && b.x === 20 && b.y === 40, JSON.stringify(b));
    check('it says it is installed and running', studio('apps/anysync.json').launch[0] === process.execPath && studio('running/anysync.json').pid === process.pid);
    check('it follows the shared colours', await js(`document.documentElement.dataset.ggTheme`) === 'blue');
    await js(`document.querySelector('#lookLink').click()`);
    await js(`document.querySelector('.theme[data-gg-theme=purple]').click()`); await sleep(300);
    await js(`document.querySelector('#btnLookClose').click()`);
    const look = () => js(`document.documentElement.dataset.ggTheme`);
    const settings = path.join(work, 'studio', 'settings.json');
    await js(`window.dispatchEvent(new Event('focus'))`); await sleep(300);
    check('colours chosen here stay, and the shared file is left alone', await look() === 'purple' && fs.readFileSync(settings, 'utf8') === sharedSettings, await look());
    fs.writeFileSync(settings, JSON.stringify({ version: 1, theme: 'light' }));
    await js(`window.dispatchEvent(new Event('focus'))`);
    check('new shared colours are followed', await until(async () => await look() === 'light'), await look());

    const again = async (...args) => { const p = spawn(process.execPath, ['--no-sandbox', __filename, '--second-copy', ...args], { stdio: 'ignore' }); return new Promise((r) => { const t = setTimeout(() => { p.kill(); r('still open'); }, 15000); p.on('close', (c) => { clearTimeout(t); r(c); }); }); };
    const code = await again('--open', shoot('two'), '--fullscreen');
    check('a second copy closes itself and hands its folder to the first', code === 0 && await until(async () => (await name()) === 'Second shoot'), `${code}, ${await name()}`);
    check('one window, now full screen as asked', BrowserWindow.getAllWindows().length === 1 && await until(() => win.isFullScreen()));
    const key = async (keyCode) => { win.webContents.focus(); win.webContents.sendInputEvent({ type: 'keyDown', keyCode }); win.webContents.sendInputEvent({ type: 'keyUp', keyCode }); };
    await key('Escape');
    check('Escape leaves full screen', await until(() => !win.isFullScreen()));
    await js(`document.querySelector('#btnFull').click()`);
    check('the button goes full screen', await until(() => win.isFullScreen()) && await until(() => js(`document.querySelector('#btnFull').getAttribute('aria-pressed') === 'true'`)));
    await key('F11');
    check('F11 leaves it again', await until(() => !win.isFullScreen()));
    const altEnter = () => { for (const type of ['keyDown', 'keyUp']) win.webContents.sendInputEvent({ type, keyCode: 'Enter', modifiers: ['alt'] }); };
    await js(`window.pressed = 0; const b = document.querySelector('#btnProjects'); b.addEventListener('click', () => { window.pressed++; }); b.focus();`);
    altEnter();
    check('Alt+Enter goes full screen', await until(() => win.isFullScreen()));
    await sleep(700);
    altEnter();
    check('and leaves it again', await until(() => !win.isFullScreen()));
    check('without pressing the button that has the focus', await js(`window.pressed`) === 0);
    await sleep(700);
    await js(`api.saveProject(snapshotUi(), false)`); await sleep(900);
    await again('--open', shoot('one'));
    await until(async () => (await name()) === 'First shoot');
    check('a shoot AnySync already has is opened, not added twice', (await js(`api.listProjects()`)).length === 2, (await js(`api.listProjects()`)).map((p) => p.name).join(', '));
    await js(`document.querySelector('#btnProjects').click()`); await sleep(500);
    fs.writeFileSync(path.join(work, 'shoots.png'), (await win.webContents.capturePage()).toPNG());
    app.on('quit', () => {
      check('closing it takes the running note away', !studio('running/anysync.json') && !!studio('apps/anysync.json'));
      console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
      process.exitCode = failed ? 1 : 0;
      if (failed) process.exit(1);
    });
    app.quit();
  } catch (e) { console.error(e); app.exit(1); }
});
