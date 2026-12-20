'use strict';
// Review video: a low-res render of a synced timeline for producers and directors.
//
// Every camera is shown at once in a grid. Each picture carries its clip's name
// and that clip's own timecode (counting from 00:00:00:00 at the start of the
// clip), and a running timecode for the whole video sits at the top, also starting
// at 00:00:00:00. Sound comes from the recorders (lavs), or the first camera when
// no recorder was running.
//
// The timeline is cut into stretches where the same clips are playing, each stretch
// is rendered on its own (using proxies when they exist), and the stretches are
// joined without re-encoding the picture.
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { tools } = require('./tools');

const SIZES = { '720': [1280, 720], '540': [960, 540], '1080': [1920, 1080] };

function fontPath() {
  const p = path.join(__dirname, '..', 'assets', 'fonts', 'JetBrainsMono-Bold.ttf');
  return p.replace('app.asar', 'app.asar.unpacked');
}

/** Escapes a path or value for use inside an ffmpeg filter graph. */
function filterPath(p) {
  return String(p).replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'");
}

function tcString(frames, fps) {
  const base = Math.round(fps);
  const p = (n) => String(n).padStart(2, '0');
  const s = Math.floor(frames / base);
  return `${p(Math.floor(s / 3600))}:${p(Math.floor(s / 60) % 60)}:${p(s % 60)}:${p(frames % base)}`;
}

function grid(n) {
  if (n <= 1) return [1, 1];
  if (n === 2) return [2, 1];
  if (n <= 4) return [2, 2];
  if (n <= 6) return [3, 2];
  if (n <= 9) return [3, 3];
  return [4, Math.ceil(n / 4)];
}

const even = (x) => Math.max(2, 2 * Math.floor(x / 2));

/** Splits a sequence into stretches where the same clips are playing. */
function stretches(seq) {
  const cuts = new Set([0]);
  let end = 0;
  for (const it of seq.items) {
    cuts.add(it.startF); cuts.add(it.startF + it.durF);
    end = Math.max(end, it.startF + it.durF);
  }
  const points = [...cuts].filter((x) => x <= end).sort((a, b) => a - b);
  const out = [];
  for (let i = 0; i + 1 < points.length; i++) {
    const a = points[i], b = points[i + 1];
    if (b <= a) continue;
    const active = seq.items.filter((it) => it.startF < b && it.startF + it.durF > a);
    out.push({ startF: a, durF: b - a, active });
  }
  // join neighbours with the same clips (they only differ by a cut on a track we do not show)
  const merged = [];
  for (const s of out) {
    const prev = merged[merged.length - 1];
    const key = (x) => x.active.map((it) => `${it.deviceId}|${it.clip.path}|${it.startF}`).sort().join(',');
    if (prev && prev.startF + prev.durF === s.startF && key(prev) === key(s)) prev.durF += s.durF;
    else merged.push(s);
  }
  return merged;
}

function run(args, onTime, isCancelled) {
  return new Promise((resolve, reject) => {
    const proc = spawn(tools().ffmpeg, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let err = '';
    let buf = '';
    const timer = setInterval(() => { if (isCancelled()) proc.kill(); }, 200);
    proc.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        const m = /^out_time_(?:us|ms)=(\d+)/.exec(line);
        if (m && onTime) onTime(Number(m[1]) / 1e6);
      }
    });
    proc.stderr.on('data', (d) => { err += d; });
    proc.on('error', (e) => { clearInterval(timer); reject(e); });
    proc.on('close', (code) => {
      clearInterval(timer);
      if (isCancelled()) return reject(new Error('cancelled'));
      if (code !== 0) return reject(new Error((err.trim().split('\n').pop() || `ffmpeg exit ${code}`).slice(0, 400)));
      resolve();
    });
  });
}

/**
 * Renders one sequence of the timelines to an .mp4.
 * options: { sequence: 'tight'|'full', size: '720'|'540'|'1080', proxies: {orig: proxy}, out }
 * Returns { promise, cancel }.
 */
