'use strict';
// Turns a sync into multicam takes, for the multicam exports. A take is a stretch where at
// least one camera was rolling without a break. Recordings much shorter than the shoot's
// longest take are not takes of their own: they go one after another in "Short clips". This
// is the plain description every editor's writer works from; nothing here knows about XML.
const { secondsOfDay } = require('./sync');
const { chooseShots, followLive, findPauses } = require('./autocut');
const { loadLevels } = require('./levels');
const { mapLimit } = require('./scan');
const { takeNames } = require('./takenames');
const { readTakeLogs } = require('./takelogs');
const { lesserVersions } = require('./soundversions');
const { piecesOf, endOf } = require('./pieces');

const SPARE_SECONDS = 10;   // recorder sound kept either side of a take, so a cut can be stretched
const TURN_SECONDS = 2;     // kept off a slider's camera either side of the moment it turns round
const SHORT_CLIPS = 'Short clips';
// Short: under a quarter of the longest take, and under ten minutes. In a shoot with no take
// of five minutes everything is short, so there only the scraps are gathered: under a tenth.
const shortUnder = (longest) => Math.min(600, longest * (longest >= 300 ? 0.25 : 0.1));
const SHORT_GAP_SECONDS = 1;                   // left between two short clips on their timeline

/**
 * Takes made of the clips confirmed by audio, on a timeline of whole frames per take.
 *   options.autoCut   use the cuts of Multicam's live mix, and switch by itself where there was none; without it each take is one long
 *                     multicam clip on the main camera
 *   options.main      device id of the main camera (default: the first camera)
 *   options.levels    Map of path -> levels, from levelsFor()
 *
 * Returns { projectName, rate, width, height, autoCut, takes: [{
 *   name, folder, fullName, startTod,            "Intro", "01 Intro", and that with the shoot's name in front
 *   gathered,                                    how many recordings are in "Short clips"; not set for a take
 *   startF, endF, lengthF,                       the take inside its "Everything in sync" timeline
 *   cameras: [{ deviceId, name, channels, clips }],
 *   recorders: [{ deviceId, name, channels, clips }],
 *       clips: [{ clip, startF, endF, inF, sound: [{ startF, endF, on }] }]
 *       sound says which parts of the clip's sound should play; one part unless it changes
 *   main,                                        index of the main camera in cameras
 *   shots: [{ camera, startF, endF, clip }] }] }
 */
