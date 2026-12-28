'use strict';
// A whole project of GORILLAGEAR Studio's as one timeline for an editor: every part in order,
// just as the Timeline tab shows it. Studio works out what plays when (its internal/timeline/flat.go);
// this reads the files themselves and hands them to the same writers a shoot goes through.
// A camera that isn't live, and a version of the sound that isn't used, come along switched off.
const fs = require('fs');
const path = require('path');
const { probePaths } = require('./scan');
const { rateInfo } = require('./timeline');
const { exportXmeml } = require('./export-xmeml');
const { exportFcpxml } = require('./export-fcpxml');
const { finalCutTakes } = require('./fcpx-proxy');
const { writeWhole } = require('./jobs');
const { safeName, commonFolder } = require('./index');

/** Where it is saved: the Edit folder of the project's own folder, or else a folder beside its recordings. */
function editFolder(dirs) {
  for (let at = path.dirname(dirs[0]); ; at = path.dirname(at)) {
    if (fs.existsSync(path.join(at, 'project.json')) && dirs.every((d) => d.startsWith(at + path.sep))) return path.join(at, 'Edit');
    if (at === path.dirname(at)) break;
  }
  return path.join(dirs.length > 1 ? commonFolder(dirs.map((d) => path.join(d, 'x'))) : path.dirname(dirs[0]), 'Whole project');
}

/**
 * Studio's layout as the timeline writers take one. files: { [path]: the clip as probePaths found it }.
 * Returns { tl, result, missing: [paths of clips that aren't there to read] }.
 */
function layOut(flat, files) {
  const rate = rateInfo(flat.fps || 25), F = (sec) => Math.round(sec * rate.fps);
  const tracks = [], items = [], clips = new Map(), missing = new Set(), pictures = new Map();
  flat.tracks.forEach((t, i) => {
    const track = { deviceId: `t${i}`, name: t.name, kind: t.kind === 'video' ? 'camera' : 'audio', hasVideo: t.kind === 'video', channels: 0 };
    tracks.push(track);
    for (const c of t.clips) {
      const file = files[c.path];
      if (!file) { missing.add(c.path); continue; }
      if (!clips.has(c.path)) clips.set(c.path, { ...file, deviceId: track.deviceId, status: 'confirmed' });
      const clip = clips.get(c.path), off = !c.on;
      const startF = F(c.start), key = `${c.path}|${startF}|${F(c.in)}`;
      const room = F(clip.duration) - F(c.in);   // a file can end a frame before its timeline says
      const durF = Math.min(F(c.start + c.length) - startF, room);
      if (durF < 1) continue;
      if (track.hasVideo) {
        const it = { clip, deviceId: track.deviceId, startF, durF, inSec: c.in, only: 'video', videoOff: off };
        items.push(it);
        pictures.set(key, it);
        continue;
      }
      track.channels = Math.max(track.channels, Math.min(clip.audioChannels || 1, 8));
      // a camera's own sound stays joined to its picture
      const picture = pictures.get(key);
      if (picture && picture.only && picture.durF === durF) Object.assign(picture, { only: null, soundId: track.deviceId, audioOff: off });
      else items.push({ clip, deviceId: track.deviceId, startF, durF, inSec: c.in, only: 'audio', audioOff: off });
    }
  });
  const biggest = [...clips.values()].filter((c) => c.kind === 'video').reduce((a, c) => (!a || c.width * c.height > a.width * a.height ? c : a), null) || { width: 1920, height: 1080 };
  const marks = (flat.parts || []).map((p) => ({ startF: F(p.start), name: `${p.number}. ${p.name}${p.gap ? ` (${p.gap.toLowerCase()})` : ''}` }));
  const tl = { projectName: flat.name, rate, width: flat.width || biggest.width, height: flat.height || biggest.height, tracks,
    sequences: [{ key: 'joined', name: flat.name, startTod: 0, items, marks }] };
  return { tl, result: { clips: [...clips.values()], devices: tracks }, missing: [...missing] };
}

/** name.xml, or "name 2.xml" and so on: what is there may be in use in an editor. */
function free(dir, name, ending) {
  for (let n = 1; ; n++) {
    const file = path.join(dir, `${name}${n > 1 ? ` ${n}` : ''}${ending}`);
    if (!fs.existsSync(file)) return file;
  }
}

/**
 * Writes the timeline into dir: an .xml for Premiere Pro and DaVinci Resolve, an .fcpxml for Final Cut Pro.
 *   editors      { premiere, resolve, finalcut }
 *   proxies      { [original path]: proxy path }, for Final Cut
 *   onProgress   gets (files read, all of them)
 * Returns { dir, files: [{ file, editors: [names] }], missing }.
 */
async function exportJoined(flat, dir, { editors, proxies = {}, onProgress } = {}) {
  const paths = [...new Set(flat.tracks.flatMap((t) => t.clips.map((c) => c.path)))];
  const { clips } = await probePaths(paths, onProgress);
  const files = {};
  // as Studio names them: on Windows the same file can be written in two ways
  const same = new Map(clips.map((c) => [path.resolve(c.path), c]));
  for (const p of paths) {
    const c = same.get(path.resolve(p));
    if (c) files[p] = { ...c, path: p, proxyPath: proxies[p] && finalCutTakes(proxies[p]) ? proxies[p] : null };
  }
  const { tl, result, missing } = layOut(flat, files);
  if (!tl.sequences[0].items.length) throw new Error('None of this project\'s footage could be read, so nothing was made. Is its drive plugged in?');
  const plan = [
    [['premiere', 'resolve'], '.xml', () => exportXmeml(tl, result)],
    [['finalcut'], '.fcpxml', () => exportFcpxml(tl, result)],
  ].map(([wanted, ending, make]) => ({ editors: wanted.filter((e) => editors[e]), ending, make })).filter((p) => p.editors.length);
  if (!plan.length) throw new Error('Pick at least one editor to export for.');
  fs.mkdirSync(dir, { recursive: true });
  const made = plan.map((p) => ({ file: free(dir, `${safeName(flat.name)} - whole project`, p.ending), editors: p.editors, text: p.make() }));
  for (const m of made) writeWhole(m.file, m.text);
  return { dir, files: made.map(({ file, editors: e }) => ({ file, editors: e })), missing };
}

module.exports = { exportJoined, layOut, editFolder };
