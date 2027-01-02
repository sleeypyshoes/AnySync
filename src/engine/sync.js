'use strict';
// The sync engine.
//
// A device's clock is normally wrong by the same amount for every clip it records, so
// the job is to find one offset per device, then fine-tune each clip by its audio.
// Clips without usable audio go by the nearest clips that matched (clockjumps.js).
//
//   1. give every clip a time on its own device's clock (timecode if it is free-run)
//   2. pick the device with the most usable audio as the reference
//   3. per device: match a few probe clips, searching wider and wider, and only
//      lock the device when independent probes agree on the same offset
//   4. place every clip by the locked offset, fine-tune by audio
//   5. re-check every clip against longer recordings, so short clips sit exactly
//      on the long ones
//      and then every two recordings that ran together are compared with each other, which finds the ones that are
//      out and the ones with sound missing in the middle (agree.js)
//   6. clips still without a place are searched for one by one, all of their sound against
//      every other recording (wholeclip.js). What is found there has to be certain
//
// Devices that match each other but not the reference are synced as a group of their own,
// with a reference of their own, so one long stray clip can't keep a whole shoot apart.
const os = require('os');
const { loadFeatures, loudest, FRAME_RATE } = require('./audio');
const { correlate } = require('./correlate');
const { mapLimit } = require('./scan');
const { placeUnmatched, findJumps } = require('./clockjumps');
const { agree } = require('./agree');
const { findWholeClip, findBetween, guessFromNames, nameOrder } = require('./wholeclip');

const DEFAULTS = {
  probesPerDevice: 5,
  probeSeconds: 60,
  minProbeSeconds: 6,
  stageWindows: [10, 600, Infinity],  // seconds either side of where the clocks say
  stageNames: ['within 10 s of the clocks', 'within 10 min of the clocks', 'anywhere in the day'],
  agreeTolerance: 2.5,                // probes must agree within this (camera clocks only tick once a second)
  clockWander: 7.5,                   // a clock that jumps a little still gives one offset, this far either side
  fineWindow: 3,                      // seconds searched around the locked offset
  fineSegmentSeconds: 30,
  minActivity: 0.02,                 // below this the audio is a tone, hum or silence
  minRmsDb: -75,
  strayHours: 12,                     // nothing that matched by sound this near: another day's clip
};

const ALONE = 'nothing else was recording sound here';
const end = (c) => c.start + c.duration;
const clockOf = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

const median = (xs) => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

function wrapDay(x) {
  return ((x + 43200) % 86400 + 86400) % 86400 - 43200;
}

function isStrong(m, wide) {
  if (!m) return false;
  if (wide) return m.score >= 0.07 && m.z >= 8 && m.ratio >= 1.3;
  return m.score >= 0.07 && m.z >= 5 && m.ratio >= 1.15;
}

function nameKey(p) {
  return String(p).replace(/\\/g, '/').split('/').pop().toLowerCase();
}
function parentKey(p) {
  const parts = String(p).replace(/\\/g, '/').split('/');
  return (parts[parts.length - 2] || '').toLowerCase();
}

/**
 * Works out each device's own time base: free-run timecode when it has one, else its clock. Free-run timecode keeps
 * the same distance from the clock until somebody sets it again or the camera resets it, so a day can hold several runs
 * of it (c.tcSession). Each run is tied to the clock by itself. Record-run timecode moves against the clock at every clip.
 */
function buildTimeBase(device) {
  const withTc = device.clips.filter((c) => c.tcSeconds != null && c.clockStart != null && !c.slowMotion).sort((a, b) => a.clockStart - b.clockStart);
  device.tcMode = withTc.length === 1 ? 'single clip' : 'none';
  device.timeBase = 'clock';
  const runs = [];
  for (const c of withTc) {
    const run = runs[runs.length - 1];
    const diff = run ? run.diffs[0] + wrapDay(c.clockStart - c.tcSeconds - run.diffs[0]) : c.clockStart - c.tcSeconds;
    if (run && Math.abs(diff - median(run.diffs)) <= 2) { run.clips.push(c); run.diffs.push(diff); } else runs.push({ clips: [c], diffs: [diff] });
  }
  for (const c of device.clips) { c.deviceTime = c.clockStart; c.tcSession = null; }
  if (withTc.length < 2) return;
  // clips shot straight after each other look steady in record run too, so a run has to last through some waiting
  const steady = runs.filter((r) => {
    const last = r.clips[r.clips.length - 1];
    return r.clips.length >= (runs.length > 1 ? 3 : 2) && (runs.length === 1 || last.clockStart - r.clips[0].clockStart > 30 + 1.2 * r.clips.slice(0, -1).reduce((t, c) => t + c.duration, 0));
  });
  if (steady.reduce((n, r) => n + r.clips.length, 0) * 2 < withTc.length || !steady.length) { device.tcMode = 'record run'; return; }
  device.timeBase = 'timecode';
  device.tcMode = runs.length === 1 ? 'free run' : 'free run, set again';
  for (const r of steady) {
    const tcToClock = median(r.diffs);
    // put the timecode on the same calendar day as the clock
    for (const c of r.clips) { c.deviceTime = c.clockStart + wrapDay(c.tcSeconds + tcToClock - c.clockStart); c.tcSession = runs.indexOf(r); }
  }
}

/** A 48-point loudness outline of a clip, for the waiting screen. */
function waveOf(f) {
  if (!f || !f.energy || !f.frames) return null;
  const n = 48, out = [];
  for (let i = 0; i < n; i++) {
    const a = Math.floor((i * f.frames) / n), b = Math.max(a + 1, Math.floor(((i + 1) * f.frames) / n));
    out.push((f.energy[Math.min(b, f.frames)] - f.energy[a]) / (b - a));
  }
  const max = Math.max(...out) || 1;
  return out.map((v) => Math.round((v / max) * 100) / 100);
}

/**
 * From several matches of parts of one clip ({ start, m: { score } }), the largest
 * group that agree within a quarter second; ties go to the group with the strongest match.
 */
