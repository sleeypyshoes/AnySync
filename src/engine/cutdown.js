'use strict';
// The PiPrompter's edit of a shoot, XML/<shoot> - Cutdown.xml: the reads the person chose, cut
// together. Read here so it can be a timeline in the finished Premiere project, with nothing to import.
const fs = require('fs');
const path = require('path');
const { parseXml, child, children, text, walk, urlToPath } = require('./xml');

const ENDING = ' - Cutdown.xml';

/** The edit in this XML folder: the one named after the shoot, or else the only one there. Null when there is none. */
function findCutdown(dir, name) {
  let found;
  try { found = fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith(ENDING.toLowerCase())); } catch (_) { return null; }
  const own = found.find((f) => f.toLowerCase() === (name + ENDING).toLowerCase()) || (found.length === 1 ? found[0] : null);
  return own && path.join(dir, own);
}

const slashes = (p) => String(p).replace(/\\/g, '/').toLowerCase();
/** The synced clip a file in the edit is. A shoot can be moved after its edit was made, so its name will do when only one clip has it. */
function clipFor(file, clips) {
  const want = slashes(file), exact = clips.find((c) => slashes(c.path) === want);
  if (exact) return exact;
  const named = clips.filter((c) => slashes(c.path).split('/').pop() === want.split('/').pop());
  return named.length === 1 ? named[0] : null;
}

/**
 * Reads the edit, for a timeline of this rate, made of these clips. Returns null when any of it can't be
 * followed, as an edit with a hole in it is worse than none: { name, lengthF, tracks: [{ kind, items: [{
 *   clip, label, startF, endF, inF,   in frames of the timeline
 *   on, channel,                      channel of the file, from 0; for sounds
 *   group }] }] }                     pieces with the same group are linked
 */
function readCutdown(file, clips, rate) {
  const sequence = child(child(parseXml(fs.readFileSync(file, 'utf8')), 'xmeml'), 'sequence');
  const media = child(sequence, 'media');
  if (!media) return null;
  const sameRate = (n) => {
    const r = child(n, 'rate');
    return Number(text(r, 'timebase')) === rate.timebase && /true/i.test(text(r, 'ntsc')) === !!rate.ntsc;
  };
  if (!sameRate(sequence)) return null;
  const files = new Map([...walk(media)].filter((n) => n.name === 'file' && child(n, 'pathurl')).map((n) => [n.attrs.id, clipFor(urlToPath(text(n, 'pathurl')), clips)]));

  const tracks = [];
  let lengthF = 0;
  for (const kind of ['video', 'audio']) for (const track of children(child(media, kind), 'track')) {
    const on = track.children.filter((n) => n.name === 'clipitem' || n.name === 'transitionitem'), items = [];
    for (const [i, n] of on.entries()) {
      if (n.name !== 'clipitem') continue;
      const clip = files.get((child(n, 'file') || { attrs: {} }).attrs.id), enabled = !/false/i.test(text(n, 'enabled'));
      if (!clip || !sameRate(n) || (kind === 'video' && !enabled)) return null;
      let startF = Number(text(n, 'start')), endF = Number(text(n, 'end')), inF = Number(text(n, 'in'));
      // -1 is an edge under a crossfade, a frame each way. The cut in the middle of it is what is kept
      const middle = (x) => (x && x.name === 'transitionitem' ? { at: Number(text(x, 'start')), cut: (Number(text(x, 'start')) + Number(text(x, 'end'))) / 2 } : null);
      if (startF === -1) {
        const fade = middle(on[i - 1]);
        if (!fade) return null;
        startF = fade.cut;
        inF += fade.cut - fade.at;
      }
      if (endF === -1) {
        const fade = middle(on[i + 1]);
        if (!fade) return null;
        endF = fade.cut;
      }
      if (![startF, endF, inF].every((x) => Number.isInteger(x) && x >= 0) || endF <= startF) return null;
      const source = child(n, 'sourcetrack');
      items.push({ clip, label: text(n, 'name') || clip.name, startF, endF, inF, on: enabled, channel: source ? Number(text(source, 'trackindex')) - 1 : 0,
        group: children(n, 'link').map((l) => text(l, 'linkclipref')).sort().join('|') || n.attrs.id });
      lengthF = Math.max(lengthF, endF);
    }
    if (items.length) tracks.push({ kind, items });
  }
  return lengthF && tracks.some((t) => t.kind === 'video') ? { name: text(sequence, 'name') || path.basename(file, '.xml'), lengthF, tracks } : null;
}

module.exports = { findCutdown, readCutdown };
