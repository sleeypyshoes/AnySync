'use strict';
// Reads what Multicam noted while filming: the cuts of the live mix, for the edit to follow, and
// when a camera on a slider was turning round, so the automatic cut can keep off it.
//
// Multicam logs each of its takes, and the PiPrompter puts those logs in the shoot folder:
//
//   <shoot>/Misc/Session/takes/<take>.json
//   { format: "take", version: 1, started: { ts }, ended: { ts }, cameras: [{ id, name }],
//     events: [{ kind: "switch" or "turn", ts, camera_id, camera_name, source }, ...] }   ts in milliseconds
//
// A switch says which camera is live from then on. One with the source "start" or "on" is not a cut:
// it says which was live as the take, or live switching, began.
//
// An event of the kind "auto" says how Auto was set to choose from then on: { main: <camera id>, pace,
// swing, often: { <camera id>: word } }. The edit's own cut chooses the same way.
//
// The times are on Multicam's clock and the timeline is on another, so the logs are laid over
// the clips: Multicam's takes begin and end with a camera's recording. That is right to about a
// second. The PiPrompter's session file says when its sound files started, which is exact. Only
// that is taken out of it, as it also holds the script. A log or a camera that can't be placed
// for certain is left out, and the cut is then made as if it were not there.
const fs = require('fs');
const path = require('path');
const { readShoot, deviceFor } = require('./shootfolder');
const { RULES } = require('./autocut');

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
    const events = (kind) => (Array.isArray(log.events) ? log.events : [])
      .filter((e) => e && e.kind === kind && number(e.ts) != null)
      .map((e) => ({ at: e.ts / 1000, id: typeof e.camera_id === 'string' ? e.camera_id : '', name: plain(e.camera_name), cut: e.source !== 'start' && e.source !== 'on' }))
      .sort((a, b) => a.at - b.at);
    const switches = events('switch');
    const rules = (Array.isArray(log.events) ? log.events : []).filter((e) => e && e.kind === 'auto' && number(e.ts) != null).sort((a, b) => a.ts - b.ts).pop() || null;
    // live switching that was on but never used is not a mix
    return { start: start / 1000, end: end / 1000, turns: events('turn'), switches: switches.some((e) => e.cut) ? switches : [], rules };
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

/** When the PiPrompter's sounds started, by its own clock: [{ started, seconds }]. */
function promptersSounds(root) {
  const folder = path.join(root, 'Misc', 'Session');
  let names = [];
  try { names = fs.readdirSync(folder).filter((n) => /^session_.*\.json$/i.test(n)); } catch (_) { return []; }
  return names.flatMap((n) => {
    try {
      const file = path.join(folder, n);
      if (fs.statSync(file).size > 20 * 1024 * 1024) return [];
      const { masters } = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
      return (Array.isArray(masters) ? masters : []).filter((m) => m && number(m.started) != null && number(m.seconds) != null).map((m) => ({ started: m.started, seconds: m.seconds }));
    } catch (_) {
      return [];   // the error itself can quote the script, so it goes no further
    }
  });
}

/** The same shift, exactly, from the PiPrompter's sounds; the rough one where they don't bear it out. */
function exactShift(rough, root, sounds, clocks) {
  const apart = clocks.length === 1 ? clocks[0] / 1000 : 0;   // from Multicam's clock to the PiPrompter's
  const found = [];
  for (const m of promptersSounds(root)) for (const c of sounds) {
    const shift = c.start - m.started + apart;
    if (Math.abs(c.duration - m.seconds) < 0.5 && Math.abs(shift - rough) <= EDGE) found.push(shift);
  }
  return found.length ? median(found) : rough;
}

/**
 * What the take logs say, in seconds on the timeline. clips: the synced clips.
 *   turns   Map of deviceId -> the moments its camera turned
 *   live    [{ deviceId, start, end }], in order: the live mix. Where its camera can't be told there is none
 *   rules   how Auto was set at the end of the last take: { main: deviceId | null, pace, swing, often: Map of deviceId -> word }, or null
 */
function readTakeLogs(clips) {
  const turns = new Map(), live = [];
  let rules = null, newest = -Infinity;
  const films = clips.filter((c) => c.kind === 'video');
  for (const { root, logs } of findLogs(films.map((c) => c.path))) {
    if (!logs.some((l) => l.turns.length || l.switches.length || l.rules)) continue;
    const inside = (c) => !path.relative(root, c.path).startsWith('..');
    const here = films.filter(inside);
    const shoot = readShoot(root);
    const devices = new Map();
    for (const c of here) if (!devices.has(c.deviceId)) { const d = deviceFor(root, c.path, shoot); devices.set(c.deviceId, { id: d.id, name: plain(d.name) }); }
    const one = (test) => { const hits = [...devices].filter(([, d]) => test(d)); return hits.length === 1 ? hits[0][0] : null; };
    const deviceOf = (e) => (e.id && one((d) => d.id === e.id)) || (e.name && one((d) => d.name === e.name)) || null;
    for (const log of logs) {
      if (!log.rules || log.start <= newest) continue;      // these need no clock
      newest = log.start;
      const { main, pace, swing, often } = log.rules, known = (table, word) => typeof word === 'string' && Object.hasOwn(table, word);
      const byId = (id) => (typeof id === 'string' && id && one((d) => d.id === id)) || null;
      rules = {
        main: byId(main), pace: known(RULES.paces, pace) ? pace : 'normal', swing: number(swing) != null && swing >= 0 && swing <= 100 ? swing : RULES.swing,
        often: new Map(Object.entries(often && typeof often === 'object' ? often : {}).map(([id, word]) => [byId(id), word]).filter(([id, word]) => id && known(RULES.often, word))),
      };
    }
    const rough = clockShift(logs, here);
    if (rough == null) continue;
    const shift = exactShift(rough, root, clips.filter((c) => c.kind !== 'video' && inside(c)), shoot.clocks);
    for (const log of logs) {
      for (const t of log.turns) {
        const device = deviceOf(t);
        if (!device) continue;
        if (!turns.has(device)) turns.set(device, []);
        turns.get(device).push(t.at + shift);
      }
      log.switches.forEach((s, i) => {
        const deviceId = deviceOf(s), end = i + 1 < log.switches.length ? log.switches[i + 1].at : log.end;
        if (deviceId && end > s.at) live.push({ deviceId, start: s.at + shift, end: end + shift });
      });
    }
  }
  return { turns, live: live.sort((a, b) => a.start - b.start), rules };
}

module.exports = { readTakeLogs };
