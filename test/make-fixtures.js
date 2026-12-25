'use strict';
// Builds a small fake shoot with known answers, so the engine can be checked.
// One "scene" of speech-like sound is recorded by several devices whose clocks
// are wrong by known amounts, the same problems a real shoot has.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const SR = 16000;
const SCENE_SECONDS = 30 * 60;
const DAY = Date.parse('2026-08-24T12:30:00+01:00') / 1000; // scene second 0 on the true clock

function rng(seed) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
}

/** Speech-like sound: syllables of voiced tone plus noise, with pauses. */
function makeScene(file, seed, seconds) {
  const rand = rng(seed);
  const out = new Float32Array(seconds * SR);
  let t = 0.5;
  while (t < seconds - 1) {
    const len = 0.08 + rand() * 0.25;
    const pitch = 90 + rand() * 160;
    const f1 = 300 + rand() * 600, f2 = 900 + rand() * 1500, f3 = 2200 + rand() * 900;
    const amp = 0.08 + rand() * 0.25;
    const noisy = rand() < 0.3;
    const n0 = Math.floor(t * SR), n = Math.floor(len * SR);
    for (let i = 0; i < n && n0 + i < out.length; i++) {
      const x = i / SR;
      const env = Math.min(1, i / (0.01 * SR)) * Math.min(1, (n - i) / (0.03 * SR));
      const voiced = Math.sin(2 * Math.PI * pitch * x) * (0.5 * Math.sin(2 * Math.PI * f1 * x) + 0.3 * Math.sin(2 * Math.PI * f2 * x) + 0.15 * Math.sin(2 * Math.PI * f3 * x));
      const v = noisy ? (rand() * 2 - 1) * 0.5 : voiced + (rand() * 2 - 1) * 0.05;
      out[n0 + i] += amp * env * v;
    }
    t += len + (rand() < 0.12 ? 0.6 + rand() * 3 : 0.03 + rand() * 0.25);
  }
  fs.writeFileSync(file, Buffer.from(out.buffer));
}

function ff(args) {
  execFileSync('ffmpeg', ['-v', 'error', '-y', ...args], { stdio: ['ignore', 'ignore', 'inherit'] });
}

const RAW = ['-f', 'f32le', '-ar', String(SR), '-ac', '1'];

function wavClip(scene, out, from, dur, filter, mtimeSeconds) {
  ff([...RAW, '-ss', String(from), '-t', String(dur), '-i', scene,
    '-f', 'lavfi', '-t', String(dur), '-i', 'anoisesrc=color=pink:amplitude=0.004:seed=' + Math.floor(from * 7 + 3),
    '-filter_complex', `[0:a]${filter}[a];[a][1:a]amix=inputs=2:normalize=0[o]`, '-map', '[o]', '-ar', '48000', '-c:a', 'pcm_f32le', out]);
  fs.utimesSync(out, mtimeSeconds, mtimeSeconds); // recorders stamp the file when they stop
}

