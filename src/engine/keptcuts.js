'use strict';
// The takes a person kept, as cuts of a recording's own multicams. Studio lays a project out flat: which file plays
// when, and from where in it (src/main/studio.js). Here each of those pieces is found again in the recording's sync, so it
// can be a piece of a multicam, with every other angle still there to choose. The sound decides the moment, as it runs on
// under a change of camera; the picture then comes from the sync.
const path = require('path');

const NUDGE = 2;            // frames a piece may move to stay inside its camera's clip: two programs lined the files up
const MOST_LOST = 0.05;     // more than this of an edit not found again: it is better not followed
const MOST_STACKED = 0.1;   // more than this with two pictures at once: it isn't cut, but every camera whole

const keyOf = (p) => { const full = path.resolve(p); return process.platform === 'linux' ? full : full.toLowerCase(); };

/** What plays from this recording's folder in Studio's layout, in frames from where the recording begins: { pictures, sounds, lengthF }, or null. */
function playsFrom(flat, dir, fps) {
  const root = keyOf(dir) + path.sep;
  const clips = ((flat && flat.tracks) || []).flatMap((t) => t.clips.map((c) => ({ ...c, kind: t.kind, key: keyOf(c.path) }))).filter((c) => c.key.startsWith(root));
  const on = clips.filter((c) => c.on);
  if (!on.length) return null;
  const base = Math.min(...clips.map((c) => c.start));
  const F = (sec) => Math.round(sec * fps);
  const pieces = on.map((c) => { const a = F(c.start - base); return { path: c.path, key: c.key, kind: c.kind, a, b: F(c.start - base + c.length), shift: F(c.in) - a }; })
    .filter((p) => p.b > p.a).sort((x, y) => x.a - y.a);
  return { pictures: pieces.filter((p) => p.kind === 'video'), sounds: pieces.filter((p) => p.kind !== 'video'), lengthF: Math.max(0, ...pieces.map((p) => p.b)) };
}

/** The stretches in which the same files play: [{ a, b, picture, sounds }] */
function stretches({ pictures, sounds }) {
  const edges = [...new Set([...pictures, ...sounds].flatMap((p) => [p.a, p.b]))].sort((x, y) => x - y);
  const out = [];
  for (let i = 1; i < edges.length; i++) {
    const a = edges[i - 1], b = edges[i], during = (list) => list.filter((p) => p.a <= a && b <= p.b);
    const picture = during(pictures)[0] || null, heard = during(sounds);
    if (picture || heard.length) out.push({ a, b, picture, sounds: heard });
  }
  return out;
}

/**
 * takes: a recording's, from buildMulticam(). clips: all of the recording's, from its sync.
 * Returns { pieces: [{ take, at, startF, endF, camera, clip }], lengthF, black, lost, lostAt }, or null when Studio's layout holds no
 * edit of this recording that can be followed.
 *   take            index in takes
 *   at              where it goes, in frames
 *   startF, endF    the moment, in the take's own timelines
 *   camera          index of the camera that is seen, or null for sound alone
 *   clip            that camera's clip, as in the take, or a clip that is in no take
 * A piece of sound from when no camera was rolling is { at, inF, lengthF, sound: clip } instead, as it is in no take.
 *   black, lost     frames whose camera wasn't rolling, and that couldn't be found at all
 *   lostAt          where those are, and the files that play there: [{ at, files }]
 */
