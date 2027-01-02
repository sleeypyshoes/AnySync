'use strict';
// How a shoot folder is laid out, so each camera and recorder gets a track of its own:
//
//   <shoot>/Footage/<camera>/...     one camera per folder
//   <shoot>/Audio/<recorder>/...     one recorder per folder; files straight in Audio are one more
//   <shoot>/shoot.json               optional: which folder is which device, and the shoot's name
//
// Any other layout works too: a track is then named after the first folder inside the shoot.
const fs = require('fs');
const path = require('path');

const VERSION = 1;                       // the newest shoot.json this can read
const MAX_BYTES = 5 * 1024 * 1024;
const HOLDERS = /^(footage|video|clips|audio|sound)$/i;   // these hold devices, they are not one
// Camera cards bury clips in fixed folders; name the device after the folder above them.
const CARD_DIRS = /^(PRIVATE|M4ROOT|CLIP|SUB|DCIM|AVCHD|BDMV|STREAM|CONTENTS|XDROOT|\d{3}[A-Z_0-9]{5})$/i;

const text = (v) => (typeof v === 'string' ? v.replace(/[\s\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 120) : '');

/** "Footage/Wide" as ["footage", "wide"]; null for a path that is not inside the shoot folder. */
function folderKey(folder) {
  if (typeof folder !== 'string' || /^[\\/]|\\|^[A-Za-z]:/.test(folder)) return null;
  const parts = folder.normalize('NFC').toLowerCase().split('/').filter((p) => p && p !== '.');
  return parts.length && !parts.includes('..') ? parts : null;
}

/**
 * Reads shoot.json. Returns { name, devices: [{ id, name, key }], clocks, note, filmedFor: { project, part } | null }: note says,
 * for the person, why a file that is there was not used. clocks: for each other machine, the
 * milliseconds to add to its times to have the PiPrompter's. Without one the folder names do the job.
 */
function readShoot(root) {
  const none = { name: null, devices: [], clocks: [], note: null, filmedFor: null };
  const file = path.join(root, 'shoot.json');
  let data;
  try {
    if (!fs.existsSync(file)) return none;
    if (fs.statSync(file).size > MAX_BYTES) throw new Error('too big');
    data = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    if (!data || data.format !== 'shoot') throw new Error('not a shoot file');
  } catch (_) {
    return { ...none, note: 'The shoot.json in that folder could not be read, so tracks are named after their folders.' };
  }
  if (Number(data.version) > VERSION) {
    return { ...none, note: 'The shoot.json in that folder was made by a newer version, so tracks are named after their folders. Please update AnySync.' };
  }
  const devices = (Array.isArray(data.devices) ? data.devices : [])
    .map((d) => ({ id: text(d && d.id), name: text(d && d.name), key: folderKey(d && d.folder) }))
    .filter((d) => d.name && d.key);
  const clocks = Object.values(data.clocks && typeof data.clocks === 'object' ? data.clocks : {}).filter(Number.isFinite);
  // The part of a Studio project it was filmed for, as PiPrompter writes it: their names, for the person to see
  const f = data.for && typeof data.for === 'object' ? data.for : {};
  const filmedFor = text(f.project_name) ? { project: text(f.project_name), part: text(f.part_name) || null } : null;
  return { name: text(data.name) || null, devices, clocks, note: null, filmedFor };
}

/**
 * The device a file belongs to: { key, name, listed }, and its id in shoot.json when listed. Files with the same key are from the
 * same folder; listed means shoot.json says that folder is one device. inner is the folder inside it that the file is in, if any.
 */
function deviceFor(root, file, shoot) {
  const rel = path.relative(root, path.dirname(file));
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    const name = path.basename(path.dirname(file));
    return { key: name, name, listed: false };
  }
  const parts = rel.split(path.sep);
  const meaningful = parts.filter((p) => !CARD_DIRS.test(p));
  const own = parts.map((p) => p.normalize('NFC').toLowerCase());
  let best = null;
  for (const d of (shoot && shoot.devices) || []) {
    if (d.key.length > own.length || d.key.some((p, i) => p !== own[i])) continue;
    // "Audio" on its own means the files straight in it, not the recorders in folders of their own
    if (d.key.length === 1 && HOLDERS.test(d.key[0]) && meaningful.length > 1) continue;
    if (!best || d.key.length > best.key.length) best = d;
  }
  if (best) return { key: best.key.join('/'), name: best.name, listed: true, id: best.id };
  const depth = meaningful.length > 1 && HOLDERS.test(meaningful[0]) ? 2 : 1;
  const used = meaningful.length ? meaningful.slice(0, depth) : parts.slice(0, 1);
  return { key: used.join('/'), name: used[used.length - 1], listed: false, inner: meaningful[used.length] || null };
}

/** Is this a shared shoot folder, with a shoot.json? */
const isShoot = (root) => { try { return fs.statSync(path.join(root, 'shoot.json')).isFile(); } catch (_) { return false; } };

// the shared folders, and the other names people's own templates give them
const SHARED = { xml: ['xml', 'edit', 'timelines'], misc: ['misc', 'other', 'data'] };
/** The shared folder of that kind that is already in the shoot, or null. */
function folderIn(root, kind) {
  let names = [];
  try { names = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch (_) { return null; }
  for (const want of SHARED[kind]) {
    const hit = names.find((n) => n.toLowerCase() === want);
    if (hit) return path.join(root, hit);
  }
  return null;
}

module.exports = { readShoot, deviceFor, isShoot, folderIn };
