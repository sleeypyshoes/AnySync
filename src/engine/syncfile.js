'use strict';
// The sync, kept in the shoot folder as Misc/AnySync/sync.json, so a shoot synced on one
// machine (a Raspberry Pi overnight, say) can be carried on from on another. Every path in
// it is relative to the shoot folder. Only shoots with a shoot.json get one, and any other folder of
// footage when it is asked for (anywhere), in its SYNCS folder.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { writeWhole } = require('./jobs');
const { buildTimelines } = require('./timeline');
const { buildReport } = require('./report');
const { isShoot, folderIn } = require('./shootfolder');

const VERSION = 1;
const DIR = 'AnySync';

/** Where AnySync's own files go inside a shoot folder. */
const ownFolder = (root) => path.join(folderIn(root, 'misc') || path.join(root, 'Misc'), DIR);
const syncFileOf = (root) => path.join(isShoot(root) ? ownFolder(root) : path.join(root, 'SYNCS', DIR), 'sync.json');

/** A file inside root as "Footage/Wide/C0001.MP4"; null when it is somewhere else. */
function toRelative(root, file) {
  const rel = path.relative(root, file);
  return !rel || rel.startsWith('..') || path.isAbsolute(rel) ? null : rel.split(path.sep).join('/');
}
function toAbsolute(root, rel) {
  if (typeof rel !== 'string' || !rel || /^[\\/]|^[A-Za-z]:/.test(rel) || rel.split(/[\\/]/).includes('..')) return null;
  return path.join(root, ...rel.split('/'));
}

/**
 * Saves a sync into its shoot folder. Returns the file written, or null when this shoot
 * can't have one (no shoot.json, or clips from outside the folder).
 *   more.removed   clips taken out on the Timeline tab
 *   more.files     every media file the scan found, [{ path, size }], used or not: how a
 *                  later scan can tell whether anything has been added since
 *   more.anywhere  also in a folder with no shoot.json
 *   more.arranged  how its tracks were arranged by hand, from signature() in arrange.js
 */
function writeSync(root, synced, more = {}) {
  if (!root || !(more.anywhere || isShoot(root))) return null;
  const { result, timelines } = synced;
  const clips = result.clips.map(({ proxyPath, ...c }) => ({ ...c, path: toRelative(root, c.path) }));
  if (!clips.length || clips.some((c) => !c.path)) return null;
  const file = syncFileOf(root);
  let found = more.files && more.files.map((f) => ({ path: toRelative(root, f.path), size: f.size })).filter((f) => f.path);
  if (!found) { const before = readRaw(file); found = (before && before.files) || clips.map((c) => ({ path: c.path, size: c.size })); }
  const now = new Date();
  writeWhole(file, JSON.stringify({
    format: 'sync', version: VERSION,
    made_by: { app: 'anysync', version: more.appVersion || null },
    machine: os.hostname(), synced: { at: now.toISOString(), ts: now.getTime() },
    name: timelines.projectName,
    removed: (more.removed || []).map((p) => toRelative(root, p)).filter(Boolean),
    files: found,
    ...(more.arranged ? { arranged: more.arranged } : {}),
    result: { ...result, clips },
  }));
  return file;
}

function readRaw(file) {
  try {
    const d = JSON.parse(fs.readFileSync(file, 'utf8'));
    return d && d.format === 'sync' && Number(d.version) <= VERSION && d.result && Array.isArray(d.result.clips) && Array.isArray(d.result.devices) && Array.isArray(d.files) ? d : null;
  } catch (_) { return null; }
}

/**
 * The sync saved in a shoot folder, ready to use on this machine, or null when there is
 * none, it can't be read, or the shoot's files are not the ones it was made from.
 *   files      what a scan just found: [{ path, size }]
 *   anywhere   also in a folder with no shoot.json
 *   arranged   how the tracks are arranged now: null for not by hand. A sync of others is not used. Left out: any will do
 * Returns { synced: { result, report, timelines }, removed, machine, at }.
 */
function readSync(root, files, { anywhere, arranged } = {}) {
  const data = anywhere || isShoot(root) ? readRaw(syncFileOf(root)) : null;
  if (!data || (arranged !== undefined && (data.arranged || null) !== arranged)) return null;
  const list = (l) => l.map((f) => `${f.path}|${f.size}`).sort().join('\n');
  const here = files.map((f) => ({ path: toRelative(root, f.path), size: f.size }));
  if (list(here) !== list(data.files)) return null;
  // ids are only unique within one run of the app, so a saved sync keeps to names of its own
  const id = (x) => (x == null ? x : `saved-${String(x).replace(/^saved-/, '')}`);
  const r = data.result;
  const clips = r.clips.map((c) => ({ ...c, path: toAbsolute(root, c.path), deviceId: id(c.deviceId) }));
  if (clips.some((c) => !c.path)) return null;
  const result = {
    ...r, reference: id(r.reference), clips, devices: r.devices.map((d) => ({ ...d, id: id(d.id) })),
    pairOffsets: (r.pairOffsets || []).map((p) => ({ ...p, a: id(p.a), b: id(p.b) })),
  };
  try {
    const timelines = buildTimelines(result, data.name || path.basename(root));
    return {
      synced: { result, timelines, report: buildReport(result, timelines.rate.fps) },
      removed: (data.removed || []).map((p) => toAbsolute(root, p)).filter(Boolean),
      machine: data.machine || null, at: data.synced ? data.synced.at : null,
    };
  } catch (_) { return null; }   // damaged by hand, say: syncing again puts it right
}

/** When the sync in a shoot folder was made (ISO time), or null. */
function syncedAt(root) {
  const d = isShoot(root) ? readRaw(syncFileOf(root)) : null;
  return d && d.synced ? d.synced.at : null;
}

module.exports = { syncedAt, ownFolder, syncFileOf, toRelative, toAbsolute, writeSync, readSync };
