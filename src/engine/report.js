'use strict';
// The sync report: what was matched to what, by how much, and how long it took.
const { secondsOfDay } = require('./sync');

function clock(sec, decimals = 2) {
  if (sec == null || !Number.isFinite(sec)) return '';
  const neg = sec < 0;
  const scale = Math.pow(10, decimals);
  const total = Math.round(Math.abs(sec) * scale);
  const whole = Math.floor(total / scale);
  const p = (n) => String(n).padStart(2, '0');
  const frac = decimals ? '.' + String(total % scale).padStart(decimals, '0') : '';
  return `${neg ? '-' : ''}${p(Math.floor(whole / 3600))}:${p(Math.floor(whole / 60) % 60)}:${p(whole % 60)}${frac}`;
}

/** Signed difference as timecode at the sequence frame rate: +HH:MM:SS:FF */
function signedTc(sec, fps) {
  if (sec == null || !Number.isFinite(sec)) return '';
  const base = Math.round(fps);
  const frames = Math.round(Math.abs(sec) * fps);
  const p = (n) => String(n).padStart(2, '0');
  const s = Math.floor(frames / base);
  return `${sec < 0 ? '-' : '+'}${p(Math.floor(s / 3600))}:${p(Math.floor(s / 60) % 60)}:${p(s % 60)}:${p(frames % base)}`;
}

function words(sec) {
  if (sec == null || !Number.isFinite(sec)) return '';
  const a = Math.abs(sec);
  if (a < 0.0005) return 'in step';
  const h = Math.floor(a / 3600), m = Math.floor((a % 3600) / 60), s = a - h * 3600 - m * 60;
  const parts = [];
  if (h) parts.push(`${h} h`);
  if (m) parts.push(`${m} min`);
  parts.push(`${s.toFixed(a < 60 ? 3 : 1)} s`);
  return parts.join(' ');
}

