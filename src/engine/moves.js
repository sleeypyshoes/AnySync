'use strict';
// Clips moved by hand after the sync: "the wide camera, three frames later". Unlike the edits in
// edits.js this changes the sync itself, so the move is saved with it and stays.
const { pairOffsets } = require('./sync');
const { buildTimelines } = require('./timeline');
const { buildReport } = require('./report');

const LONGEST = 24 * 3600;   // seconds

/**
 * "Wide=+3f" or "C0001.MP4=-0.5" as { name, by, unit: 'frames' | 'seconds' }. More than 0 is later.
 * Throws on anything else.
 */
function readMove(text) {
  const m = /^(.*\S)\s*=\s*([+-]?(?:\d+(?:\.\d+)?|\.\d+))\s*(f|s)?$/i.exec(String(text || '').trim());
  const by = m ? Number(m[2]) : 0;
  if (!by) throw new Error(`Move what, and how far? Like --move "Wide=+3f" for three frames later, or --move "C0001.MP4=-0.5" for half a second earlier.`);
  return { name: m[1], by, unit: /^f$/i.test(m[3] || '') ? 'frames' : 'seconds' };
}

/** The clips a name stands for: a whole track, or one file. Throws when it is neither, or could be more than one. */
function find(result, name) {
  const same = (a) => a.toLowerCase() === name.toLowerCase();
  const devices = result.devices.filter((d) => same(d.name));
  if (devices.length > 1) throw new Error(`Two tracks are called ${name}. Name the clips to move instead.`);
  const clips = devices.length ? result.clips.filter((c) => c.deviceId === devices[0].id) : result.clips.filter((c) => same(c.name));
  if (!clips.length) throw new Error(`Nothing here is called ${name}. The tracks are ${result.devices.map((d) => d.name).join(', ')}.`);
  if (!devices.length && clips.length > 1) throw new Error(`${clips.length} clips are called ${name}, on ${clips.map((c) => c.deviceName).join(' and ')}. Move the whole track instead.`);
  if (!clips.some((c) => c.start != null)) throw new Error(`${name} isn't synced to anything, so there is no place to move it from.`);
  return { device: devices[0] || null, clips };
}

/**
 * A sync with the moves made in it: { result, report, timelines }. The one passed in is not changed.
 * Throws, with a sentence for the person, when a move can't be made; then none of them is.
 */
function applyMoves(synced, moves) {
  const { rate, projectName } = synced.timelines;
  const result = { ...synced.result, devices: synced.result.devices.map((d) => ({ ...d })), clips: synced.result.clips.map((c) => ({ ...c })) };
  for (const move of moves) {
    const seconds = move.unit === 'frames' ? move.by / rate.fps : move.by;
    if (Math.abs(seconds) > LONGEST) throw new Error(`${move.name} can't be moved by more than a day.`);
    const { device, clips } = find(result, move.name);
    for (const c of clips) {
      if (c.start == null) continue;
      c.start += seconds;
      c.movedBy = (c.movedBy || 0) + seconds;
      if (!device && c.residual != null) c.residual += seconds;   // a whole track takes its clock along
    }
    if (device) for (const k of ['offset', 'clockDifference', 'timecodeDifference']) if (device[k] != null) device[k] += seconds;
  }
  result.pairOffsets = pairOffsets(result.devices);
  const timelines = buildTimelines(result, projectName);
  return { result, timelines, report: buildReport(result, timelines.rate.fps) };
}

module.exports = { readMove, applyMoves };
