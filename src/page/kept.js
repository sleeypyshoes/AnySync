'use strict';
// What AnySync's own window keeps for itself (the look, proxy settings, how to export). The page in Studio's window is at another
// address, so it can't see them: they are handed over, and the page takes the ones it doesn't have yet.
const path = require('path');
const { BrowserWindow } = require('electron');

/** Never holds the page up: with no answer in `most` milliseconds it goes without them. */
async function read(most = 5000) {
  let win = null, timer;
  try {
    // no sandbox, as in AnySync's own window: in the Microsoft Store's Studio a sandboxed page never starts, and says nothing about it
    win = new BrowserWindow({ show: false, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: false } });
    const late = new Promise((resolve) => { timer = setTimeout(() => resolve({}), most); });
    const kept = win.loadFile(path.join(__dirname, 'kept.html'))
      .then(() => win.webContents.executeJavaScript("Object.fromEntries(Object.entries(localStorage).filter(([k]) => k.startsWith('anysync.')))"))
      .catch(() => ({}));
    return await Promise.race([kept, late]);
  } catch (_) { return {}; } finally { clearTimeout(timer); if (win && !win.isDestroyed()) win.destroy(); }
}

module.exports = { read };
