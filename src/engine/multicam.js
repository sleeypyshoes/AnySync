'use strict';
// Turns a sync into multicam takes, for the multicam exports. A take is a stretch where at
// least one camera was rolling without a break. This is the plain description every
// editor's writer works from; nothing here knows about XML.
const { secondsOfDay } = require('./sync');
const { chooseShots, findPauses } = require('./autocut');
const { loadLevels } = require('./levels');
const { mapLimit } = require('./scan');

const SPARE_SECONDS = 10;   // recorder sound kept either side of a take, so a cut can be stretched

/**
 * Takes made of the clips confirmed by audio, on a timeline of whole frames per take.
 *   options.autoCut   switch between cameras by itself; without it each take is one long
 *                     multicam clip on the main camera
 *   options.main      device id of the main camera (default: the first camera)
 *   options.levels    Map of path -> levels, from levelsFor()
 *
 * Returns { projectName, rate, width, height, autoCut, takes: [{
 *   name, fullName, startTod,                    "Take 1", and the same with the shoot's name in front
 *   startF, endF, lengthF,                       the take inside its "Everything in sync" timeline
 *   cameras: [{ deviceId, name, channels, clips }],
 *   recorders: [{ deviceId, name, channels, clips }],
 *       clips: [{ clip, startF, endF, inF, sound: [{ startF, endF, on }] }]
 *       sound says which parts of the clip's sound should play; one part unless it changes
 *   shots: [{ camera, startF, endF, clip }] }] }
 */
function buildMulticam(synced, options = {}) {
  const { result, timelines: tl } = synced;
  const fps = tl.rate.fps;
  const levels = options.levels || new Map();
  const confirmed = result.clips.filter((c) => c.status === 'confirmed' && c.start != null);
  const endOf = (c) => c.start + c.duration;

  const stretches = [];
  for (const c of confirmed.filter((x) => x.kind === 'video').sort((a, b) => a.start - b.start)) {
    const last = stretches[stretches.length - 1];
    if (last && c.start <= last.end + 1 / fps) last.end = Math.max(last.end, endOf(c));
    else stretches.push({ start: c.start, end: endOf(c) });
  }

  const pad = String(stretches.length).length;
  const takes = stretches.map((st, i) => {
    const touching = confirmed.filter((c) => c.start < st.end && endOf(c) > st.start);
    const sound = touching.filter((c) => c.kind !== 'video');
    const spareBefore = sound.length ? Math.min(SPARE_SECONDS, Math.max(0, st.start - Math.min(...sound.map((c) => c.start)))) : 0;
    const startF = Math.floor(spareBefore * fps);
    const zero = st.start - startF / fps;       // the moment frame 0 stands for
    const F = (t) => Math.round((t - zero) * fps);
    const endF = Math.max(startF + 1, F(st.end));
    const lastF = endF + Math.round(SPARE_SECONDS * fps);

    const place = (t) => {
      const clips = [];
      for (const c of touching.filter((x) => x.deviceId === t.deviceId).sort((a, b) => a.start - b.start)) {
        const at = F(c.start);
        const p = { clip: c, startF: Math.max(0, at), endF: c.kind === 'video' ? F(endOf(c)) : Math.min(lastF, F(endOf(c))), sound: [] };
        const prev = clips[clips.length - 1];
        // one device cannot record two clips at once, so one of the two positions is slightly off
        if (prev && prev.endF > p.startF) prev.endF = p.startF;
        if (prev && prev.endF <= prev.startF) clips.pop();
        p.inF = p.startF - at;
        if (p.endF > p.startF) clips.push(p);
      }
      return { deviceId: t.deviceId, name: t.name, channels: Math.max(0, ...clips.map((p) => (p.clip.hasAudio ? Math.min(p.clip.audioChannels || 1, 8) : 0))), clips };
    };
    const cameras = tl.tracks.filter((t) => t.hasVideo).map(place).filter((d) => d.clips.length);
    const recorders = tl.tracks.filter((t) => !t.hasVideo).map(place).filter((d) => d.clips.length);

    // Recorders play. A camera's own sound only plays where nothing better was recording.
    const covered = new Uint8Array(Math.max(lastF, endF));
    for (const d of recorders) for (const p of d.clips) { p.sound = [{ startF: p.startF, endF: p.endF, on: true }]; covered.fill(1, p.startF, p.endF); }
    for (const d of cameras) for (const p of d.clips) {
      if (!p.clip.hasAudio) continue;
      p.sound = uncoveredParts(covered, p.startF, p.endF, fps);
      for (const s of p.sound) if (s.on) covered.fill(1, s.startF, s.endF);
    }

    const mainIndex = Math.max(0, cameras.findIndex((d) => d.deviceId === options.main));
    const playing = [...cameras, ...recorders].flatMap((d) => d.clips).flatMap((p) => p.sound.filter((s) => s.on).map((s) => ({ ...s, clip: p.clip, inF: p.inF + s.startF - p.startF })));
    const pauses = !options.autoCut || cameras.length < 2 ? [] : findPauses(
      playing.filter((p) => levels.has(p.clip.path)).map((p) => ({ levels: levels.get(p.clip.path), at: p.startF / fps, from: p.inF / fps, to: (p.inF + p.endF - p.startF) / fps })), endF / fps);
    const first = touching.find((c) => c.kind === 'video' && c.start === st.start);
    const shots = chooseShots({
      cameras: cameras.map((d) => d.clips), startF, endF, main: mainIndex, pauses, fps, seed: `${first.clockStart}|${first.name}`,
    }).map((s) => ({ ...s, clip: cameras[s.camera].clips.find((p) => p.startF <= s.startF && s.startF < p.endF) }));

    const number = `Take ${String(i + 1).padStart(pad, '0')}`;
    return {
      name: stretches.length > 1 ? number : tl.projectName,
      fullName: stretches.length > 1 ? `${tl.projectName} - ${number}` : tl.projectName,
      startTod: secondsOfDay(st.start), startF, endF,
      lengthF: Math.max(endF, ...playing.map((p) => p.endF)),
      cameras, recorders, shots,
    };
  });
  return { projectName: tl.projectName, rate: tl.rate, width: tl.width, height: tl.height, autoCut: !!options.autoCut, takes };
}

