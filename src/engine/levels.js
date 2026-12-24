'use strict';
// How loud a recording is, every 10 ms. Auto cut uses it to find the pauses in speech.
// (The sync's fingerprints only keep how the sound changes, not how loud it is.)
const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { tools } = require('./tools');
const { writeWhole } = require('./jobs');

const RATE = 8000;
const HOP = 80;                          // 10 ms
const LEVELS_PER_SECOND = RATE / HOP;
const SILENT_DB = -100;

/** Decodes a file's sound and returns its level in dB for every 10 ms, as a Float32Array. */
function measure(file, gate) {
  return new Promise((resolve, reject) => {
    const proc = spawn(tools().ffmpeg, ['-v', 'error', '-nostdin', '-i', file, '-map', '0:a:0', '-vn', '-ac', '1', '-ar', String(RATE), '-f', 'f32le', '-'], { stdio: ['ignore', 'pipe', 'pipe'] });
    if (gate) gate.track(proc);
    const out = [];
    let sum = 0, n = 0, stderr = '', leftover = Buffer.alloc(0);
    proc.stdout.on('data', (chunk) => {
      const buf = leftover.length ? Buffer.concat([leftover, chunk]) : chunk;
      const count = buf.length >> 2;
      for (let i = 0; i < count; i++) {
        const v = buf.readFloatLE(i * 4);
        if (Number.isFinite(v)) sum += v * v;
        if (++n === HOP) { out.push(sum > 0 ? Math.max(SILENT_DB, 10 * Math.log10(sum / HOP)) : SILENT_DB); sum = 0; n = 0; }
      }
      leftover = buf.subarray(count * 4);
    });
    proc.stderr.on('data', (d) => { stderr += d; });
    proc.on('error', reject);
    proc.on('close', (code) => (code === 0 ? resolve(Float32Array.from(out)) : reject(new Error(stderr.trim().split('\n').pop() || `ffmpeg stopped with code ${code}`))));
  });
}

/** Levels for one file, kept in cacheDir (when given) so a second export is instant. gate can pause it. */
async function loadLevels(file, cacheDir, gate) {
  let cacheFile = null;
  if (cacheDir) {
    const st = fs.statSync(file);
    cacheFile = path.join(cacheDir, crypto.createHash('sha1').update(`levels1|${file}|${st.size}|${Math.round(st.mtimeMs)}`).digest('hex') + '.lvl');
    try {
      const buf = fs.readFileSync(cacheFile);
      return new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
    } catch (_) { /* not measured yet */ }
  }
  const levels = await measure(file, gate);
  if (cacheFile) {
    try { writeWhole(cacheFile, Buffer.from(levels.buffer, levels.byteOffset, levels.byteLength)); } catch (_) { /* the cache is optional */ }
  }
  return levels;
}

module.exports = { loadLevels, LEVELS_PER_SECOND };
