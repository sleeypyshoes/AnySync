'use strict';
// Walks a shoot folder and makes a first guess at the tracks: one per device.
const fs = require('fs');
const path = require('path');
const { probeFile, kindOf } = require('./probe');
const { readShoot, deviceFor } = require('./shootfolder');
const { soundVersion } = require('./soundversions');

const SKIP_DIRS = /^(\.|__MACOSX$|\$RECYCLE\.BIN$|System Volume Information$|Adobe Premiere Pro Auto-Save$|Adobe Premiere Pro Audio Previews$|Adobe Premiere Pro Video Previews$|Proxies?$|Proxy$|CacheClip$|Render Files$|\.Trashes$|THMBNL$|TAKE$|GENERAL$)/i;
const MADE_BY_ANYSYNC = /^(SYNCS|Review videos)$/i;   // exports and review videos are not footage
// an editor's own folder, beside the footage: renders and media in there are not footage either
const isEditorFolder = (name, dir) => /\.fcpbundle$/i.test(name)
  || (/^Premiere$/i.test(name) && holds(dir, /\.prproj$/i)) || (/^DaVinci Resolve$/i.test(name) && holds(dir, /^HOW TO OPEN IN RESOLVE\.txt$/i));
const holds = (dir, file) => { try { return fs.readdirSync(dir).some((n) => file.test(n)); } catch (_) { return false; } };
const PROXY_FILE = /(_proxy|_prx|\.lrv$|S03\.MP4$)/i;
// Sony cameras make a small preview copy of every clip: C0001S03.MP4 beside C0001.MP4, or in SUB beside CLIP
const PREVIEW_FILE = /S03\.MP4$/i;
const MIN_SECONDS = 2.5; // shorter than this is a mic test or a mis-press

// a Sony camera's clip until it is closed. It stays this way when the battery goes or the card comes out mid-recording
const UNFINISHED_FILE = /\.RSV$/i;

function walk(dir, out, previews, unfinished, depth = 0) {
  if (depth > 8) return;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (!SKIP_DIRS.test(e.name) && !MADE_BY_ANYSYNC.test(e.name) && !isEditorFolder(e.name, full)) walk(full, out, previews, unfinished, depth + 1);
    } else if (e.isFile() && !e.name.startsWith('._') && kindOf(e.name) && !PROXY_FILE.test(e.name)) {
      out.push(full);
    } else if (e.isFile() && !e.name.startsWith('._') && PREVIEW_FILE.test(e.name)) {
      previews.push(full);
    } else if (e.isFile() && !e.name.startsWith('._') && UNFINISHED_FILE.test(e.name)) {
      unfinished.push(full);
    }
  }
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

const stemOf = (f) => path.basename(f, path.extname(f)).toLowerCase();
/**
 * Is this the full clip of that preview copy? It has to be in the same folder or on the same
 * card: two cameras started together can both have a C0001, of the same length.
 */
function isClipOf(preview, full) {
  const dir = path.dirname(preview);
  const home = /^SUB$/i.test(path.basename(dir)) ? path.dirname(dir) : dir;
  return `${stemOf(full.path)}s03` === stemOf(preview) && (path.dirname(full.path) + path.sep).startsWith(home + path.sep);
}

/** Probes a list of files or folders and returns clip records plus what was skipped. */
async function probePaths(paths, onProgress) {
  const files = [], previews = [], unfinished = [];
  for (const p of paths) {
    let st;
    try { st = fs.statSync(p); } catch (_) { continue; }
    if (st.isDirectory()) walk(p, files, previews, unfinished);
    else if (kindOf(p)) files.push(p);
    else if (UNFINISHED_FILE.test(p)) unfinished.push(p);
  }
  const unique = [...new Set(files)].sort();
  let done = 0;
  const skipped = [];
  let total = unique.length;
  const probeAll = async (list) => (await mapLimit(list, 6, async (f) => {
    const clip = await probeFile(f);
    done++;
    if (onProgress) onProgress(done, total, path.basename(f));
    if (!clip) { skipped.push({ path: f, reason: 'unreadable or empty' }); return null; }
    if (clip.duration < MIN_SECONDS) { skipped.push({ path: f, short: true, reason: `only ${clip.duration.toFixed(1)} s long` }); return null; }
    return clip;
  })).filter(Boolean);
  const clips = await probeAll(unique);
  // A preview copy is only used when the clip it is of isn't here, or can't be read. Without
  // it that camera would be missing, and nothing would say so.
  const alone = previews.filter((f) => !unique.includes(f) && !clips.some((c) => isClipOf(f, c)) && !skipped.some((s) => s.short && isClipOf(f, s)));
  total += alone.length;
  for (const c of await probeAll(alone)) clips.push({ ...c, preview: true });
  for (const f of new Set(unfinished)) skipped.push({ path: f, unfinished: true, reason: 'the camera never finished this recording, so it can\'t be played yet. Rescue footage in GORILLAGEAR Studio can often repair it' });
  return { clips, skipped };
}

let nextId = 1;
function newDevice(name, type) {
  return { id: `dev${nextId++}`, name, type, clips: [] };
}

/**
 * Groups clips into devices. Clips in one folder that come from different camera
 * bodies (model or serial differs) are split, unless shoot.json says the folder is one
 * device. The PiPrompter's original and cleaned sound are split too: they cover the same
 * moments, which one recorder can't. The user can merge or split afterwards.
 */
function groupIntoDevices(clips, root, shoot = null) {
  const groups = new Map();
  for (const c of clips) {
    const folder = path.basename(path.dirname(c.path));
    const from = root ? deviceFor(root, c.path, shoot) : { key: folder, name: folder, listed: false };
    const version = c.kind === 'audio' && soundVersion(c.path);
    const body = version ? version.version
      : !from.listed && c.kind === 'video' && (c.serial || c.model) ? `${c.model || ''}#${c.serial || ''}` : '';
    const key = `${c.kind}|${from.key}`;
    if (!groups.has(key)) groups.set(key, { kind: c.kind, folder: from.name, byBody: new Map() });
    const { byBody } = groups.get(key);
    if (!byBody.has(body)) byBody.set(body, []);
    byBody.get(body).push(c);
  }
  const devices = [];
  for (const { kind, folder, byBody } of groups.values()) {
    const split = byBody.size > 1;
    for (const [body, list] of byBody) {
      const model = list.find((c) => c.model);
      const name = split && body ? `${folder} ${(model && model.model) || body.replace('#', ' ')}`.trim() : folder;
      const dev = newDevice(name, kind === 'video' ? 'camera' : 'audio');
      dev.model = model ? model.model : null;
      dev.clips = list.sort((a, b) => a.clockStart - b.clockStart || a.name.localeCompare(b.name));
      devices.push(dev);
    }
  }
  devices.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name, undefined, { numeric: true }) : a.type === 'camera' ? -1 : 1));
  return devices;
}

const sizeOf = (f) => { try { return fs.statSync(f).size; } catch (_) { return 0; } };

async function scanFolder(root, onProgress) {
  const { clips, skipped } = await probePaths([root], onProgress);
  const shoot = readShoot(root);
  return {
    root, files: [...clips, ...skipped.filter((s) => !s.unfinished)].map((c) => ({ path: c.path, size: sizeOf(c.path) })), name: shoot.name, note: shoot.note, filmedFor: shoot.filmedFor, devices: groupIntoDevices(clips, root, shoot),
    skipped: skipped.map((s) => ({ ...s, track: deviceFor(root, s.path, shoot).name })),
  };
}

module.exports = { scanFolder, probePaths, groupIntoDevices, newDevice, mapLimit };
