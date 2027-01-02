'use strict';
// Lays the sync result out as the sequences every export contains.
const { secondsOfDay } = require('./sync');
const { allClips } = require('./allclips');
const { piecesOf } = require('./pieces');

const NTSC = [[23.976, 24], [29.97, 30], [59.94, 60], [47.952, 48], [119.88, 120]];

/** { fps (true rate), timebase (whole number), ntsc } for a measured frame rate. */
function rateInfo(fps) {
  for (const [f, tb] of NTSC) if (Math.abs(fps - f) < 0.02) return { fps: (tb * 1000) / 1001, timebase: tb, ntsc: true };
  const tb = Math.max(1, Math.round(fps || 25));
  return { fps: tb, timebase: tb, ntsc: false };
}

function pickSequenceRate(clips) {
  const tally = new Map();
  for (const c of clips) {
    if (c.kind !== 'video' || !c.fps || c.slowMotion) continue;
    const r = rateInfo(c.fps);
    const k = `${r.timebase}|${r.ntsc}`;
    tally.set(k, (tally.get(k) || 0) + c.duration);
  }
  let best = null;
  for (const [k, v] of tally) if (!best || v > best.v) best = { k, v };
  if (!best) return rateInfo(25);
  const [tb, ntsc] = best.k.split('|');
  return rateInfo(ntsc === 'true' ? (Number(tb) * 1000) / 1001 : Number(tb));
}

/**
 * @returns { rate, width, height, tracks: [{deviceId, name, kind, channels}], sequences: [{key, name, startTod, items}] }
 * item: { clip, deviceId, startF, durF, inSec, flag, note } in sequence frames.
 */
function buildTimelines(result, projectName) {
  const clips = result.clips;
  const rate = pickSequenceRate(clips);
  const fps = rate.fps;
  const F = (sec) => Math.round(sec * fps);
  const biggest = clips.filter((c) => c.kind === 'video').reduce((a, c) => (!a || c.width * c.height > a.width * a.height ? c : a), null);
  const tracks = result.devices.map((d) => ({
    deviceId: d.id, name: d.name, kind: d.type,
    channels: Math.max(0, ...clips.filter((c) => c.deviceId === d.id).map((c) => Math.min(c.audioChannels || 0, 8))),
    hasVideo: clips.some((c) => c.deviceId === d.id && c.kind === 'video'),
  }));
  // cameras first, in the user's order; then audio devices
  tracks.sort((a, b) => (a.hasVideo === b.hasVideo ? 0 : a.hasVideo ? -1 : 1));

  const sequences = [];

  // ---- Full day: real time, confirmed plus estimated (flagged)
  const dayClips = clips.filter((c) => c.status === 'confirmed' || c.status === 'estimated');
  if (dayClips.length) {
    const t0 = Math.floor(Math.min(...dayClips.map((c) => c.start)));
    const items = [];
    for (const tr of tracks) {
      const list = dayClips.filter((c) => c.deviceId === tr.deviceId).flatMap(piecesOf).sort((a, b) => a.start - b.start);
      let prev = null;
      for (const { clip: c, start, inSec, duration } of list) {
        const it = { clip: c, deviceId: tr.deviceId, startF: F(start - t0), durF: Math.max(1, F(duration)), inSec,
          flag: c.status === 'estimated' ? 'estimated' : null, uncertain: !!c.uncertain,
          note: c.status === 'estimated' ? `${c.uncertain ? 'Check the sync' : 'Estimated'}: placed by ${c.method}. ${[c.check, c.reason].filter(Boolean).join('. ')}`.trim() : null };
        if (prev && it.startF < prev.startF + prev.durF) {
          // one device cannot record two clips at once, so one of the two positions is slightly off
          if (it.flag === 'estimated' && !prev.flag) it.startF = prev.startF + prev.durF;
          else prev.durF = Math.max(1, it.startF - prev.startF);
        }
        items.push(it);
        prev = it;
      }
    }
    sequences.push({ key: 'full', name: `${projectName} - Full day`, startTod: secondsOfDay(t0), items });
  }

  // ---- Tight: confirmed only, gaps closed wherever no camera was rolling
  const conf = clips.filter((c) => c.status === 'confirmed');
  if (conf.length) {
    const cams = conf.filter((c) => c.kind === 'video');
    const pieces = conf.flatMap(piecesOf);
    const basis = (cams.length ? cams : conf).flatMap(piecesOf).map((p) => [p.start, p.start + p.duration]).sort((a, b) => a[0] - b[0]);
    const segs = [];
    for (const [s, e] of basis) {
      const last = segs[segs.length - 1];
      if (last && s <= last[1] + 1 / fps) last[1] = Math.max(last[1], e);
      else segs.push([s, e]);
    }
    const items = [];
    let cursor = 0; // frames
    for (const [s, e] of segs) {
      const segF = Math.max(1, F(e - s));
      for (const tr of tracks) {
        for (const { clip: c, start, inSec, duration } of pieces) {
          if (c.deviceId !== tr.deviceId) continue;
          const a = Math.max(s, start), b = Math.min(e, start + duration);
          if (b - a < 1 / fps) continue;
          const startF = cursor + F(a - s);
          const durF = Math.min(Math.max(1, F(b - a)), cursor + segF - startF);
          if (durF < 1) continue;
          items.push({ clip: c, deviceId: tr.deviceId, startF, durF, inSec: inSec + Math.max(0, a - start), flag: null, note: null });
        }
      }
      cursor += segF;
    }
    trimOverlaps(items);
    sequences.unshift({ key: 'tight', name: `${projectName} - Tight`, startTod: 0, items });
  }

  // ---- All clips: every camera file there is, in the order they were filmed
  const all = allClips(result, tracks, fps);
  if (all) sequences.push({ key: 'all', name: `${projectName} - All clips`, startTod: 0, items: all });

  // ---- Slow Motion and Unsynced: end to end, in the order they were shot
  for (const [key, label, status] of [['slowmo', 'Slow Motion', 'slowmo'], ['unsynced', 'Unsynced', 'unsynced']]) {
    const group = clips.filter((c) => c.status === status);
    if (!group.length) continue;
    const items = [];
    for (const tr of tracks) {
      let cursor = 0;
      const list = group.filter((c) => c.deviceId === tr.deviceId).sort((a, b) => (a.deviceTime || 0) - (b.deviceTime || 0) || a.name.localeCompare(b.name));
      for (const c of list) {
        const durF = Math.max(1, F(c.duration));
        items.push({ clip: c, deviceId: tr.deviceId, startF: cursor, durF, inSec: 0, flag: null, note: null });
        cursor += durF;
      }
    }
    sequences.push({ key, name: `${projectName} - ${label}`, startTod: 3600, items });
  }

  return { projectName, rate, width: biggest ? biggest.width : 1920, height: biggest ? biggest.height : 1080, tracks, sequences };
}

function trimOverlaps(items) {
  const byDev = new Map();
  for (const it of items) { if (!byDev.has(it.deviceId)) byDev.set(it.deviceId, []); byDev.get(it.deviceId).push(it); }
  for (const list of byDev.values()) {
    list.sort((a, b) => a.startF - b.startF);
    for (let i = 1; i < list.length; i++) {
      const prev = list[i - 1];
      if (list[i].startF < prev.startF + prev.durF) prev.durF = Math.max(1, list[i].startF - prev.startF);
    }
  }
}

module.exports = { buildTimelines, rateInfo };
