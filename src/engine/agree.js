'use strict';
// Checks the placed clips against each other, and puts right what does not add up.
//
// Every clip is placed by its best single match, a few seconds either side of where the clocks said. One chance match in
// that window puts a clip seconds out, and a recorder that is out takes every camera matched to it along. So every two
// recordings that were rolling together are compared again here, in several places:
//
//   1. each pair says how far apart the two belong, and how surely
//   2. a recording whose distance from the others changes part of the way through has sound missing there: it is cut in
//      two for this check, and the gap is noted on the clip (clip.gaps)
//   3. the surest pairs are joined first, then the rest, so a weak match can never outvote a sure one. A camera's own
//      timecode joins its clips too, but less surely than sound does: clocks get reset
//   4. each joined-up group stays where most of it already was, and whatever disagreed with it moves
//
// A clip that only weak matches put where it is, with nothing else to bear it out, is marked to be checked.
const { correlate } = require('./correlate');
const { FRAME_RATE } = require('./audio');

const SEGMENT = 30, MOST_SEGMENTS = 16, SHORTEST = 5;
const REACH = 12;            // seconds either side of where the clips are now
const SAME = 0.12;           // two distances this close are the same one
const SMALLEST_GAP = 0.25;
const ENOUGH = 3;            // evidence needed to join two groups

