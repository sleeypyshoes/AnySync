'use strict';
// What AnySync's own window keeps for itself (the look, proxy settings, how to export). The page in Studio's window is at another
// address, so it can't see them: they are handed over, and the page takes the ones it doesn't have yet.
const path = require('path');
const { BrowserWindow } = require('electron');

async function read() {
  let win = null;
  try {
    win = new BrowserWindow({ show: false, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true } });
    await win.loadFile(path.join(__dirname, 'kept.html'));
    return await win.webContents.executeJavaScript("Object.fromEntries(Object.entries(localStorage).filter(([k]) => k.startsWith('anysync.')))");
  } catch (_) { return {}; } finally { if (win && !win.isDestroyed()) win.destroy(); }
}

module.exports = { read };
