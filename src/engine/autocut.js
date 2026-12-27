'use strict';
// Auto cut: switches between cameras by itself, as a first pass for the editor.
//
// It only ever changes camera; nothing that was said is taken out. It changes at the ends of
// sentences, but not of every one, holds the main camera longer than the others, and never
// picks a camera that was not rolling. How it chooses (which camera is the main one, how often each
// other is used, how quickly it cuts, and its swing, from robotic to human) is the same as Auto in
// Multicam's live switching (autolive.py there): change both. It keeps off a camera while its slider turns round,
// unless no other camera has a picture. The same shoot always gives the same cut.
const { LEVELS_PER_SECOND } = require('./levels');

const RULES = {
  // typical shot lengths of the main camera and the others in seconds, and the shortest: none is shorter, nor left at the end
  paces: { calm: [15, 9, 6], normal: [10, 7, 5], quick: [6.5, 4, 3] },
  // how often a camera is used. Together: the chance that the main camera is left when its shot is over (1 or more: always)
  often: { never: 0, rarely: 0.15, sometimes: 1, often: 3 },
  mainWeight: 3, oftenLonger: 1.5,             // of going back to the main camera; how much longer one used often is held
  // swing, 0 to 100. Each of these is for 100, and goes down evenly to nothing at 0
  swing: 50, spread: 0.84, longHold: 0.16,     // how much lengths vary; how often the main camera is held twice as long
  passOver: 0.5, early: 0.54, late: 0.8,       // how often a sentence's end is let go by; seconds a cut can be before or after it
  longest: 3,                                  // times as long as usual: no shot is meant to be longer
  pause: 0.7,                                  // a pause this long is taken as the end of a sentence
  shortPause: 0.35,                            // enough once a shot has run twice as long as wanted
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
 *   often     one word per camera, from RULES.often (without one: sometimes); pace, from RULES.paces; swing, 0 to 100
 *   pauses    from findPauses (seconds, on the same timeline); with none, a camera is only
 *             left when it stops, which gives the uncut version
 * Returns [{ camera, startF, endF }]. A shot never runs across the end of a camera's clip.
 */
function chooseShots({ cameras, avoid = [], startF, endF, main = 0, often = [], pace = 'normal', swing = RULES.swing, pauses = [], fps, seed = '' }) {
  const rand = seeded(seed);
  const [mainShot, otherShot, shortest] = RULES.paces[pace], loose = swing / 100;
  const word = (i) => often[i] || 'sometimes';
  const weight = (i) => (i === main ? RULES.mainWeight : RULES.often[word(i)]);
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
  const minF = Math.round(shortest * fps);
  const wanted = (cam) => {
    const normal = Math.sqrt(-2 * Math.log(1 - rand())) * Math.cos(2 * Math.PI * rand());
    const usual = cam === main ? mainShot : otherShot * (word(cam) === 'often' ? RULES.oftenLonger : 1);
    const long = cam === main && rand() < RULES.longHold * loose ? 2 : 1;
    return Math.max(shortest, usual * Math.min(RULES.longest, long * Math.exp(RULES.spread * loose * normal))) * fps;
  };
  const past = [], due = all.map(() => 0);     // the cameras of the last shots; how far behind each is with its turns
  /** Whether this one would make the last shots a pattern: the same two three times over, or the same four twice. */
  const again = (i) => (i === main ? [[...past, i]] : [[...past, i], [...past, i, main]]).some((w) => [[2, 3], [4, 2]].some(([n, times]) => {
    const end = w.slice(-n * times);
    return end.length === n * times && end.every((c, k) => c === end[k % n]);
  }));
  /**
   * The camera to change to, by how often each should be used: null when there is no other, or the
   * main one stays on. must: this one has to be left.
   */
  function nextCamera(cam, f, must = false) {
    const can = all.filter((i) => i !== cam && clearEnd(i, f) != null && (clearEnd(i, f) - f >= minF || clearEnd(i, f) === endF));
    let good = can.filter((i) => weight(i) > 0);
    if (!good.length) return must && can.length ? can[0] : null;
    const sum = (list) => list.reduce((a, i) => a + weight(i), 0);
    const byTurns = rand() >= loose;           // or else drawn
    if (cam === main && !must) {
      due[main] += sum(good);
      if (byTurns ? due[main] < 1 - 1e-9 : rand() >= sum(good)) return null;
      due[main] = 0;
    }
    if (byTurns && good.includes(main)) return main;
    const fresh = loose ? good.filter((i) => !again(i)) : [];
    if (4 * sum(fresh) >= sum(good)) good = fresh;                  // not to use one much more than it should be
    const others = good.filter((i) => i !== main);
    if (byTurns && others.length) {            // the one that is furthest behind
      for (const i of others) due[i] += weight(i) / sum(others);
      const pick = others.reduce((a, b) => (due[b] > due[a] ? b : a));
      due[pick] -= 1;
      return pick;
    }
    let left = rand() * sum(good);
    return good.find((i) => (left -= weight(i)) < 0) ?? good[good.length - 1];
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
    if (past[past.length - 1] !== cam) past.push(cam);
    const leave = leaveBy(cam, pos);
    const limit = Math.min(pictureEnd(cam, pos), leave);
    let want = wanted(cam);
    let cut = null, to = null;
    for (; next < pauses.length; next++) {
      const p = pauses[next];
      if (p.start * fps >= limit) break;
      const length = p.end - p.start;
      const ran = p.start * fps - pos;
      if (ran < want || length < (ran >= 2 * want ? RULES.shortPause : RULES.pause)) continue;
      if (ran < 2 * want && rand() < RULES.passOver * loose) continue;
      // a little before the last word ends, or a little after, but not into the next one
      const shift = rand() < 0.8 * loose ? -(0.08 + RULES.early * loose * rand()) : Math.min(length, 0.05 + RULES.late * loose * rand());
      const f = Math.round((p.start + shift) * fps);
      if (f - pos < minF || f >= limit || endF - f < minF) continue;
      const other = nextCamera(cam, f);
      if (other == null) { want = ran + wanted(cam); continue; }    // it stays, for as long as another shot
      cut = f; to = other; next++;
      break;
    }
    if (cut == null && limit === leave) {   // in the last pause before it, or else right then
      const pause = pauses.map((p) => Math.round((p.start + 0.05) * fps))
        .filter((f) => f - pos >= minF && f < leave && leave - f <= RULES.leaveEarly * fps && all.some((i) => i !== cam && weight(i) && clearEnd(i, f) != null)).pop();
      cut = pause == null ? leave : pause;
      to = nextCamera(cam, cut, true);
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
