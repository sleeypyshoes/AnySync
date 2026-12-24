'use strict';
// The PiPrompter puts up to three versions of the same recording side by side in Audio:
// "<shoot> - Sound 1 Original.wav", "2 Cleaned" and "3 Enhanced", each with ", part 2" and so
// on when it was recorded in parts. They are one microphone at one moment, so each version
// gets a track of its own, and only one of them should be heard.
const path = require('path');

const NAMED = /^(.*) - Sound (1 Original|2 Cleaned|3 Enhanced)(, part \d+)?\.wav$/i;
const BEST_FIRST = ['2 cleaned', '3 enhanced', '1 original'];   // the PiPrompter's own order

/** { recording, version, rank } for one of those files (rank 0 is the one to hear), or null. */
function soundVersion(file) {
  const m = NAMED.exec(path.basename(file));
  if (!m) return null;
  return { recording: `${path.dirname(file)}/${m[1]}${m[3] || ''}`.toLowerCase(), version: m[2], rank: BEST_FIRST.indexOf(m[2].toLowerCase()) };
}

/** The paths, of those given, that have a better version of the same recording among them. */
function lesserVersions(files) {
  const best = new Map();
  const known = files.map((file) => ({ file, v: soundVersion(file) })).filter((x) => x.v);
  for (const { v } of known) best.set(v.recording, Math.min(v.rank, best.get(v.recording) ?? Infinity));
  return new Set(known.filter(({ v }) => v.rank > best.get(v.recording)).map((x) => x.file));
}

module.exports = { soundVersion, lesserVersions };
