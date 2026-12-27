'use strict';
// What AnySync runs in. Usually Electron, with a window of its own. With --no-window GORILLAGEAR Studio shows the same page
// inside its own window instead (src/page), and then plain Node will do as well.
const inElectron = !!process.versions.electron;
const host = inElectron ? require('electron') : require('../page/stand-in');
const page = process.argv.includes('--no-window') || !inElectron;

module.exports = { ...pick(host), page, inElectron, phone: host.phone || '' };

function pick({ app, BrowserWindow, dialog, ipcMain, shell, screen }) { return { app, BrowserWindow, dialog, ipcMain, shell, screen }; }
