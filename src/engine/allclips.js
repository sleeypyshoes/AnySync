'use strict';
// The "All clips" timeline: every camera file of the shoot in the order it was filmed, whatever the sync made of
// it, with any recorder that was running underneath. It is what goes to somebody who has to see everything, so
// no clip is ever left off it or cut short. Clips that were not matched by sound sit where their clock says, and are marked.
//
// Clips that were filmed at the same moment make a stretch, each camera on its own track. Stretches follow each other
// with a second between them.
const { lesserVersions } = require('./soundversions');
const { piecesOf } = require('./pieces');

const GAP_SECONDS = 1;
const NUDGE_SECONDS = 2;     // a clock can be out by this much: clips of one camera that overlap by less are put end to end
const COVERED_SECONDS = 0.1; // of a clip a recorder may miss, and its own sound is still switched off

const usable = (x) => x != null && Number.isFinite(x);

/** When a clip that was not placed by the sync was filmed, in the time of the timeline, or null when nothing says. */
function timeOf(c, device) {
  if (usable(c.start)) return c.start;
  if (device && usable(device.offset) && usable(c.deviceTime)) return c.deviceTime + device.offset;
  if (!usable(c.clockStart)) return null;
  return c.clockStart + (device && usable(device.clockDifference) ? device.clockDifference : 0);
}

/** How a clip that was not matched by sound is marked: { mark, note }, or null for one that was. */
function markFor(c, silent) {
  const why = [c.check, c.reason].filter(Boolean).join('. ');
  const say = (mark, text) => ({ mark, note: [text, why].filter(Boolean).join('. ') });
  if (c.status === 'slowmo') return say('Slow motion', 'Slow motion, so not synced: placed by time, without the recorders');
  if (c.status === 'estimated') return c.uncertain ? say('Check sync', `Check the sync: placed by ${c.method}`) : say('Placed by time', `Not matched by sound: placed by ${c.method}`);
  if (c.status !== 'confirmed') return say('Placed by time', 'Not matched by sound: placed by time');
  return silent ? say('Placed by time', 'This clip has no usable sound: placed by the camera\'s clock') : null;
}

