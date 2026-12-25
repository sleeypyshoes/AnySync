'use strict';
// The thorough search, for clips the quick one could not place.
//
// The quick search tries a few clips of each device and trusts the device's clock for the rest. That fails when only
// a few clips overlap anything, or when the clock says nothing (glasses and phones often stamp a clip with the time it
// was copied over). Here every clip is searched for by itself: all of its sound, against all of every other recording,
// with no regard for clocks.
//
// Most clips searched like this really were recorded on their own, so a match has to prove itself: it must stand out
// from every other place in that recording, and each half of it, searched for separately, must land on the same moment.
const { correlate } = require('./correlate');
const { FRAME_RATE } = require('./audio');

const WINDOW = 300 * FRAME_RATE;     // longer sound is searched for in pieces this long
const MIN_HALF = 5 * FRAME_RATE;
const MIN_Z = 10, MIN_RATIO = 1.5, MIN_SCORE = 0.07;
const SAME = 0.15;                   // seconds two halves may disagree
const NEARBY_Z = 8, NEARBY_RATIO = 1.3;   // enough when only a stretch of the recording is searched
const PLENTY = 20;                   // a match this strong needs no comparing with the others

/**
 * Where `probe` (frames from..from+len) sits in `ref`, in ref frames, when both of its halves say so too. Or null.
 * lagMin, lagMax: look only there, for clips whose neighbours are known.
 */
function certain(probe, from, len, ref, lagMin = -Infinity, lagMax = Infinity) {
  const nearby = Number.isFinite(lagMin);
  const m = correlate(probe, from, len, ref, lagMin, lagMax);
  if (!m || m.score < MIN_SCORE || m.z < (nearby ? NEARBY_Z : MIN_Z) || m.ratio < (nearby ? NEARBY_RATIO : MIN_RATIO)) return null;
  // only the part the other recording covers can agree
  const a = from + Math.max(0, Math.ceil(-m.lag)), b = from + Math.min(len, Math.floor(ref.frames - m.lag));
  const half = Math.floor((b - a) / 2);
  if (half < MIN_HALF) return null;
  for (const start of [a, a + half]) {
    const h = correlate(probe, start, half, ref, lagMin + start - from, lagMax + start - from);
    if (!h || Math.abs(h.lag - (m.lag + start - from)) > SAME * FRAME_RATE) return null;
  }
  return m;
}

/**
 * Searches for one clip in the given recordings ([{ clip, start }], placed on the timeline).
 * breathe: awaited between recordings, so the sync can be paused or stopped.
 * Returns { start, score, z, to } for the best certain match, or null.
 */
async function findWholeClip(c, placed, breathe = async () => {}) {
  let best = null;
  for (const q of placed) {
    await breathe();
    // the shorter of the two is the one searched for: the longer can't fit inside it
    const [probe, ref] = c.feats.frames <= q.feats.frames ? [c, q] : [q, c];
    const total = probe.feats.frames;
    const pieces = Math.max(1, Math.round(total / WINDOW)), size = Math.floor(total / pieces);
    for (let i = 0; i < pieces; i++) {
      const m = certain(probe.feats, i * size, size, ref.feats);
      if (!m || (best && m.z <= best.z)) continue;
      const lead = (m.lag - i * size) / FRAME_RATE;     // where the probe starts in the other one
      best = { start: probe === c ? q.start + lead : q.start - lead, score: m.score, z: m.z, to: q };
    }
    if (best && best.z >= PLENTY) break;
  }
  return best;
}

/** Searches for all of a clip where it would start between two times, in the given recordings. Like findWholeClip. */
function findBetween(c, placed, from, to) {
  let best = null;
  for (const q of placed) {
    const m = certain(c.feats, 0, c.feats.frames, q.feats, (from - q.start) * FRAME_RATE, (to - q.start) * FRAME_RATE);
    if (m && (!best || m.z > best.z)) best = { start: q.start + m.lag / FRAME_RATE, score: m.score, z: m.z, to: q };
  }
  return best;
}

/** When a file's name says it was made, like CAM_20260824-123005.mp4: seconds, or null. */
function nameTime(name) {
  const m = /(20\d\d)(\d\d)(\d\d)[-_T ]?([01]\d|2[0-3])([0-5]\d)([0-5]\d)(?!\d)/.exec(name);
  return m && +m[2] >= 1 && +m[2] <= 12 && +m[3] >= 1 && +m[3] <= 31 ? new Date(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime() / 1000 : null;
}

/**
 * A guess at where a device's other clips go, from the ones that were found: by the times in the file names, which can
 * be right when the clock inside the files is not. Some devices put the time a clip began in its name and some the time
 * it ended, so whichever agrees with the found clips is used. Returns a function (clip) => start, or null.
 */
function guessFromNames(found, tolerance) {
  const named = found.filter((c) => nameTime(c.name) != null);
  if (named.length < 2) return null;
  let best = null;
  for (const end of [0, 1]) {
    const off = named.map((c) => c.start + end * c.duration - nameTime(c.name)).sort((a, b) => a - b);
    const spread = off[off.length - 1] - off[0];
    if (spread <= tolerance && (!best || spread < best.spread)) best = { end, spread, off: off[off.length >> 1] };
  }
  return best && ((c) => (nameTime(c.name) == null ? null : nameTime(c.name) + best.off - best.end * c.duration));
}

/**
 * Clips in the order of the times or numbers in their names, or null when the names don't give one: no numbers, or the
 * same one twice. A camera that passed 9999 starts again at 1.
 */
function nameOrder(clips) {
  const keys = clips.map((c) => { const n = /(\d+)(?!.*\d)/.exec(c.name.replace(/\.\w+$/, '')); return nameTime(c.name) ?? (n ? Number(n[1]) : NaN); });
  if (keys.some((k) => !Number.isFinite(k)) || new Set(keys).size < keys.length) return null;
  const wraps = Math.max(...keys) <= 9999 && Math.max(...keys) - Math.min(...keys) > 5000;
  return clips.map((c, i) => [c, wraps && keys[i] < 5000 ? keys[i] + 10000 : keys[i]]).sort((a, b) => a[1] - b[1]).map(([c]) => c);
}

module.exports = { findWholeClip, findBetween, certain, nameTime, nameOrder, guessFromNames };
