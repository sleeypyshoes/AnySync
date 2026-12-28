'use strict';
// Whose sound a file is, where each person in an interview or a podcast has a recording of their own, and which of
// what was heard in them is only somebody else coming through.
//
// GORILLAGEAR Studio's folders say whose it is: Guest and Host for a guest by link (Consent.txt has the guest's name),
// and "Sam mic" for each person in a room.
const fs = require('fs');
const path = require('path');
const { LEVELS_PER_SECOND } = require('./levels');

const CLEAR = 6;         // dB somebody must be ahead by for the others to be only hearing them
const FAR = 12;          // and by this much, whatever words were made out
const NEAR = 0.6;        // seconds apart the same word may be heard in two recordings

/** The name in "Sam agreed on 28 December 2026 …", which Studio keeps beside an interview. */
function guestName(file) {
  let dir = path.dirname(path.dirname(file));
  for (let up = 0; up < 4; up++, dir = path.dirname(dir)) {
    for (const at of [dir, path.join(dir, 'Misc')]) {
      try {
        const said = /^(.{1,60}?) agreed on /.exec(fs.readFileSync(path.join(at, 'Consent.txt'), 'utf8').replace(/^\uFEFF/, ''));
        if (said) return said[1].trim();
      } catch (_) { /* not here */ }
    }
  }
  return 'Guest';
}

/** Whose recording a file is: { who, part }, part being guest, host, mic or call (everybody at once), or null. */
function whose(file) {
  const folder = path.basename(path.dirname(file)), name = path.basename(file);
  if (/^guest$/i.test(folder) && /^guest \d/i.test(name)) return { who: guestName(file), part: 'guest' };
  if (/^host$/i.test(folder) && /^host \d/i.test(name)) return { who: 'Host', part: 'host' };
  if (/^call copy$/i.test(folder) && /^call copy \d/i.test(name)) return { who: '', part: 'call' };
  const mic = /^(.+) mic$/i.exec(folder);
  return mic && /\.wav$/i.test(name) && !/^prompter$/i.test(mic[1]) ? { who: mic[1], part: 'mic' } : null;
}

/** How loud a recording is at a moment, beside how loud its own person speaks: near 0 while they do. */
function loudness(levels) {
  const usual = Float32Array.from(levels).sort()[Math.floor(levels.length * 0.95)];
  return (from, to) => {
    let most = -Infinity;
    for (let i = Math.max(0, Math.floor(from * LEVELS_PER_SECOND)); i <= Math.min(levels.length - 1, Math.ceil(to * LEVELS_PER_SECOND)); i++) most = Math.max(most, levels[i]);
    return most - usual;
  };
}

// A word without its punctuation. Spelled out: \p{L} stops the whole app on a phone, where Node has no such lists.
const plain = (w) => w.toLowerCase().replace(/[\0-/:-@[-`{-\u00a9\u00ab-\u00b1\u00b4\u00b6-\u00b8\u00bb\u00bf\u2000-\u206f\u3000-\u3003\u3008-\u3020]/g, '');

/**
 * Leaves out of each person's words what is only somebody else, heard by their microphone too. Each word is
 * { word, start, end, piece }, in timeline time, and loud(piece, start, end) says how loud a recording is then, or null
 * where that isn't known. What nobody else has the word for stays, unless somebody else is far louder.
 */
function onlyTheirOwn(words, loud) {
  const own = words.filter((w) => w.piece.who).sort((a, b) => a.start - b.start);
  const pieces = [...new Set(own.map((w) => w.piece))];
  const gone = new Set();
  own.forEach((w, i) => {
    const mine = loud(w.piece, w.start, w.end);
    const same = [];
    for (const step of [-1, 1]) for (let j = i + step; own[j] && Math.abs(own[j].start - w.start) <= NEAR; j += step) if (own[j].piece.who !== w.piece.who && plain(own[j].word) === plain(w.word)) same.push(own[j]);
    for (const p of pieces) {
      if (p.who === w.piece.who || w.start < p.at || w.start >= p.at + p.to - p.from) continue;
      const theirs = loud(p, w.start, w.end), twin = same.find((s) => s.piece === p);
      if (mine === null || theirs === null) { if (twin && !gone.has(twin) && pieces.indexOf(p) < pieces.indexOf(w.piece)) gone.add(w); continue; }
      if (theirs - mine >= (twin ? CLEAR : FAR) || (twin && !gone.has(twin) && theirs > mine)) gone.add(w);
    }
  });
  return words.filter((w) => !gone.has(w));
}

module.exports = { whose, loudness, onlyTheirOwn, plain };
