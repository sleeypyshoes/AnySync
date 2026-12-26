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
const { PHONE } = require('./encoder');
const { findCloudFolders, freeBytes } = require('./cloud');
const { workRoot, removeQuietly, cleanLeftovers, moveFile, Gate, Meter, stillOutput, stillWatcher } = require('./jobs');

const RESOLUTIONS = {
  quarter: { label: 'Quarter resolution', height: (h) => h / 4 },
  half: { label: 'Half resolution', height: (h) => h / 2 },
  '1080': { label: '1080p', height: () => 1080 },
  '720': { label: '720p', height: () => 720 },
  '540': { label: '540p', height: () => 540 },
};
const CODECS = {
  h264: { label: 'H.264', software: 'libx264', hw: ['h264_nvenc', 'h264_qsv', 'h264_amf', 'h264_videotoolbox', 'h264_mediacodec'] },
  hevc: { label: 'H.265 (HEVC)', software: 'libx265', hw: ['hevc_nvenc', 'hevc_qsv', 'hevc_amf', 'hevc_videotoolbox', 'hevc_mediacodec'] },
};
const QUALITY = {
  small: { label: 'Small files', crf: { libx264: 28, libx265: 30 }, mbpsAt1080: 3 },
  balanced: { label: 'Balanced', crf: { libx264: 23, libx265: 26 }, mbpsAt1080: 6 },
  high: { label: 'High quality', crf: { libx264: 19, libx265: 22 }, mbpsAt1080: 12 },
};
const DEFAULTS = { resolution: '1080', codec: 'h264', quality: 'balanced', location: 'beside', folder: null, hardware: true, useExisting: true, existingFolder: null };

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
  if (PHONE) return c.hw.find((name) => name.endsWith('_mediacodec'));   // all there is on a phone
  if (useHardware) {
    for (const name of c.hw) {
      if (name.endsWith('_videotoolbox') && process.platform !== 'darwin') continue;
      if (name.endsWith('_mediacodec')) continue;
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

function probeVideo(file) {
  return new Promise((resolve) => {
    execFile(tools().ffprobe, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'format=duration:stream=avg_frame_rate,width,height,codec_name', '-of', 'json', file],
      { timeout: 20000, windowsHide: true }, (err, out) => {
        if (err) return resolve(null);
        try {
          const j = JSON.parse(String(out));
          const v = (j.streams || [])[0];
          if (!v) return resolve(null);
          const [n, d] = String(v.avg_frame_rate || '0/1').split('/').map(Number);
          resolve({ duration: Number(j.format && j.format.duration) || 0, fps: d ? n / d : 0, width: v.width, height: v.height, codec: v.codec_name });
        } catch (_) { resolve(null); }
      });
  });
}

/** True when a file really is a complete proxy of this clip: it has video and the same length and frame rate. */
async function matchesClip(file, clip) {
  const info = await probeVideo(file);
  if (!info || !info.duration) return false;
  if (Math.abs(info.duration - clip.duration) > Math.max(0.5, clip.duration * 0.002)) return false;
  if (info.fps && clip.fps && Math.abs(info.fps - clip.fps) > clip.fps * 0.01) return false;
  return true;
}

/** A proxy AnySync made earlier is reused if it is complete and newer than the original. */
async function ownProxy(clip, out) {
  try {
    const st = fs.statSync(out);
    const src = fs.statSync(clip.path);
    if (st.size < 1024 || st.mtimeMs < src.mtimeMs) return false;
    return matchesClip(out, clip);
  } catch (_) { return false; }
}

// ---------- proxies made elsewhere (Premiere, Resolve, the camera itself, or by hand)

const PROXY_EXT = /\.(mp4|mov|m4v|mxf|lrv|lrf)$/i;
const PROXY_DIRS = ['Proxies', 'Proxy', 'ProxyMedia', 'Proxy Media', 'SUB'];

/** Lower-case file stems another tool would give this clip's proxy. */
function proxyStems(clip) {
  const stem = path.basename(clip.path, path.extname(clip.path)).toLowerCase();
  const names = new Set([stem, `${stem}_proxy`, `${stem}-proxy`, `${stem} proxy`, `${stem}_prx`, `${stem}.proxy`, `${stem}s03`]);
  const gopro = /^g[hx](\d{6})$/.exec(stem);          // GoPro GH010001.MP4 -> GL010001.LRV
  if (gopro) names.add(`gl${gopro[1]}`);
  return { stem, names };
}

function listDir(dir, cache) {
  const key = dir.toLowerCase();
  if (cache.has(key)) return cache.get(key);
  const byStem = new Map();
  try {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!e.isFile() || e.name.startsWith('.') || e.name.startsWith('~') || !PROXY_EXT.test(e.name)) continue;
      const st = path.basename(e.name, path.extname(e.name)).toLowerCase();
      if (!byStem.has(st)) byStem.set(st, []);
      byStem.get(st).push(path.join(dir, e.name));
    }
  } catch (_) { /* no such folder */ }
  cache.set(key, byStem);
  return byStem;
}