const median = (xs) => { const s = [...xs].sort((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const clear = (s) => s.score >= 0.07 && s.z >= 8 && s.ratio >= 1.3;
const faint = (s) => s.score >= 0.05 && s.z >= 5 && s.ratio >= 1.15;
const certain = (s) => s.score >= 0.15 && s.z >= 12 && s.ratio >= 1.6;
const end = (c) => c.start + c.duration;

/** Distances that are the same one, as [{ delta, segs }], the best supported first. */
function groups(segs) {
  const left = segs.filter(faint), out = [];
  while (left.length) {
    let best = [];
    for (const s of left) {
      const near = left.filter((t) => Math.abs(t.delta - s.delta) <= SAME);
      if (near.length > best.length || (near.length === best.length && sum(near) > sum(best))) best = near;
    }
    out.push({ delta: median(best.map((s) => s.delta)), segs: best, weight: weigh(best) });
    for (const s of best) left.splice(left.indexOf(s), 1);
  }
  return out.sort((a, b) => b.weight - a.weight);
}
const sum = (segs) => segs.reduce((n, s) => n + s.z, 0);
/** How surely these matches place one recording against the other. 10 and up is sure. */
function weigh(segs) {
  const good = segs.filter(clear);
  if (good.length >= 2 || good.some(certain)) return 10 + Math.min(20, sum(good) / 10);
  if (good.length && segs.length >= 2) return 5;
  if (segs.length >= 2) return 3;
  return good.length ? 2.5 : 1;
}

/** The two recordings compared in several places. delta: how much later b starts than a. at: seconds into a. */
function compare(a, b) {
  const from = Math.max(a.start, b.start), to = Math.min(end(a), end(b));
  if (to - from < SHORTEST) return [];
  const [p, q, sign] = a.duration <= b.duration ? [a, b, 1] : [b, a, -1];
  const overlap = to - from, segs = [];
  const len = overlap < 1.5 * SEGMENT ? overlap : SEGMENT;
  const count = overlap < 1.5 * SEGMENT ? 1 : Math.min(MOST_SEGMENTS, Math.max(2, Math.floor(overlap / SEGMENT)));
  const spans = Array.from({ length: count }, (_, i) => [from + (count > 1 ? (i * (overlap - len)) / (count - 1) : 0), len]);
  if (count === 1 && overlap >= 4 * SHORTEST) spans.push([from, overlap / 2], [from + overlap / 2, overlap / 2]);
  for (const [t, l] of spans) {
    const s = one(p, q, t, l, REACH);
    if (s) segs.push({ ...s, delta: sign * s.delta, at: t - a.start });
  }
  return segs;
}
function one(p, q, t, seconds, reach, delta = q.start - p.start) {
  const s0 = Math.max(0, Math.round((t - p.start) * FRAME_RATE));
  const len = Math.min(Math.round(seconds * FRAME_RATE), p.feats.frames - s0);
  const lag = s0 - delta * FRAME_RATE;
  const m = correlate(p.feats, s0, len, q.feats, lag - reach * FRAME_RATE, lag + reach * FRAME_RATE);
  return m && { delta: (s0 - m.lag) / FRAME_RATE, score: m.score, z: m.z, ratio: m.ratio };
}

/** A pair whose distance changes once, from one sure value to another: { before, after, from, to } in seconds into a. */
function stepIn(segs) {
  // the best two distances that are not the same one, each backed by more than one chance match
  const [one, two] = groups(segs).filter((g) => g.weight >= ENOUGH);
  if (!two || one.weight < 10 || Math.abs(one.delta - two.delta) <= SMALLEST_GAP) return null;
  const last = (g) => Math.max(...g.segs.map((s) => s.at)), first = (g) => Math.min(...g.segs.map((s) => s.at));
  const [head, tail] = first(one) < first(two) ? [one, two] : [two, one];
  if (last(head) < first(tail)) return { before: head.delta, after: tail.delta, from: last(head), to: first(tail) + SEGMENT };
  return null;
}

/** Where between two moments (seconds into a) the distance changes, to about a second. */
function pinpoint(a, b, step) {
  const size = 4, rows = [];
  for (let t = step.from; t + size <= step.to; t += 1) {
    const s0 = Math.round(t * FRAME_RATE), score = (delta) => {
      const lag = s0 - delta * FRAME_RATE, m = correlate(a.feats, s0, size * FRAME_RATE, b.feats, lag - 8, lag + 8);
      return m ? m.score : 0;
    };
    rows.push({ t: t + size / 2, gain: score(step.before) - score(step.after) });
  }
  let best = (step.from + step.to) / 2, top = -Infinity;
  const total = rows.reduce((n, r) => n + r.gain, 0);
  let head = 0;
  rows.forEach((r) => { head += r.gain; if (2 * head - total > top) { top = 2 * head - total; best = r.t + 0.5; } });
  return best;
}

/**
 * Finds the recordings with sound missing. A pair only shows that one of the two has a gap. It is the one that a third
 * recording also sees change; not the one a third recording sees running on evenly; otherwise the sound
 * recorder; and between two of those, the one that would be missing sound rather than have it twice.
 */
function findGaps(pairs) {
  const seen = pairs.map((p) => ({ p, step: stepIn(p.segs) })).filter((x) => x.step);
  const gaps = new Map();
  const near = (x, y) => Math.abs(x - y) < 2 * SEGMENT;
  const inside = (p, c, at) => (c === p.a ? at : at - p.delta0);      // seconds into c, for a moment seconds into p.a
  for (const { p, step } of seen) {
    const at = (step.from + step.to) / 2, by = step.after - step.before;
    const verdict = (c) => {
      const here = inside(p, c, at), size = c === p.a ? -by : by;
      let steps = 0, steady = 0;
      for (const o of pairs) {
        if (o === p || (o.a !== c && o.b !== c)) continue;
        const s = seen.find((x) => x.p === o);
        if (s) {
          const size2 = c === o.a ? -(s.step.after - s.step.before) : s.step.after - s.step.before;
          if (near(inside(o, c, (s.step.from + s.step.to) / 2), here) && Math.abs(size - size2) <= 2 * SAME) steps++;
        } else if (o.found[0] && o.found[0].weight >= 10) {
          const ats = o.found[0].segs.filter(clear).map((s2) => inside(o, c, s2.at));
          if (ats.some((t) => t < here - SEGMENT / 2) && ats.some((t) => t > here + SEGMENT / 2)) steady++;
        }
      }
      return steps - steady;
    };
    const va = verdict(p.a), vb = verdict(p.b);
    let c = va > vb ? p.a : vb > va ? p.b : null;
    if (!c && p.a.isSound !== p.b.isSound) c = p.a.isSound ? p.a : p.b;
    if (!c) c = by > 0 ? p.b : p.a;     // recorders skip sound, they don't record it twice
    const t = inside(p, c, pinpoint(p.a.clip, p.b.clip, step)), size = c === p.a ? -by : by;
    const list = gaps.get(c) || gaps.set(c, []).get(c);
    const same = list.find((g) => near(g.at[0], t) && Math.abs(g.by - size) <= 2 * SAME);
    if (same) same.at.push(t); else list.push({ at: [t], by: size });
  }
  for (const [c, list] of gaps) gaps.set(c, list.map((g) => ({ at: median(g.at), by: g.by })).sort((x, y) => x.at - y.at));
  return gaps;
}

/**
 * clips: placed clips of one sync group, with feats, start, duration, deviceId, isSound, tcSession (which run of steady
 * timecode the clip belongs to, or null), deviceTime and pinned. lined: [{ a, b, delta }], clips the user lined up.
 * Returns Map clip -> { start, sure, support, partners, tc, gaps, best }: where each belongs, and what bears it out.
 */
async function agree(clips, lined = [], breathe = async () => {}) {
  const nodes = clips.map((clip) => ({ clip, isSound: clip.isSound }));
  const pairs = [];
  const sorted = nodes.filter((n) => n.clip.feats && n.clip.usableAudio).sort((a, b) => a.clip.start - b.clip.start);
  for (let i = 0; i < sorted.length; i++) {
    await breathe();
    for (let j = i + 1; j < sorted.length && sorted[j].clip.start < end(sorted[i].clip) - SHORTEST; j++) {
      const a = sorted[i], b = sorted[j];
      if (a.clip.deviceId === b.clip.deviceId) continue;
      const segs = compare(a.clip, b.clip);
      if (segs.length) pairs.push({ a, b, segs, found: groups(segs), delta0: b.clip.start - a.clip.start });
    }
  }
  // ---- pieces: a recording with a gap is one piece either side of it. A piece's place is where the file would have
  // to start for that piece to be right
  const gaps = findGaps(pairs);
  const pieces = new Map(nodes.map((n) => {
    const cuts = [0, ...(gaps.get(n) || []).map((g) => g.at), Infinity];
    return [n, cuts.slice(1).map((to, i) => ({ node: n, from: cuts[i], to, now: n.clip.start + (gaps.get(n) || []).slice(0, i).reduce((s, g) => s + g.by, 0) }))];
  }));
  const pieceAt = (n, t) => pieces.get(n).find((p) => t < p.to);
  const edges = [];
  for (const p of pairs) {
    const split = new Map();
    for (const s of p.segs) {
      const u = pieceAt(p.a, s.at + SEGMENT / 2), v = pieceAt(p.b, s.at + SEGMENT / 2 - p.delta0);
      const key = `${pieces.get(p.a).indexOf(u)}/${pieces.get(p.b).indexOf(v)}`;
      (split.get(key) || split.set(key, { u, v, segs: [] }).get(key)).segs.push(s);
    }
    for (const { u, v, segs } of split.values()) for (const g of groups(segs).slice(0, 3)) edges.push({ u, v, delta: g.delta, w: g.weight, sound: true, score: Math.max(...g.segs.map((x) => x.score)), z: Math.max(...g.segs.map((x) => x.z)) });
  }
  // a camera's timecode, between clips next to each other and next but one
  const byDevice = new Map();
  for (const n of nodes) if (n.clip.tcSession != null) (byDevice.get(`${n.clip.deviceId}/${n.clip.tcSession}`) || byDevice.set(`${n.clip.deviceId}/${n.clip.tcSession}`, []).get(`${n.clip.deviceId}/${n.clip.tcSession}`)).push(n);
  for (const list of byDevice.values()) {
    list.sort((a, b) => a.clip.deviceTime - b.clip.deviceTime);
    list.forEach((n, i) => [1, 2].forEach((k) => {
      const m = list[i + k];
      if (m) edges.push({ u: pieces.get(n)[0], v: pieces.get(m)[0], delta: m.clip.deviceTime - n.clip.deviceTime, w: k === 1 ? 1.5 : 1, sound: false });
    }));
  }
  const nodeOf = new Map(nodes.map((n) => [n.clip, n]));
  // A recording with a gap was lined up as one file, so only one side of it is where the user meant: the side the sound
  // says the same of, most often. All of its lined up distances belong to that side.
  const meant = new Map(), pairsUp = lined.filter((l) => nodeOf.has(l.a) && nodeOf.has(l.b)).map((l) => ({ m: nodeOf.get(l.a), n: nodeOf.get(l.b), delta: l.delta }));
  for (const { m, n, delta } of pairsUp) for (const e of edges) {
    const along = e.u.node === m && e.v.node === n;
    if (!e.sound || !(along || (e.u.node === n && e.v.node === m)) || Math.abs((along ? e.delta : -e.delta) - delta) > 0.15) continue;
    for (const p of [e.u, e.v]) meant.set(p, (meant.get(p) || 0) + 1);
  }
  const side = (n) => pieces.get(n).reduce((best, p) => ((meant.get(p) || 0) > (meant.get(best) || 0) ? p : best));
  for (const { m, n, delta } of pairsUp) edges.push({ u: side(m), v: side(n), delta, w: 1000, sound: false, user: true });
  join([...pieces.values()].flat(), edges);

  // ---- where each group goes: where most of it was already, or where the user put it
  const members = new Map();
  for (const p of [...pieces.values()].flat()) (members.get(p.group) || members.set(p.group, []).get(p.group)).push(p);
  for (const list of members.values()) {
    const pinned = list.filter((p) => p.node.clip.pinned && p === side(p.node));
    const votes = (pinned.length ? pinned : list).map((p) => ({ shift: (pinned.length ? p.node.clip.start : p.now) - p.rel, w: (1 + Math.min(60, p.node.clip.duration) / 60) * (p.node.clip.status === 'confirmed' ? 3 : 1) }));
    let best = null, most = -1;
    for (const v of votes) {
      const near = votes.filter((x) => Math.abs(x.shift - v.shift) <= SAME), w = near.reduce((s, x) => s + x.w, 0);
      if (w > most + 1e-9) { most = w; best = median(near.map((x) => x.shift)); }
    }
    for (const p of list) p.place = p.rel + best;
  }

  // what bears each one out, now that everything has a place
  const fits = (n) => {
    const own = pieces.get(n);
    return edges.filter((e) => !e.user && (own.includes(e.u) || own.includes(e.v)) && Math.abs(e.v.place - e.u.place - e.delta) <= 0.15)
      .map((e) => { const first = own.includes(e.u); return { ...e, other: first ? e.v : e.u, says: first ? e.v.place - e.delta : e.u.place + e.delta, mine: first ? e.u : e.v }; });
  };
  const facts = new Map(nodes.map((n) => [n, fits(n)]));
  const isSure = (n) => facts.get(n).some((e) => e.sound && e.w >= 10);
  const out = new Map();
  for (const n of nodes) {
    const own = pieces.get(n), sound = facts.get(n).filter((e) => e.sound).sort((x, y) => y.w - x.w);
    const missing = [];
    own.slice(1).forEach((p, i) => { const by = p.place - own[i].place; if (Math.abs(by) >= SMALLEST_GAP) missing.push({ at: p.from, by }); });
    // the longest sure partner decides the last few hundredths
    const ruler = sound.filter((e) => e.w >= 10 && e.mine === own[0]).sort((x, y) => y.other.node.clip.duration - x.other.node.clip.duration)[0];
    out.set(n.clip, {
      start: ruler && ruler.other.node.clip.duration > n.clip.duration ? ruler.says : own[0].place,
      sure: isSure(n), support: sound.reduce((t, e) => t + e.w, 0),
      partners: new Set(sound.map((e) => e.other.node)).size,
      tc: facts.get(n).some((e) => !e.sound && isSure(e.other.node)),
      gaps: missing, best: sound.length ? sound[0].other.node.clip : null, score: sound.length ? sound[0].score : null, z: sound.length ? sound[0].z : null,
    });
  }
  return out;
}

/** Joins the pieces into groups, the two groups with the most evidence between them first. Sets group and rel. */
function join(pieces, edges) {
  pieces.forEach((p, i) => { p.group = i; p.rel = 0; });
  const held = new Set();     // groups with a sure match in them
  const inGroup = new Map(pieces.map((p) => [p.group, [p]]));
  for (;;) {
    const between = new Map();
    for (const e of edges) {
      if (e.u.group === e.v.group) continue;
      const flip = e.u.group > e.v.group, key = flip ? `${e.v.group}/${e.u.group}` : `${e.u.group}/${e.v.group}`;
      // how far the second group has to move to fit the first
      const shift = e.u.rel + e.delta - e.v.rel;
      (between.get(key) || between.set(key, []).get(key)).push({ shift: flip ? -shift : shift, w: e.w, sound: e.sound });
    }
    let best = null;
    for (const [key, list] of between) for (const v of list) {
      const near = list.filter((x) => Math.abs(x.shift - v.shift) <= SAME), w = near.reduce((s, x) => s + x.w, 0);
      if (w < ENOUGH || (best && w <= best.w)) continue;
      // timecode alone never moves recordings that sound already holds together: recorders keep their own clocks
      if (w < 1000 && !near.some((x) => x.sound) && key.split('/').every((g) => held.has(+g))) continue;
      best = { key, w, shift: near.reduce((s, x) => s + x.shift * x.w, 0) / w };
    }
    if (!best) return;
    const [g, h] = best.key.split('/').map(Number);
    if (best.w >= 10 || held.has(h)) held.add(g);
    for (const p of inGroup.get(h)) { p.rel += best.shift; p.group = g; inGroup.get(g).push(p); }
    inGroup.delete(h);
  }
}

module.exports = { agree, compare, groups, stepIn };
