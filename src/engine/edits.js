'use strict';
// Light clean-up the user does on the Timeline tab before exporting: clips taken out,
// and timelines that keep only the lav (recorder) tracks. The sync itself is never
// changed; the timelines are rebuilt from it without the clips that were taken out.
const { buildTimelines } = require('./timeline');

/**
 * Returns { result, report, timelines } with the edits applied.
 *   edits.removed      paths of clips taken out of every timeline
 *   edits.sound        'all' (default) or 'lavs': camera sound and any recorder not in
 *                      edits.lavDevices are left out
 *   edits.lavDevices   ids of the recorders to keep (default: every recorder)
 *   edits.suffix       added to the shoot name, e.g. " (lavs only)"
 */
function applyEdits(synced, edits = {}) {
  const removed = new Set(edits.removed || []);
  const lavs = edits.sound === 'lavs';
  if (!removed.size && !lavs && !edits.suffix) return synced;
  const { result } = synced;
  let clips = result.clips.filter((c) => !removed.has(c.path));
  if (lavs) {
    const recorders = result.devices.filter((d) => d.type === 'audio').map((d) => d.id);
    const keep = new Set(edits.lavDevices && edits.lavDevices.length ? edits.lavDevices : recorders);
    clips = clips
      .filter((c) => c.kind === 'video' || keep.has(c.deviceId))
      .map((c) => (c.kind === 'video' ? { ...c, hasAudio: false, audioChannels: 0, audioStreams: 0 } : c));
  }
  const devices = result.devices.filter((d) => clips.some((c) => c.deviceId === d.id));
  const edited = { ...result, clips, devices };
  const name = synced.timelines.projectName + (edits.suffix || '');
  return { result: edited, report: synced.report, timelines: buildTimelines(edited, name) };
}

/** The recorders a lav-only export can keep. */
function recorders(synced) {
  return synced.result.devices.filter((d) => d.type === 'audio').map((d) => ({ id: d.id, name: d.name }));
}

module.exports = { applyEdits, recorders };