/** Every proxy-shaped file under a folder the user pointed at, by lower-case stem. */
function indexFolder(root) {
  const byStem = new Map();
  let seen = 0;
  (function walk(dir, depth) {
    if (depth > 6 || seen > 60000) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const e of entries) {
      if (e.name.startsWith('.') || e.name.startsWith('~')) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full, depth + 1);
      else if (e.isFile() && PROXY_EXT.test(e.name)) {
        seen++;
        const st = path.basename(e.name, path.extname(e.name)).toLowerCase();
        if (!byStem.has(st)) byStem.set(st, []);
        byStem.get(st).push(full);
      }
    }
  })(root, 0);
  return byStem;
}

/**
 * Looks for a proxy somebody else already made for this clip: Premiere's
 * "Proxies/<name>_Proxy", Resolve's "Proxy/<name>", a camera's own small files
 * (Sony "SUB/<name>S03", GoPro .LRV, DJI .LRF) or anything with a matching name in
 * the folder the user chose. Returns its path, or null.
 */
async function findExistingProxy(clip, settings, ctx) {
  const { stem, names } = proxyStems(clip);
  const dir = path.dirname(clip.path);
  const self = path.resolve(clip.path).toLowerCase();
  const candidates = [];
  const take = (byStem, allowSameStem) => {
    for (const n of names) {
      if (n === stem && !allowSameStem) continue;
      for (const f of byStem.get(n) || []) candidates.push(f);
    }
  };
  for (const base of [dir, path.dirname(dir)]) for (const sub of PROXY_DIRS) take(listDir(path.join(base, sub), ctx.dirs), true);
  // beside the clip only suffixed names count, plus the camera's own .LRV / .LRF twins
  take(listDir(dir, ctx.dirs), false);
  for (const f of listDir(dir, ctx.dirs).get(stem) || []) if (/\.(lrv|lrf)$/i.test(f)) candidates.push(f);
  if (ctx.userIndex) take(ctx.userIndex, true);
  const tried = new Set();
  for (const f of candidates) {
    const key = path.resolve(f).toLowerCase();
    if (key === self || tried.has(key)) continue;
    tried.add(key);
    if (await matchesClip(f, clip)) return f;
  }
  return null;
}

// ---------- where a half-made proxy is written

function isCloudPath(file, roots) {
  const full = path.resolve(file).toLowerCase();
  for (const r of roots) {
    const root = path.resolve(r).toLowerCase();
    if (full === root || full.startsWith(root + path.sep)) return true;
  }
  return path.dirname(full).split(/[\\/]/).some((seg) => /dropbox|onedrive|google ?drive|googledrive|^my drive$|icloud/.test(seg));
}

function estimatedBytes(clip, settings) {
  const size = targetSize(clip, settings.resolution);
  const q = QUALITY[settings.quality] || QUALITY.balanced;
  const mbps = Math.max(0.8, (q.mbpsAt1080 * size.width * size.height) / (1920 * 1080)) * 1.5 + 0.6;
  return (mbps * 1e6 / 8) * clip.duration;
}

let workCounter = 0;
/**
 * A proxy is written under a scratch name and only moved into place when it is
 * complete. Inside a Dropbox / Google Drive / OneDrive folder the scratch file goes
 * on the local disk instead, so the sync app never sees (or locks) a half-made file.
 */
function workFileFor(out, clip, settings, ctx) {
  const stem = path.basename(out, '.mp4');
  const id = `${process.pid}-${++workCounter}`;
  if (isCloudPath(out, ctx.cloudRoots)) {
    const dir = path.join(workRoot(), 'proxy-work');
    try {
      fs.mkdirSync(dir, { recursive: true });
      const free = freeBytes(dir);
      if (free == null || free > estimatedBytes(clip, settings) * 1.3 + 300e6) return { file: path.join(dir, `${id}-${stem}.mp4`), local: true };
    } catch (_) { /* fall through to writing beside the proxy */ }
  }
  // "~name.tmp" is a pattern sync apps leave alone
  return { file: path.join(path.dirname(out), `~${stem}.${id}.anysync-part.tmp`), local: false };
}

