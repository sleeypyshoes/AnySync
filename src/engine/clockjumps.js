'use strict';
// Places the clips that could not be matched by sound.
//
// A device's clock is normally wrong by the same amount all day, so those clips go by the offset of the clips that were
// matched. But a clock can jump, for example when a camera restarts. So the nearest matched clips decide, not one offset
// for the day, and a clip is only called settled when matched clips on both sides of it agree. With matched clips on one
// side only, a jump would not show, so the clip is marked for checking.

const median = (xs) => { const s = [...xs].sort((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

/** How far two matched clips of a device may disagree (seconds) before its clock must have jumped between them. */
function allowance(device, a, b) {
  // clocks only record whole seconds, and timecode that was set again in between was tied back to the clock
  if (device.timeBase !== 'timecode' || a.tcSession !== b.tcSession) return 1.5;
  // a camera's own drift; and timecode at 23.976 or 29.97 counts whole frames, so it runs 0.1% slow
  const rate = [a, b].some((c) => c.fps && Math.abs(c.fps - Math.round(c.fps)) > 0.01) ? 0.00105 : 0.00002;
  return 0.12 + rate * Math.abs(b.deviceTime - a.deviceTime);
}

const offsetOf = (c) => c.start - c.deviceTime;
const inOrder = (clips) => [...clips].sort((a, b) => a.deviceTime - b.deviceTime);

/** Where a device's clock jumped: [{ a, b, by }], between two matched clips next to each other. */
function findJumps(device, matched) {
  const list = inOrder(matched), jumps = [];
  for (let i = 1; i < list.length; i++) {
    const by = offsetOf(list[i]) - offsetOf(list[i - 1]);
    if (Math.abs(by) > allowance(device, list[i - 1], list[i])) jumps.push({ a: list[i - 1], b: list[i], by });
  }
  return jumps;
}

const secs = (x) => `${Math.abs(x).toFixed(2)} s`;

/**
 * Sets start, uncertain and (when uncertain) check on each clip in `clips`, going by the `matched` clips of the same
 * device. fallback: the offset to use when nothing on the device was matched. elsewhere: jumps between this device and
 * the others that cannot be pinned on either, which matter for the device everything else is compared with.
 * Returns the device's own jumps.
 */
function placeUnmatched(device, clips, matched, fallback, elsewhere = []) {
  const list = inOrder(matched);
  const jumps = findJumps(device, list);
  const jumpAfter = new Map(jumps.map((j) => [j.a, j]));
  for (const c of clips) {
    c.uncertain = false; c.check = null;
    let i = list.length;
    while (i > 0 && list[i - 1].deviceTime > c.deviceTime) i--;
    const before = list[i - 1], after = list[i];
    if (!before && !after) {
      c.start = c.deviceTime + fallback;
      c.uncertain = true; c.check = 'none of this device\'s clips could be matched by sound where they were placed';
      continue;
    }
    const jump = before && after && jumpAfter.get(before);
    let offset;
    if (before && after && !jump) {
      offset = between(device, list, i, c);
    } else {
      const gapBefore = before ? c.deviceTime - (before.deviceTime + before.duration) : Infinity;
      const gapAfter = after ? after.deviceTime - (c.deviceTime + c.duration) : Infinity;
      const first = gapBefore <= gapAfter;
      offset = stretchOffset(device, list, jumpAfter, first ? i - 1 : i);
      c.uncertain = true;
      if (jump) {
        // the clip belongs to one side of the jump, and nothing says which
        const other = first ? jump.by : -jump.by;
        c.check = `the clock jumped by ${secs(jump.by)} between ${before.name} and ${after.name}, so this clip may belong ${secs(other)} ${other > 0 ? 'later' : 'earlier'}`;
      } else {
        c.check = `no clip ${before ? 'after' : 'before'} it was matched by sound, so a clock jump here would not show`;
      }
    }
    c.start = c.deviceTime + offset;
    if (!c.uncertain) {
      const near = elsewhere.find((j) => c.start + c.duration > j.a.start && c.start < j.b.start + j.b.duration);
      if (near) { c.uncertain = true; c.check = `a clock jumped by ${secs(near.by)} around here, and it may have been this one`; }
    }
  }
  return jumps;

  /** Between two matched clips that agree. Timecode that drifts does so evenly from one to the other. */
  function between(d, all, i, c) {
    const steady = d.timeBase === 'timecode' ? steadyOffset(all, jumpAfter, i) : stretchOffset(d, all, jumpAfter, i);
    if (steady != null) return steady;
    const a = all[i - 1], b = all[i];
    if (a.tcSession !== b.tcSession) {
      if (a.tcSession === c.tcSession) return offsetOf(a);
      if (b.tcSession === c.tcSession) return offsetOf(b);
    }
    const span = b.deviceTime - a.deviceTime;
    const share = span > 0 ? (c.deviceTime - a.deviceTime) / span : 0;
    return offsetOf(a) + (offsetOf(b) - offsetOf(a)) * share;
  }
}

/** Timecode counts whole frames, so nearby clips that agree to within two are evened out. Null when it is drifting. */
function steadyOffset(list, jumpAfter, i) {
  let a = i, b = i;
  while (b - a < 4) {
    const down = a > 0 && !jumpAfter.has(list[a - 1]) ? list[i].deviceTime - list[a - 1].deviceTime : Infinity;
    const up = b < list.length - 1 && !jumpAfter.has(list[b]) ? list[b + 1].deviceTime - list[i].deviceTime : Infinity;
    if (down === Infinity && up === Infinity) break;
    if (down <= up) a--; else b++;
  }
  const near = list.slice(a, b + 1).map(offsetOf);
  return Math.max(...near) - Math.min(...near) <= 0.08 ? median(near) : null;
}

/** The offset at one matched clip. A clock's whole seconds are evened out over the clips on the same side of any jump. */
function stretchOffset(device, list, jumpAfter, i) {
  if (device.timeBase === 'timecode') return steadyOffset(list, jumpAfter, i) ?? offsetOf(list[i]);
  let a = i, b = i;
  while (a > 0 && !jumpAfter.has(list[a - 1])) a--;
  while (b < list.length - 1 && !jumpAfter.has(list[b])) b++;
  return median(list.slice(a, b + 1).map(offsetOf));
}

module.exports = { placeUnmatched, findJumps };
