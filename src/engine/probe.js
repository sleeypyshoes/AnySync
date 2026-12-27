'use strict';
// Reads what each file says about itself: length, clock time, timecode, camera model.
const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const { tools } = require('./tools');
const { nameTime } = require('./wholeclip');

const VIDEO_EXT = new Set(['.mp4', '.mov', '.mxf', '.mts', '.m2ts', '.avi', '.braw', '.m4v', '.mkv', '.r3d', '.crm', '.insv', '.lrv']);
const AUDIO_EXT = new Set(['.wav', '.bwf', '.mp3', '.m4a', '.aac', '.aif', '.aiff', '.flac', '.ogg', '.wma']);

function kindOf(file) {
  const ext = path.extname(file).toLowerCase();
  if (VIDEO_EXT.has(ext)) return 'video';
  if (AUDIO_EXT.has(ext)) return 'audio';
  return null;
}

function ffprobe(file) {
  return new Promise((resolve, reject) => {
    execFile(tools().ffprobe, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file],
      { maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (err, stdout) => {
        if (err) return reject(new Error(`Could not read ${path.basename(file)}`));
        try { resolve(JSON.parse(stdout)); } catch (e) { reject(e); }
      });
  });
}

function parseRate(r) {
  if (!r) return 0;
  const [a, b] = String(r).split('/').map(Number);
  return b ? a / b : a || 0;
}

/** "HH:MM:SS:FF" or "HH:MM:SS;FF" -> seconds, given the frame rate. */
function timecodeToSeconds(tc, fps) {
  const m = /^(\d+):(\d+):(\d+)[:;.](\d+)$/.exec(String(tc).trim());
  if (!m) return null;
  const base = Math.round(fps) || 25;
  const [h, mi, s, f] = m.slice(1).map(Number);
  const drop = /;/.test(tc) && (base === 30 || base === 60);
  let frames = (h * 3600 + mi * 60 + s) * base + f;
  if (drop) {
    const d = base === 30 ? 2 : 4;
    const totalMin = h * 60 + mi;
    frames -= d * (totalMin - Math.floor(totalMin / 10));
  }
  return frames / (fps || base);
}

/** The picture's size as it is shown. A phone or tablet held upright saves it on its side, with a note to turn it. */
function shownSize(v) {
  if (!v) return { width: 0, height: 0 };
  const turned = (v.side_data_list || []).map((d) => Number(d.rotation)).find(Number.isFinite) || Number(tag(v, 'rotate')) || 0;
  return Math.abs(turned) % 180 === 90 ? { width: v.height, height: v.width } : { width: v.width, height: v.height };
}

function tag(obj, ...names) {
  const tags = (obj && obj.tags) || {};
  const lower = {};
  for (const k of Object.keys(tags)) lower[k.toLowerCase()] = tags[k];
  for (const n of names) if (lower[n] != null && lower[n] !== '') return lower[n];
  return null;
}

/** Sony cameras write a C0001M01.XML next to C0001.MP4 with the reliable details. */
function readSonySidecar(file) {
  const dir = path.dirname(file);
  const stem = path.basename(file, path.extname(file)).replace(/S03$/i, '');   // a preview copy goes by its clip's
  for (const cand of [stem + 'M01.XML', stem + 'M01.xml', stem + '.XML', stem + '.xml']) {
    const p = path.join(dir, cand);
    if (!fs.existsSync(p)) continue;
    let x;
    try { x = fs.readFileSync(p, 'utf8'); } catch (_) { continue; }
    if (!/NonRealTimeMeta/.test(x)) continue;
    const out = { sidecar: p };
    const cd = /CreationDate value="([^"]+)"/.exec(x);
    if (cd && !Number.isNaN(Date.parse(cd[1]))) out.clockStart = Date.parse(cd[1]) / 1000;
    const tcFps = /tcFps="(\d+)"/.exec(x);
    const ltc = /LtcChange frameCount="0" value="(\w{8})"/.exec(x);
    if (tcFps && ltc) {
      const v = ltc[1];
      const ff = parseInt((parseInt(v.slice(0, 2), 16) & 0x3f).toString(16), 10);
      const ss = parseInt(v.slice(2, 4), 10), mm = parseInt(v.slice(4, 6), 10), hh = parseInt(v.slice(6, 8), 10);
      if ([ff, ss, mm, hh].every(Number.isFinite)) {
        out.tcFps = Number(tcFps[1]);
        out.timecode = `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}:${String(ff).padStart(2, '0')}`;
        out.tcSeconds = hh * 3600 + mm * 60 + ss + ff / out.tcFps;
      }
    }
    const cap = /captureFps="([\d.]+)[pi]?"/.exec(x);
    const fmt = /formatFps="([\d.]+)[pi]?"/.exec(x);
    if (/slowAndQuickMotion/i.test(x) || (cap && fmt && Math.abs(Number(cap[1]) - Number(fmt[1])) > 0.5)) out.slowMotion = true;
    const model = /<Device[^>]*modelName="([^"]+)"/.exec(x);
    const serial = /<Device[^>]*serialNo="([^"]+)"/.exec(x);
    if (model) out.model = model[1];
    if (serial) out.serial = serial[1];
    return out;
  }
  return null;
}