function buildMulticam(synced, options = {}) {
  const { result, timelines: tl } = synced;
  const fps = tl.rate.fps;
  const levels = options.levels || new Map();
  const confirmed = result.clips.filter((c) => c.status === 'confirmed' && c.start != null);

  const stretches = [];
  for (const c of confirmed.filter((x) => x.kind === 'video').sort((a, b) => a.start - b.start)) {
    const last = stretches[stretches.length - 1];
    if (last && c.start <= last.end + 1 / fps) last.end = Math.max(last.end, endOf(c));
    else stretches.push({ start: c.start, end: endOf(c) });
  }

  const called = recordedNames(stretches, confirmed);
  const lengthOf = (st) => st.end - st.start;
  const longest = Math.max(0, ...stretches.map(lengthOf));
  // a recording with a name of its own is a take, however short
  const short = stretches.filter((st, i) => !called[i] && lengthOf(st) < shortUnder(longest));
  const gathered = short.length > 1 ? short : [];
  const own = stretches.map((st, i) => ({ st, name: called[i] })).filter(({ st }) => !gathered.includes(st));
  const names = nameTakes(own.map((t) => t.st), own.map((t) => t.name), tl.projectName);
  const groups = own.map((t, i) => ({ ...names[i], parts: [t.st], spare: SPARE_SECONDS }));
  if (gathered.length) groups.push({ name: SHORT_CLIPS, folder: SHORT_CLIPS, fullName: `${tl.projectName} - ${SHORT_CLIPS}`, gathered: gathered.length, parts: gathered, spare: 0 });

  const { turns, live, rules } = options.autoCut ? readTakeLogs(confirmed) : { turns: new Map(), live: [], rules: null };

  /** One stretch laid out in frames from baseF on, with up to spare seconds of recorder sound either side. */
  function layOut(st, baseF, spare) {
    const touching = confirmed.filter((c) => c.start < st.end && endOf(c) > st.start);
    const sound = touching.filter((c) => c.kind !== 'video');
    const spareBefore = sound.length ? Math.min(spare, Math.max(0, st.start - Math.min(...sound.map((c) => c.start)))) : 0;
    const startF = baseF + Math.floor(spareBefore * fps);
    const zero = st.start - startF / fps;       // the moment frame 0 stands for
    const F = (t) => Math.round((t - zero) * fps);
    const endF = Math.max(startF + 1, F(st.end));
    const lastF = endF + Math.round(spare * fps);
    const place = (t) => {
      const clips = [];
      for (const { clip: c, start, inSec, duration } of touching.filter((x) => x.deviceId === t.deviceId).flatMap(piecesOf).sort((a, b) => a.start - b.start)) {
        const at = F(start), end = F(start + duration);
        if (end <= baseF || at >= (c.kind === 'video' ? endF : lastF)) continue;
        const p = { clip: c, startF: Math.max(baseF, at), endF: c.kind === 'video' ? end : Math.min(lastF, end), sound: [] };
        const prev = clips[clips.length - 1];
        // one device cannot record two clips at once, so one of the two positions is slightly off
        if (prev && prev.endF > p.startF) prev.endF = p.startF;
        if (prev && prev.endF <= prev.startF) clips.pop();
        p.inF = p.startF - at + Math.round(inSec * fps);
        if (p.endF > p.startF) clips.push(p);
      }
      return { deviceId: t.deviceId, name: t.name, clips };
    };
    const turning = (deviceId) => (turns.get(deviceId) || [])
      .map((t) => ({ startF: Math.max(startF, F(t - TURN_SECONDS)), endF: Math.min(endF, F(t + TURN_SECONDS)) })).filter((z) => z.endF > z.startF);
    const mixed = live.map((l) => ({ deviceId: l.deviceId, startF: Math.max(startF, F(l.start)), endF: Math.min(endF, F(l.end)) })).filter((l) => l.endF > l.startF);
    return { startF, endF, lastF, touching, turning, mixed, devices: tl.tracks.map(place) };
  }

  const takes = groups.map(({ parts, spare, ...names }) => {
    const laid = [];
    for (const st of parts) {
      const before = laid[laid.length - 1];
      laid.push(layOut(st, before ? Math.max(before.lastF, before.endF) + Math.round(SHORT_GAP_SECONDS * fps) : 0, spare));
    }
    const { startF } = laid[0], { endF, lastF } = laid[laid.length - 1];
    const devicesOf = (video) => tl.tracks.map((t, i) => ({ t, i })).filter(({ t }) => !!t.hasVideo === video).map(({ t, i }) => {
      const clips = laid.flatMap((l) => l.devices[i].clips);
      return { deviceId: t.deviceId, name: t.name, channels: Math.max(0, ...clips.map((p) => (p.clip.hasAudio ? Math.min(p.clip.audioChannels || 1, 8) : 0))), clips };
    }).filter((d) => d.clips.length);
    const cameras = devicesOf(true), recorders = devicesOf(false);

    // Recorders play, but only the best version of each recording. A camera's own sound only
    // plays where nothing better was recording.
    const lesser = lesserVersions(recorders.flatMap((d) => d.clips.map((p) => p.clip.path)));
    const covered = new Uint8Array(Math.max(lastF, endF));
    for (const d of recorders) for (const p of d.clips) { p.sound = [{ startF: p.startF, endF: p.endF, on: !lesser.has(p.clip.path) }]; if (p.sound[0].on) covered.fill(1, p.startF, p.endF); }
    for (const d of cameras) for (const p of d.clips) {
      if (!p.clip.hasAudio) continue;
      p.sound = uncoveredParts(covered, p.startF, p.endF, fps);
      for (const s of p.sound) if (s.on) covered.fill(1, s.startF, s.endF);
    }

    const mainIndex = Math.max(0, cameras.findIndex((d) => d.deviceId === (options.main || (rules && rules.main))));
    const playing = [...cameras, ...recorders].flatMap((d) => d.clips).flatMap((p) => p.sound.filter((s) => s.on).map((s) => ({ ...s, clip: p.clip, inF: p.inF + s.startF - p.startF })));
    const pauses = !options.autoCut || cameras.length < 2 ? [] : findPauses(
      playing.filter((p) => levels.has(p.clip.path)).map((p) => ({ levels: levels.get(p.clip.path), at: p.startF / fps, from: p.inF / fps, to: (p.inF + p.endF - p.startF) / fps })), endF / fps);
    const first = laid[0].touching.find((c) => c.kind === 'video' && c.start === parts[0].start);
    const mixed = laid.flatMap((l) => l.mixed).map((l) => ({ ...l, camera: cameras.findIndex((d) => d.deviceId === l.deviceId) })).filter((l) => l.camera >= 0);
    const shots = followLive(mixed, {
      cameras: cameras.map((d) => d.clips), avoid: cameras.map((d) => laid.flatMap((l) => l.turning(d.deviceId))),
      startF, endF, main: mainIndex, pauses, fps,
      ...(rules ? { pace: rules.pace, swing: rules.swing, often: cameras.map((d) => rules.often.get(d.deviceId)) } : {}), seed: `${first.clockStart}|${first.name}`,
    }).map((s) => ({ ...s, clip: cameras[s.camera].clips.find((p) => p.startF <= s.startF && s.startF < p.endF) }));

    return {
      ...names,
      startTod: secondsOfDay(parts[0].start), startF, endF,
      lengthF: Math.max(endF, ...playing.map((p) => p.endF)),
      cameras, recorders, shots, main: mainIndex,
    };
  });
  return { projectName: tl.projectName, rate: tl.rate, width: tl.width, height: tl.height, autoCut: !!options.autoCut, takes };
}

