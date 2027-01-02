'use strict';
// Turns a file's audio into a compact "fingerprint": per 10 ms, how much the
// energy in each of six frequency bands rose. Matching is done on these
// fingerprints, never on the raw audio, so a whole shoot day fits in memory.
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { fft } = require('./fft');
const { tools } = require('./tools');
const { writeWhole } = require('./jobs');

const SAMPLE_RATE = 8000;
const HOP = 80;            // 10 ms
const WIN = 128;           // 16 ms
const FRAME_RATE = SAMPLE_RATE / HOP; // 100 fingerprints per second
const BAND_EDGES_HZ = [125, 312, 625, 1125, 1875, 2750, 3750];
const BANDS = BAND_EDGES_HZ.length - 1;
const FEATURE_VERSION = 3;

const hann = new Float64Array(WIN);
for (let i = 0; i < WIN; i++) hann[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (WIN - 1));
const bandOfBin = new Int8Array(WIN / 2).fill(-1);
for (let k = 0; k < WIN / 2; k++) {
  const hz = (k * SAMPLE_RATE) / WIN;
  for (let b = 0; b < BANDS; b++) if (hz >= BAND_EDGES_HZ[b] && hz < BAND_EDGES_HZ[b + 1]) bandOfBin[k] = b;
}

/** Streams mono 8 kHz audio out of ffmpeg and returns raw band energies per frame. */
function decodeBandEnergies(file, onProgress, durationHint, gate) {
  return new Promise((resolve, reject) => {
    const args = ['-v', 'error', '-nostdin', '-i', file, '-map', '0:a:0', '-vn', '-ac', '1', '-ar', String(SAMPLE_RATE), '-f', 'f32le', '-'];
    const proc = spawn(tools().ffmpeg, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    if (gate) gate.track(proc);
    let capacity = Math.max(1024, Math.ceil((durationHint || 60) * FRAME_RATE) + 256);
    let energies = new Float32Array(capacity * BANDS);
    let frames = 0;
    let sumSq = 0;
    let samples = 0;
    const ring = new Float64Array(WIN);
    let ringFill = 0;
    let sinceHop = 0;
    let leftover = Buffer.alloc(0);
    const re = new Float64Array(WIN);
    const im = new Float64Array(WIN);
    let stderr = '';
    let lastReport = 0;

    function pushFrame() {
      for (let i = 0; i < WIN; i++) { re[i] = ring[i] * hann[i]; im[i] = 0; }
      fft(re, im, false);
      if (frames >= capacity) {
        capacity *= 2;
        const bigger = new Float32Array(capacity * BANDS);
        bigger.set(energies);
        energies = bigger;
      }
      const base = frames * BANDS;
      for (let k = 1; k < WIN / 2; k++) {
        const b = bandOfBin[k];
        if (b >= 0) energies[base + b] += re[k] * re[k] + im[k] * im[k];
      }
      frames++;
    }

    proc.stdout.on('data', (chunk) => {
      const buf = leftover.length ? Buffer.concat([leftover, chunk]) : chunk;
      const n = buf.length >> 2;
      for (let i = 0; i < n; i++) {
        let v = buf.readFloatLE(i * 4);
        if (!Number.isFinite(v)) v = 0;
        sumSq += v * v;
        samples++;
        if (ringFill < WIN) {
          ring[ringFill++] = v;
        } else {
          ring.copyWithin(0, 1);
          ring[WIN - 1] = v;
        }
        if (ringFill === WIN && ++sinceHop >= HOP) { sinceHop = 0; pushFrame(); }
      }
      leftover = buf.subarray(n * 4);
      if (onProgress && frames - lastReport > 6000) { lastReport = frames; onProgress(frames / FRAME_RATE); }
    });
    proc.stderr.on('data', (d) => { stderr += d; });
    proc.on('error', reject);
    proc.on('close', (code, killed) => {
      if (killed) return reject(new Error(`listening to ${path.basename(file)} was stopped`));   // never remember half a file
      if (code !== 0 && frames === 0) return reject(new Error(`ffmpeg could not read audio from ${path.basename(file)}: ${stderr.trim().split('\n').pop() || 'exit ' + code}`));
      resolve({ energies: energies.subarray(0, frames * BANDS), frames, rms: samples ? Math.sqrt(sumSq / samples) : 0 });
    });
  });
}

/**
 * Converts band energies into normalised onset features.
 * Returns { bands: Float32Array[BANDS], energy: Float64Array prefix sums, frames, activity, rmsDb }.
 */
function toFeatures(raw) {
  const { energies, frames } = raw;
  const bands = [];
  let activity = 0;
  for (let b = 0; b < BANDS; b++) {
    let mean = 0;
    for (let t = 0; t < frames; t++) mean += energies[t * BANDS + b];
    mean = frames ? mean / frames : 0;
    const out = new Float32Array(frames);
    if (mean > 0) {
      let prev = Math.log1p((100 * energies[b]) / mean);
      let sum = 0;
      for (let t = 1; t < frames; t++) {
        const g = Math.log1p((100 * energies[t * BANDS + b]) / mean);
        const d = g - prev;
        prev = g;
        if (d > 0) { out[t] = d; sum += d; }
      }
      const m = sum / Math.max(1, frames);
      activity += m;
      let varSum = 0;
      for (let t = 0; t < frames; t++) { out[t] -= m; varSum += out[t] * out[t]; }
      const sd = Math.sqrt(varSum / Math.max(1, frames));
      if (sd > 1e-9) for (let t = 0; t < frames; t++) out[t] /= sd;
      else out.fill(0);
    }
    bands.push(out);
  }
  return finish({ bands, frames, activity: activity / BANDS, rmsDb: raw.rms > 0 ? 20 * Math.log10(raw.rms) : -200 });
}

function finish(f) {
  const prefix = new Float64Array(f.frames + 1);
  for (let t = 0; t < f.frames; t++) {
    let e = 0;
    for (let b = 0; b < BANDS; b++) e += f.bands[b][t] * f.bands[b][t];
    prefix[t + 1] = prefix[t] + e;
  }
  f.energy = prefix;
  return f;
}

function cacheKey(file, stat) {
  return crypto.createHash('sha1').update(`${FEATURE_VERSION}|${file}|${stat.size}|${Math.round(stat.mtimeMs)}`).digest('hex');
}

/** Loads fingerprints for a file, using the on-disk cache when one is given. */
async function loadFeatures(file, opts = {}) {
  let cacheFile = null;
  if (opts.cacheDir) {
    try {
      const stat = fs.statSync(file);
      cacheFile = path.join(opts.cacheDir, cacheKey(file, stat) + '.fp');
      if (fs.existsSync(cacheFile)) {
        const buf = fs.readFileSync(cacheFile);
        const headLen = buf.readUInt32LE(0);
        const head = JSON.parse(buf.subarray(4, 4 + headLen).toString('utf8'));
        const data = new Float32Array(buf.buffer.slice(buf.byteOffset + 4 + headLen, buf.byteOffset + 4 + headLen + head.frames * BANDS * 4));
        const bands = [];
        for (let b = 0; b < BANDS; b++) bands.push(data.subarray(b * head.frames, (b + 1) * head.frames));
        return Object.assign(finish({ bands, frames: head.frames, activity: head.activity, rmsDb: head.rmsDb }), { cached: true });
      }
    } catch (_) { cacheFile = cacheFile || null; }
  }
  const raw = await decodeBandEnergies(file, opts.onProgress, opts.durationHint, opts.gate);
  const feats = toFeatures(raw);
  if (cacheFile) {
    try {
      const head = Buffer.from(JSON.stringify({ frames: feats.frames, activity: feats.activity, rmsDb: feats.rmsDb }), 'utf8');
      const len = Buffer.alloc(4);
      len.writeUInt32LE(head.length, 0);
      const body = Buffer.concat(feats.bands.map((b) => Buffer.from(b.buffer, b.byteOffset, b.byteLength)));
      writeWhole(cacheFile, Buffer.concat([len, head, body]));
    } catch (_) { /* cache is optional */ }
  }
  return feats;
}

/**
 * The loudest moment of a 32-bit float recording, over all its channels, in dB. Above 0 is fine in the file, but an
 * editor clips it on the way out. null for any other kind of file, which can't go above 0, or when it can't be read.
 */
async function loudest(file, opts = {}) {
  let keep = null;
  try {
    if (opts.cacheDir) keep = path.join(opts.cacheDir, cacheKey(file, fs.statSync(file)) + '.peak');
    if (keep && fs.existsSync(keep)) return JSON.parse(fs.readFileSync(keep, 'utf8')).peakDb;
  } catch (_) { /* measure it again */ }
  const text = await new Promise((resolve) => {
    const proc = spawn(tools().ffmpeg, ['-hide_banner', '-nostats', '-nostdin', '-i', file, '-map', '0:a:0', '-vn', '-af', 'astats=measure_perchannel=none:measure_overall=Peak_level', '-f', 'null', '-'], { stdio: ['ignore', 'ignore', 'pipe'] });
    if (opts.gate) opts.gate.track(proc);
    let said = '';
    proc.stderr.on('data', (d) => { said += d; });
    proc.on('error', () => resolve(null));
    proc.on('close', (code) => resolve(code === 0 ? said : null));
  });
  if (text == null) return null;
  const isFloat = /Audio: pcm_f(32|64)/.test(text), m = /Peak level dB: (-?[\d.]+)/.exec(text);
  const peakDb = isFloat && m ? Math.round(Number(m[1]) * 100) / 100 : null;
  if (keep) try { writeWhole(keep, JSON.stringify({ peakDb })); } catch (_) { /* cache is optional */ }
  return peakDb;
}

module.exports = { loadFeatures, loudest, toFeatures, FRAME_RATE, BANDS };
