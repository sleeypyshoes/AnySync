'use strict';
// Proxy creation: small, easy-to-play copies of every camera clip.
//
// Proxies keep what the editors check when they attach them: the same file name,
// frame rate, timecode, aspect ratio and number of audio channels as the original.
// They are always 8-bit 4:2:0, which every editor and the app's own player can
// decode (10-bit and 4:2:2 camera files usually cannot be played in the app).
const { execFile, spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { tools } = require('./tools');

const RESOLUTIONS = {
  quarter: { label: 'Quarter resolution', height: (h) => h / 4 },
  half: { label: 'Half resolution', height: (h) => h / 2 },
  '1080': { label: '1080p', height: () => 1080 },
  '720': { label: '720p', height: () => 720 },
  '540': { label: '540p', height: () => 540 },
};
const CODECS = {
  h264: { label: 'H.264', software: 'libx264', hw: ['h264_nvenc', 'h264_qsv', 'h264_amf', 'h264_videotoolbox'] },
  hevc: { label: 'H.265 (HEVC)', software: 'libx265', hw: ['hevc_nvenc', 'hevc_qsv', 'hevc_amf', 'hevc_videotoolbox'] },
};
const QUALITY = {
  small: { label: 'Small files', crf: { libx264: 28, libx265: 30 }, mbpsAt1080: 3 },
  balanced: { label: 'Balanced', crf: { libx264: 23, libx265: 26 }, mbpsAt1080: 6 },
  high: { label: 'High quality', crf: { libx264: 19, libx265: 22 }, mbpsAt1080: 12 },
};
const DEFAULTS = { resolution: '1080', codec: 'h264', quality: 'balanced', location: 'beside', folder: null, hardware: true };

const encoderCache = new Map();

/** Encodes one black frame to see whether an encoder really works on this machine. */
function tryEncoder(name) {
  if (encoderCache.has(name)) return encoderCache.get(name);
  const p = new Promise((resolve) => {
    const args = ['-v', 'error', '-nostdin', '-f', 'lavfi', '-i', 'color=black:s=256x144:r=25:d=0.2', '-frames:v', '3',
      '-pix_fmt', name.endsWith('_qsv') ? 'nv12' : 'yuv420p', '-c:v', name, '-f', 'null', '-'];
    execFile(tools().ffmpeg, args, { timeout: 15000, windowsHide: true }, (err) => resolve(!err));
  });
  encoderCache.set(name, p);
  return p;
}

/** The encoder to use for a codec: the first graphics-card encoder that works, else software. */
async function pickEncoder(codec, useHardware) {
  const c = CODECS[codec] || CODECS.h264;
  if (useHardware) {
    for (const name of c.hw) {
      if (name.endsWith('_videotoolbox') && process.platform !== 'darwin') continue;
      if ((name.endsWith('_amf')) && process.platform !== 'win32') continue;
      if (await tryEncoder(name)) return name;
    }
  }
  return c.software;
}

const even = (n) => Math.max(2, 2 * Math.round(n / 2));

function targetSize(clip, resolution) {
  const r = RESOLUTIONS[resolution] || RESOLUTIONS['1080'];
  const srcH = clip.height || 1080;
  const srcW = clip.width || 1920;
  const h = even(Math.min(srcH, r.height(srcH)));
  const w = even((srcW * h) / srcH);
  return { width: w, height: h };
}

function encoderArgs(encoder, quality, size) {
  const q = QUALITY[quality] || QUALITY.balanced;
  const mbps = Math.max(0.8, (q.mbpsAt1080 * size.width * size.height) / (1920 * 1080));
  const rate = [`-b:v`, `${mbps.toFixed(1)}M`, '-maxrate', `${(mbps * 1.5).toFixed(1)}M`, '-bufsize', `${(mbps * 2).toFixed(1)}M`];
  if (encoder === 'libx264') return ['-preset', 'veryfast', '-crf', String(q.crf.libx264), '-profile:v', 'high'];
  if (encoder === 'libx265') return ['-preset', 'fast', '-crf', String(q.crf.libx265), '-tag:v', 'hvc1', '-x265-params', 'log-level=error'];
  const hevc = encoder.startsWith('hevc');
  const tag = hevc ? ['-tag:v', 'hvc1'] : [];
  if (encoder.endsWith('_nvenc')) return ['-preset', 'p4', '-rc', 'vbr', ...rate, ...tag];
  if (encoder.endsWith('_qsv')) return ['-preset', 'faster', ...rate, ...tag];
  if (encoder.endsWith('_amf')) return ['-quality', 'speed', '-rc', 'vbr_peak', ...rate, ...tag];
  if (encoder.endsWith('_videotoolbox')) return [...rate, '-allow_sw', '1', ...tag];
  return rate;
}

/** Where a clip's proxy goes. Same file name as the original, so editors match them up. */
function proxyPathFor(clip, settings) {
  const stem = path.basename(clip.path, path.extname(clip.path));
  if (settings.location === 'folder' && settings.folder) {
    return path.join(settings.folder, clip.deviceName || path.basename(path.dirname(clip.path)), stem + '.mp4');
  }
  return path.join(path.dirname(clip.path), 'Proxies', stem + '.mp4');
}

function probeDuration(file) {
  return new Promise((resolve) => {
    execFile(tools().ffprobe, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', file],
      { timeout: 15000, windowsHide: true }, (err, out) => resolve(err ? 0 : Number(String(out).trim()) || 0));
  });
}

/** A proxy made earlier for this original is reused if it is complete and newer than the original. */
async function existingProxy(clip, out) {
  try {
    const st = fs.statSync(out);
    const src = fs.statSync(clip.path);
    if (st.size < 1024 || st.mtimeMs < src.mtimeMs) return false;
    return Math.abs((await probeDuration(out)) - clip.duration) < 0.5;
  } catch (_) { return false; }
}

function timecodeArg(clip) {
  if (!clip.timecode || !/^\d+:\d+:\d+[:;]\d+$/.test(clip.timecode)) return [];
  return ['-timecode', clip.timecode];
}

/** Encodes one proxy. onProgress gets 0..1. Returns a promise and a cancel function. */
function encodeOne(clip, out, encoder, settings, onProgress) {
  const size = targetSize(clip, settings.resolution);
  const tmp = out.replace(/\.mp4$/, '.part.mp4');
  const ch = Math.max(0, Math.min(clip.audioChannels || 0, 8));
  const args = ['-v', 'error', '-nostdin', '-y', '-progress', 'pipe:1', '-nostats', '-i', clip.path,
    '-map', '0:v:0', '-vf', `scale=${size.width}:${size.height}:flags=bicubic,format=${encoder.endsWith('_qsv') ? 'nv12' : 'yuv420p'}`,
    '-c:v', encoder, ...encoderArgs(encoder, settings.quality, size)];
  // a keyframe every second, so the viewer can jump around quickly
  const fps = clip.fps || 25;
  args.push('-g', String(Math.max(1, Math.round(fps))), '-fps_mode', 'passthrough');
  if (ch > 0) {
    // all source audio, mixed into one stream with the same channel count (Premiere requires a match)
    const streams = Math.max(1, clip.audioStreams || 1);
    if (streams > 1) args.push('-filter_complex', `${Array.from({ length: streams }, (_, i) => `[0:a:${i}]`).join('')}amerge=inputs=${streams}[a]`, '-map', '[a]');
    else args.push('-map', '0:a:0');
    args.push('-c:a', 'aac', '-b:a', `${Math.min(512, 96 * ch)}k`, '-ac', String(ch), '-ar', String(clip.sampleRate || 48000));
  }
  args.push(...timecodeArg(clip), '-map_metadata', '0', '-movflags', '+faststart+write_colr', '-f', 'mp4', tmp);
  let proc;
  let cancelled = false;
  const done = new Promise((resolve, reject) => {
    fs.mkdirSync(path.dirname(out), { recursive: true });
    proc = spawn(tools().ffmpeg, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let err = '';
    let buf = '';
    proc.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        const m = /^out_time_(?:us|ms)=(\d+)/.exec(line);
        if (m && clip.duration > 0) onProgress(Math.min(1, Number(m[1]) / 1e6 / clip.duration));
      }
    });
    proc.stderr.on('data', (d) => { err += d; });
    proc.on('error', reject);
    proc.on('close', (code) => {
      if (cancelled) { fs.rmSync(tmp, { force: true }); return reject(new Error('cancelled')); }
      if (code !== 0) { fs.rmSync(tmp, { force: true }); return reject(new Error((err.trim().split('\n').pop() || `ffmpeg exit ${code}`).slice(0, 300))); }
      fs.renameSync(tmp, out);
      resolve({ size });
    });
  });
  return { done, cancel: () => { cancelled = true; if (proc) proc.kill(); } };
}

