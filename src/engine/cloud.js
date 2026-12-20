'use strict';
// Finds the folders that the Google Drive, Dropbox and OneDrive desktop apps keep
// in sync. Anything written there is uploaded by those apps, which deal with
// sign-in, huge files and dropped connections for us.
const fs = require('fs');
const os = require('os');
const path = require('path');

const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch (_) { return false; } };
const readJson = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (_) { return null; } };

function dropboxFolders(env = process.env, home = os.homedir()) {
  const out = [];
  const infoFiles = [
    env.APPDATA && path.join(env.APPDATA, 'Dropbox', 'info.json'),
    env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Dropbox', 'info.json'),
    path.join(home, '.dropbox', 'info.json'),
  ].filter(Boolean);
  for (const f of infoFiles) {
    const info = readJson(f);
    if (!info) continue;
    for (const [kind, v] of Object.entries(info)) {
      if (v && v.path && isDir(v.path)) out.push({ service: 'Dropbox', label: kind === 'business' ? 'Dropbox (team)' : 'Dropbox', path: v.path });
    }
  }
  const cloud = path.join(home, 'Library', 'CloudStorage');
  if (isDir(cloud)) {
    for (const d of fs.readdirSync(cloud)) if (/^Dropbox/i.test(d) && isDir(path.join(cloud, d))) out.push({ service: 'Dropbox', label: 'Dropbox', path: path.join(cloud, d) });
  }
  if (!out.length && isDir(path.join(home, 'Dropbox'))) out.push({ service: 'Dropbox', label: 'Dropbox', path: path.join(home, 'Dropbox') });
  return out;
}

function googleDriveFolders(env = process.env, home = os.homedir()) {
  const out = [];
  if (process.platform === 'win32') {
    // Google Drive for desktop shows up as its own drive letter (usually G:) holding "My Drive"
    for (let c = 68; c <= 90; c++) {
      const root = String.fromCharCode(c) + ':\\';
      const my = path.join(root, 'My Drive');
      if (isDir(my)) out.push({ service: 'Google Drive', label: `Google Drive (${String.fromCharCode(c)}:)`, path: my });
    }
  }
  const cloud = path.join(home, 'Library', 'CloudStorage');
  if (isDir(cloud)) {
    for (const d of fs.readdirSync(cloud)) {
      const my = path.join(cloud, d, 'My Drive');
      if (/^GoogleDrive/i.test(d) && isDir(my)) out.push({ service: 'Google Drive', label: `Google Drive (${d.replace(/^GoogleDrive-?/i, '') || 'account'})`, path: my });
    }
  }
  for (const p of [path.join(home, 'My Drive'), path.join(home, 'Google Drive', 'My Drive'), path.join(home, 'Google Drive')]) {
    if (isDir(p) && !out.some((o) => o.path === p)) { out.push({ service: 'Google Drive', label: 'Google Drive', path: p }); break; }
  }
  return out;
}

function oneDriveFolders(env = process.env) {
  const out = [];
  for (const k of ['OneDriveCommercial', 'OneDriveConsumer', 'OneDrive']) {
    const p = env[k];
    if (p && isDir(p) && !out.some((o) => o.path === p)) out.push({ service: 'OneDrive', label: k === 'OneDriveCommercial' ? 'OneDrive (work)' : 'OneDrive', path: p });
  }
  return out;
}

function findCloudFolders() {
  return [...googleDriveFolders(), ...dropboxFolders(), ...oneDriveFolders()];
}

function freeBytes(dir) {
  try {
    let p = dir;
    while (!fs.existsSync(p) && path.dirname(p) !== p) p = path.dirname(p);
    const s = fs.statfsSync(p);
    return s.bavail * s.bsize;
  } catch (_) { return null; }
}

module.exports = { findCloudFolders, dropboxFolders, googleDriveFolders, oneDriveFolders, freeBytes };