function agreeingGroup(found, tolerance = 0.25) {
  let good = [];
  const top = (list) => Math.max(...list.map((g) => g.m.score));
  for (const f of found) {
    const group = found.filter((g) => Math.abs(g.start - f.start) < tolerance);
    if (group.length > good.length || (group.length === good.length && top(group) > top(good))) good = group;
  }
  return good;
}

async function runSync(project, options = {}) {
  const opt = Object.assign({}, DEFAULTS, options);
  const report = opt.onProgress || (() => {});
  // With opt.gate (a Gate from jobs.js) the sync can be paused, and stopped through opt.signal
  const breathe = async () => {
    if (!opt.gate) return;
    await new Promise((r) => setImmediate(r));   // lets a pause or a stop in
    await opt.gate.wait();
    if (opt.signal && opt.signal.aborted) throw new Error('stopped');
  };
  const STEPS = ['Listening to audio', 'Finding each device\'s clock offset', 'Placing clips', 'Checking every clip against the long recordings'];
  let devicesForReport = [];
  let referenceForReport = null;
  let listenInfo = null;
  // Every progress message carries the whole picture for the waiting screen:
  // which step, how far, how long, and what has been found for each device so far.
  const progress = (p) => {
    try {
      const step = Math.max(0, STEPS.indexOf(p.stage));
      const { device: current, ...rest } = p;
      report({
        ...rest, step: step + 1, steps: STEPS, elapsedMs: Date.now() - tStart,
        listen: listenInfo,
        devices: devicesForReport.map((d) => ({
          name: d.name, type: d.type, clips: d.clips.length,
          state: d === referenceForReport ? 'reference' : d.locked ? 'locked' : d.lockFailed ? 'not found' : d === current ? 'searching' : 'waiting',
          offset: d.locked && d !== referenceForReport ? d.offset : null, method: d.lockMethod || null,
          confirmed: d.clips.filter((c) => c.status === 'confirmed').length,
        })),
      });
    } catch (_) { /* the waiting screen must never stop a sync */ }
  };
  const timings = {};
  const warnings = [];
  const tStart = Date.now();
  const devices = project.devices.filter((d) => d.clips.length);
  const anchors = project.anchors || { pairs: [] };
  const manual = project.manualOffsets || {};

  // ---------- 1. time bases and clip states
  const all = [];
  for (const d of devices) {
    buildTimeBase(d);
    for (const c of d.clips) {
      c.deviceId = d.id;
      c.status = c.slowMotion ? 'slowmo' : 'pending';
      c.method = c.slowMotion ? 'slow motion, not synced' : null;
      c.start = null; c.score = null; c.z = null; c.matchedTo = null; c.driftPpm = null;
      c.residual = null; c.reason = null; c.uncertain = false; c.check = null; c.pinned = false; c.gaps = null; c.peakDb = null; c.weak = false; c.feats = null; c.usableAudio = false;
      all.push(c);
    }
  }

  // ---------- 2. fingerprints
  let t0 = Date.now();
  const toRead = all.filter((c) => c.status !== 'slowmo' && c.hasAudio);
  const totalAudio = toRead.reduce((s, c) => s + c.duration, 0);
  let doneAudio = 0;
  let cachedCount = 0;
  let heard = 0;
  const tListen = Date.now();
  await mapLimit(toRead, Math.max(2, Math.min(4, os.cpus().length - 1)), async (c) => {
    await breathe();
    try {
      // read at the same time, so a big file comes off a slow drive once
      const hot = c.kind === 'audio' && c.bitDepth >= 32 ? loudest(c.path, { cacheDir: opt.cacheDir, gate: opt.gate }) : null;
      try { c.feats = await loadFeatures(c.path, { cacheDir: opt.cacheDir, durationHint: c.duration, gate: opt.gate }); } finally { c.peakDb = await hot; }
      if (opt.signal && opt.signal.aborted) return;
      if (c.feats.cached) cachedCount++;
      c.usableAudio = c.feats.frames > 200 && c.feats.activity >= opt.minActivity && c.feats.rmsDb >= opt.minRmsDb;
      c.audioNote = c.usableAudio ? null : (c.feats.rmsDb < opt.minRmsDb ? 'audio is silent' : 'audio is a constant tone or hum');
    } catch (e) {
      c.audioNote = 'audio could not be read';
      warnings.push(`${c.name}: ${e.message}`);
    }
    doneAudio += c.duration;
    heard++;
    const secs = (Date.now() - tListen) / 1000;
    const freshDone = Math.max(0, doneAudio);
    listenInfo = {
      clipsDone: heard, clips: toRead.length, audioDone: doneAudio, audioTotal: totalAudio, fromCache: cachedCount,
      speed: secs > 1 ? freshDone / secs : null,
      etaSeconds: secs > 2 && freshDone > 0 ? ((totalAudio - doneAudio) / freshDone) * secs : null,
      last: { name: c.name, seconds: c.duration, usable: c.usableAudio, note: c.audioNote || null, wave: waveOf(c.feats) },
    };
    progress({ stage: 'Listening to audio', detail: c.name, fraction: totalAudio ? doneAudio / totalAudio : 1 });
  });
  timings.fingerprints = Date.now() - t0;
  timings.audioSeconds = totalAudio;
  timings.fingerprintsFromCache = cachedCount;

  // ---------- 3. reference device
  t0 = Date.now();
  const usableSeconds = (d) => d.clips.reduce((s, c) => s + (c.usableAudio ? c.duration : 0), 0);
  const ranked = [...devices].sort((a, b) => usableSeconds(b) - usableSeconds(a) || (a.type === 'audio' ? -1 : 1));
  let reference = ranked[0];
  const placed = []; // { clip, deviceId }
  const deviceById = new Map(devices.map((d) => [d.id, d]));
  devicesForReport = devices;
  referenceForReport = reference;
  for (const d of devices) {
    d.lockFailed = false;
    d.locked = false; d.isClockMaster = false; d.offset = null; d.lockMethod = null; d.probes = []; d.lockStage = null; d.lockMs = 0; d.isReference = false; d.groupRef = false; d.syncGroup = 0; d.clipByClip = false; d.ownPlace = null;
  }

  function addPlaced(c) {
    if (c.feats && c.usableAudio && !placed.some((p) => p.clip === c)) placed.push({ clip: c, deviceId: c.deviceId });
  }

  const isRef = (d) => d.isReference || d.groupRef;
  /** Everything in this device's group is compared with it: its clips go where its own clock says. */
  function placeReference(d) {
    d.locked = true; d.offset = 0; d.lockMethod = 'reference';
    const list = d.clips.filter((c) => c.status !== 'slowmo').sort((a, b) => a.deviceTime - b.deviceTime);
    let prev = null;
    for (const c of list) {
      c.start = c.deviceTime; c.status = 'confirmed'; c.method = 'reference track'; c.residual = 0;
      // recorders split long takes into back-to-back files: butt those together exactly
      if (prev && d.type === 'audio' && Math.abs(c.deviceTime - (prev.deviceTime + prev.duration)) < 3) {
        c.start = prev.start + prev.duration; c.method = 'reference track, joined to previous file';
      }
      prev = c;
      addPlaced(c);
    }
  }
  /** Takes back placeReference, for a device that nothing turned out to match. */
  function unplace(d) {
    d.locked = false; d.offset = null; d.lockMethod = null; d.isReference = false; d.groupRef = false;
    for (const c of d.clips) if (c.status !== 'slowmo') { c.start = null; c.status = 'pending'; c.method = null; c.residual = null; }
    for (let i = placed.length - 1; i >= 0; i--) if (placed[i].deviceId === d.id) placed.splice(i, 1);
  }
  if (reference) { reference.isReference = true; placeReference(reference); }

  // ---------- anchors (clips the user already synced in their editor)
  const clipByKey = new Map();
  for (const c of all) {
    clipByKey.set(`${parentKey(c.path)}/${nameKey(c.path)}`, c);
    const k = nameKey(c.path);
    clipByKey.set(k, clipByKey.has(k) ? null : c); // null = ambiguous name
  }
  const findClip = (ref) => clipByKey.get(`${ref.parent}/${ref.name}`) || clipByKey.get(ref.name) || null;
  const anchorPairs = [];
  for (const p of anchors.pairs || []) {
    const a = findClip(p.a), b = findClip(p.b);
    if (a && b && a.deviceId !== b.deviceId) anchorPairs.push({ a, b, delta: p.delta });
  }
  /** Where a placed partner says this clip must start, or null. */
  function pinFor(c) {
    for (const p of anchorPairs) {
      if (p.a === c && p.b.start != null && p.b.status === 'confirmed') return { start: p.b.start - p.delta, partner: p.b };
      if (p.b === c && p.a.start != null && p.a.status === 'confirmed') return { start: p.a.start + p.delta, partner: p.a };
    }
    return null;
  }

  // ---------- matching helpers
  /** Best match of clip segment against already placed audio from other devices. */
  function search(c, segStart, segLen, predicted, window, wide, filter) {
    let best = null;
    const group = deviceById.get(c.deviceId).syncGroup;
    const segSec = segLen / FRAME_RATE;
    for (const p of placed) {
      if (p.deviceId === c.deviceId || deviceById.get(p.deviceId).syncGroup !== group) continue;
      if (filter && !filter(p.clip)) continue;
      const q = p.clip;
      let lagMin = -Infinity, lagMax = Infinity;
      if (Number.isFinite(window)) {
        if (q.start + q.duration < predicted - window || q.start > predicted + window + segSec) continue;
        lagMin = (predicted - window - q.start) * FRAME_RATE;
        lagMax = (predicted + window - q.start) * FRAME_RATE;
      }
      const m = correlate(c.feats, segStart, segLen, q.feats, lagMin, lagMax);
      if (!m) continue;
      m.time = q.start + m.lag / FRAME_RATE; // timeline time of the segment's first frame
      m.to = q;
      m.strong = isStrong(m, wide);
      if (!best || (m.strong && !best.strong) || (m.strong === best.strong && m.score > best.score)) best = m;
    }
    return best;
  }

  /** The stretch of a clip with the most going on in it. */
  function busiestSegment(c, seconds) {
    const len = Math.min(c.feats.frames, Math.round(seconds * FRAME_RATE));
    if (len >= c.feats.frames) return { start: 0, len };
    const step = 5 * FRAME_RATE;
    let best = 0, bestE = -1;
    for (let s = 0; s + len <= c.feats.frames; s += step) {
      const e = c.feats.energy[s + len] - c.feats.energy[s];
      if (e > bestE) { bestE = e; best = s; }
    }
    return { start: best, len };
  }

  function pickProbes(d) {
    const ok = d.clips.filter((c) => c.usableAudio && c.status !== 'slowmo' && c.duration >= opt.minProbeSeconds)
      .sort((a, b) => a.deviceTime - b.deviceTime);
    if (!ok.length) return [];
    const n = Math.min(opt.probesPerDevice, ok.length);
    const picks = [];
    for (let i = 0; i < n; i++) {
      const bucket = ok.slice(Math.floor((i * ok.length) / n), Math.floor(((i + 1) * ok.length) / n));
      picks.push(bucket.reduce((a, b) => (b.duration > a.duration ? b : a)));
    }
    return picks;
  }

  /**
   * For a clip too short to have a second stretch beside the one that matched: the part of it
   * that the other recording covers is cut in two, and each half is searched for by itself,
   * as widely as the whole was. Both have to be strong and land on the same moment.
   */
  function halvesAgree(h, window, wide) {
    const { c, m } = h;
    const clipStart = c.deviceTime + h.offset;
    const from = Math.max(0, Math.ceil((m.to.start - clipStart) * FRAME_RATE));
    const to = Math.min(c.feats.frames, Math.floor((m.to.start + m.to.duration - clipStart) * FRAME_RATE));
    const len = Math.floor((to - from) / 2);
    if (len < 5 * FRAME_RATE) return false;
    return [from, from + len].every((start) => {
      const half = search(c, start, len, c.deviceTime + start / FRAME_RATE, window, wide);
      return half && half.strong && half.to === m.to && Math.abs(half.time - (clipStart + start / FRAME_RATE)) <= 0.15;
    });
  }

  function tryLock(d) {
    const began = Date.now();
    const finish = (ok) => { d.lockMs += Date.now() - began; return ok; };
    // offsets implied by the user's own synced XML
    const implied = [];
    for (const c of d.clips) {
      if (c.status === 'slowmo') continue;
      const pin = pinFor(c);
      if (pin) implied.push(pin.start - c.deviceTime);
    }
    if (implied.length) {
      const med = median(implied);
      const spread = Math.max(...implied.map((x) => Math.abs(x - med)));
      if (spread > opt.agreeTolerance) warnings.push(`${d.name}: its clock moved by up to ${spread.toFixed(1)} s between the clips in your synced XML. Those clips are where you put them, and the rest go by the nearest of them and by sound.`);
      d.locked = true; d.offset = med; d.lockMethod = `your synced XML (${implied.length} clip${implied.length > 1 ? 's' : ''})`;
      return finish(true);
    }
    if (!placed.length) return finish(false);
    const probes = pickProbes(d);
    if (!probes.length) return finish(false);
    d.probes = probes.map((c) => ({ clip: c.name, seconds: 0, stage: null, offset: null, score: null, z: null, matchedTo: null, agreed: false }));
    for (let s = 0; s < opt.stageWindows.length; s++) {
      const window = opt.stageWindows[s];
      const wide = !Number.isFinite(window) || window > 60;
      const hits = [];
      probes.forEach((c, i) => {
        const seg = busiestSegment(c, opt.probeSeconds);
        const predicted = c.deviceTime + seg.start / FRAME_RATE;
        const m = search(c, seg.start, seg.len, predicted, window, wide);
        const rec = d.probes[i];
        rec.seconds = seg.len / FRAME_RATE;
        if (m && (rec.score == null || m.strong || m.score > rec.score)) {
          rec.stage = opt.stageNames[s]; rec.score = m.score; rec.z = m.z; rec.matchedTo = m.to.name;
          rec.offset = m.time - predicted; rec.strong = m.strong;
        }
        if (m && m.strong) hits.push({ i, c, seg, offset: m.time - predicted, m });
      });
      // largest group of probes that agree
      let group = [];
      for (const h of hits) {
        const g = hits.filter((x) => Math.abs(x.offset - h.offset) <= opt.agreeTolerance);
        if (g.length > group.length) group = g;
      }
      if (group.length === 1 && hits.length === 1) {
        // Only one clip overlaps anything. Accept it only if a second, separate
        // part of the same clip lands on the same offset.
        const h = group[0];
        const c = h.c;
        const len = Math.min(h.seg.len, Math.floor(c.feats.frames / 2));
        const other = h.seg.start >= c.feats.frames - (h.seg.start + h.seg.len) ? 0 : c.feats.frames - len;
        const separate = Math.abs(other - h.seg.start) >= Math.min(len, h.seg.len) * 0.9 && len >= 5 * FRAME_RATE;
        if (separate) {
          const predicted = c.deviceTime + other / FRAME_RATE + h.offset;
          const m2 = search(c, other, len, predicted, opt.agreeTolerance, false);
          // Within one recording the two parts must line up exactly. In two different
          // recordings they can be further apart: camera clocks only tick once a second.
          const tolerance = m2 && m2.to === h.m.to ? 0.15 : opt.agreeTolerance;
          if (m2 && m2.strong && Math.abs(m2.time - predicted) <= tolerance) group = [h, h];
        } else if (halvesAgree(h, window, wide)) group = [h, h];
      }
      if (group.length >= 2) {
        d.locked = true;
        d.offset = median(group.map((g) => g.offset));
        d.lockStage = opt.stageNames[s];
        const distinct = new Set(group.map((g) => g.i)).size;
        d.lockMethod = distinct >= 2 ? `audio, ${distinct} of ${probes.length} probe clips agree` : 'audio, two parts of one clip agree';
        for (const g of group) d.probes[g.i].agreed = true;
        // a match this clear is right even when the others say something else: the clock moved
        d.ownPlace = new Map(hits.filter((h) => !group.includes(h) && h.m.score >= 0.15 && h.m.z >= 12 && h.m.ratio >= 1.6).map((h) => [h.c, h.offset]));
        return finish(true);
      }
      progress({ stage: 'Finding each device\'s clock offset', detail: `${d.name}: nothing ${opt.stageNames[s]}, searching wider`, device: d });
    }
    return finish(false);
  }

  /** Fine-tunes one clip around a predicted start. Returns true when audio confirmed it. */
  function fineTune(c, predicted, window, filter) {
    const frames = c.feats.frames;
    const segLen = Math.min(frames, Math.round(opt.fineSegmentSeconds * FRAME_RATE));
    const starts = frames <= 1.5 * segLen ? [0] : [0.1, 0.5, 0.9].map((f) => Math.round(Math.min(frames - segLen, Math.max(0, f * frames - segLen / 2))));
    const len = frames <= 1.5 * segLen ? frames : segLen;
    const found = [];
    for (const s of starts) {
      const m = search(c, s, len, predicted + s / FRAME_RATE, window, false, filter);
      if (m && m.strong) found.push({ s, start: m.time - s / FRAME_RATE, m });
    }
    if (!found.length) return false;
    const good = agreeingGroup(found);
    const best = good.reduce((a, b) => (b.m.score > a.m.score ? b : a), good[0]);
    c.start = median(good.map((f) => f.start));
    c.score = best.m.score; c.z = best.m.z; c.matchedTo = best.m.to.name; c.matchedDevice = deviceById.get(best.m.to.deviceId).name;
    if (good.length >= 2) {
      const a = good[0], b = good[good.length - 1];
      const dt = (b.s - a.s) / FRAME_RATE;
      c.driftPpm = dt > 60 ? ((b.start - a.start) / dt) * 1e6 : null;
    }
    return true;
  }

  function placeDevice(d) {
    const clockWord = d.timeBase === 'timecode' ? 'timecode' : 'clock';
    for (const c of d.clips) {
      if (c.status === 'slowmo') continue;
      const predicted = c.deviceTime + (d.ownPlace && d.ownPlace.has(c) ? d.ownPlace.get(c) : d.offset);
      const pin = pinFor(c);
      if (pin) {
        c.start = pin.start; c.status = 'confirmed'; c.method = 'your sync'; c.pinned = true; c.matchedTo = pin.partner.name;
        continue;
      }
      if (c.usableAudio && fineTune(c, predicted, opt.fineWindow)) {
        c.status = 'confirmed'; c.method = 'audio match';
      } else {
        c.start = predicted; c.status = 'estimated'; c.method = `device ${clockWord} + offset`;
        c.reason = !c.hasAudio ? 'no audio track' : (c.audioNote || (c.feats && c.feats.activity < 0.06 ? 'audio has little to match (tone, hum or near silence)' : ALONE));
      }
    }
    // the audio-confirmed clips give a better offset than the probes did
    const confirmed = d.clips.filter((c) => c.status === 'confirmed' && !c.pinned);
    if (confirmed.length) {
      d.offset = median(confirmed.map((c) => c.start - c.deviceTime));
      placeUnmatched(d, d.clips.filter((c) => c.status === 'estimated'), confirmed, d.offset);
    }
    for (const c of d.clips) if (c.status === 'confirmed') addPlaced(c);
  }

  const crosses = (a, start, others) => others.some((b) => Math.min(start + a.duration, b.start + b.duration) - Math.max(start, b.start) > 0.5);
  /** Every one of these clips searched for by itself (wholeclip.js). Returns [{ c, start, score, z, to }]. */
  async function searchEach(d, clips, taken) {
    const found = [];
    const others = placed.filter((p) => p.deviceId !== d.id && (!d.locked || deviceById.get(p.deviceId).syncGroup === d.syncGroup)).map((p) => p.clip);
    for (const [i, c] of clips.entries()) {
      progress({ stage: 'Finding each device\'s clock offset', detail: `${d.name}: all of ${c.name}, clip ${i + 1} of ${clips.length}`, device: d });
      const m = await findWholeClip(c, others, breathe);
      if (m) found.push({ c, ...m });
    }
    // one device can't record two clips at once, so of two that cross the weaker is wrong
    const kept = [];
    for (const f of found.sort((a, b) => b.z - a.z)) if (!crosses(f.c, f.start, [...taken, ...kept.map((k) => ({ start: k.start, duration: k.c.duration }))])) kept.push(f);
    return kept;
  }
  function placeFound({ c, start, score, z, to }) {
    Object.assign(c, { start, score, z, status: 'confirmed', method: 'audio match, whole clip searched', matchedTo: to.name, matchedDevice: deviceById.get(to.deviceId).name, reason: null, uncertain: false, check: null });
    addPlaced(c);
  }
  /** For a device the probes could not place: most of its clips may have been recorded with nothing else rolling. */
  async function searchClipByClip(d) {
    const began = Date.now();
    const usable = d.clips.filter((c) => c.status === 'unsynced' && c.usableAudio);
    let found = await searchEach(d, usable, []);
    for (const c of usable) c.reason = 'all of its sound was compared with every other recording, and nothing matched';
    if (found.length) {
      // one group only: another group has a time of its own
      const groupOf = (f) => deviceById.get(f.to.deviceId).syncGroup;
      const tally = (g) => found.filter((f) => groupOf(f) === g).length;
      const group = found.map(groupOf).reduce((a, b) => (tally(b) > tally(a) ? b : a));
      found = found.filter((f) => groupOf(f) === group);
      d.syncGroup = group; d.lockFailed = false;
      const offsets = found.map((f) => f.start - f.c.deviceTime);
      d.lockMethod = `audio, every clip searched in full: ${found.length} of ${d.clips.length} matched`;
      const middle = median(offsets), near = found.filter((f) => Math.abs(f.start - f.c.deviceTime - middle) <= opt.clockWander);
      if ((found.length > 1 && Math.max(...offsets) - Math.min(...offsets) <= opt.agreeTolerance) || (near.length >= 3 && near.length >= 0.8 * found.length)) {
        // its clock can be trusted after all, give or take the jumps in it
        d.locked = true; d.offset = middle;
        d.ownPlace = new Map(found.map((f) => [f.c, f.start - f.c.deviceTime]));
        placeDevice(d);
        for (const f of found) if (f.c.status !== 'confirmed') placeFound(f);
      } else {
        d.clipByClip = true;
        found.forEach(placeFound);
        const guess = guessFromNames(found.map((f) => f.c), opt.agreeTolerance);
        searchBetween(d);
        const others = placed.map((p) => p.clip).filter((q) => q.deviceId !== d.id && deviceById.get(q.deviceId).syncGroup === group);
        if (guess) for (const c of d.clips) {
          const at = c.status === 'unsynced' ? guess(c) : null;
          if (at == null) continue;
          const mates = d.clips.filter((x) => x !== c && x.status === 'confirmed');
          if (c.usableAudio && !crosses(c, at, mates) && fineTune(c, at, opt.fineWindow) && !crosses(c, c.start, mates)) {
            c.status = 'confirmed'; c.method = 'audio match, near the time in its name'; c.reason = null; addPlaced(c);
          } else {
            c.start = null; c.score = null; c.z = null; c.matchedTo = null;
            if (!others.some((q) => at < q.start + q.duration + opt.agreeTolerance && at + c.duration > q.start - opt.agreeTolerance)) c.reason = 'going by the time in its name, nothing else was recording';
          }
        }
      }
    }
    d.lockMs += Date.now() - began;
  }
  /**
   * The names say what order a device's clips came in, so one that is still missing has to be between the found clips on
   * either side of it. In that much less sound a fainter match stands out. If the names and the sound disagree about the
   * order of the clips that were found, the names count for nothing.
   */
  function searchBetween(d) {
    const order = nameOrder(d.clips);
    const isFound = (c) => c.status === 'confirmed';
    const known = order ? order.filter(isFound) : [];
    if (known.length < 2 || known.some((c, i) => i && c.start < known[i - 1].start)) return;
    const others = placed.map((p) => p.clip).filter((q) => q.deviceId !== d.id && deviceById.get(q.deviceId).syncGroup === d.syncGroup);
    const dayStart = Math.min(...others.map((q) => q.start)), dayEnd = Math.max(...others.map((q) => q.start + q.duration));
    order.forEach((c, i) => {
      if (isFound(c) || !c.usableAudio || c.status === 'slowmo') return;
      const before = order.slice(0, i).reverse().find(isFound), after = order.slice(i + 1).find(isFound);
      const from = before ? before.start + before.duration : dayStart - c.duration, to = after ? after.start - c.duration : dayEnd;
      if (to <= from) return;
      const m = findBetween(c, others, from, to);
      if (!m) return;
      placeFound({ c, ...m });
      c.method = 'audio match, between its neighbours by name';
    });
  }
  /** Clips that only have the clock's word for where they go, with nothing to bear it out. */
  async function searchUncertain(d) {
    const began = Date.now();
    const clips = d.clips.filter((c) => c.status === 'estimated' && c.uncertain && c.usableAudio);
    for (const f of await searchEach(d, clips, d.clips.filter((c) => c.status === 'confirmed'))) placeFound(f);
    d.lockMs += Date.now() - began;
  }

  // ---------- 4. lock and place, device by device
  const isManual = (d) => manual[d.id] != null && Number.isFinite(manual[d.id]) && d !== reference;
  let pending = ranked.filter((d) => d !== reference && !isManual(d));
  /** Locks every pending device that matches what is placed in this group. Returns how many did. */
  async function lockAll(group) {
    const before = pending.length;
    let moved = true;
    while (pending.length && moved) {
      moved = false;
      for (const d of [...pending]) {
        await breathe();
        d.syncGroup = group;
        progress({ stage: 'Finding each device\'s clock offset', detail: d.name, device: d });
        if (tryLock(d)) {
          progress({ stage: 'Placing clips', detail: d.name, device: d });
          await breathe();
          placeDevice(d);
          pending = pending.filter((x) => x !== d);
          moved = true;
        }
      }
    }
    return before - pending.length;
  }
  const alone = [];
  const refs = reference && (await lockAll(0)) ? [reference] : [];
  // What is left may still match each other. Each in turn is the reference for the rest.
  for (let group = 1; pending.length > 1; group++) {
    const [seed, ...rest] = pending;
    pending = rest;
    if (usableSeconds(seed) > 0) {
      seed.syncGroup = group; seed.groupRef = true;
      placeReference(seed);
      if (await lockAll(group)) { refs.push(seed); continue; }
      unplace(seed);
    }
    alone.push(seed);
  }
  pending.push(...alone);
  if (refs.length && refs[0] !== reference) {
    // nothing matched the longest recording, but others match each other: it is the stray one
    if (!devices.some(isManual)) { unplace(reference); pending.unshift(reference); }
    reference.isReference = false; reference.groupRef = reference.locked;
    if (reference.locked) refs.push(reference);
    [reference] = refs;
    reference.isReference = true; reference.groupRef = false;
    referenceForReport = reference;
  }
  for (const d of pending) {
    d.lockFailed = true; d.syncGroup = 0;
    for (const c of d.clips) {
      if (c.status === 'slowmo') continue;
      c.status = 'unsynced'; c.method = 'not placed';
      c.reason = d.clips.some((x) => x.usableAudio) ? 'no match found for this device: line up one clip by hand' : 'this device has no usable audio: line up one clip by hand';
    }
  }
  if (refs.length) {
    for (const d of pending) await searchClipByClip(d);
    for (const d of devices) if (d.locked && !isRef(d)) await searchUncertain(d);
  }
  timings.locking = devices.reduce((s, d) => s + d.lockMs, 0);
  timings.placing = Date.now() - t0 - timings.locking;

  /**
   * Every two recordings that ran together, compared with each other (agree.js). Moves what was in the wrong place,
   * confirms what other recordings bear out, and marks what only a weak match put where it is.
   */
  async function crossCheck() {
    for (const d of devices) for (const c of d.clips) c.isSound = d.type === 'audio';
    const live = all.filter((c) => c.start != null && c.status !== 'slowmo');
    for (const group of new Set(live.map((c) => deviceById.get(c.deviceId).syncGroup))) {
      const clips = live.filter((c) => deviceById.get(c.deviceId).syncGroup === group);
      const found = await agree(clips, anchorPairs, breathe);
      for (const [c, r] of found) {
        const d = deviceById.get(c.deviceId), move = r.start - c.start;
        if (r.gaps.length) {
          c.gaps = r.gaps;
          warnings.push(`${c.name}: ${r.gaps.map((g) => `${Math.abs(g.by).toFixed(2)} s of sound ${g.by > 0 ? 'is missing' : 'is there twice'} about ${clockOf(g.at)} in`).join(', and ')}. The recorder skipped there, so the two sides need lining up separately.`);
        }
        if (c.pinned) {
          // the user's own place stands. Editors only keep whole frames, so the sound may settle it within one
          if (r.sure && (Math.abs(move) <= 0.045 || r.gaps.length)) c.start = r.start;
          continue;
        }
        if (isManual(d) && Math.abs(move) > opt.fineWindow) continue;     // they said where this track goes
        const borneOut = r.sure || r.support >= 5 || (r.support >= 1 && r.tc) || r.partners >= 3;
        const heard = () => { if (r.best) { c.matchedTo = r.best.name; c.matchedDevice = deviceById.get(r.best.deviceId).name; c.score = r.score; c.z = r.z; } };
        if (borneOut) {
          if (Math.abs(move) > 0.1) { c.start = r.start; heard(); }
          if (c.status === 'estimated') { c.status = 'confirmed'; c.method = 'audio match, checked against the other recordings'; c.reason = null; c.uncertain = false; c.check = null; heard(); addPlaced(c); }
        } else if (c.status === 'confirmed' && /^audio match( \(second pass\))?$/.test(c.method) && !(c.score >= 0.15 && c.z >= 8)) {
          if (r.tc) c.start = r.start;
          c.status = 'estimated'; c.weak = true; c.uncertain = true;
          c.method = r.tc ? `device ${d.timeBase === 'timecode' ? 'timecode' : 'clock'} + offset` : 'weak audio match';
          c.reason = 'its sound only matched faintly'; c.check = 'only a faint match by sound puts it here, and no other recording or timecode bears that out';
        }
      }
    }
  }

  // ---------- 5. refine: short clips against longer recordings, and second chances
  t0 = Date.now();
  progress({ stage: 'Checking every clip against the long recordings' });
  const order = all.filter((c) => (c.status === 'confirmed' || c.status === 'estimated') && c.usableAudio && !c.pinned)
    .sort((a, b) => a.duration - b.duration);
  for (const c of order) {
    await breathe();
    const before = c.start;
    const wasEstimated = c.status === 'estimated';
    const longer = (q) => q.duration > c.duration;
    if (fineTune(c, c.start, wasEstimated ? opt.fineWindow : 2, wasEstimated ? null : longer)) {
      if (wasEstimated) { c.status = 'confirmed'; c.method = 'audio match (second pass)'; c.reason = null; addPlaced(c); }
      else if (Math.abs(c.start - before) > 0.005 && c.method === 'reference track') c.method = 'reference track, aligned to a longer recording';
    } else {
      c.start = before;
    }
  }
  // Clips that no placed audio covers can still overlap each other (two cameras
  // rolling while the recorder was off). Sync those to each other; their place in
  // the day still comes from the clock, which is fine because nothing else was recording.
  const islands = all.filter((c) => c.status === 'estimated' && c.usableAudio).sort((a, b) => b.duration - a.duration);
  for (const c of islands) {
    await breathe();
    if (fineTune(c, c.start, opt.fineWindow)) {
      const partner = all.find((q) => q.name === c.matchedTo && q.deviceId !== c.deviceId && q.status === 'estimated');
      c.status = 'confirmed'; c.reason = null;
      c.method = 'audio match to ' + c.matchedDevice + ', time of day from clock';
      if (partner) { partner.status = 'confirmed'; partner.reason = null; partner.matchedTo = c.name; partner.method = 'audio match to ' + deviceById.get(c.deviceId).name + ', time of day from clock'; partner.island = true; }
      c.island = true;
    }
    if (!placed.some((p) => p.clip === c)) placed.push({ clip: c, deviceId: c.deviceId });
  }
  // pins never move relative to the clip the user lined them up with
  for (const c of all) {
    if (!c.pinned) continue;
    const pin = pinFor(c);
    if (pin) c.start = pin.start;
  }
  await crossCheck();
  // A clip left on a card from another day would stretch the timeline by days. One counts as that when
  // no sound bears it out, and everything that was matched by sound is hours away from it.
  {
    const live = all.filter((c) => c.start != null);
    const groupOf = (c) => deviceById.get(c.deviceId).syncGroup;
    const meets = (a, b) => a.deviceId !== b.deviceId && groupOf(a) === groupOf(b) && a.start < b.start + b.duration && b.start < a.start + a.duration;
    const sure = live.filter((c) => c.pinned || (c.status === 'confirmed' && live.some((q) => q.status === 'confirmed' && meets(c, q))));
    for (const c of live) {
      const near = sure.filter((q) => groupOf(q) === groupOf(c));
      if (!near.length || near.some((q) => q === c || Math.max(q.start - (c.start + c.duration), c.start - (q.start + q.duration)) < opt.strayHours * 3600)) continue;
      const when = new Date(c.clockStart * 1000).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
      Object.assign(c, { start: null, status: 'unsynced', method: 'not placed', uncertain: false, check: null, residual: null, reason: `its clock says ${when}, more than ${opt.strayHours} hours from everything that matched by sound` });
      warnings.push(`${c.name} was left off the timeline: ${c.reason}.`);
    }
  }
  // Time of day on the timeline follows the first camera's clock: camera clocks are
  // usually set properly, recorder clocks often are not.
  let clockMaster = null;
  const taken = [];   // where the clips of the groups so far are
  for (const ref of refs.length ? refs : [reference].filter(Boolean)) {
    const group = devices.filter((d) => (d.locked || d.clipByClip) && d.syncGroup === ref.syncGroup);
    const master = group.find((d) => d.locked && d.type === 'camera' && d.clips.some((c) => c.status === 'confirmed')) || ref;
    const basis = master.clips.filter((c) => c.status === 'confirmed');
    let shift = basis.length ? median(basis.map((c) => c.start - c.clockStart)) : 0;
    const clips = group.flatMap((d) => d.clips).filter((c) => c.start != null);
    if (!clockMaster) { clockMaster = master; clockMaster.isClockMaster = true; }
    else {
      const names = group.map((d) => d.name).join(' and ');
      const clash = clips.some((c) => taken.some((t) => c.start - shift < t.end && c.start - shift + c.duration > t.start));
      // side by side they would look synced, and they are not
      if (clash) shift = Math.min(...clips.map((c) => c.start)) - Math.max(...taken.map((t) => t.end)) - 60;
      if (group.length > 1) warnings.push(`${names} match each other by sound, but not the rest of the shoot. They are synced with each other, and ${clash ? 'put after everything else, because their clocks say the same time as other clips' : 'placed in the day by the clock'}.`);
    }
    for (const c of clips) c.start -= shift;
    for (const d of group) if (d.locked) d.offset -= shift;
    taken.push(...clips.map((c) => ({ start: c.start, end: c.start + c.duration })));
  }
  // Devices the user gave an offset for: "this clock is X behind the timeline".
  for (const d of devices.filter(isManual)) {
    d.syncGroup = reference.syncGroup;
    d.locked = true; d.offset = manual[d.id]; d.lockMethod = 'offset you entered';
    placeDevice(d);
  }
  const matchedOf = (d) => d.clips.filter((c) => c.status === 'confirmed' && !c.island);
  // a jump seen on another device is measured against the reference, so it may be the reference's own clock that jumped
  const seenAgainstReference = devices.filter((d) => d.locked && !isRef(d)).flatMap((d) => findJumps(d, matchedOf(d)));
  for (const d of devices) {
    if (!d.locked) continue;
    for (const c of d.clips) if (c.status !== 'estimated') { c.uncertain = false; c.check = null; } // matched since it was marked
    const conf = matchedOf(d);
    if (conf.length && !isRef(d)) d.offset = median(conf.map((c) => c.start - c.deviceTime));
    if (isRef(d) && d.type === 'camera') {
      // the reference camera's silent clips go by its clock alone, like any other camera's
      const heardClips = conf.filter((c) => c.usableAudio || c.pinned), silent = conf.filter((c) => !c.usableAudio && !c.pinned);
      if (heardClips.length && silent.length) {
        placeUnmatched(d, silent, heardClips, d.offset, seenAgainstReference);
        for (const c of silent) {
          if (!c.uncertain) continue;
          c.status = 'estimated'; c.method = `device ${d.timeBase === 'timecode' ? 'timecode' : 'clock'}`;
          c.reason = !c.hasAudio ? 'no audio track' : c.audioNote;
        }
      }
    }
    const loose = d.clips.filter((c) => c.status === 'estimated' && !c.weak && !(isRef(d) && c.uncertain));
    const jumps = placeUnmatched(d, loose, isRef(d) ? conf.filter((c) => c.status === 'confirmed') : conf, d.offset);
    if (isManual(d) && !conf.length) for (const c of loose) { c.uncertain = false; c.check = null; } // they said where it goes
    for (const j of jumps) {
      warnings.push(`${d.name}: its clock jumped by ${Math.abs(j.by).toFixed(2)} s between ${j.a.name} and ${j.b.name}, measured against the other tracks. Clips on each side follow their own side.`);
    }
    const faint = d.clips.filter((c) => c.weak).length;
    if (faint) warnings.push(`${d.name}: ${faint} clip${faint > 1 ? 's' : ''} only matched faintly by sound. Check ${faint > 1 ? 'them' : 'it'} by eye: ${faint > 1 ? 'they are' : 'it is'} marked Check in the Timeline and the Report.`);
    const unsure = d.clips.filter((c) => c.uncertain && !c.weak).length;
    if (unsure) warnings.push(`${d.name}: ${unsure} clip${unsure > 1 ? 's' : ''} placed by its ${d.timeBase === 'timecode' ? 'timecode' : 'clock'} could be out if that clock jumped. Check ${unsure > 1 ? 'them' : 'it'} by eye: ${unsure > 1 ? 'they are' : 'it is'} marked Check in the Timeline and the Report.`);
    for (const c of d.clips) {
      if (c.start != null) c.residual = c.start - (c.deviceTime + d.offset);
    }
  }
  for (const c of all) {
    if (c.status !== 'estimated' || c.reason !== ALONE) continue;
    const others = all.filter((q) => q.deviceId !== c.deviceId && q.start != null && q.usableAudio && deviceById.get(q.deviceId).syncGroup === deviceById.get(c.deviceId).syncGroup
      && Math.min(end(q), end(c)) - Math.max(q.start, c.start) > 1);
    if (others.length) c.reason = `its sound did not match ${others[0].name}${others.length > 1 ? ` or ${others.length - 1} other${others.length > 2 ? 's' : ''}` : ''}, recording at the same time`;
  }
  timings.refine = Date.now() - t0;
  timings.total = Date.now() - tStart;

  return buildResult(devices, all, reference, timings, warnings, anchorPairs.length);
}