/**
 * Makes proxies for every video clip. Jobs run one or two at a time (video
 * encoding already uses every core). Returns { promise, cancel }.
 * onEvent receives { type: 'start'|'clip'|'progress'|'done', ... }.
 */
function makeProxies(clips, userSettings, onEvent) {
  const settings = Object.assign({}, DEFAULTS, userSettings);
  const jobs = clips.filter((c) => c.kind === 'video').map((c) => ({ clip: c, out: proxyPathFor(c, settings) }));
  let stopped = false;
  const running = new Set();
  const promise = (async () => {
    const t0 = Date.now();
    const encoder = await pickEncoder(settings.codec, settings.hardware);
    const totalSec = jobs.reduce((s, j) => s + j.clip.duration, 0);
    let doneSec = 0;
    const results = [];
    onEvent({ type: 'start', encoder, hardware: !/^lib/.test(encoder), total: jobs.length, totalSeconds: totalSec });
    const parallel = /^lib/.test(encoder) ? 1 : 2;
    let next = 0;
    const live = new Map();
    const report = () => {
      let partial = 0;
      for (const v of live.values()) partial += v;
      onEvent({ type: 'progress', fraction: totalSec ? Math.min(1, (doneSec + partial) / totalSec) : 1, done: results.length, total: jobs.length });
    };
    async function worker() {
      while (!stopped && next < jobs.length) {
        const job = jobs[next++];
        const c = job.clip;
        const began = Date.now();
        let status = 'made';
        let error = null;
        if (await existingProxy(c, job.out)) status = 'reused';
        else {
          live.set(job, 0);
          const task = encodeOne(c, job.out, encoder, settings, (f) => { live.set(job, f * c.duration); report(); });
          running.add(task);
          try { await task.done; } catch (e) { status = stopped ? 'cancelled' : 'failed'; error = e.message; }
          running.delete(task);
          live.delete(job);
        }
        doneSec += c.duration;
        const r = { path: c.path, name: c.name, proxy: status === 'made' || status === 'reused' ? job.out : null, status, error, ms: Date.now() - began, seconds: c.duration };
        results.push(r);
        onEvent({ type: 'clip', result: r });
        report();
      }
    }
    await Promise.all(Array.from({ length: Math.min(parallel, Math.max(1, jobs.length)) }, worker));
    const summary = {
      encoder, settings, results, ms: Date.now() - t0, cancelled: stopped,
      made: results.filter((r) => r.status === 'made').length,
      reused: results.filter((r) => r.status === 'reused').length,
      failed: results.filter((r) => r.status === 'failed').length,
    };
    onEvent({ type: 'done', summary });
    return summary;
  })();
  return { promise, cancel: () => { stopped = true; for (const t of running) t.cancel(); } };
}

module.exports = { makeProxies, proxyPathFor, pickEncoder, targetSize, RESOLUTIONS, CODECS, QUALITY, DEFAULTS };