function renderReview(timelines, options, onEvent = () => {}) {
  let cancelled = false;
  const promise = (async () => {
    const t0 = Date.now();
    const seq = timelines.sequences.find((s) => s.key === (options.sequence || 'tight')) || timelines.sequences[0];
    if (!seq || !seq.items.length) throw new Error('There is nothing in that timeline to render.');
    const fps = timelines.rate.fps;
    const fpsExpr = timelines.rate.ntsc ? `${timelines.rate.timebase * 1000}/1001` : String(timelines.rate.timebase);
    const [W, H] = SIZES[options.size] || SIZES['720'];
    const cams = timelines.tracks.filter((t) => t.hasVideo);
    const recorderIds = new Set(timelines.tracks.filter((t) => !t.hasVideo).map((t) => t.deviceId));
    const [cols, rows] = grid(cams.length);
    const TOP = Math.round(H * 0.075);          // banner for the running timecode
    const tw = even(W / cols);
    const th = even(Math.min((H - TOP) / rows, (tw * 9) / 16));
    const gridH = th * rows;
    const y0 = TOP + Math.floor((H - TOP - gridH) / 2);
    const fsName = Math.max(12, Math.round(th * 0.06));
    const fsTc = Math.max(14, Math.round(th * 0.075));
    const fsMain = Math.max(18, Math.round(TOP * 0.62));
    const src = (clip) => (options.proxies && options.proxies[clip.path] && fs.existsSync(options.proxies[clip.path]) ? options.proxies[clip.path] : clip.path);

    // Text is drawn with an ASS subtitle file per stretch (libass is in every ffmpeg build
    // AnySync ships; drawtext is not). Timecodes change every frame, so each frame gets
    // its own line.
    const cs = (sec) => { const c = Math.floor(sec * 100 + 1e-6); const h = Math.floor(c / 360000); const m = Math.floor(c / 6000) % 60; const s2 = Math.floor(c / 100) % 60; return `${h}:${String(m).padStart(2, '0')}:${String(s2).padStart(2, '0')}.${String(c % 100).padStart(2, '0')}`; };
    const assEsc = (t) => String(t).replace(/\\/g, '\\\\').replace(/[{}]/g, '').replace(/\n/g, ' ');
    function overlayAss(p, labels, positions) {
      const L = ['[Script Info]', 'ScriptType: v4.00+', `PlayResX: ${W}`, `PlayResY: ${H}`, 'WrapStyle: 2', 'ScaledBorderAndShadow: yes', '',
        '[V4+ Styles]',
        'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
        `Style: Name,JetBrains Mono,${fsName},&H00FFFFFF,&H00FFFFFF,&H99000000,&H99000000,-1,0,0,0,100,100,0,0,3,3,0,7,0,0,0,1`,
        `Style: Idle,JetBrains Mono,${fsName},&H00ADA19A,&H00ADA19A,&H00000000,&H00000000,-1,0,0,0,100,100,0,0,1,0,0,5,0,0,0,1`,
        `Style: ClipTC,JetBrains Mono,${fsTc},&H008ECF3E,&H008ECF3E,&H99000000,&H99000000,-1,0,0,0,100,100,0,0,3,3,0,1,0,0,0,1`,
        `Style: MainTC,JetBrains Mono,${fsMain},&H00FFFFFF,&H00FFFFFF,&H00000000,&H00000000,-1,0,0,0,100,100,0,0,1,0,0,8,0,0,0,1`,
        '', '[Events]', 'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text'];
      const endAll = cs(p.durF / fps + 1);
      for (const lb of labels) {
        const [x, y] = positions[lb.ci].split('_').map(Number);
        if (lb.idle) { L.push(`Dialogue: 0,0:00:00.00,${endAll},Idle,,0,0,0,,{\\pos(${x + tw / 2},${y + th / 2})}${assEsc(lb.name)}`); continue; }
        L.push(`Dialogue: 0,0:00:00.00,${endAll},Name,,0,0,0,,{\\pos(${x + 8},${y + th - fsTc - fsName - 22})}${assEsc(lb.name)}`);
      }
      for (let f = 0; f < p.durF; f++) {
        const a = cs(f / fps), b = cs((f + 1) / fps);
        L.push(`Dialogue: 0,${a},${b},MainTC,,0,0,0,,{\\pos(${W / 2},${Math.round((TOP - fsMain) / 2)})}${tcString(p.startF + f, fps)}`);
        for (const lb of labels) {
          if (lb.idle) continue;
          const [x, y] = positions[lb.ci].split('_').map(Number);
          L.push(`Dialogue: 0,${a},${b},ClipTC,,0,0,0,,{\\pos(${x + 8},${y + th - 8})}${tcString(lb.clipStartF + f, fps)}`);
        }
      }
      return L.join('\n') + '\n';
    }

    const parts = stretches(seq);
    const totalF = parts.reduce((s, p) => s + p.durF, 0);
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'anysync-review-'));
    onEvent({ type: 'start', stretches: parts.length, seconds: totalF / fps, sequence: seq.name });
    let doneF = 0;
    const live = new Map();
    const report = () => {
      let partial = 0;
      for (const v of live.values()) partial += v;
      onEvent({ type: 'progress', fraction: Math.min(1, (doneF + partial) / totalF) });
    };

    async function renderPart(p, idx) {
      const out = path.join(work, `part${String(idx).padStart(5, '0')}.mkv`);
      const dur = p.durF / fps;
      const args = ['-v', 'error', '-nostdin', '-y', '-progress', 'pipe:1', '-nostats'];
      const filters = [];
      let input = 0;
      const tiles = [];
      const labels = [];
      cams.forEach((cam, ci) => {
        const it = p.active.find((x) => x.deviceId === cam.deviceId && x.clip.kind === 'video');
        const label = `t${ci}`;
        if (it) {
          const offF = p.startF - it.startF;                 // frames into the timeline item
          const inSec = it.inSec + offF / fps;               // seconds into the source clip
          args.push('-ss', inSec.toFixed(4), '-t', (dur + 0.5).toFixed(4), '-i', src(it.clip));
          labels.push({ ci, name: `${cam.name}  ${it.clip.name}`, clipStartF: Math.round(inSec * fps) });
          filters.push(`[${input}:v]fps=${fpsExpr},scale=${tw}:${th}:force_original_aspect_ratio=decrease,pad=${tw}:${th}:(ow-iw)/2:(oh-ih)/2:color=0x101114,setsar=1,trim=end_frame=${p.durF},setpts=PTS-STARTPTS[${label}]`);
          input++;
        } else {
          labels.push({ ci, name: `${cam.name}  (not recording)`, idle: true });
          filters.push(`color=c=0x101114:s=${tw}x${th}:r=${fpsExpr}:d=${(dur + 0.5).toFixed(4)},trim=end_frame=${p.durF}[${label}]`);
        }
        tiles.push(label);
      });
      // grid, on a canvas with a banner for the running timecode
      const positions = tiles.map((_, i) => `${(i % cols) * tw + Math.floor((W - cols * tw) / 2)}_${y0 + Math.floor(i / cols) * th}`);
      filters.push(`color=c=black:s=${W}x${H}:r=${fpsExpr}:d=${(dur + 0.5).toFixed(4)},trim=end_frame=${p.durF}[bg]`);
      let chain = '[bg]';
      tiles.forEach((t, i) => {
        const [x, y] = positions[i].split('_');
        const outL = i === tiles.length - 1 ? 'grid' : `g${i}`;
        filters.push(`${chain}[${t}]overlay=${x}:${y}:eof_action=pass[${outL}]`);
        chain = `[${outL}]`;
      });
      const assFile = path.join(work, `t${idx}.ass`);
      fs.writeFileSync(assFile, overlayAss(p, labels, positions));
      filters.push(`[grid]ass=filename='${filterPath(assFile)}':fontsdir='${filterPath(path.dirname(fontPath()))}',format=yuv420p[v]`);

      // sound: every recorder playing here, else the first camera with sound
      let sounds = p.active.filter((it) => recorderIds.has(it.deviceId) && it.clip.hasAudio);
      if (!sounds.length) {
        const cam = cams.map((c) => p.active.find((x) => x.deviceId === c.deviceId && x.clip.hasAudio)).find(Boolean);
        if (cam) sounds = [cam];
      }
      const aLabels = [];
      for (const it of sounds) {
        const inSec = it.inSec + (p.startF - it.startF) / fps;
        args.push('-ss', inSec.toFixed(4), '-t', (dur + 0.5).toFixed(4), '-i', src(it.clip));
        filters.push(`[${input}:a]aresample=48000,aformat=channel_layouts=stereo,asetpts=PTS-STARTPTS[a${aLabels.length}]`);
        aLabels.push(`[a${aLabels.length}]`);
        input++;
      }
      const samples = Math.round((p.durF / fps) * 48000);
      if (aLabels.length) filters.push(`${aLabels.join('')}amix=inputs=${aLabels.length}:normalize=0:duration=longest,apad,atrim=end_sample=${samples}[aout]`);
      else filters.push(`anullsrc=r=48000:cl=stereo,atrim=end_sample=${samples}[aout]`);

      args.push('-filter_complex', filters.join(';'), '-map', '[v]', '-map', '[aout]',
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '27', '-g', String(Math.round(fps) * 2), '-frames:v', String(p.durF),
        '-c:a', 'pcm_s16le', '-ar', '48000', out);
      live.set(idx, 0);
      await run(args, (t) => { live.set(idx, Math.min(p.durF, t * fps)); report(); }, () => cancelled);
      live.delete(idx);
      doneF += p.durF;
      report();
      return out;
    }

    const outputs = new Array(parts.length);
    let next = 0;
    const workers = Math.max(1, Math.min(3, os.cpus().length - 1));
    await Promise.all(Array.from({ length: Math.min(workers, parts.length) }, async () => {
      while (!cancelled && next < parts.length) {
        const i = next++;
        outputs[i] = await renderPart(parts[i], i);
      }
    }));
    if (cancelled) throw new Error('cancelled');

    onEvent({ type: 'progress', fraction: 1, joining: true });
    const list = path.join(work, 'list.txt');
    fs.writeFileSync(list, outputs.map((o) => `file '${o.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`).join('\n'));
    fs.mkdirSync(path.dirname(options.out), { recursive: true });
    await run(['-v', 'error', '-nostdin', '-y', '-f', 'concat', '-safe', '0', '-i', list, '-c:v', 'copy', '-c:a', 'aac', '-b:a', '160k',
      '-metadata', `title=${seq.name}`, '-movflags', '+faststart', options.out], null, () => cancelled);
    fs.rmSync(work, { recursive: true, force: true });
    const summary = { out: options.out, sequence: seq.name, seconds: totalF / fps, stretches: parts.length, ms: Date.now() - t0, size: `${W}x${H}` };
    onEvent({ type: 'done', summary });
    return summary;
  })();
  promise.catch(() => {});
  return { promise, cancel: () => { cancelled = true; } };
}

module.exports = { renderReview, stretches, SIZES };
