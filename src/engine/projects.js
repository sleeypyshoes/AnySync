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

/** Writes the project and returns it with its id and times filled in. */
function saveProject(dir, project) {
  fs.mkdirSync(dir, { recursive: true });
  // each save gets a later time than the one before, even within the same millisecond,
  // so "most recent first" is always right
  lastSave = Math.max(Date.now(), lastSave + 1);
  const now = new Date(lastSave).toISOString();
  const p = { ...project, format: FORMAT, id: project.id || newId(), createdAt: project.createdAt || now, updatedAt: now };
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
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.json')); } catch (_) { return []; }
  const out = [];
  for (const n of names) {
    try {
      const file = path.join(dir, n);
      const p = JSON.parse(fs.readFileSync(file, 'utf8'));
      const devices = (p.ui && p.ui.devices) || [];
      const clips = devices.reduce((s, d) => s + (d.clips ? d.clips.length : 0), 0);
      const counts = p.synced && p.synced.report ? p.synced.report.counts : null;
      out.push({
        id: p.id, name: (p.ui && p.ui.name) || 'Untitled shoot', createdAt: p.createdAt, updatedAt: p.updatedAt,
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

module.exports = { saveProject, loadProject, deleteProject, listProjects };