function videoClip(scene, out, o) {
  const args = ['-f', 'lavfi', '-t', String(o.dur), '-i', `testsrc2=size=320x180:rate=${o.fps || 25}`];
  let filter = null;
  if (o.audio === 'scene') {
    args.push(...RAW, '-ss', String(o.from), '-t', String(o.dur), '-i', scene,
      '-f', 'lavfi', '-t', String(o.dur), '-i', 'anoisesrc=color=white:amplitude=0.01:seed=' + Math.floor(o.from * 13 + 5));
    filter = `[1:a]${o.filter}[a];[a][2:a]amix=inputs=2:normalize=0,pan=stereo|c0=c0|c1=c0[o]`;
  } else if (o.audio === 'tone') {
    args.push('-f', 'lavfi', '-t', String(o.dur), '-i', 'sine=frequency=1000:sample_rate=48000');
    filter = '[1:a]pan=stereo|c0=c0|c1=c0[o]';
  }
  if (filter) args.push('-filter_complex', filter, '-map', '0:v', '-map', '[o]', '-c:a', 'aac', '-b:a', '96k');
  else args.push('-map', '0:v');
  args.push('-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '40', '-pix_fmt', 'yuv420p');
  if (o.creation) args.push('-metadata', 'creation_time=' + new Date(Math.floor(o.creation) * 1000).toISOString());
  if (o.timecode) args.push('-timecode', o.timecode);
  args.push(out);
  ff(args);
}

function tc(seconds, fps = 25) {
  const f = Math.round(seconds * fps);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(Math.floor(f / fps / 3600) % 24)}:${p(Math.floor(f / fps / 60) % 60)}:${p(Math.floor(f / fps) % 60)}:${p(f % fps)}`;
}

function sonySidecar(mp4, o) {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<NonRealTimeMeta xmlns="urn:schemas-professionalDisc:nonRealTimeMeta:ver.2.00">
  <Duration value="${Math.round(o.dur * 25)}"/>
  <LtcChangeTable tcFps="25"><LtcChange frameCount="0" value="${o.ltc}" status="increment"/></LtcChangeTable>
  <CreationDate value="${o.created}"/>
  <VideoFormat><VideoFrame videoCodec="AVC" captureFps="${o.slow ? '100p' : '25p'}" formatFps="25p"/></VideoFormat>
  <Device manufacturer="Sony" modelName="${o.model}" serialNo="${o.serial}"/>
</NonRealTimeMeta>`;
  fs.writeFileSync(mp4.replace(/\.MP4$/, 'M01.XML'), xml);
}

function ltcValue(seconds) {
  const f = Math.round(seconds * 25);
  const p = (n) => String(n).padStart(2, '0');
  return p(f % 25) + p(Math.floor(f / 25) % 60) + p(Math.floor(f / 25 / 60) % 60) + p(Math.floor(f / 25 / 3600) % 24);
}

function isoLocal(epoch) {
  const d = new Date((Math.floor(epoch) + 3600) * 1000).toISOString().replace('.000Z', '');
  return d + '+01:00';
}

/**
 * Cameras only, no recorder. ACTION has the most sound, so the others are compared
 * with it, and its clock ticks once a second, so its two back-to-back clips sit 0.9 s
 * out from each other. Only FX30's long clip overlaps it; the rest were shot alone.
 */
function buildNoRecorder(root) {
  fs.rmSync(root, { recursive: true, force: true });
  for (const d of ['ACTION', 'FX30']) fs.mkdirSync(path.join(root, d), { recursive: true });
  const scene = path.join(root, 'scene.f32'), other = path.join(root, 'other.f32');
  makeScene(scene, 4242, 960);
  makeScene(other, 77, 130);
  const truth = { long: 'F1.MP4', clips: {} };
  const camFilter = 'highpass=f=200,lowpass=f=3200,volume=0.6';
  const add = (dir, name, from, dur, clock, src = scene) => {
    videoClip(src, path.join(root, dir, name), { from, dur, audio: 'scene', filter: camFilter, creation: DAY + clock });
    if (src === scene) truth.clips[name] = from;
  };
  add('ACTION', 'A0.MP4', 0, 120, -3 * 86400, other); // left on the card from an earlier shoot
  add('ACTION', 'A1.MP4', 10.02, 300, 10.02);
  add('ACTION', 'A2.MP4', 310.92, 250, 310.92);
  add('FX30', 'F1.MP4', 60, 500, 60 - 520);
  [700, 760, 820, 880].forEach((t, i) => add('FX30', `F${i + 2}.MP4`, t, 20, t - 520));
  fs.rmSync(scene); fs.rmSync(other);
  fs.writeFileSync(path.join(root, 'truth.json'), JSON.stringify(truth, null, 2));
}