/** What each stretch was called on the PiPrompter, or null. */
function recordedNames(stretches, clips) {
  const known = takeNames(clips.map((c) => c.path));
  return stretches.map((st) => {
    // seconds of the take each name was recorded for, sound first: a camera can roll across several
    const found = new Map();
    const count = (list) => {
      for (const c of list) {
        const shared = Math.min(st.end, c.start + c.duration) - Math.max(st.start, c.start);
        if (shared > 0 && known.has(c.path)) found.set(known.get(c.path), (found.get(known.get(c.path)) || 0) + shared);
      }
    };
    const byStart = [...clips].sort((a, b) => a.start - b.start);
    count(byStart.filter((c) => c.kind !== 'video'));
    if (!found.size) count(byStart.filter((c) => c.kind === 'video'));
    const longest = Math.max(...found.values());
    const all = [...found].filter(([, s]) => s >= Math.min(longest, 5)).map(([name]) => name);
    return all.length > 2 ? `${all[0]} + ${all.length - 1} more` : all.join(' + ') || null;
  });
}

/**
 * What each take is called: its name on the PiPrompter, or else "Take 1", "Take 2" by order.
 * Named takes get their number on the folder, so folders stay in shooting order.
 */
function nameTakes(stretches, names, projectName) {
  const pad = String(stretches.length).length;
  const anyNamed = names.some(Boolean);
  if (!anyNamed && names.length === 1) return [{ name: projectName, folder: projectName, fullName: projectName }];
  const base = names.map((name, i) => name || `Take ${String(i + 1).padStart(pad, '0')}`);
  // the same name twice: both get the time they started, to the second if the minute is not enough
  const clock = (i, parts) => {
    const s = Math.floor(secondsOfDay(stretches[i].start));
    return [s / 3600, (s / 60) % 60, s % 60].slice(0, parts).map((v) => String(Math.floor(v)).padStart(2, '0')).join('.');
  };
  names = base;
  for (const parts of [2, 3]) {
    const same = (name) => names.filter((n) => n.toLowerCase() === name.toLowerCase()).length;
    names = names.map((name, i) => (same(name) > 1 ? `${base[i]} (${clock(i, parts)})` : name));
  }
  return names.map((name, i) => {
    const folder = anyNamed ? `${String(i + 1).padStart(2, '0')} ${name}` : name;
    return { name, folder, fullName: `${projectName} - ${folder}` };
  });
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

/**
 * Measures every recording auto cut listens to. Files that cannot be read are left out.
 * With a gate it can be paused; once signal is aborted nothing more is read.
 */
async function levelsFor(synced, { cacheDir = null, onProgress = () => {}, gate = null, signal = null } = {}) {
  const paths = new Set();
  for (const t of buildMulticam(synced).takes) {
    if (t.cameras.length < 2) continue;
    for (const d of [...t.cameras, ...t.recorders]) for (const p of d.clips) if (p.sound.some((s) => s.on)) paths.add(p.clip.path);
  }
  const levels = new Map();
  let done = 0;
  await mapLimit([...paths], 2, async (file) => {
    if (gate) await gate.wait();
    if (signal && signal.aborted) return;
    try { levels.set(file, await loadLevels(file, cacheDir, gate)); } catch (_) { /* unreadable sound: cut without it */ }
    onProgress(++done, paths.size, file);
  });
  return levels;
}

module.exports = { buildMulticam, isMulticam, levelsFor };
