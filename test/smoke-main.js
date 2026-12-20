'use strict';
// Drives the real app window end to end and saves screenshots.
//   xvfb-run -a npx electron --no-sandbox test/smoke-main.js <shoot folder> <output folder>
const { app, dialog, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');

const args = process.argv.slice(process.argv.findIndex((a) => a.endsWith('smoke-main.js')) + 1);
const shoot = path.resolve(args[0] || path.join(__dirname, 'fixtures', 'shoot'));
const out = path.resolve(args[1] || path.join(__dirname, 'out', 'smoke'));
fs.mkdirSync(out, { recursive: true });
let nextDir = shoot;
dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [nextDir] });
app.commandLine.appendSwitch('no-sandbox');
app.commandLine.appendSwitch('disable-gpu');
require('../src/main/main.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
app.whenReady().then(async () => {
  await sleep(1500);
  const win = BrowserWindow.getAllWindows()[0];
  const js = (code) => win.webContents.executeJavaScript(code, true);
  const shot = async (name) => fs.writeFileSync(path.join(out, name + '.png'), (await win.webContents.capturePage()).toPNG());
  const waitIdle = async () => { for (let i = 0; i < 600; i++) { await sleep(250); if (await js(`document.querySelector('#progress').classList.contains('hidden')`)) return; } throw new Error('timed out'); };
  const errors = [];
  win.webContents.on('console-message', (_e, level, message) => { if (level >= 2) errors.push(message); });
  try {
    await js(`document.querySelector('#btnScan').click()`); await sleep(500); await waitIdle();
    console.log('after scan:', await js(`document.querySelector('#statusLine').textContent + ' | toast: ' + document.querySelector('#toast').textContent`));
    await js(`document.querySelector('[data-act=toggle]').click()`); await sleep(200);
    await shot('1-tracks');
    await js(`document.querySelector('#btnSync').click()`); await sleep(500); await waitIdle(); await sleep(300);
    await js(`document.querySelector('[data-tab=timeline]').click()`); await sleep(200); await shot('2-timeline');
    await js(`document.querySelector('[data-tab=report]').click()`); await sleep(200); await shot('3-report');
    await js(`document.querySelector('#view-report').scrollTop = 620`); await sleep(200); await shot('4-report-clips');
    nextDir = out;
    await js(`document.querySelector('#btnExport').click(); document.querySelector('#btnExportGo').click()`); await sleep(1500); await shot('5-export');
    const status = await js(`document.querySelector('#statusLine').textContent`);
    const files = fs.readdirSync(out).filter((f) => !f.endsWith('.png'));
    console.log(JSON.stringify({ status, files, errors }, null, 1));
    app.exit(errors.length || files.length !== 4 ? 1 : 0);
  } catch (e) { console.error(e, errors); app.exit(1); }
});
