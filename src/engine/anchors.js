'use strict';
// Reads a timeline the user already synced by hand (Premiere / Resolve XML or
// Final Cut FCPXML) and turns it into "anchors": pairs of files whose relative
// position is known. Only clips that overlap on that timeline count, because a
// timeline with its gaps closed says nothing about clips that do not overlap.
const fs = require('fs');
const { parseXml, child, children, text, walk, urlToPath } = require('./xml');

function keyOf(p) {
  const parts = String(p).replace(/\\/g, '/').split('/');
  return { name: (parts.pop() || '').toLowerCase(), parent: (parts.pop() || '').toLowerCase() };
}

function rateOf(node) {
  const r = child(node, 'rate');
  if (!r) return null;
  const tb = Number(text(r, 'timebase')) || 0;
  if (!tb) return null;
  return /true/i.test(text(r, 'ntsc') || '') ? (tb * 1000) / 1001 : tb;
}

/** Instances: { path, zero (timeline seconds where the file's first frame would sit), start, end }. */
function readXmeml(root) {
  const files = new Map();
  for (const n of walk(root)) {
    if (n.name === 'file' && n.attrs.id && (child(n, 'pathurl') || child(n, 'name'))) {
      files.set(n.attrs.id, text(n, 'pathurl') ? urlToPath(text(n, 'pathurl')) : text(n, 'name'));
    }
  }
  const timelines = [];
  for (const seq of walk(root)) {
    if (seq.name !== 'sequence') continue;
    const seqFps = rateOf(seq) || 25;
    const inst = [];
    for (const n of walk(seq)) {
      if (n.name !== 'clipitem') continue;
      const f = child(n, 'file');
      const p = f && files.get(f.attrs.id);
      if (!p) continue;
      const fps = rateOf(n) || seqFps;
      const inPt = Number(text(n, 'in')), outPt = Number(text(n, 'out'));
      let start = Number(text(n, 'start')), end = Number(text(n, 'end'));
      if (!Number.isFinite(inPt) || !Number.isFinite(outPt)) continue;
      if (start < 0 && end >= 0) start = end - Math.round(((outPt - inPt) / fps) * seqFps); // clip starts under a transition
      if (end < 0 && start >= 0) end = start + Math.round(((outPt - inPt) / fps) * seqFps);
      if (!(start >= 0) || !(end > start)) continue;
      inst.push({ path: p, zero: start / seqFps - inPt / fps, start: start / seqFps, end: end / seqFps });
    }
    if (inst.length) timelines.push(inst);
  }
  return timelines;
}

function rational(v) {
  if (v == null) return 0;
  const m = /^(-?[\d.]+)(?:\/([\d.]+))?s$/.exec(String(v).trim());
  if (!m) return 0;
  return m[2] ? Number(m[1]) / Number(m[2]) : Number(m[1]);
}

function readFcpxml(root) {
  const assets = new Map();
  for (const n of walk(root)) {
    if (n.name !== 'asset') continue;
    const rep = child(n, 'media-rep');
    const src = (rep && rep.attrs.src) || n.attrs.src || n.attrs.name;
    assets.set(n.attrs.id, { path: urlToPath(src || ''), start: rational(n.attrs.start) });
  }
  const timelines = [];
  for (const seq of walk(root)) {
    if (seq.name !== 'sequence') continue;
    const inst = [];
    const visit = (node, parentAbs, parentStart) => {
      for (const c of node.children) {
        if (!['asset-clip', 'gap', 'clip', 'video', 'audio', 'sync-clip', 'spine'].includes(c.name)) continue;
        if (c.name === 'spine') { visit(c, parentAbs, parentStart); continue; }
        const offset = rational(c.attrs.offset);
        const start = rational(c.attrs.start);
        const dur = rational(c.attrs.duration);
        const abs = parentAbs + (offset - parentStart);
        const a = c.attrs.ref && assets.get(c.attrs.ref);
        if (a && (c.name === 'asset-clip' || c.name === 'video' || c.name === 'audio') && dur > 0) {
          inst.push({ path: a.path, zero: abs - (start - a.start), start: abs, end: abs + dur });
        }
        visit(c, abs, start);
      }
    };
    const spine = child(seq, 'spine');
    if (spine) visit(spine, 0, 0);
    if (inst.length) timelines.push(inst);
  }
  return timelines;
}

function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** @returns { pairs: [{a, b, delta}], files, contradictions: [{a, b, spread}] } where b.start = a.start + delta */
function readAnchors(file) {
  const src = fs.readFileSync(file, 'utf8');
  const root = parseXml(src);
  const isFcpx = !!child(root, 'fcpxml');
  const timelines = isFcpx ? readFcpxml(root) : readXmeml(root);
  const groups = new Map();
  const seen = new Set();
  for (const inst of timelines) {
    for (let i = 0; i < inst.length; i++) for (let j = i + 1; j < inst.length; j++) {
      const x = inst[i], y = inst[j];
      if (x.path === y.path) continue;
      const overlap = Math.min(x.end, y.end) - Math.max(x.start, y.start);
      if (overlap < Math.min(1, 0.5 * Math.min(x.end - x.start, y.end - y.start))) continue;
      const [a, b] = x.path < y.path ? [x, y] : [y, x];
      const k = a.path + '\n' + b.path;
      if (!groups.has(k)) groups.set(k, { a: keyOf(a.path), b: keyOf(b.path), deltas: [] });
      groups.get(k).deltas.push(b.zero - a.zero);
      seen.add(a.path); seen.add(b.path);
    }
  }
  const pairs = [];
  const contradictions = [];
  for (const g of groups.values()) {
    const med = median(g.deltas);
    const spread = Math.max(...g.deltas.map((d) => Math.abs(d - med)));
    if (spread > 0.1) contradictions.push({ a: g.a.name, b: g.b.name, spread });
    pairs.push({ a: g.a, b: g.b, delta: med });
  }
  return { source: file, format: isFcpx ? 'Final Cut Pro XML' : 'Premiere / Resolve XML', pairs, files: seen.size, contradictions };
}

module.exports = { readAnchors };
