'use strict';
// The made-up shoot that Show me how is practised on: two cameras and a sound recorder at the same scene, each with
// its clock wrong, and one clip with no sound. Made on the spot in about a second, so AnySync carries no footage.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { tools } = require('./tools');
const { h264 } = require('./encoder');

const RATE = 16000;
const SECONDS = 150;
const START = Date.UTC(2026, 5, 6, 10, 30) / 1000;   // when the scene began, on a clock that was right
const SILENT = 'B003.MP4';

/** Something like speech: short voiced sounds of changing pitch, with pauses. The same every time. */
function scene() {
  let seed = 4711;
  const rand = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
  const out = new Float32Array(SECONDS * RATE);
  for (let t = 0.3; t < SECONDS - 1;) {
    const length = 0.08 + rand() * 0.25, n = Math.floor(length * RATE), at = Math.floor(t * RATE);
    const pitch = 90 + rand() * 160, tone = [300 + rand() * 600, 900 + rand() * 1500], loud = 0.1 + rand() * 0.25, breathy = rand() < 0.3;
    for (let i = 0; i < n; i++) {
      const x = 2 * Math.PI * i / RATE, edge = Math.min(1, i / 160, (n - i) / 480);
      const voice = Math.sin(pitch * x) * (0.6 * Math.sin(tone[0] * x) + 0.4 * Math.sin(tone[1] * x));
      out[at + i] += loud * edge * (breathy ? rand() - 0.5 : voice);
    }
    t += length + (rand() < 0.12 ? 0.6 + rand() * 2 : 0.03 + rand() * 0.25);
  }
  return out;
}

/** One device's recording of the scene: quieter, with a hiss of its own. */
function wav(file, sound, from, seconds, loud) {
  const n = seconds * RATE, b = Buffer.alloc(44 + n * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(RATE, 24); b.writeUInt32LE(RATE * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 2, 40);
  const at = Math.round(from * RATE);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(32767 * Math.max(-1, Math.min(1, loud * (sound[at + i] || 0) + (Math.random() - 0.5) * 0.01))), 44 + i * 2);
  fs.writeFileSync(file, b);
}

function ffmpeg(args) {
  return new Promise((resolve, reject) => {
    const p = spawn(tools().ffmpeg, ['-v', 'error', '-y', ...args], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    let err = '';
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', reject);
    p.on('close', (code) => (code ? reject(new Error(err.trim() || `ffmpeg stopped (${code})`)) : resolve()));
  });
}

/** A camera's clip: a white square that moves with the scene, so clips that are lined up move together. */
async function clip(file, sound, { from, seconds, clock, colour, size, silent }) {
  const heard = `${file}.wav`;
  if (!silent) wav(heard, sound, from, seconds, 0.6);
  const across = `(W-w)/2+(W-w)*0.4*sin((t+${from})*1.1)`, down = `(H-h)/2+(H-h)*0.3*cos((t+${from})*0.7)`;
  await ffmpeg(['-f', 'lavfi', '-t', String(seconds), '-i', `color=c=${colour}:s=480x270:r=25`, '-f', 'lavfi', '-t', String(seconds), '-i', `color=c=white:s=${size}x${size}:r=25`,
    ...(silent ? [] : ['-i', heard]), '-filter_complex', `[0:v][1:v]overlay=x='${across}':y='${down}'[v]`, '-map', '[v]', ...(silent ? [] : ['-map', '2:a', '-c:a', 'aac', '-b:a', '96k', '-ar', '48000']),
    ...h264('ultrafast', 30, 1), '-pix_fmt', 'yuv420p', '-metadata', `creation_time=${new Date((START + from + clock) * 1000).toISOString()}`, file]);
  if (!silent) fs.rmSync(heard);
}

/** Makes the shoot in dir and returns the folder to scan. */
async function makePracticeShoot(dir) {
  const root = path.join(dir, 'Practice shoot');
  const into = (track, name) => { fs.mkdirSync(path.join(root, track), { recursive: true }); return path.join(root, track, name); };
  const sound = scene();
  const a = { clock: 0, colour: '0x243B6B', size: 40 }, b = { clock: -252, colour: '0x5B2A4A', size: 64 };
  await Promise.all([
    clip(into('Camera A', 'A001.MP4'), sound, { ...a, from: 1, seconds: 50 }),
    clip(into('Camera A', 'A002.MP4'), sound, { ...a, from: 70, seconds: 60 }),
    clip(into('Camera B', 'B001.MP4'), sound, { ...b, from: 2, seconds: 40 }),
    clip(into('Camera B', 'B002.MP4'), sound, { ...b, from: 72, seconds: 40 }),
    clip(into('Camera B', SILENT), sound, { ...b, from: 118, seconds: 10, silent: true }),
  ]);
  const recorder = into('Sound recorder', 'TAKE001.WAV');
  wav(recorder, sound, 0, 140, 1);
  const ended = START + 140 + 3600;   // recorders date the file when they stop, and this one never heard of summer time
  fs.utimesSync(recorder, ended, ended);
  return root;
}

module.exports = { makePracticeShoot, SILENT };