/** Splits startF..endF into parts to play (nothing covers them for a second or more) and parts to switch off. */
function uncoveredParts(covered, startF, endF, minF) {
  const parts = [];
  const push = (a, b, on) => {
    const last = parts[parts.length - 1];
    if (last && last.on === on) last.endF = b; else parts.push({ startF: a, endF: b, on });
  };
  for (let a = startF; a < endF;) {
    let b = a + 1;
    while (b < endF && covered[b] === covered[a]) b++;
    push(a, b, !covered[a] && b - a >= minF);
    a = b;
  }
  return parts;
}

/** True when at least one take was covered by two or more cameras. */
const isMulticam = (mc) => mc.takes.some((t) => t.cameras.length > 1);

/** Measures every recording auto cut listens to. Files that cannot be read are left out. */
async function levelsFor(synced, { cacheDir = null, onProgress = () => {} } = {}) {
  const paths = new Set();
  for (const t of buildMulticam(synced).takes) {
    if (t.cameras.length < 2) continue;
    for (const d of [...t.cameras, ...t.recorders]) for (const p of d.clips) if (p.sound.some((s) => s.on)) paths.add(p.clip.path);
  }
  const levels = new Map();
  let done = 0;
  await mapLimit([...paths], 2, async (file) => {
    try { levels.set(file, await loadLevels(file, cacheDir)); } catch (_) { /* unreadable sound: cut without it */ }
    onProgress(++done, paths.size, file);
  });
  return levels;
}

module.exports = { buildMulticam, isMulticam, levelsFor };