function build(root) {
  fs.rmSync(root, { recursive: true, force: true });
  for (const d of ['CAM1_A7IV', 'CAM2_FX30', 'MIC1', 'MIC2', 'MIC3_OTHER', 'Adobe Premiere Pro Auto-Save']) fs.mkdirSync(path.join(root, d), { recursive: true });
  const scene = path.join(root, 'scene.f32');
  const other = path.join(root, 'other.f32');
  makeScene(scene, 12345, SCENE_SECONDS);
  makeScene(other, 999, 120);
  const truth = { day: DAY, clips: {}, offsets: {} };

  // MIC1: a lav whose clock is 7.5 hours fast, recording 0:00-24:00 in two back-to-back files.
  const LARK = 7.5 * 3600;
  truth.offsets.MIC1 = -LARK;
  [[0, 720, '20260824_2000_3746_32Float.wav'], [720, 720, '20260824_2012_3747_32Float.wav']].forEach(([from, dur, name]) => {
    wavClip(scene, path.join(root, 'MIC1', name), from, dur, 'volume=1.0', DAY + from + dur + LARK);
    truth.clips[name] = from;
  });
  // MIC2: a second lav, same wrong clock family (3 s different), 2:00-20:00.
  wavClip(scene, path.join(root, 'MIC2', '20260824_2002_2800_32Float.wav'), 120, 1080, 'highpass=f=150,volume=0.5', DAY + 120 + 1080 + LARK + 3);
  truth.clips['20260824_2002_2800_32Float.wav'] = 120;
  // a two-second mic test that should be skipped
  wavClip(scene, path.join(root, 'MIC2', '20260824_2001_2799_32Float.wav'), 60, 1.5, 'volume=0.5', DAY + 61.5 + LARK + 3);
  // MIC3: a recorder that was never at this shoot.
  wavClip(other, path.join(root, 'MIC3_OTHER', 'ZOOM0001.WAV'), 0, 120, 'volume=1.0', DAY + 900);

  // CAM1: camera clock correct to the second, record-run timecode (useless for sync).
  const camFilter = 'highpass=f=200,lowpass=f=3200,aecho=0.8:0.7:35|80:0.35|0.2,volume=0.6';
  let recRun = 3600;
  [[65.4, 40], [150.2, 25], [400.7, 180], [700.3, 60], [1000.9, 30], [1300.1, 45], [1500.6, 50]].forEach(([from, dur], i) => {
    const name = `C20260824_${String(i + 1).padStart(4, '0')}.MP4`;
    videoClip(scene, path.join(root, 'CAM1_A7IV', name), { from, dur, audio: 'scene', filter: camFilter, creation: DAY + from, timecode: tc(recRun) });
    recRun += dur;
    truth.clips[name] = from;
  });
  // CAM2: clock 7 min 39 s behind, free-run timecode, with Sony sidecars.
  const FX = -459;
  truth.offsets.CAM2 = -FX;
  const fx = [
    { from: 80.2, dur: 30, audio: 'scene' },
    { from: 420.5, dur: 20, audio: 'tone' },        // scratch audio is a tone: can only be estimated
    { from: 690.8, dur: 90, audio: 'scene' },
    { from: 1010.3, dur: 25, audio: 'scene' },
    { from: 1480.4, dur: 60, audio: 'scene' },      // lav is off here; only CAM1 overlaps
    { from: 1600.0, dur: 20, audio: 'none', slow: true },
  ];
  fx.forEach((c, i) => {
    const name = `C${String(i + 1).padStart(4, '0')}.MP4`;
    const file = path.join(root, 'CAM2_FX30', name);
    const camClock = DAY + c.from + FX;
    videoClip(scene, file, { ...c, filter: 'highpass=f=250,lowpass=f=3000,aecho=0.8:0.6:25|60:0.3|0.2,volume=0.4', creation: camClock });
    const tod = (camClock + 3600) % 86400; // free-run timecode follows the (wrong) camera clock, local time
    sonySidecar(file, { dur: c.dur, ltc: ltcValue(tod + 0.2), created: isoLocal(camClock), slow: c.slow, model: 'ILME-FX30', serial: '4567' });
    truth.clips[name] = c.from;
    if (c.slow) truth.slow = name;
    if (c.audio === 'tone') truth.tone = name;
  });
  fs.writeFileSync(path.join(root, 'Adobe Premiere Pro Auto-Save', 'junk.wav'), 'x');
  fs.rmSync(scene); fs.rmSync(other);
  fs.writeFileSync(path.join(root, 'truth.json'), JSON.stringify(truth, null, 2));
  return truth;
}