/** Returns one clip record, or null when the file is not usable media. */
async function probeFile(file) {
  const kind = kindOf(file);
  if (!kind) return null;
  let stat;
  try { stat = fs.statSync(file); } catch (_) { return null; }
  if (!stat.isFile() || stat.size < 1024) return null;
  let info;
  try { info = await ffprobe(file); } catch (_) { return null; }
  const streams = info.streams || [];
  const v = streams.find((s) => s.codec_type === 'video' && !(s.disposition && s.disposition.attached_pic));
  const audioStreams = streams.filter((s) => s.codec_type === 'audio');
  const a = audioStreams[0];
  if (!v && !a) return null;
  const duration = Number(info.format && info.format.duration) || Number((v || a).duration) || 0;
  if (!(duration > 0)) return null;

  const fps = v ? parseRate(v.avg_frame_rate) || parseRate(v.r_frame_rate) : 0;
  const clip = {
    path: file,
    name: path.basename(file),
    kind: v ? 'video' : 'audio',
    size: stat.size,
    duration,
    fps,
    ...shownSize(v),
    frames: v ? Number(v.nb_frames) || Math.round(duration * fps) : 0,
    hasAudio: !!a,
    audioChannels: audioStreams.reduce((n, s) => n + (s.channels || 0), 0),
    audioStreams: audioStreams.length,
    sampleRate: a ? Number(a.sample_rate) || 48000 : 0,
    bitDepth: a ? Number(a.bits_per_raw_sample) || Number(a.bits_per_sample) || 24 : 0,
    slowMotion: false,
    model: tag(info.format, 'com.apple.quicktime.model', 'model', 'product_name', 'originator', 'encoded_by') || null,
    serial: tag(info.format, 'product_uid', 'com.apple.proapps.serialno') || null,
    clockSource: null,
    clockStart: null,
    timecode: null,
    tcSeconds: null,
  };

  // Timecode: stream tags, format tags, a tmcd data stream, or the WAV bext time reference.
  const tcTag = tag(v, 'timecode') || tag(info.format, 'timecode') ||
    streams.map((s) => tag(s, 'timecode')).find(Boolean);
  if (tcTag) {
    const secs = timecodeToSeconds(tcTag, fps || 25);
    if (secs != null) { clip.timecode = tcTag; clip.tcSeconds = secs; }
  }
  const timeRef = tag(info.format, 'time_reference');
  if (clip.tcSeconds == null && timeRef && clip.sampleRate && Number(timeRef) > 0) {
    clip.tcSeconds = Number(timeRef) / clip.sampleRate;
    clip.timecode = secondsToClock(clip.tcSeconds, 3);
  }

  // Clock time of the first frame, as seconds since 1970.
  const od = tag(info.format, 'origination_date');
  const ot = tag(info.format, 'origination_time');
  const created = tag(info.format, 'creation_time', 'com.apple.quicktime.creationdate') || tag(v, 'creation_time') || tag(a, 'creation_time');
  if (od && ot && !Number.isNaN(Date.parse(`${od.replace(/[:/]/g, '-')}T${ot.replace(/[-.]/g, ':')}`))) {
    clip.clockStart = Date.parse(`${od.replace(/[:/]/g, '-')}T${ot.replace(/[-.]/g, ':')}`) / 1000;
    clip.clockSource = 'recorder clock';
  } else if (created && !Number.isNaN(Date.parse(created))) {
    clip.clockStart = Date.parse(created) / 1000;
    clip.clockSource = 'file creation time';
  } else {
    // Recorders stamp the file when they stop, so the start is that minus the length.
    clip.clockStart = stat.mtimeMs / 1000 - duration;
    clip.clockSource = 'file modified time';
    // Copying a file can change that. A time in its name that is well away from it is the better guess.
    const named = nameTime(clip.name);
    if (named != null && Math.abs(named - clip.clockStart) > duration + 600) { clip.clockStart = named; clip.clockSource = 'time in the file name'; }
  }

  if (v) {
    const side = readSonySidecar(file);
    if (side) {
      if (side.clockStart != null) { clip.clockStart = side.clockStart; clip.clockSource = 'camera clock'; }
      if (side.tcSeconds != null) { clip.timecode = side.timecode; clip.tcSeconds = side.tcSeconds; }
      if (side.slowMotion) clip.slowMotion = true;
      if (side.model) clip.model = side.model;
      if (side.serial) clip.serial = side.serial;
    }
  }
  return clip;
}

function secondsToClock(sec, decimals = 2) {
  const neg = sec < 0;
  sec = Math.abs(sec);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec - h * 3600 - m * 60;
  const width = decimals ? decimals + 3 : 2;
  return `${neg ? '-' : ''}${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${s.toFixed(decimals).padStart(width, '0')}`;
}

module.exports = { probeFile, kindOf, timecodeToSeconds, secondsToClock, VIDEO_EXT, AUDIO_EXT };
