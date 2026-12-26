'use strict';
// What AnySync's own window keeps, handed to the page in Studio's window:  npx electron --no-sandbox test/kept-main.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const { app, BrowserWindow } = require('electron');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'anysync-kept-'));
app.setPath('userData', home);
app.on('window-all-closed', () => {});
let failed = 0;
const check = (name, ok, detail) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? '  (' + detail + ')' : ''}`); if (!ok) failed++; };

app.whenReady().then(async () => {
  const { read } = require('../src/page/kept');
  const own = new BrowserWindow({ show: false });
  await own.loadFile(path.join(__dirname, '..', 'src', 'page', 'kept.html'));
  await own.webContents.executeJavaScript("localStorage.setItem('anysync.try', 'mine'); localStorage.setItem('other', 'no')");
  const kept = await read(20000);
  check('it hands over what AnySync keeps, and nothing else', JSON.stringify(kept) === '{"anysync.try":"mine"}', JSON.stringify(kept));

  // a page that never starts, as a sandboxed one in the Microsoft Store's Studio
  const load = BrowserWindow.prototype.loadFile;
  BrowserWindow.prototype.loadFile = () => new Promise(() => {});
  const from = Date.now();
  const none = await read(300);
  BrowserWindow.prototype.loadFile = load;
  check('a page that never starts doesn\'t hold it up', JSON.stringify(none) === '{}' && Date.now() - from < 5000, `${Date.now() - from} ms`);
  check('its window is gone', BrowserWindow.getAllWindows().length === 1);
  own.destroy();
  app.exit(failed ? 1 : 0);
}).catch((e) => { console.error(e); app.exit(1); });