/**
 * A second small shoot where two cameras' clocks jump by 1.04 s (26 frames), as an A7 IV's did when it restarted.
 * On LATE every clip with sound comes after its jump, so nothing in the sound shows that there was one.
 */
function buildJump(root) {
  fs.rmSync(root, { recursive: true, force: true });
  for (const d of ['MIC', 'LATE', 'MID']) fs.mkdirSync(path.join(root, d), { recursive: true });
  const scene = path.join(root, 'scene.f32'), JUMP = 1.04;
  makeScene(scene, 777, 900);
  const truth = { jump: JUMP, clips: { 'MIC.wav': 0 } };
  wavClip(scene, path.join(root, 'MIC', 'MIC.wav'), 0, 890, 'volume=1.0', DAY + 890);
  const shot = (cam, name, from, dur, sound, jumped) => {
    const file = path.join(root, cam, name), clockAt = DAY + from + 37 + (jumped ? JUMP : 0);
    videoClip(scene, file, { from, dur, audio: sound ? 'scene' : 'none', filter: 'highpass=f=250,lowpass=f=3000,volume=0.4', creation: clockAt });
    sonySidecar(file, { dur, ltc: ltcValue((clockAt + 3600) % 86400), created: isoLocal(clockAt), model: 'ILCE-7M4', serial: cam });
    truth.clips[name] = from;
  };
  shot('LATE', 'L1.MP4', 40, 10, false, false);
  shot('LATE', 'L2.MP4', 100, 10, false, false);
  shot('LATE', 'L3.MP4', 200, 60, true, true);
  shot('LATE', 'L4.MP4', 300, 10, false, true);
  shot('LATE', 'L5.MP4', 420, 60, true, true);
  shot('MID', 'M1.MP4', 60, 40, true, false);
  shot('MID', 'M2.MP4', 120, 10, false, false);
  shot('MID', 'M3.MP4', 210, 40, true, false);
  shot('MID', 'M4.MP4', 270, 10, false, false);     // nearest to the side it belongs to
  shot('MID', 'M5.MP4', 400, 10, false, false);     // nearest to the wrong side
  shot('MID', 'M6.MP4', 430, 40, true, true);
  shot('MID', 'M7.MP4', 520, 10, false, true);
  shot('MID', 'M8.MP4', 600, 40, true, true);
  shot('MID', 'M9.MP4', 700, 10, false, true);
  fs.rmSync(scene);
  fs.writeFileSync(path.join(root, 'truth.json'), JSON.stringify(truth, null, 2));
  return truth;
}

if (require.main === module) {
  const root = process.argv[2] || path.join(__dirname, 'fixtures', 'shoot');
  build(root);
  console.log('fixtures written to', root);
}
/**
 * One short take: a clip per camera, none long enough to hold two separate minutes, and the
 * PiPrompter's sound in two versions. The strangers filmed something else, and so did Stray,
 * which has the longest clip of all. Room 2 is another take, filmed by two cameras of its own.
 */
