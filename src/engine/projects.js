'use strict';
// Projects are kept inside the app (one JSON file each in the app's own data folder),
// so nothing has to be saved anywhere by hand. A project holds the tracks as arranged,
// the last sync, the clips taken out on the Timeline tab and the proxies found or made.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const FORMAT = 1;
let lastSave = 0;
const fileOf = (dir, id) => path.join(dir, `${String(id).replace(/[^a-zA-Z0-9_-]/g, '')}.json`);

function newId() {
  return `${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
}

/** Writes the project and returns it with its id and times filled in. keepTime leaves "last worked on" alone. */
function saveProject(dir, project, keepTime = false) {
  fs.mkdirSync(dir, { recursive: true });
  // each save gets a later time than the one before, even within the same millisecond,
  // so "most recent first" is always right
  lastSave = Math.max(Date.now(), lastSave + 1);
  const now = new Date(lastSave).toISOString();
  const p = { ...project, format: FORMAT, id: project.id || newId(), createdAt: project.createdAt || now, updatedAt: keepTime && project.updatedAt ? project.updatedAt : now };
  const file = fileOf(dir, p.id);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(p));
  fs.renameSync(tmp, file);   // a crash mid-save never leaves half a project
  return p;
}

function loadProject(dir, id) {
  const p = JSON.parse(fs.readFileSync(fileOf(dir, id), 'utf8'));
  if (!p || !p.id) throw new Error('That project file is damaged.');
  return p;
}

function deleteProject(dir, id) {
  try { fs.unlinkSync(fileOf(dir, id)); return true; } catch (e) { if (e.code === 'ENOENT') return false; throw e; }
}

/** Every saved project, most recently worked on first, with what the list shows. */
function listProjects(dir) {
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.json') && n !== FOLDERS); } catch (_) { return []; }
  const out = [];
  for (const n of names) {
    try {
      const file = path.join(dir, n);
      const p = JSON.parse(fs.readFileSync(file, 'utf8'));
      const devices = (p.ui && p.ui.devices) || [];
      const clips = devices.reduce((s, d) => s + (d.clips ? d.clips.length : 0), 0);
      const counts = p.synced && p.synced.report ? p.synced.report.counts : null;
      out.push({
        id: p.id, name: (p.ui && p.ui.name) || 'Untitled shoot', folder: p.folder || null, createdAt: p.createdAt, updatedAt: p.updatedAt,
        root: (p.ui && p.ui.root) || null, tracks: devices.length, clips,
        cameras: devices.filter((d) => d.type === 'camera').length,
        synced: !!counts, stale: !!p.stale, counts,
        removed: p.edits && p.edits.removed ? p.edits.removed.length : 0,
        proxies: p.proxies ? Object.keys(p.proxies).length : 0,
        bytes: fs.statSync(file).size,
      });
    } catch (_) { /* skip a file that is not a project */ }
  }
  return out.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
}

// ---------- folders, to organise projects (for example one per shoot day)
const FOLDERS = '_folders.json';
function readFolders(dir) {
  try { const f = JSON.parse(fs.readFileSync(path.join(dir, FOLDERS), 'utf8')); return Array.isArray(f.folders) ? f.folders : []; } catch (_) { return []; }
}
function writeFolders(dir, folders) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, FOLDERS);
  fs.writeFileSync(`${file}.tmp`, JSON.stringify({ folders }));
  fs.renameSync(`${file}.tmp`, file);
  return folders;
}
const cleanName = (name) => String(name || '').replace(/\s+/g, ' ').trim().slice(0, 80);
function listFolders(dir) {
  // folders the user has dragged into place keep that order; new ones go at the end, by name
  const big = Number.MAX_SAFE_INTEGER;
  return readFolders(dir).slice().sort((a, b) => ((a.order ?? big) - (b.order ?? big)) || a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
}
/** Puts the folders in the order given (ids); any not named keep their place after them. */
function reorderFolders(dir, ids) {
  const current = listFolders(dir);
  const pos = new Map((ids || []).map((id, i) => [id, i]));
  const ordered = [...current.filter((f) => pos.has(f.id)).sort((a, b) => pos.get(a.id) - pos.get(b.id)), ...current.filter((f) => !pos.has(f.id))];
  writeFolders(dir, ordered.map((f, i) => ({ ...f, order: i })));
  return listFolders(dir);
}
function createFolder(dir, name) {
  const n = cleanName(name);
  if (!n) throw new Error('Give the folder a name.');
  const folders = readFolders(dir);
  const same = folders.find((f) => f.name.toLowerCase() === n.toLowerCase());
  if (same) return same;
  const f = { id: `f-${newId()}`, name: n, createdAt: new Date().toISOString() };
  writeFolders(dir, [...folders, f]);
  return f;
}
function renameFolder(dir, id, name) {
  const n = cleanName(name);
  if (!n) throw new Error('Give the folder a name.');
  const folders = readFolders(dir);
  const f = folders.find((x) => x.id === id);
  if (!f) throw new Error('That folder no longer exists.');
  f.name = n;
  writeFolders(dir, folders);
  return f;
}
/** Deletes a folder. Its projects are kept and move out of it. */
function deleteFolder(dir, id) {
  writeFolders(dir, readFolders(dir).filter((f) => f.id !== id));
  let moved = 0;
  for (const p of listProjects(dir)) if (p.folder === id) { moveProject(dir, p.id, null); moved++; }
  return moved;
}
/** Puts a project in a folder (null for none), without changing when it was last worked on. */
function moveProject(dir, id, folderId) {
  if (folderId && !readFolders(dir).some((f) => f.id === folderId)) throw new Error('That folder no longer exists.');
  const p = loadProject(dir, id);
  p.folder = folderId || null;
  return saveProject(dir, p, true);
}

module.exports = {
  reorderFolders, saveProject, loadProject, deleteProject, listProjects, listFolders, createFolder, renameFolder, deleteFolder, moveProject };
