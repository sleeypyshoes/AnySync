'use strict';
// Locates the bundled ffmpeg / ffprobe binaries (falls back to the ones on PATH).
const fs = require('fs');

function unpacked(p) {
  return p ? p.replace('app.asar', 'app.asar.unpacked') : p;
}

function resolve(envName, loader, fallback) {
  if (process.env[envName]) return process.env[envName];
  try {
    const p = unpacked(loader());
    if (p && fs.existsSync(p)) return p;
  } catch (_) { /* not installed, use PATH */ }
  return fallback;
}

let cached;
function tools() {
  if (!cached) {
    cached = {
      ffmpeg: resolve('ANYSYNC_FFMPEG', () => require('ffmpeg-static'), 'ffmpeg'),
      ffprobe: resolve('ANYSYNC_FFPROBE', () => require('ffprobe-static').path, 'ffprobe'),
    };
  }
  return cached;
}

module.exports = { tools };