function buildShort(root) {
  fs.rmSync(root, { recursive: true, force: true });
  for (const d of ['Wide', 'Close', 'Late', 'Tiny', 'Stranger 1', 'Stranger 2', 'Stranger 3', 'Stray', 'Room 2 left', 'Room 2 right']) fs.mkdirSync(path.join(root, 'Footage', d), { recursive: true });
  fs.mkdirSync(path.join(root, 'Audio'));
  const scene = path.join(root, 'scene.f32'), others = [310, 7321, 45333, 90344, 123355].map((seed) => ({ seed, file: path.join(root, `other${seed}.f32`) }));
  makeScene(scene, 5150, 200);
  for (const o of others) makeScene(o.file, o.seed, 180);
  const truth = { clips: {} };
  const add = (dir, name, from, dur, clock, src = scene) => {
    videoClip(src, path.join(root, 'Footage', dir, name), { from, dur, audio: 'scene', filter: 'highpass=f=200,lowpass=f=3200,volume=0.6', creation: DAY + clock });
    if (src === scene) truth.clips[name] = from;
  };
  for (const [version, filter] of [['1 Original', 'volume=1.0'], ['2 Cleaned', 'highpass=f=120,volume=1.4']]) {
    const name = `Intro - Sound ${version}.wav`;
    wavClip(scene, path.join(root, 'Audio', name), 20, 110, filter, DAY + 130);
    truth.clips[name] = 20;
  }
  add('Wide', 'W1.MP4', 30.4, 40, 34);
  add('Close', 'C1.MP4', 25.2, 90, 5000);
  add('Late', 'L1.MP4', 100.3, 50, 101);      // rolled on for 20 s after the sound stopped
  add('Tiny', 'T1.MP4', 60, 7, 60);           // too short to be sure of
  others.slice(0, 3).forEach((o, i) => add(`Stranger ${i + 1}`, `S${i + 1}.MP4`, [5, 6, 7][i], [45, 100, 25][i], [40, 30, 90000][i], o.file));
  // the hiss under a clip is made from its start time, so no two unrelated clips start at the same one
  add('Stray', 'X1.MP4', 8, 170, 20, others[3].file);
  add('Room 2 left', 'R1.MP4', 4, 60, 7000, others[4].file);
  add('Room 2 right', 'R2.MP4', 11.4, 40, 7300, others[4].file);
  for (const f of [scene, ...others.map((o) => o.file)]) fs.rmSync(f);
  fs.writeFileSync(path.join(root, 'truth.json'), JSON.stringify(truth, null, 2));
}

/**
 * Glasses that were mostly used with nothing else rolling. The time inside each file is when it was copied off, the next
 * day and seconds apart; the time in its name is when it ended, 37 s slow. One is too faint to find in the whole day,
 * and stands out once its name says where to listen. The recorder also holds a silent file from six days later.
 */
function buildGlasses(root) {
  fs.rmSync(root, { recursive: true, force: true });
  for (const d of ['CAM', 'GLASSES', 'MIC']) fs.mkdirSync(path.join(root, d), { recursive: true });
  const scene = path.join(root, 'scene.f32'), other = path.join(root, 'other.f32');
  makeScene(scene, 31337, 1500);
  makeScene(other, 8086, 300);
  const truth = { clips: { 'MIC.wav': 0 }, apart: [], faint: null };
  wavClip(scene, path.join(root, 'MIC', 'MIC.wav'), 0, 1490, 'volume=1.0', DAY + 1490);
  const later = path.join(root, 'MIC', 'MIC later.wav');
  ff(['-f', 'lavfi', '-t', '4', '-i', 'anullsrc=r=48000:cl=mono', '-c:a', 'pcm_f32le', later]);
  fs.utimesSync(later, DAY + 6 * 86400, DAY + 6 * 86400);
  const filter = 'highpass=f=200,lowpass=f=3200,volume=0.6';
  [[100.2, 200], [500.4, 300], [1100.6, 250]].forEach(([from, dur], i) => {
    videoClip(scene, path.join(root, 'CAM', `C000${i + 1}.MP4`), { from, dur, audio: 'scene', filter, creation: DAY + from });
    truth.clips[`C000${i + 1}.MP4`] = from;
  });
  const p = (n) => String(n).padStart(2, '0');
  const shots = [[-2400, 28, 0], [-1800, 27, 40], [-900, 29, 80], [150, 28], [620, 20, null, 'faint'], [660, 29], [1200, 15], [2600, 28, 200]];
  shots.forEach(([at, dur, from, faint], i) => {
    const d = new Date((DAY + at + dur - 37) * 1000);
    const name = `GLASSES_${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}.mp4`;
    const alone = from != null;
    videoClip(alone ? other : scene, path.join(root, 'GLASSES', name), { from: alone ? from : at, dur, audio: 'scene', filter: faint ? filter.replace('0.6', '0.04') : filter, creation: DAY + 70000 + i * 10 });
    if (alone) truth.apart.push(name); else truth.clips[name] = at;
    if (faint) truth.faint = name;
  });
  fs.rmSync(scene); fs.rmSync(other);
  fs.writeFileSync(path.join(root, 'truth.json'), JSON.stringify(truth, null, 2));
}

module.exports = { build, buildGlasses, buildJump, buildNoRecorder, buildShort };