function took(ms) {
  if (ms == null) return '';
  return ms < 1000 ? `${Math.round(ms)} ms` : ms < 60000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.floor(ms / 60000)} min ${Math.round((ms % 60000) / 1000)} s`;
}

/** "moved 0.120 s later by hand", or '' for a clip nobody moved. */
const movedWords = (sec) => (Math.abs(sec || 0) < 0.0005 ? '' : `moved ${words(sec)} ${sec > 0 ? 'later' : 'earlier'} by hand`);

/** The last resort, done in the editor the person already knows. */
const BY_HAND = [
  'In Premiere, put the clip on a timeline with any clip it overlaps, and line the two up. One pair is enough for a camera whose clock is steady.',
  'Choose File > Export > Final Cut Pro XML.',
  'In AnySync press Import synced XML, pick that file, and sync again. What you lined up stays exactly where you put it.',
];

/** Adds display-ready fields. Everything the report shows comes from here. */
function buildReport(result, fps) {
  const ref = result.devices.find((d) => d.isReference);
  const master = result.devices.find((d) => d.isClockMaster) || ref;
  const devices = result.devices.map((d) => ({
    id: d.id, name: d.name, type: d.type, isReference: d.isReference, isClockMaster: d.isClockMaster, locked: d.locked, clipByClip: !!d.clipByClip,
    timeBase: d.timeBase, tcMode: d.tcMode, syncGroup: d.syncGroup || 0,
    // positive = this device's clock is behind the timeline (which follows the clock master)
    clockDifference: d.locked ? d.clockDifference : null,
    timecodeDifference: d.locked && d.tcMode === 'free run' ? d.timecodeDifference : null,
    lockMethod: d.locked || d.clipByClip ? d.lockMethod : 'not locked',
    lockStage: d.lockStage, lockMs: d.lockMs,
    probes: d.probes, driftPpm: d.driftPpm, residualSpread: d.residualSpread, counts: d.counts,
  }));
  for (const d of devices) {
    d.clockDifferenceTc = signedTc(d.clockDifference, fps);
    const m = master ? master.name : 'the timeline';
    d.clockDifferenceWords = d.clockDifference == null ? '' : d.isClockMaster ? 'sets the time of day' :
      master && d.syncGroup !== master.syncGroup ? 'synced apart from the rest' :
      Math.abs(d.clockDifference) < 0.02 ? `in step with ${m}` : `${words(d.clockDifference)} ${d.clockDifference > 0 ? 'behind' : 'ahead of'} ${m}`;
    d.timecodeDifferenceTc = signedTc(d.timecodeDifference, fps);
  }
  // every pair of tracks: how far the row's clock is ahead of the column's
  const locked = devices.filter((d) => d.clockDifference != null && d.locked);
  const matrix = locked.map((row) => ({
    id: row.id, name: row.name,
    cells: locked.map((col) => {
      const diff = col.clockDifference - row.clockDifference; // row clock minus column clock
      return { id: col.id, seconds: diff, tc: row === col || row.syncGroup !== col.syncGroup ? '' : signedTc(diff, fps) };
    }),
  }));
  const clips = result.clips.map((c) => ({
    device: c.deviceName, deviceId: c.deviceId, name: c.name, kind: c.kind, status: c.status, method: [c.method, movedWords(c.movedBy)].filter(Boolean).join(', '),
    reason: [c.check, c.reason, ...(c.gaps || []).map(gapWords)].filter(Boolean).join('. '), gaps: c.gaps || null, uncertain: !!c.uncertain, duration: c.duration,
    clockTime: c.clockStart != null ? clock(secondsOfDay(c.clockStart)) : '', clockSource: c.clockSource || '',
    timecode: c.timecode || '',
    timelineTime: c.start != null ? clock(secondsOfDay(c.start)) : '',
    start: c.start,
    shift: c.start != null && c.clockStart != null ? c.start - c.clockStart : null,   // moved from where its own clock put it
    shiftTc: c.start != null && c.clockStart != null ? signedTc(c.start - c.clockStart, fps) : '',
    residual: c.residual, residualFrames: c.residual != null ? c.residual * fps : null,
    matchedTo: c.matchedTo || '', score: c.score, z: c.z, driftPpm: c.driftPpm,
    fps: c.fps || null, channels: c.audioChannels || 0, path: c.path,
  }));
  const t = result.timings;
  const timings = [
    ['Listening to audio', t.fingerprints, `${words(t.audioSeconds)} of audio${t.fingerprintsFromCache ? `, ${t.fingerprintsFromCache} files from cache` : ''}`],
    ['Finding each device\'s offset', t.locking, ''],
    ['Placing and fine-tuning clips', t.placing, ''],
    ['Checking against long recordings', t.refine, ''],
    ['Total', t.total, t.audioSeconds && t.total ? `${Math.round(t.audioSeconds / (t.total / 1000))}x faster than real time` : ''],
  ].map(([label, ms, note]) => ({ label, ms, text: took(ms), note }));
  return { fps, reference: ref ? ref.name : null, clockMaster: master ? master.name : null, counts: result.counts, uncertain: result.uncertain || 0, devices, matrix, clips, byHand: result.counts.unsynced ? BY_HAND : [], skipped: result.skipped || [], timings, warnings: result.warnings, anchorPairs: result.anchorPairs };
}

/** "2.04 s of sound is missing 33:57 in" */
function gapWords(g) {
  const s = Math.round(g.at), when = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  return g.by > 0 ? `${g.by.toFixed(2)} s of sound is missing ${when} in, so it is laid down in pieces` : `it jumps back ${(-g.by).toFixed(2)} s ${when} in, so it is laid down in pieces`;
}

function csvCell(v) {
  const s = v == null ? '' : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function reportCsv(rep) {
  const rows = [['track', 'file', 'status', 'placed by', 'timeline time', 'device clock time', 'device timecode', 'moved from own clock', 'moved (seconds)',
    'difference from device offset (frames)', 'matched to', 'match score', 'match strength (z)', 'drift (ppm)', 'length (s)', 'note']];
  const order = [...rep.clips].sort((a, b) => (a.start == null) - (b.start == null) || (a.start || 0) - (b.start || 0));
  for (const c of order) {
    rows.push([c.device, c.name, c.uncertain ? 'estimated, check it' : c.status, c.method, c.timelineTime, c.clockTime, c.timecode, c.shiftTc, c.shift != null ? c.shift.toFixed(3) : '',
      c.residualFrames != null ? c.residualFrames.toFixed(2) : '', c.matchedTo, c.score != null ? c.score.toFixed(3) : '', c.z != null ? c.z.toFixed(1) : '',
      c.driftPpm != null ? c.driftPpm.toFixed(1) : '', c.duration.toFixed(2), c.reason]);
  }
  for (const s of rep.skipped || []) rows.push([s.track, s.name, 'left out', ...Array(12).fill(''), s.reason]);
  return rows.map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

function reportText(rep, projectName) {
  const L = [];
  L.push(`AnySync report: ${projectName}`, '');
  L.push(`Clips: ${rep.counts.confirmed || 0} confirmed by audio, ${rep.counts.estimated || 0} estimated, ${rep.counts.slowmo || 0} slow motion, ${rep.counts.unsynced || 0} unsynced${rep.counts.short ? `, ${rep.counts.short} very short` : ''}${rep.uncertain ? ` (${rep.uncertain} of the estimated to check by eye)` : ''}`);
  L.push(`Audio reference: ${rep.reference || 'none'}. Time of day follows: ${rep.clockMaster || 'none'}`, '');
  L.push('TRACKS');
  for (const d of rep.devices) {
    L.push(`  ${d.name} (${d.type})`);
    L.push(`    clock difference   : ${d.isClockMaster ? 'sets the time of day' : d.locked ? `${d.clockDifferenceTc}  (${d.clockDifferenceWords})` : d.clipByClip ? 'not the same for every clip' : 'not found'}`);
    if (d.timecodeDifference != null) L.push(`    timecode difference: ${d.timecodeDifferenceTc}  (free-run timecode)`);
    else if (d.tcMode === 'free run, set again') L.push('    timecode           : free run, but set again part way through, so each part goes by its own');
    else if (d.tcMode === 'record run') L.push('    timecode           : record run, not usable for sync');
    L.push(`    locked by          : ${d.lockMethod}${d.lockStage ? `, found ${d.lockStage}` : ''}${d.lockMs ? `, took ${took(d.lockMs)}` : ''}`);
    L.push(`    clips              : ${d.counts.confirmed} confirmed, ${d.counts.estimated} estimated, ${d.counts.slowmo} slow motion, ${d.counts.unsynced} unsynced${d.counts.short ? `, ${d.counts.short} very short` : ''}`);
    if (d.driftPpm != null) L.push(`    drift              : ${d.driftPpm.toFixed(1)} ppm (${(d.driftPpm * 3.6).toFixed(1)} ms per hour)`);
    for (const p of d.probes) L.push(`      probe ${p.clip}: ${p.agreed ? 'matched ' + p.matchedTo : p.strong ? 'matched ' + p.matchedTo + ' but disagreed with the other probes, ignored' : 'no match'}${p.stage ? ` (${p.stage})` : ''}${p.score != null ? `, score ${p.score.toFixed(2)}, strength ${p.z.toFixed(1)}` : ''}${p.agreed ? ', agreed' : ''}`);
  }
  if (rep.matrix.length > 1) {
    L.push('', 'CLOCK DIFFERENCE BETWEEN TRACKS (row clock minus column clock, HH:MM:SS:FF)');
    const w = Math.max(14, ...rep.matrix.map((r) => r.name.length + 2));
    L.push(' '.repeat(w) + rep.matrix.map((r) => r.name.padEnd(w)).join(''));
    for (const r of rep.matrix) L.push(r.name.padEnd(w) + r.cells.map((c) => (c.tc || '-').padEnd(w)).join(''));
  }
  if (rep.skipped && rep.skipped.length) {
    L.push('', 'FILES LEFT OUT');
    for (const s of rep.skipped) L.push(`  ${s.track ? s.track + ': ' : ''}${s.name}, ${s.reason}`);
  }
  if (rep.counts.unsynced) L.push('', 'IF AN UNSYNCED CLIP SHOULD HAVE MATCHED', ...BY_HAND.map((s, i) => `  ${i + 1}. ${s}`));
  L.push('', 'TIME TAKEN');
  for (const t of rep.timings) L.push(`  ${t.label.padEnd(34)} ${t.text.padStart(10)}  ${t.note}`);
  if (rep.warnings.length) { L.push('', 'WARNINGS'); for (const w of rep.warnings) L.push('  ' + w); }
  L.push('');
  return L.join('\n');
}

module.exports = { buildReport, reportCsv, reportText, clock, signedTc, words, took };