function timecodeArg(clip) {
  if (!clip.timecode || !/^\d+:\d+:\d+[:;]\d+$/.test(clip.timecode)) return [];
  return ['-timecode', clip.timecode];
}

/**
 * Encodes one proxy. onProgress gets { fraction, stage: 'encoding'|'finishing', speed }.
 * Returns { done, cancel }; nothing in here can throw outside the promise.
 */
function encodeOne(clip, out, encoder, settings, ctx, onProgress, withStill = true) {
  const size = targetSize(clip, settings.resolution);
  const work = workFileFor(out, clip, settings, ctx);
  const tmp = work.file;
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
  // No "+faststart": that makes ffmpeg rewrite the whole file once the encode ends, which
  // takes minutes on a long clip. Editors and the app's player do not need it for local files.
  args.push(...timecodeArg(clip), '-map_metadata', '0', '-movflags', '+write_colr', '-f', 'mp4', tmp);
  let still = null;
  if (ctx.stills && withStill) {
    still = `p${++workCounter}`;
    const so = stillOutput(ctx.stills.dir, still);
    args.push('-map', '0:v:0', '-vf', so.filter, ...so.args);
    ctx.stills.add(still, clip.name);
  }
  let proc = null;
  let cancelled = false;
  const done = (async () => {
    try {
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.mkdirSync(path.dirname(tmp), { recursive: true });
      await new Promise((resolve, reject) => {
        proc = spawn(tools().ffmpeg, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
        ctx.gate.track(proc);
        let err = '';
        let buf = '';
        let speed = null;
        proc.stdout.on('data', (d) => {
          buf += d;
          let i;
          while ((i = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, i); buf = buf.slice(i + 1);
            const sp = /^speed=\s*([\d.]+)x/.exec(line);
            if (sp) speed = Number(sp[1]);
            const m = /^out_time_(?:us|ms)=(\d+)/.exec(line);
            if (m && clip.duration > 0) onProgress({ fraction: Math.min(1, Number(m[1]) / 1e6 / clip.duration), stage: 'encoding', speed });
          }
        });
        proc.stderr.on('data', (d) => { err += d; });
        proc.on('error', reject);
        proc.on('close', (code) => {
          if (cancelled) return reject(new Error('cancelled'));
          if (code !== 0) return reject(new Error((err.trim().split('\n').pop() || `ffmpeg exit ${code}`).slice(0, 300)));
          resolve();
        });
      });
      // put the finished file in place: instant on the same disk, a copy across disks
      let moved = 0;
      const total = (() => { try { return fs.statSync(tmp).size; } catch (_) { return 0; } })();
      onProgress({ fraction: 1, stage: 'finishing', finishing: 0 });
      await moveFile(tmp, out, {
        gate: ctx.gate,
        isCancelled: () => cancelled,
        onBytes: (n) => { moved += n; onProgress({ fraction: 1, stage: 'finishing', finishing: total ? moved / total : 0 }); },
      });
      return { size };
    } catch (e) {
      removeQuietly(tmp);
      throw e;
    } finally {
      if (still) ctx.stills.remove(still);
    }
  })();
  return { done, cancel: () => { cancelled = true; try { if (proc) proc.kill('SIGKILL'); } catch (_) { /* already gone */ } } };
}

async function mapLimit(items, limit, fn) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) { const i = next++; await fn(items[i], i); }
  }));
}

/**
 * Makes proxies for every video clip. Jobs run one or two at a time (video
 * encoding already uses every core). Returns { promise, cancel, pause, resume }.
 *
 * Before anything is encoded every clip is checked for a proxy that already
 * exists: one AnySync made earlier ('reused') or one from Premiere, Resolve or the
 * camera ('found'). Only the rest are made, so a run that was stopped or crashed
 * carries on with the clips that are still missing.
 *
 * onEvent receives { type: 'checking'|'start'|'clip'|'progress'|'still'|'paused'|'resumed'|'done', ... }.
 */
