'use strict';
// Finds when a camera on a slider was turning round, so the automatic cut can keep off it.
//
// Multicam logs each of its takes, and the PiPrompter puts those logs in the shoot folder:
//
//   <shoot>/Misc/Session/takes/<take>.json
//   { format: "take", version: 1, started: { ts }, ended: { ts }, cameras: [{ id, name }],
//     events: [{ kind: "turn", ts, camera_id, camera_name }, ...] }       ts in milliseconds
//
// The times are on Multicam's clock and the timeline is on another, so the logs are laid over
// the clips: Multicam's takes begin and end with a camera's recording. A log or a camera that
// can't be placed for certain is left out, and the cut is then made as if it were not there.
const fs = require('fs');
const path = require('path');
const { readShoot, deviceFor } = require('./shootfolder');

const VERSION = 1;                       // the newest take log this can read
const MAX_BYTES = 8 * 1024 * 1024;
const MAX_LEVELS = 6;                    // how far above a clip its shoot folder can be
const EDGE = 3;                          // seconds a camera may start or stop from when Multicam says
const SAME_CLOCK = 60;                   // clocks this near are right, so the nearest match is the true one

const number = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const plain = (v) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().toLowerCase() : '');
const median = (xs) => { const s = [...xs].sort((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

function readLog(file) {
  try {
    if (fs.statSync(file).size > MAX_BYTES) return null;
    const log = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    if (!log || (log.format || 'take') !== 'take' || Number(log.version || 1) > VERSION) return null;
    const start = number(log.started && log.started.ts), end = number(log.ended && log.ended.ts);
    if (start == null || end == null || end <= start) return null;
    const turns = (Array.isArray(log.events) ? log.events : [])
      .filter((e) => e && e.kind === 'turn' && number(e.ts) != null)
      .map((e) => ({ at: e.ts / 1000, id: typeof e.camera_id === 'string' ? e.camera_id : '', name: plain(e.camera_name) }));
    return { start: start / 1000, end: end / 1000, turns };
  } catch (_) {
    return null;
  }
}

/** The shoot folders above these files that hold take logs: [{ root, logs }]. */
function findLogs(files) {
  const found = [], seen = new Set();
  for (const file of files) {
    let dir = path.dirname(file);
    for (let i = 0; i < MAX_LEVELS && !seen.has(dir); i++) {
      seen.add(dir);
      const folder = path.join(dir, 'Misc', 'Session', 'takes');
      let names = [];
      try { names = fs.readdirSync(folder).filter((n) => /\.json$/i.test(n)).sort(); } catch (_) { /* no logs here */ }
      const logs = names.map((n) => readLog(path.join(folder, n))).filter(Boolean);
      if (logs.length) found.push({ root: dir, logs });
      dir = path.dirname(dir);
    }
  }
  return found;
}

/**
 * Seconds to add to Multicam's clock to be on the timeline, or null if that can't be told.
 * It is the shift that puts the most takes on recordings that start and end with them.
 */
function clockShift(logs, clips) {
  const starts = clips.map((c) => c.start), ends = clips.map((c) => c.start + c.duration);
  const nearest = (list, t) => list.reduce((best, x) => (best == null || Math.abs(x - t) < Math.abs(best - t) ? x : best), null);
  const tried = [];
  for (const log of logs) for (const s of starts) {
    const off = [];
    let fits = 0;
    for (const l of logs) {
      const from = l.start + s - log.start, to = l.end + s - log.start;
      const a = nearest(starts, from) - from, b = nearest(ends, to) - to;
      if (Math.abs(a) <= EDGE && Math.abs(b) <= EDGE) { fits++; off.push(a); }
    }
    if (fits) tried.push({ fits, shift: s - log.start + median(off) });
  }
  if (!tried.length) return null;
  const most = Math.max(...tried.map((t) => t.fits));
  const best = tried.filter((t) => t.fits === most).sort((a, b) => Math.abs(a.shift) - Math.abs(b.shift));
  const oneAnswer = best.every((t) => Math.abs(t.shift - best[0].shift) <= 2 * EDGE);
  return oneAnswer || Math.abs(best[0].shift) <= SAME_CLOCK ? best[0].shift : null;
}

/** Map of deviceId -> the moments its camera turned, in seconds on the timeline. clips: the synced video clips. */
function findTurns(clips) {
  const turns = new Map();
  for (const { root, logs } of findLogs(clips.map((c) => c.path))) {
    if (!logs.some((l) => l.turns.length)) continue;
    const here = clips.filter((c) => !path.relative(root, c.path).startsWith('..'));
    const shift = clockShift(logs, here);
    if (shift == null) continue;
    const shoot = readShoot(root);
    const devices = new Map();
    for (const c of here) if (!devices.has(c.deviceId)) { const d = deviceFor(root, c.path, shoot); devices.set(c.deviceId, { id: d.id, name: plain(d.name) }); }
    const one = (test) => { const hits = [...devices].filter(([, d]) => test(d)); return hits.length === 1 ? hits[0][0] : null; };
    for (const t of logs.flatMap((l) => l.turns)) {
      const device = (t.id && one((d) => d.id === t.id)) || (t.name && one((d) => d.name === t.name));
      if (!device) continue;
      if (!turns.has(device)) turns.set(device, []);
      turns.get(device).push(t.at + shift);
    }
  }
  return turns;
}

module.exports = { findTurns };