function keptCuts(flat, dir, takes, clips, fps) {
  const plays = playsFrom(flat, dir, fps);
  if (!plays || !plays.pictures.length) return null;
  const parts = stretches(plays);
  let stacked = 0;
  for (const [i, p] of plays.pictures.entries()) for (const q of plays.pictures.slice(i + 1)) { if (q.a >= p.b) break; stacked += Math.min(p.b, q.b) - q.a; }
  if (stacked > MOST_STACKED * plays.lengthF) return null;

  // where each file lies in the takes
  const places = new Map();
  takes.forEach((t, take) => [...t.recorders, ...t.cameras].forEach((d) => d.clips.forEach((p) => {
    const key = keyOf(p.clip.path);
    if (!places.has(key)) places.set(key, []);
    places.get(key).push({ take, p });
  })));
  const has = (take, key) => (places.get(key) || []).some((x) => x.take === take);
  /** The moment this file is at, at frame a of the edit. */
  const moment = ({ key, shift }, a, b, seen) => {
    const inF = a + shift;
    const found = (places.get(key) || []).map(({ take, p }) => ({ take, startF: p.startF + inF - p.inF, p }))
      .filter((x) => { const middle = x.startF + (b - a) / 2; return x.p.startF <= middle && middle <= x.p.endF; });
    return found.find((x) => seen && has(x.take, seen.key)) || found[0] || null;
  };
  const rolling = (camera, s, e) => camera.clips.find((p) => p.startF <= s && e <= p.endF);
  const gap = (camera, s, e) => (e - s) - camera.clips.reduce((n, p) => n + Math.max(0, Math.min(e, p.endF) - Math.max(s, p.startF)), 0);

  const pieces = [];
  let black = 0, lost = 0;
  const lostAt = [];
  for (const { a, b, picture, sounds } of parts) {
    const at = sounds.map((s) => moment(s, a, b, picture)).find(Boolean) || (picture && moment(picture, a, b, picture));
    // said while no camera was rolling, so it is in no take: the sound file itself
    const alone = !at && !picture && sounds.map((s) => ({ inF: a + s.shift, sound: clips.find((c) => c.hasAudio && keyOf(c.path) === s.key) }))
      .find((x) => x.sound && x.inF >= 0 && x.inF + b - a <= Math.ceil(x.sound.duration * fps));
    if (alone) { pieces.push({ at: a, lengthF: b - a, ...alone }); black += b - a; continue; }
    if (!at) { lost += b - a; lostAt.push({ at: a, files: [...new Set([picture, ...sounds].filter(Boolean).map((p) => path.basename(p.path)))] }); continue; }
    const { cameras } = takes[at.take];
    let startF = at.startF, camera = null, clip = null;
    if (picture) {
      camera = cameras.findIndex((d) => d.clips.some((p) => keyOf(p.clip.path) === picture.key));
      if (camera < 0) {
        // not lined up with the others, so in no multicam: the file itself
        const own = clips.find((c) => keyOf(c.path) === picture.key);
        camera = null;
        if (own) clip = { clip: own, startF: at.startF, endF: at.startF + b - a, inF: a + picture.shift }; else black += b - a;
      } else {
        const length = b - a, moves = [0]; for (let n = 1; n <= NUDGE; n++) moves.push(n, -n);
        const by = moves.find((n) => startF + n >= 0 && rolling(cameras[camera], startF + n, startF + n + length));
        if (by !== undefined) startF += by;
        else {
          const other = cameras.findIndex((d) => rolling(d, startF, startF + length));
          if (other >= 0) camera = other; else black += gap(cameras[camera], startF, startF + length);
        }
        clip = rolling(cameras[camera], startF, startF + length) || cameras[camera].clips.reduce((x, y) => (gap({ clips: [y] }, startF, startF + length) < gap({ clips: [x] }, startF, startF + length) ? y : x));
      }
    }
    startF = Math.max(0, startF);
    const last = pieces[pieces.length - 1];
    // the same shot running on, cut only where one sound file ended and the next began
    if (last && !last.sound && last.take === at.take && last.camera === camera && last.camera != null && last.clip === clip && last.at + last.endF - last.startF === a && last.endF === startF) last.endF += b - a;
    else pieces.push({ take: at.take, at: a, startF, endF: startF + b - a, camera, clip });
  }
  if (!pieces.length || lost > MOST_LOST * plays.lengthF) return null;
  return { pieces, lengthF: plays.lengthF, black, lost, lostAt };
}

/** A recording with sound alone: which file is heard when. Returns { pieces: [{ at, inF, lengthF, path }], lengthF } or null. */
function keptSound(flat, dir, fps) {
  const plays = playsFrom(flat, dir, fps);
  if (!plays || !plays.sounds.length) return null;
  const pieces = [];
  for (const s of plays.sounds) {
    const last = pieces[pieces.length - 1], a = Math.max(s.a, last ? last.at + last.lengthF : 0);   // two versions of it at once: the first
    if (s.b > a) pieces.push({ at: a, inF: a + s.shift, lengthF: s.b - a, path: s.path });
  }
  return { pieces, lengthF: plays.lengthF };
}

module.exports = { keptCuts, keptSound, keyOf };
