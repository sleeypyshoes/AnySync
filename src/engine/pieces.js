'use strict';
// A recorder that dropped out for a moment leaves a file with sound missing from its middle: everything after that
// is early by as much. The sync finds those places (clip.gaps, in file order: [{ at, by }], seconds into the file and
// seconds missing), and every timeline lays such a file down in pieces, each where it belongs.

/** [{ clip, start, inSec, duration }]: one piece for an ordinary clip, one more for each gap. */
function piecesOf(clip) {
  const gaps = (clip.gaps || []).filter((g) => g.at > 0 && g.at < clip.duration && Number.isFinite(g.by) && g.by);
  const pieces = [];
  let from = 0, late = 0;
  for (const g of [...gaps, { at: clip.duration, by: 0 }]) {
    // by below nothing: the next piece begins before this one ends, so this one ends sooner
    const duration = g.at - from + Math.min(0, g.by);
    if (duration > 0) pieces.push({ clip, start: clip.start + from + late, inSec: from, duration });
    from = g.at; late += g.by;
  }
  return pieces;
}

/** When a clip ends, with what is missing from its middle counted in. */
const endOf = (clip) => { const last = piecesOf(clip).pop(); return last ? last.start + last.duration : clip.start + clip.duration; };

module.exports = { piecesOf, endOf };