/** The items of the timeline, in frames, or null for a shoot with no pictures. tracks are buildTimelines'. */
function allClips(result, tracks, fps) {
  const cameras = result.clips.filter((c) => c.kind === 'video');
  if (!cameras.length) return null;
  const F = (sec) => Math.round(sec * fps), frame = 1 / fps;
  const deviceOf = new Map(result.devices.map((d) => [d.id, d]));
  const byName = (a, b) => a.c.name.localeCompare(b.c.name, undefined, { numeric: true });

  // ---- where each clip goes in time. Those matched by sound first: the others fit in around them
  const rank = (c) => (c.status === 'confirmed' ? 0 : c.status === 'estimated' ? 1 : 2);
  const placed = [], apart = [];
  const films = cameras.map((c) => ({ c, at: timeOf(c, deviceOf.get(c.deviceId)) }));
  for (const f of films.sort((a, b) => rank(a.c) - rank(b.c) || (a.at ?? Infinity) - (b.at ?? Infinity) || byName(a, b))) {
    if (f.at == null || f.c.status === 'slowmo') { apart.push(f); continue; }
    const same = placed.filter((p) => p.c.deviceId === f.c.deviceId);
    const clash = (at) => same.filter((p) => at < p.at + p.c.duration - frame && at + f.c.duration > p.at + frame);
    let hits = clash(f.at);
    if (hits.length === 1 && rank(f.c) > 0) {
      const p = hits[0], after = p.at + p.c.duration, before = p.at - f.c.duration;
      const near = [after, before].filter((at) => Math.abs(at - f.at) <= NUDGE_SECONDS).sort((x, y) => Math.abs(x - f.at) - Math.abs(y - f.at));
      const at = near.find((x) => !clash(x).length);
      if (at != null) { f.at = at; hits = []; }
    }
    // one camera can't film two clips at once: what doesn't fit gets a stretch of its own
    if (hits.length) apart.push(f); else placed.push(f);
  }

  // ---- stretches, in the order they were filmed
  const stretches = [];
  for (const f of placed.sort((a, b) => a.at - b.at)) {
    const last = stretches[stretches.length - 1], end = f.at + f.c.duration;
    if (last && f.at <= last.end + frame) { last.films.push(f); last.end = Math.max(last.end, end); }
    else stretches.push({ start: f.at, end, films: [f], from: f.at, then: -Infinity });
  }
  const own = apart.map((f) => {
    const during = f.at == null ? null : stretches.find((s) => s.start <= f.at && f.at < s.end);
    return { start: f.at ?? 0, end: (f.at ?? 0) + f.c.duration, films: [f], alone: true, from: during ? during.from : f.at ?? Infinity, then: f.at ?? Infinity };
  });
  const order = [...stretches, ...own].sort((a, b) => (a.from === b.from ? 0 : a.from - b.from) || (a.then === b.then ? 0 : a.then - b.then) || byName(a.films[0], b.films[0]));

  // ---- lay them out
  const sounds = result.clips.filter((c) => c.kind !== 'video' && usable(c.start) && (c.status === 'confirmed' || c.status === 'estimated')).flatMap(piecesOf);
  const lesser = lesserVersions(sounds.map((p) => p.clip.path));
  const items = [];
  let cursor = 0;
  for (const s of order) {
    const under = s.alone ? [] : sounds.filter((p) => p.start < s.end && p.start + p.duration > s.start);
    const heard = under.filter((p) => p.clip.usableAudio !== false && !lesser.has(p.clip.path)).map((p) => [p.start, p.start + p.duration]).sort((a, b) => a[0] - b[0]);
    const covered = (a, b) => {
      let missed = 0, to = a;
      for (const [x, y] of heard) { if (x > to) missed += Math.min(x, b) - to; to = Math.max(to, Math.min(y, b)); if (to >= b) break; }
      return missed + Math.max(0, b - to) <= COVERED_SECONDS;
    };
    let length = 1;
    for (const tr of tracks) {
      let prev = null;
      const put = (item) => {
        if (prev && item.startF < prev.startF + prev.durF) {   // a frame, from rounding
          if (item.clip.kind === 'video') item.startF = prev.startF + prev.durF;
          else prev.durF = Math.max(1, item.startF - prev.startF);
        }
        items.push(item); prev = item;
        if (item.clip.kind === 'video') length = Math.max(length, item.startF - cursor + item.durF);
      };
      for (const { c, at } of s.films.filter((f) => f.c.deviceId === tr.deviceId).sort((a, b) => a.at - b.at)) {
        const beside = under.length || s.films.some((f) => f.c !== c && f.at < at + c.duration && f.at + f.c.duration > at);
        const marked = markFor(c, c.usableAudio === false && !c.pinned && !!beside);
        put({ clip: c, deviceId: c.deviceId, startF: cursor + F(at - s.start), durF: Math.max(1, F(c.duration)), inSec: 0,
          flag: marked ? 'estimated' : null, uncertain: !!c.uncertain, mark: marked && marked.mark, note: marked && marked.note,
          ...(c.hasAudio && !marked && covered(at, at + c.duration) ? { audioOff: true } : {}) });
      }
      for (const { clip: c, start, inSec, duration } of under.filter((p) => p.clip.deviceId === tr.deviceId).sort((a, b) => a.start - b.start)) {
        const a = Math.max(s.start, start), b = Math.min(s.end, start + duration);
        if (b - a < frame) continue;
        const marked = markFor(c, false);
        put({ clip: c, deviceId: c.deviceId, startF: cursor + F(a - s.start), durF: Math.max(1, F(b - a)), inSec: inSec + a - start,
          flag: marked ? 'estimated' : null, uncertain: !!c.uncertain, mark: marked && marked.mark, note: marked && marked.note, ...(lesser.has(c.path) ? { audioOff: true } : {}) });
      }
    }
    cursor += length + Math.round(GAP_SECONDS * fps);
  }
  return items;
}

module.exports = { allClips, timeOf };