function makeProxies(clips, userSettings, onEvent = () => {}, runOptions = {}) {
  const settings = Object.assign({}, DEFAULTS, userSettings);
  const jobs = clips.filter((c) => c.kind === 'video').map((c) => ({ clip: c, out: proxyPathFor(c, settings) }));
  const gate = new Gate();
  let stopped = false;
  const running = new Set();
  const emit = (ev) => { try { onEvent(ev); } catch (_) { /* a listener must never stop the job */ } };
  const promise = (async () => {
    const t0 = Date.now();
    const results = [];
    const ctx = { gate, dirs: new Map(), userIndex: null, cloudRoots: [], stills: null };
    const stillRoot = path.join(workRoot(), 'stills');
    try { ctx.cloudRoots = (runOptions.cloudRoots || findCloudFolders().map((c) => c.path)); } catch (_) { /* none */ }
    // scratch files a crashed run left behind
    cleanLeftovers(path.join(workRoot(), 'proxy-work'));
    cleanLeftovers(stillRoot, null, 6 * 60 * 60 * 1000);
    for (const d of new Set(jobs.map((j) => path.dirname(j.out)))) cleanLeftovers(d, /(\.anysync-part\.tmp|\.part\.mp4)$/i);

    // 1. what is already there?
    if (settings.useExisting && settings.existingFolder) { try { ctx.userIndex = indexFolder(settings.existingFolder); } catch (_) { ctx.userIndex = null; } }
    let checked = 0;
    emit({ type: 'checking', done: 0, total: jobs.length });
    await mapLimit(jobs, 4, async (job) => {
      if (stopped) return;
      if (await ownProxy(job.clip, job.out)) job.have = { status: 'reused', proxy: job.out };
      else if (settings.useExisting) {
        const found = await findExistingProxy(job.clip, settings, ctx);
        if (found) job.have = { status: 'found', proxy: found };
      }
      checked++;
      emit({ type: 'checking', done: checked, total: jobs.length });
    });
    const todo = jobs.filter((j) => !j.have);
    const encoder = todo.length ? await pickEncoder(settings.codec, settings.hardware) : null;
    const totalSec = todo.reduce((s, j) => s + j.clip.duration, 0);
    const reused = jobs.filter((j) => j.have && j.have.status === 'reused').length;
    const found = jobs.filter((j) => j.have && j.have.status === 'found').length;
    emit({ type: 'start', encoder, hardware: !!encoder && !/^lib/.test(encoder), total: jobs.length, toMake: todo.length, reused, found, totalSeconds: totalSec });
    for (const j of jobs) {
      if (!j.have) continue;
      const r = { path: j.clip.path, name: j.clip.name, proxy: j.have.proxy, status: j.have.status, error: null, ms: 0, seconds: j.clip.duration };
      results.push(r);
      emit({ type: 'clip', result: r });
    }

    // 2. make the rest
    let doneSec = 0;
    let made = 0;
    const live = new Map();   // job -> { fraction, stage, speed, finishing }
    const meter = new Meter(totalSec);
    const tWork = Date.now();
    let lastReport = 0;
    const report = (force) => {
      const now = Date.now();
      if (!force && now - lastReport < 250) return;
      lastReport = now;
      let partial = 0;
      const current = [];
      for (const [job, v] of live) {
        partial += v.fraction * job.clip.duration;
        current.push({ name: job.clip.name, fraction: v.stage === 'finishing' ? v.finishing || 0 : v.fraction, stage: v.stage, seconds: job.clip.duration });
      }
      const doneNow = doneSec + partial;
      const m = meter.update(doneNow, gate.activeMs(tWork));
      emit({ type: 'progress', fraction: totalSec ? Math.min(1, doneNow / totalSec) : 1, done: results.length, total: jobs.length, made, toMake: todo.length,
        current, speed: m.rate, etaSeconds: current.every((c) => c.stage === 'finishing') && current.length ? null : m.etaSeconds, paused: gate.paused });
    };
    if (todo.length) {
      // the still preview is a nicety: without a scratch folder for it the job simply runs without one
      try {
        fs.mkdirSync(stillRoot, { recursive: true });
        ctx.stills = stillWatcher(fs.mkdtempSync(path.join(stillRoot, 'p-')), (s) => emit({ type: 'still', data: s.data, name: s.label }));
      } catch (_) { ctx.stills = null; }
    }
    const parallel = encoder && /^lib/.test(encoder) ? 1 : 2;
    let next = 0;
    async function worker() {
      while (!stopped && next < todo.length) {
        await gate.wait();
        if (stopped || next >= todo.length) break;      // another worker may have taken the last clip during a pause
        const job = todo[next++];
        const c = job.clip;
        const began = Date.now();
        let status = 'made';
        let error = null;
        live.set(job, { fraction: 0, stage: 'encoding' });
        report(true);
        const onClip = (p) => {
          const stageChanged = live.get(job) && live.get(job).stage !== p.stage;
          live.set(job, p);
          report(stageChanged);
        };
        // if an encode fails with the still preview attached, it gets one more go without it
        for (const withStill of [true, false]) {
          const task = encodeOne(c, job.out, encoder, settings, ctx, onClip, withStill);
          running.add(task);
          try { await task.done; status = 'made'; error = null; } catch (e) { status = stopped ? 'cancelled' : 'failed'; error = e.message; }
          running.delete(task);
          if (status !== 'failed' || !ctx.stills) break;
        }
        live.delete(job);
        if (status === 'cancelled') break;
        doneSec += c.duration;
        if (status === 'made') made++;
        const r = { path: c.path, name: c.name, proxy: status === 'made' ? job.out : null, status, error, ms: Date.now() - began, seconds: c.duration };
        results.push(r);
        emit({ type: 'clip', result: r });
        report(true);
      }
    }
    try {
      await Promise.all(Array.from({ length: Math.min(parallel, Math.max(1, todo.length)) }, worker));
    } finally {
      if (ctx.stills) ctx.stills.stop();
    }
    const summary = {
      encoder, settings, results, ms: Date.now() - t0, cancelled: stopped,
      made: results.filter((r) => r.status === 'made').length,
      reused: results.filter((r) => r.status === 'reused').length,
      found: results.filter((r) => r.status === 'found').length,
      failed: results.filter((r) => r.status === 'failed').length,
      remaining: jobs.length - results.length,
    };
    emit({ type: 'done', summary });
    return summary;
  })();
  return {
    promise,
    cancel: () => { stopped = true; gate.release(); for (const t of running) t.cancel(); },
    pause: async () => { const ok = await gate.pause(); if (ok) emit({ type: 'paused' }); return ok; },
    resume: async () => { const ok = await gate.resume(); if (ok) emit({ type: 'resumed' }); return ok; },
  };
}

