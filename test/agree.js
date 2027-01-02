'use strict';
// Every recording checked against every other: wrong places put right, gaps found, and nothing called sure on a faint match.
//   node test/agree.js        (makes its own sound; needs ffmpeg on PATH)
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const E = require('../src/engine');
const { agree } = require('../src/engine/agree');
const { toFeatures, BANDS } = require('../src/engine/audio');

let failed = 0;
function check(name, ok, detail) {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? '  (' + detail + ')' : ''}`);
  if (!ok) failed++;
}
function rng(seed) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; }

// ---------- a made-up scene, as band energies at 100 a second
function scene(seed, seconds) {
  const rand = rng(seed), frames = seconds * 100, e = new Float32Array(frames * BANDS).fill(0.01);
  for (let t = 20; t < frames - 40;) {
    const len = 8 + Math.floor(rand() * 25), loud = Array.from({ length: BANDS }, () => rand() ** 2);
    for (let i = 0; i < len; i++) for (let b = 0; b < BANDS; b++) e[(t + i) * BANDS + b] += loud[b] * (1 - i / len);
    t += len + 3 + Math.floor(rand() * (rand() < 0.15 ? 200 : 25));
  }
  return e;
}
/** What a device hears of a scene: parts is [[from, to], ...] in seconds, one after the other in the file. */
function heard(e, parts, seed, noise = 0.05) {
  const rand = rng(seed), out = [];
  for (const [from, to] of parts) for (let i = Math.round(from * 100) * BANDS; i < Math.round(to * 100) * BANDS; i++) out.push(e[i] + rand() * noise);
  return toFeatures({ energies: Float32Array.from(out), frames: out.length / BANDS, rms: 0.1 });
}
let n = 0;
const clip = (deviceId, start, feats, more = {}) => ({ id: ++n, name: `${deviceId}${n}`, deviceId, start, duration: feats.frames / 100, feats, usableAudio: true, isSound: !/^CAM/.test(deviceId), status: 'confirmed', tcSession: null, deviceTime: start, pinned: false, ...more });
const near = (a, b, by = 0.03) => Math.abs(a - b) <= by;

async function pairs() {
  const talk = scene(1, 900), quiet = scene(2, 900);
  {
    const ref = clip('MIC', 0, heard(talk, [[0, 900]], 3)), lav = clip('LAV', 203, heard(talk, [[200, 500]], 4));
    const cam = clip('CAM', 263, heard(talk, [[260, 300]], 5, 0.2));
    const two = clip('CAM2', 600, heard(talk, [[600, 700]], 14)), three = clip('CAM2', 750, heard(talk, [[750, 850]], 15));
    const r = await agree([ref, lav, cam, two, three]);
    check('a microphone 3 s out goes back, and takes its camera with it', near(r.get(lav).start, 200) && near(r.get(cam).start, 260) && r.get(lav).sure, `${r.get(lav).start.toFixed(2)}, ${r.get(cam).start.toFixed(2)}`);
    check('the recording that was right stays', near(r.get(ref).start, 0));
  }
  const gapped = () => heard(talk, [[100, 400], [401.7, 800]], 6);
  {
    const ref = clip('MIC', 0, heard(talk, [[0, 900]], 3)), two = clip('LAV', 0, heard(talk, [[0, 900]], 7)), boom = clip('BOOM', 100, gapped());
    const g = (await agree([ref, two, boom])).get(boom).gaps;
    check('1.7 s missing from the middle of a recording is found', g.length === 1 && near(g[0].by, 1.7), JSON.stringify(g));
    check('and where it is, to a few seconds', g.length === 1 && near(g[0].at, 300, 4));
  }
  {
    // lined up in an editor by the sound after the gap: the whole file sits 1.7 s late
    const ref = clip('MIC', 0, heard(talk, [[0, 900]], 3), { pinned: true }), boom = clip('BOOM', 101.7, gapped(), { pinned: true });
    const r = (await agree([ref, boom], [{ a: boom, b: ref, delta: -101.7 }])).get(boom);
    check('a gap is still found when the user lined up the part after it', r.gaps.length === 1 && near(r.gaps[0].by, 1.7));
    check('and the part they lined up stays where they put it', r.gaps.length === 1 && near(r.start + r.gaps[0].by, 101.7), r.start.toFixed(2));
  }
  {
    const ref = clip('MIC', 0, heard(talk, [[0, 900]], 3)), cam = clip('CAM', 400, heard(quiet, [[0, 40]], 8));
    const r = (await agree([ref, cam])).get(cam);
    check('a clip that heard something else is not sure', !r.sure && r.support < 5, r.support.toFixed(1));
  }
  {
    const ref = clip('MIC', 0, heard(talk, [[0, 900]], 3)), tc = (t) => ({ tcSession: 0, deviceTime: t + 7 });
    const a = clip('CAM', 100, heard(talk, [[100, 140]], 9), tc(100)), b = clip('CAM', 304, heard(quiet, [[0, 40]], 10), { ...tc(300), status: 'estimated' }), c = clip('CAM', 500, heard(talk, [[500, 540]], 11), tc(500));
    const r = await agree([ref, a, b, c]);
    check('a clip with nothing to match goes by the timecode of its neighbours', near(r.get(b).start, 300, 0.05) && r.get(b).tc && !r.get(b).sure, r.get(b).start.toFixed(2));
  }
  {
    // two stretches of the day with nothing running across them: each recorder keeps its own clock
    const m1 = clip('MIC', 0, heard(talk, [[0, 200]], 3)), c1 = clip('CAM', 50, heard(talk, [[50, 90]], 12), { tcSession: 0, deviceTime: 50 });
    const m2 = clip('MIC', 400, heard(talk, [[400, 800]], 3)), c2 = clip('CAM', 450, heard(talk, [[450, 490]], 13), { tcSession: 0, deviceTime: 452.3 });
    const r = await agree([m1, c1, m2, c2]);
    check('timecode alone never moves recordings that sound holds together', near(r.get(m2).start, 400) && near(r.get(c2).start, 450));
  }
}

// ---------- a small shoot on disk, through the whole engine
const SR = 16000, DAY = Date.parse('2026-08-24T12:30:00+01:00') / 1000;
function speech(seed, seconds) {
  const rand = rng(seed), out = new Float32Array(seconds * SR);
  for (let t = 0.5; t < seconds - 1;) {
    const len = 0.08 + rand() * 0.25, pitch = 90 + rand() * 160, f1 = 300 + rand() * 600, f2 = 900 + rand() * 2000, amp = 0.08 + rand() * 0.25, s0 = Math.floor(t * SR), k = Math.floor(len * SR);
    for (let i = 0; i < k; i++) { const x = i / SR; out[s0 + i] += amp * Math.min(1, i / 160) * Math.min(1, (k - i) / 480) * (Math.sin(6.2832 * pitch * x) * (0.5 * Math.sin(6.2832 * f1 * x) + 0.3 * Math.sin(6.2832 * f2 * x)) + (rand() - 0.5) * 0.1); }
    t += len + (rand() < 0.12 ? 0.6 + rand() * 3 : 0.03 + rand() * 0.25);
  }
  return out;
}
const ff = (args, input) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args], { input, stdio: ['pipe', 'ignore', 'inherit'] });
const cut = (pcm, parts, gain = 1) => { const p = parts.map(([a, b]) => pcm.slice(Math.round(a * SR), Math.round(b * SR))); return Buffer.concat(p.map((x) => { const y = x.map((v) => v * gain); return Buffer.from(y.buffer, y.byteOffset, y.byteLength); })); };
const RAW = ['-f', 'f32le', '-ar', String(SR), '-ac', '1', '-i', 'pipe:0'];
function wav(file, pcm, parts, codec, gain) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  ff([...RAW, '-ar', '48000', '-c:a', codec, file], cut(pcm, parts, gain));
  const stop = DAY + parts[parts.length - 1][1]; fs.utimesSync(file, stop, stop);
}
function camera(file, pcm, from, seconds, tcAhead) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const s = Math.round(from) + 45000 + tcAhead, two = (x) => String(x).padStart(2, '0');
  ff([...RAW, '-f', 'lavfi', '-t', String(seconds), '-i', 'testsrc2=size=160x90:rate=25', '-map', '1:v', '-map', '0:a', '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '45', '-pix_fmt', 'yuv420p', '-c:a', 'aac',
    '-metadata', 'creation_time=' + new Date((DAY + Math.floor(from)) * 1000).toISOString(), '-timecode', `${two(Math.floor(s / 3600) % 24)}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}:00`, file], cut(pcm, [[from, from + seconds]]));
}

async function shoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'anysync-agree-'));
  try {
    const pcm = speech(21, 900), cache = path.join(root, 'cache'), day = path.join(root, 'DAY');
    fs.mkdirSync(cache);
    wav(path.join(day, 'MIC', 'MIC_1.wav'), pcm, [[0, 900]], 'pcm_s16le');
    wav(path.join(day, 'BOOM', 'BOOM_1.wav'), pcm, [[100, 400], [401.7, 700]], 'pcm_f32le', 12);
    [[120, 0], [200, 0], [320, 0], [430, 0], [520, 4000], [600, 4000], [700, 4000], [800, 4000]].forEach(([t, ahead], i) => camera(path.join(day, 'CAM', `C000${i + 1}.MP4`), pcm, t, 20, ahead));
    fs.writeFileSync(path.join(day, 'CAM', 'C0009.RSV'), Buffer.alloc(4096));
    const scan = await E.scanFolder(day);
    const rsv = scan.skipped.find((s) => /\.RSV$/.test(s.path));
    check('a recording the camera never finished is listed, with what to do', rsv && /Rescue footage/.test(rsv.reason) && rsv.track === 'CAM', rsv && rsv.track);
    check('and does not make a saved sync look out of date', !scan.files.some((f) => /\.RSV$/.test(f.path)));
    const run = async () => (await E.sync({ name: 'DAY', devices: scan.devices, skipped: scan.skipped }, { cacheDir: cache })).result;
    const r = await run(), by = Object.fromEntries(r.clips.map((c) => [c.name, c]));
    const boom = by['BOOM_1.wav'], mic = by['MIC_1.wav'];
    check('the whole engine: the gap is on the clip', boom.gaps && boom.gaps.length === 1 && near(boom.gaps[0].by, 1.7), JSON.stringify(boom.gaps));
    check('the first part of it is in the right place', near(boom.start - mic.start, 100, 0.02), (boom.start - mic.start).toFixed(3));
    check('a warning says how much is missing and where', r.warnings.some((w) => /^BOOM_1\.wav: 1\.[67]\d s of sound is missing/.test(w)));
    const cams = [120, 200, 320, 430, 520, 600, 700, 800].map((t, i) => by[`C000${i + 1}.MP4`].start - mic.start - t);
    check('cameras either side of the gap are all right', cams.every((d) => near(d, 0, 0.05)), cams.map((d) => d.toFixed(3)).join(' '));
    const cam = r.devices.find((d) => d.name === 'CAM');
    check('timecode set again part way through is still used, each part by its own', cam.timeBase === 'timecode' && cam.tcMode === 'free run, set again', `${cam.timeBase}, ${cam.tcMode}`);
    check('a float recording louder than full scale says so', boom.peakDb > 0, String(boom.peakDb));
    check('a 16-bit one has no such level', mic.peakDb === null);
    const again = (await run()).clips.find((c) => c.name === 'BOOM_1.wav');
    check('and it is remembered', again.peakDb === boom.peakDb && fs.readdirSync(cache).some((f) => f.endsWith('.peak')));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

(async () => {
  await pairs();
  await shoot();
  console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
