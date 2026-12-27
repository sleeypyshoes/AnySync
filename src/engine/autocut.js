'use strict';
// Auto cut: switches between cameras by itself, as a first pass for the editor.
//
// It only ever changes camera; nothing that was said is taken out. It changes in the
// pauses between sentences, holds the main camera longer than the others, and never
// picks a camera that was not rolling. It keeps off a camera while its slider turns round,
// unless no other camera has a picture. The same shoot always gives the same cut.
const { LEVELS_PER_SECOND } = require('./levels');

const RULES = {
  mainShot: 9.5, otherShot: 5, spread: 0.42,   // typical shot lengths in seconds, and how much they vary
  shortest: 3,                                 // no shot is shorter than this, and none is left at the end
  pause: 0.7,                                  // a pause this long is taken as the end of a sentence
  shortPause: 0.35,                            // enough once a shot has run twice as long as wanted
  skip: 0.15,                                  // how often a chance to change is passed over
  leaveEarly: 4,                               // how long before a slider turns a pause is good enough to leave it
  joinLive: 1.5,                               // a stretch this short beside a live cut joins its shot
  scrap: 0.6,                                  // shots shorter than this are joined to a neighbour
};

/** Repeatable random numbers from 0 to 1, from any text. */
function seeded(text) {
  let s = 2166136261;
  for (let i = 0; i < text.length; i++) s = Math.imul(s ^ text.charCodeAt(i), 16777619);
  return () => {   // mulberry32
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function percentile(values, p) {
  const s = Float32Array.from(values).sort();
  return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : 0;
}

/**
 * Pauses, in seconds from the start of the stretch: moments when nobody is speaking on
 * any of the sources. Each source is { levels, at, from, to }: its levels, and the part
 * of it (from..to, in seconds of the recording) that plays from `at` on the timeline.
 */
function findPauses(sources, seconds) {
  const n = Math.ceil(seconds * LEVELS_PER_SECOND);
  const speaking = new Uint8Array(n);
  let heard = false;
  for (const src of sources) {
    const a = Math.max(0, Math.round(src.from * LEVELS_PER_SECOND));
    const b = Math.min(src.levels.length, Math.round(src.to * LEVELS_PER_SECOND));
    if (b - a < LEVELS_PER_SECOND) continue;
    const part = src.levels.subarray(a, b);
    const quiet = percentile(part, 0.05), loud = percentile(part, 0.95);
    if (loud - quiet < 8) continue;            // a steady hum or room tone says nothing about speech
    heard = true;
    const line = quiet + 0.4 * (loud - quiet);
    const at = Math.round(src.at * LEVELS_PER_SECOND);
    for (let i = 0; i < part.length; i++) {
      const level = (part[Math.max(0, i - 1)] + part[i] + part[Math.min(part.length - 1, i + 1)]) / 3;
      if (level > line && at + i >= 0 && at + i < n) speaking[at + i] = 1;
    }
  }
  if (!heard) return [];
  const pauses = [];
  let last = -1;   // the last moment someone spoke; silence before the first word is not a pause
  for (let i = 0; i < n; i++) {
    if (!speaking[i]) continue;
    if (last >= 0 && (i - last - 1) / LEVELS_PER_SECOND >= RULES.shortPause) pauses.push({ start: (last + 1) / LEVELS_PER_SECOND, end: i / LEVELS_PER_SECOND });
    last = i;
  }
  return pauses;
}

/**
 * Decides which camera is on when. Everything is in timeline frames.
 *   cameras   one list per camera of the stretches it has a picture for: [{ startF, endF }], in order
 *   avoid     the same kind of list, of when each camera is better not used
 *   startF, endF   the stretch to cut
 *   main      index of the main camera
 *   pauses    from findPauses (seconds, on the same timeline); with none, a camera is only
 *             left when it stops, which gives the uncut version
 * Returns [{ camera, startF, endF }]. A shot never runs across the end of a camera's clip.
 */
function chooseShots({ cameras, avoid = [], startF, endF, main = 0, pauses = [], fps, seed = '' }) {
  const rand = seeded(seed);
  const pictureEnd = (cam, f) => { const p = cameras[cam].find((x) => x.startF <= f && f < x.endF); return p ? Math.min(p.endF, endF) : null; };
  const all = cameras.map((_, i) => i);
  const zones = all.map((i) => [...(avoid[i] || [])].sort((a, b) => a.startF - b.startF));
  /** Until when a camera has a picture worth using; null if it has none at f. */
  const clearEnd = (cam, f) => {
    const end = pictureEnd(cam, f);
    if (end == null || zones[cam].some((z) => z.startF <= f && f < z.endF)) return null;
    return Math.min(end, ...zones[cam].filter((z) => z.startF > f).map((z) => z.startF));
  };
  /** When a camera has to be left, from f on: the first moment it is better not used and another one is clear. */
  const leaveBy = (cam, f) => {
    for (const z of zones[cam]) {
      if (z.endF <= f) continue;
      const from = Math.max(f, z.startF);
      const others = all.filter((i) => i !== cam);
      const moments = [from, ...others.flatMap((i) => [...cameras[i].map((p) => p.startF), ...zones[i].map((x) => x.endF)])]
        .filter((t) => t >= from && t < z.endF).sort((a, b) => a - b);
      const at = moments.find((t) => others.some((i) => clearEnd(i, t) != null));
      if (at != null) return at;
    }
    return Infinity;
  };
  const order = [main, ...all.filter((i) => i !== main)];
  const minF = Math.round(RULES.shortest * fps);
  const wanted = (cam) => {
    const normal = Math.sqrt(-2 * Math.log(1 - rand())) * Math.cos(2 * Math.PI * rand());
    return Math.max(RULES.shortest, (cam === main ? RULES.mainShot : RULES.otherShot) * Math.exp(RULES.spread * normal)) * fps;
  };
  let lastOther = main;
  /** The camera to change to: back to the main one, or the next of the others in turn. */
  function nextCamera(cam, f) {
    const good = (i) => i !== cam && clearEnd(i, f) != null && (clearEnd(i, f) - f >= minF || clearEnd(i, f) === endF);
    if (cam !== main && good(main)) return main;
    const turn = all.map((_, k) => (lastOther + 1 + k) % all.length).filter((i) => i !== main && good(i));
    return turn.length ? turn[0] : null;
  }

  /** Any camera that is clear at f, the one that stays clear longest. */
  const clearest = (cam, f) => all.filter((i) => i !== cam && clearEnd(i, f) != null).sort((a, b) => clearEnd(b, f) - clearEnd(a, f))[0];

  const shots = [];
  let pos = startF, cam = null, next = 0;
  while (pos < endF) {
    if (cam == null || pictureEnd(cam, pos) == null) {
      cam = order.find((i) => clearEnd(i, pos) != null);
      if (cam == null) cam = order.find((i) => pictureEnd(i, pos) != null);
      if (cam == null) {   // nobody is rolling (rounding can leave a frame between two clips)
        const starts = cameras.flat().map((p) => p.startF).filter((s) => s > pos && s < endF);
        if (!starts.length) break;
        pos = Math.min(...starts);
        cam = null;
        continue;
      }
    }
    if (cam !== main) lastOther = cam;
    const leave = leaveBy(cam, pos);
    const limit = Math.min(pictureEnd(cam, pos), leave);
    const want = wanted(cam);
    let cut = null, to = null;
    for (; next < pauses.length; next++) {
      const p = pauses[next];
      if (p.start * fps >= limit) break;
      const length = p.end - p.start;
      const ran = p.start * fps - pos;
      if (ran < want || length < (ran >= 2 * want ? RULES.shortPause : RULES.pause)) continue;
      if (rand() < RULES.skip) continue;
      // a little before the last word ends, or a little after, but not into the next one
      const shift = rand() < 0.4 ? -(0.08 + 0.27 * rand()) : Math.min(length, 0.05 + 0.4 * rand());
      const f = Math.round((p.start + shift) * fps);
      if (f - pos < minF || f >= limit || endF - f < minF) continue;
      const other = nextCamera(cam, f);
      if (other == null) continue;
      cut = f; to = other; next++;
      break;
    }
    if (cut == null && limit === leave) {   // in the last pause before it, or else right then
      const pause = pauses.map((p) => Math.round((p.start + 0.05) * fps))
        .filter((f) => f - pos >= minF && f < leave && leave - f <= RULES.leaveEarly * fps && nextCamera(cam, f) != null).pop();
      cut = pause == null ? leave : pause;
      to = nextCamera(cam, cut);
      if (to == null) to = clearest(cam, cut);
    }
    shots.push({ camera: cam, startF: pos, endF: cut == null ? limit : cut });
    pos = cut == null ? limit : cut;
    if (cut != null) cam = to;
  }

  // a camera that stops or starts can leave a scrap of a shot: give it to a neighbour that has the picture
  const scrap = RULES.scrap * fps;
  for (let i = 0; i < shots.length; i++) {
    const s = shots[i], before = shots[i - 1], after = shots[i + 1];
    if (s.endF - s.startF >= scrap) continue;
    if (before && before.endF === s.startF && pictureEnd(before.camera, before.startF) >= s.endF) before.endF = s.endF;
    else if (after && after.startF === s.endF && pictureEnd(after.camera, s.startF) >= after.endF) after.startF = s.startF;
    else continue;
    shots.splice(i--, 1);
  }
  return shots;
}

/**
 * The cuts of a live mix, as they were made, and chooseShots() for the rest: where nothing was
 * noted, or the live camera has no picture of its own.
 *   live   [{ camera, startF, endF }], in order
 */
function followLive(live, options) {
  if (!live.length) return chooseShots(options);
  const { cameras, startF, endF, fps } = options;
  const shots = [];
  const put = (s) => {
    const last = shots[shots.length - 1];
    if (last && last.camera === s.camera && last.endF === s.startF && cameras[s.camera].some((p) => p.startF <= last.startF && s.endF <= p.endF)) last.endF = s.endF;
    else shots.push(s);
  };
  const known = [];
  let pos = startF;
  for (const l of live) for (const p of cameras[l.camera]) {
    const a = Math.max(pos, l.startF, p.startF), b = Math.min(endF, l.endF, p.endF);
    if (b > a) { known.push({ camera: l.camera, startF: a, endF: b, clip: p }); pos = b; }
  }
  // the clocks can leave a moment at either end of a take, or between two cuts: it goes to the shot beside it
  const moment = RULES.joinLive * fps;
  known.forEach((k, i) => {
    const before = i ? known[i - 1].endF : startF, after = i + 1 < known.length ? known[i + 1].startF : endF;
    if (k.startF - before <= moment && k.clip.startF <= before) k.startF = before;
    if (after - k.endF <= moment && k.clip.endF >= after) k.endF = after;
  });
  pos = startF;
  for (const k of [...known, null]) {
    const until = k ? k.startF : endF;
    if (until > pos) chooseShots({ ...options, startF: pos, endF: until }).forEach(put);
    if (k) { put({ camera: k.camera, startF: k.startF, endF: k.endF }); pos = k.endF; }
  }
  return shots;
}

module.exports = { chooseShots, followLive, findPauses, RULES };
