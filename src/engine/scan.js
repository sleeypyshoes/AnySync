'use strict';
// Walks a shoot folder and makes a first guess at the tracks: one per device.
const fs = require('fs');
const path = require('path');
const { probeFile, kindOf } = require('./probe');

const SKIP_DIRS = /^(\.|__MACOSX$|\$RECYCLE\.BIN$|System Volume Information$|Adobe Premiere Pro Auto-Save$|Adobe Premiere Pro Audio Previews$|Adobe Premiere Pro Video Previews$|Proxies?$|Proxy$|CacheClip$|Render Files$|\.Trashes$|THMBNL$|TAKE$|GENERAL$)/i;
const PROXY_FILE = /(_proxy|_prx|\.lrv$|S03\.MP4$)/i;
const MIN_SECONDS = 2.5; // shorter than this is a mic test or a mis-press

function walk(dir, out, depth = 0) {
  if (depth > 8) return;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (!SKIP_DIRS.test(e.name)) walk(full, out, depth + 1);
    } else if (e.isFile() && !e.name.startsWith('._') && kindOf(e.name) && !PROXY_FILE.test(e.name)) {
      out.push(full);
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

/** Probes a list of files or folders and returns clip records plus what was skipped. */
async function probePaths(paths, onProgress) {
  const files = [];
  for (const p of paths) {
    let st;
    try { st = fs.statSync(p); } catch (_) { continue; }
    if (st.isDirectory()) walk(p, files);
    else if (kindOf(p)) files.push(p);
  }
  const unique = [...new Set(files)].sort();
  let done = 0;
  const skipped = [];
  const clips = (await mapLimit(unique, 6, async (f) => {
    const clip = await probeFile(f);
    done++;
    if (onProgress) onProgress(done, unique.length, path.basename(f));
    if (!clip) { skipped.push({ path: f, reason: 'unreadable or empty' }); return null; }
    if (clip.duration < MIN_SECONDS) { skipped.push({ path: f, reason: `only ${clip.duration.toFixed(1)} s long` }); return null; }
    return clip;
  })).filter(Boolean);
  return { clips, skipped };
}

/** The folder that names a clip's device: the first folder under the root that differs between clips. */
function deviceFolder(root, file) {
  const rel = path.relative(root, path.dirname(file));
  if (!rel || rel.startsWith('..')) return path.basename(path.dirname(file));
  const parts = rel.split(path.sep);
  // Camera cards bury clips in fixed folders; name the device after the folder above them.
  const cardDirs = /^(PRIVATE|M4ROOT|CLIP|DCIM|AVCHD|BDMV|STREAM|CONTENTS|XDROOT|\d{3}[A-Z_0-9]{5})$/i;
  const meaningful = parts.filter((p) => !cardDirs.test(p));
  return meaningful[0] || parts[0];
}

let nextId = 1;
function newDevice(name, type) {
  return { id: `dev${nextId++}`, name, type, clips: [] };
}

/**
 * Groups clips into devices. Clips in one folder that come from different camera
 * bodies (model or serial differs) are split; the user can merge or split afterwards.
 */
function groupIntoDevices(clips, root) {
  const groups = new Map();
  for (const c of clips) {
    const folder = root ? deviceFolder(root, c.path) : path.basename(path.dirname(c.path));
    const body = c.kind === 'video' && (c.serial || c.model) ? `${c.model || ''}#${c.serial || ''}` : '';
    const key = `${c.kind}|${folder}`;
    if (!groups.has(key)) groups.set(key, new Map());
    const byBody = groups.get(key);
    if (!byBody.has(body)) byBody.set(body, []);
    byBody.get(body).push(c);
  }
  const devices = [];
  for (const [key, byBody] of groups) {
    const [kind, folder] = key.split('|');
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

async function scanFolder(root, onProgress) {
  const { clips, skipped } = await probePaths([root], onProgress);
  return { root, devices: groupIntoDevices(clips, root), skipped };
}

module.exports = { scanFolder, probePaths, groupIntoDevices, newDevice, mapLimit };
