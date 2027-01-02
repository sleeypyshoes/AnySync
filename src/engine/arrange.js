'use strict';
// The tracks of a shoot arranged with no window, as the Tracks tab does by hand: named, split, put together, left out, given a
// clock offset or the positions of a timeline that was synced already. A folder of footage keeps it in its SYNCS folder, as
// AnySync/tracks.json, with every path relative to the folder. AnySync's own shoots keep it themselves (savedshoots.js).
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { readAnchors } = require('./anchors');
const { writeWhole } = require('./jobs');
const { syncFileOf, toRelative, toAbsolute } = require('./syncfile');

const VERSION = 1;
const MOST = 200;
const fileOf = (root) => path.join(path.dirname(syncFileOf(root)), 'tracks.json');
const cleanName = (v) => (typeof v === 'string' ? v.replace(/[\s\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 80) : '');
const same = (a, b) => a.toLowerCase() === b.toLowerCase();
const byTime = (a, b) => a.clockStart - b.clockStart || a.name.localeCompare(b.name);

/** "8:43:47", "-459" or "1:20.5" as seconds; null for nothing. Throws on anything else. */
function offsetSeconds(text) {
  const t = String(text == null ? '' : text).trim();
  if (!t) return null;
  const m = /^([+-])?(?:(?:(\d+):)?(\d+):)?(\d+(?:\.\d+)?)$/.exec(t);
  if (!m) throw new Error(`“${t.slice(0, 40)}” isn't a clock offset. Use seconds or H:MM:SS, such as 8:43:47 or -12.5.`);
  const s = Number(m[2] || 0) * 3600 + Number(m[3] || 0) * 60 + Number(m[4]);
  return m[1] === '-' ? -s : s;
}

// ---------- kept with a folder of footage

/** What is kept for a folder, or null. A file that can't be read counts as none, and note says so. */
function readArrangement(root) {
  const file = fileOf(root);
  if (!fs.existsSync(file)) return null;
  try {
    const d = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (d.format !== 'tracks' || Number(d.version) > VERSION || !Array.isArray(d.tracks)) throw new Error('not one');
    return d;
  } catch (_) { return { tracks: [], left_out: [], positions: null, note: 'The track arrangement kept for that folder could not be read, so the tracks are as AnySync finds them.' }; }
}

/** { devices: [{ id, name, type, clips, offset }], leftOut: [clip], positions }, of what a scan found and what is kept. */
function arranged(root, devices, kept) {
  const plain = devices.map((d) => ({ ...d, offset: '' }));
  if (!kept || !kept.tracks.length) return { devices: plain, leftOut: [], positions: (kept && kept.positions) || null };
  const clips = new Map(), from = new Map();
  for (const d of plain) for (const c of d.clips) { const rel = toRelative(root, c.path); clips.set(rel, c); from.set(c, d); }
  const take = (rel) => { const c = clips.get(rel); clips.delete(rel); return c; };
  const list = (v) => (Array.isArray(v) ? v : []);
  const out = kept.tracks.map((t, i) => ({ id: `track${i + 1}`, name: cleanName(t.name) || `Track ${i + 1}`, type: t.kind === 'sound' ? 'audio' : 'camera', offset: typeof t.offset === 'string' ? t.offset : '', clips: list(t.files).map(take).filter(Boolean) }));
  const leftOut = list(kept.left_out).map(take).filter(Boolean);
  const before = new Map(out.map((t) => [t, new Set(t.clips)]));
  for (const c of clips.values()) {      // added to the folder since: beside the files it lies with, else with its camera's or recorder's
    const d = from.get(c), dir = path.dirname(c.path);
    const has = (ok) => out.filter((t) => t.type === d.type && [...(before.get(t) || t.clips)].some(ok));
    const near = has((o) => path.dirname(o.path) === dir), kin = has((o) => from.get(o) === d);
    let t = near.length ? near[0] : kin.length === 1 ? kin[0] : null;
    if (!t) { t = { ...d, offset: '', name: freeName(out, d.name), clips: [] }; out.push(t); }
    t.clips.push(c);
  }
  for (const t of out) t.clips.sort(byTime);
  return { devices: out.filter((t) => t.clips.length), leftOut, positions: kept.positions || null };
}

function writeArrangement(root, state) {
  const rel = (list) => list.map((c) => toRelative(root, c.path)).filter(Boolean);
  writeWhole(fileOf(root), JSON.stringify({
    format: 'tracks', version: VERSION,
    tracks: state.devices.map((d) => ({ name: d.name, kind: d.type === 'audio' ? 'sound' : 'camera', offset: d.offset || '', files: rel(d.clips) })),
    left_out: rel(state.leftOut), positions: state.positions || null,
  }, null, 1));
}

/** Tells one arrangement from another, so that a sync made from an earlier one isn't used. */
const signature = (kept) => (kept && !kept.note ? crypto.createHash('sha1').update(JSON.stringify([kept.tracks, kept.left_out, kept.positions])).digest('hex').slice(0, 16) : null);

// ---------- changing it

const freeName = (devices, name) => { for (let n = 1; ; n++) { const want = n > 1 ? `${name} ${n}` : name; if (!devices.some((d) => same(d.name, want))) return want; } };

function trackOf(state, name) {
  const hits = state.devices.filter((d) => same(d.name, String(name || '').trim()));
  if (hits.length === 1) return hits[0];
  if (hits.length) throw new Error(`Two tracks are called ${name}. Rename one in AnySync first.`);
  throw new Error(`There is no track called ${cleanName(name) || 'that'}. The tracks are ${state.devices.map((d) => d.name).join(', ')}.`);
}
/** A name for a track that no other has. */
function newName(state, name, own) {
  const n = cleanName(name);
  if (!n) throw new Error('Give the track a name.');
  if (state.devices.some((d) => d !== own && same(d.name, n))) throw new Error(`There is a track called ${n} already.`);
  return n;
}
/** The clips of a list that a file's name, its path, or a folder's path stands for. */
function clipsOf(list, root, name) {
  const want = String(name || '').trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const paths = (c) => [c.path, (root && toRelative(root, c.path)) || ''].map((p) => p.replace(/\\/g, '/').toLowerCase());
  const exact = list.filter((c) => paths(c).includes(want));
  if (exact.length) return exact;
  const inside = want ? list.filter((c) => paths(c).some((p) => p.startsWith(`${want}/`))) : [];
  if (inside.length) return inside;
  const named = list.filter((c) => c.name.toLowerCase() === want);
  if (named.length > 1) throw new Error(`${named.length} files are called ${name}. Give the path of the one you mean.`);
  if (!named.length) throw new Error(`No file or folder there is called ${cleanName(name) || 'that'}.`);
  return named;
}
const pick = (list, root, names) => { const hit = new Set(names.flatMap((n) => clipsOf(list, root, n))); return list.filter((c) => hit.has(c)); };

/** A track's clips by the first folder in which they part, as [folder, clips]. */
function byFolder(clips) {
  const dirs = clips.map((c) => path.dirname(c.path).split(/[\\/]+/));
  let at = 0;
  while (dirs.every((d) => d.length > at && d[at] === dirs[0][at])) at++;
  const groups = new Map();
  clips.forEach((c, i) => { const k = dirs[i][at] || ''; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(c); });
  return [...groups];
}

/**
 * Makes changes to the tracks, in order: all of them or, when one can't be made, none (it throws, with a sentence for the person).
 *   { do: 'rename', track, name }      { do: 'merge', track, into }      { do: 'offset', track, offset: '8:43:47' | '' }
 *   { do: 'split', track }             one track for each folder in it
 *   { do: 'split', track, files, name } those files, or a folder's, as a track of their own
 *   { do: 'leave_out', track | files } { do: 'put_back', files? }        everything that was left out, or those files
 * Returns the new state. The one passed in is not changed.
 */
function changeTracks(was, changes, root) {
  if (!Array.isArray(changes) || !changes.length || changes.length > MOST) throw new Error(`Give between 1 and ${MOST} changes.`);
  const state = { ...was, devices: was.devices.map((d) => ({ ...d, clips: d.clips.slice() })), leftOut: was.leftOut.slice() };
  let n = 0;
  const made = (name, type, clips) => { state.devices.push({ id: `new${Date.now().toString(36)}${++n}`, name, type, offset: '', clips: clips.slice().sort(byTime) }); };
  const without = (d, clips) => { const gone = new Set(clips); d.clips = d.clips.filter((c) => !gone.has(c)); };
  const one = (c) => {
    const files = Array.isArray(c.files) && c.files.length ? c.files : null;
    switch (c.do) {
      case 'rename': { const d = trackOf(state, c.track); d.name = newName(state, c.name, d); break; }
      case 'offset': { const d = trackOf(state, c.track); offsetSeconds(c.offset); d.offset = String(c.offset == null ? '' : c.offset).trim(); break; }
      case 'merge': {
        const d = trackOf(state, c.track), into = trackOf(state, c.into);
        if (d === into) throw new Error('That is the same track twice.');
        if (d.type !== into.type) throw new Error(`${d.name} and ${into.name} can't be one track: one is a camera and the other a sound recorder.`);
        into.clips = [...into.clips, ...d.clips].sort(byTime); d.clips = [];
        break;
      }
      case 'split': {
        const d = trackOf(state, c.track);
        if (files) {
          const clips = pick(d.clips, root, files);
          if (clips.length === d.clips.length) throw new Error(`That is everything on ${d.name}. Rename it instead.`);
          const name = newName(state, c.name);
          without(d, clips); made(name, d.type, clips);
          break;
        }
        const groups = byFolder(d.clips);
        if (groups.length < 2) throw new Error(`Everything on ${d.name} is in one folder. Say which files go on a track of their own.`);
        const { type, name } = d;
        state.devices = state.devices.filter((x) => x !== d);
        for (const [folder, clips] of groups) made(freeName(state.devices, cleanName(folder) || name), type, clips);
        break;
      }
      case 'leave_out': {
        const clips = files ? pick((c.track ? [trackOf(state, c.track)] : state.devices).flatMap((d) => d.clips), root, files) : trackOf(state, c.track).clips.slice();
        for (const d of state.devices) without(d, clips);
        state.leftOut.push(...clips);
        break;
      }
      case 'put_back': {
        const clips = files ? pick(state.leftOut, root, files) : state.leftOut.slice();
        if (!clips.length) throw new Error('Nothing has been left out.');
        state.leftOut = state.leftOut.filter((x) => !clips.includes(x));
        const groups = new Map();
        for (const x of clips) { const k = `${x.kind}|${path.dirname(x.path)}`; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(x); }
        for (const [, list] of groups) {
          const type = list[0].kind === 'video' ? 'camera' : 'audio', dir = path.dirname(list[0].path);
          const d = state.devices.find((t) => t.type === type && t.clips.some((o) => path.dirname(o.path) === dir));
          if (d) d.clips = [...d.clips, ...list].sort(byTime); else made(freeName(state.devices, cleanName(path.basename(dir)) || 'Track'), type, list);
        }
        break;
      }
      default: throw new Error('A change is rename, split, merge, leave_out, put_back or offset.');
    }
    state.devices = state.devices.filter((d) => d.clips.length);
  };
  changes.forEach((c, i) => { try { one(c || {}); } catch (e) { throw new Error(`Change ${i + 1}: ${e.message} Nothing was changed.`); } });
  if (!state.devices.length) throw new Error('That would leave no tracks at all. Nothing was changed.');
  return state;
}

/** The positions in a timeline that was synced already (Premiere, Resolve or Final Cut XML), for engine.sync. Throws when it has none for these clips. */
function positionsFrom(file, state) {
  let a;
  try { a = readAnchors(file); } catch (e) { throw new Error(`That timeline couldn't be read: ${(e && e.message) || e}`); }
  if (!a.pairs.length) throw new Error('That timeline has no overlapping clips from different files, so there is nothing to learn from it.');
  const names = new Set(state.devices.flatMap((d) => d.clips.map((c) => c.name.toLowerCase())));
  if (!a.pairs.some((p) => names.has(p.a.name) && names.has(p.b.name))) throw new Error('None of the clips that overlap in that timeline are in this shoot.');
  return a;
}

/** What engine.sync is asked for. */
function toSync(state, name, skipped) {
  const manualOffsets = {};
  for (const d of state.devices) { const s = offsetSeconds(d.offset); if (s != null) manualOffsets[d.id] = s; }
  const out = new Set(state.leftOut.map((c) => c.path));
  return { name, devices: state.devices.map((d) => ({ id: d.id, name: d.name, type: d.type, model: d.model || null, clips: d.clips })), anchors: state.positions || undefined, manualOffsets, skipped: (skipped || []).filter((s) => !out.has(s.path)) };
}

module.exports = { readArrangement, arranged, writeArrangement, signature, changeTracks, positionsFrom, toSync, offsetSeconds, freeName };