// ---------- managing proxies that already exist (Proxies window)

/** Size and presence of each proxy: [{ path, proxy, status }] -> same with bytes and exists. */
function proxyInfo(entries) {
  return entries.map((e) => {
    let bytes = 0, exists = false;
    try { const st = fs.statSync(e.proxy); exists = st.isFile(); bytes = st.size; } catch (_) { /* gone */ }
    return { ...e, bytes, exists };
  });
}

/** True when AnySync made this proxy, so deleting it from disk is safe. */
function madeByAnySync(entry) {
  return entry.status === 'made' || entry.status === 'reused';
}

/**
 * Deletes AnySync's own proxy files. Proxies made by an editor or a camera, or
 * linked by hand, are only forgotten, never deleted. Returns { deleted, unlinked, failed, bytes }.
 */
async function deleteProxies(entries) {
  const out = { deleted: [], unlinked: [], failed: [], bytes: 0 };
  for (const e of entries) {
    if (!madeByAnySync(e)) { out.unlinked.push(e.path); continue; }
    let size = 0;
    try { size = fs.statSync(e.proxy).size; } catch (_) { /* already gone */ }
    // a file in use (say, by another app) is retried in the background for a while
    if (removeQuietly(e.proxy)) { out.deleted.push(e.path); out.bytes += size; } else out.failed.push({ path: e.path, error: 'in use by another program' });
  }
  return out;
}

/** Links one file by hand as a clip's proxy, if it really is one. */
async function linkProxy(clip, file) {
  if (!(await matchesClip(file, clip))) {
    throw new Error(`${path.basename(file)} is not a proxy of ${clip.name}: its length or frame rate is different.`);
  }
  return { path: clip.path, name: clip.name, proxy: file, status: 'linked', error: null };
}

/** Looks through a folder for proxies of these clips. Returns the ones it found. */
async function relinkFromFolder(clips, folder) {
  const ctx = { dirs: new Map(), userIndex: indexFolder(folder) };
  const found = [];
  await mapLimit(clips.filter((c) => c.kind === 'video'), 4, async (clip) => {
    const f = await findExistingProxy(clip, {}, ctx);
    if (f) found.push({ path: clip.path, name: clip.name, proxy: f, status: 'linked', error: null });
  });
  return found;
}

module.exports = { proxyInfo, madeByAnySync, deleteProxies, linkProxy, relinkFromFolder, makeProxies, proxyPathFor, pickEncoder, targetSize, findExistingProxy, proxyStems, isCloudPath, RESOLUTIONS, CODECS, QUALITY, DEFAULTS };