function buildResult(devices, all, reference, timings, warnings, anchorCount) {
  const out = {
    reference: reference ? reference.id : null,
    timings,
    warnings,
    anchorPairs: anchorCount,
    counts: { confirmed: 0, estimated: 0, slowmo: 0, unsynced: 0 },
    uncertain: all.filter((c) => c.uncertain).length,   // of the estimated ones
    devices: [],
    clips: [],
    pairOffsets: [],
  };
  for (const d of devices) {
    const placedClips = d.clips.filter((c) => c.start != null);
    const conf = d.clips.filter((c) => c.status === 'confirmed');
    const basis = conf.length ? conf : placedClips;
    const drifts = d.clips.map((c) => c.driftPpm).filter((x) => x != null);
    out.devices.push({
      id: d.id, name: d.name, type: d.type, model: d.model || null,
      isReference: d.isReference, isClockMaster: !!d.isClockMaster, locked: d.locked, clipByClip: !!d.clipByClip,
      timeBase: d.timeBase, tcMode: d.tcMode, syncGroup: d.syncGroup,
      offset: d.locked ? d.offset : null,
      // how far this device's clock / timecode is from the timeline
      clockDifference: basis.length ? median(basis.map((c) => c.start - c.clockStart)) : null,
      timecodeDifference: basis.some((c) => c.tcSeconds != null)
        ? median(basis.filter((c) => c.tcSeconds != null).map((c) => wrapDay(secondsOfDay(c.start) - c.tcSeconds))) : null,
      lockMethod: d.lockMethod, lockStage: d.lockStage, lockMs: d.lockMs,
      probes: d.probes.map((p) => ({ ...p })),
      driftPpm: drifts.length ? median(drifts) : null,
      residualSpread: basis.length ? Math.max(...basis.map((c) => Math.abs(c.residual || 0))) : null,
      counts: countBy(d.clips),
    });
    for (const c of d.clips) {
      out.counts[c.status] = (out.counts[c.status] || 0) + 1;
      const { feats, weak, isSound, ...rest } = c; // fingerprints stay in the engine
      out.clips.push({ ...rest, deviceName: d.name, activity: feats ? feats.activity : null, rmsDb: feats ? feats.rmsDb : null });
    }
  }
  out.pairOffsets = pairOffsets(out.devices);
  return out;
}

/** How far apart the clocks of every two devices are. */
function pairOffsets(devices) {
  const out = [];
  const locked = devices.filter((d) => d.locked);
  for (const a of locked) for (const b of locked) {
    if (a.id < b.id || a === b || a.syncGroup !== b.syncGroup) continue;
    out.push({ a: b.id, b: a.id, clock: a.clockDifference - b.clockDifference,
      timecode: a.timecodeDifference != null && b.timecodeDifference != null ? a.timecodeDifference - b.timecodeDifference : null });
  }
  return out;
}

function countBy(clips) {
  const n = { confirmed: 0, estimated: 0, slowmo: 0, unsynced: 0 };
  for (const c of clips) n[c.status] = (n[c.status] || 0) + 1;
  return n;
}

/** Seconds since local midnight for a timeline time (seconds since 1970). */
function secondsOfDay(t) {
  const d = new Date(t * 1000);
  return d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds() + d.getMilliseconds() / 1000;
}

module.exports = { agreeingGroup, runSync, pairOffsets, secondsOfDay, median, DEFAULTS };
