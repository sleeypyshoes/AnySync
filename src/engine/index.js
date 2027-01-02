'use strict';
// Public face of the engine. The app's main process and the tests both use this.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { scanFolder, probePaths, groupIntoDevices, newDevice } = require('./scan');
const { runSync } = require('./sync');
const { readAnchors } = require('./anchors');
const { buildTimelines } = require('./timeline');
const { exportXmeml } = require('./export-xmeml');
const { exportFcpxml } = require('./export-fcpxml');
const { exportMulticamXmeml } = require('./export-multicam-xmeml');
const { exportPremiereProject, CAN_WRITE } = require('./export-premiere-project');
const { exportMulticamFcpxml } = require('./export-multicam-fcpxml');
const { multicamOn } = require('./features');
const { buildMulticam, isMulticam, levelsFor } = require('./multicam');
const { buildReport, reportCsv, reportText } = require('./report');
const proxy = require('./proxy');
const { deliver, planDelivery } = require('./deliver');
const { findCloudFolders } = require('./cloud');
const { renderReview } = require('./review');
const { makeSubtitles } = require('./subtitles');
const heard = require('./heard');
const { applyEdits, recorders } = require('./edits');
const projects = require('./projects');
const { writeWhole } = require('./jobs');
const { isShoot } = require('./shootfolder');
const { ownFolder, writeSync, readSync, syncedAt } = require('./syncfile');
const { makeProjectFolders, clearBlanks, noteProjects, contentsOf, whereProjectGoes, blankProject, packProject, yearFor } = require('./projectfiles');
const { finalCutTakes } = require('./fcpx-proxy');
const { findCutdown, readCutdown } = require('./cutdown');

/** Syncs and returns { result, report, timelines }. */
async function sync(project, options) {
  const result = await runSync(project, options);
  // files the scan could not use, so the report can say they are missing
  for (const d of project.devices) {
    const small = d.clips.filter((c) => c.preview);
    if (small.length) result.warnings.push(`${d.name}: only the camera's small preview cop${small.length > 1 ? 'ies are' : 'y is'} here for ${small.map((c) => c.name.replace(/S03(\.\w+)$/i, '$1')).join(', ')}, so ${small.length > 1 ? 'those were' : 'that was'} used. Copy in the full clip${small.length > 1 ? 's' : ''} and sync again before you edit.`);
  }
  addShortClips(result, project);
  result.skipped = (project.skipped || []).filter((s) => !s.clip).map((s) => ({ track: s.track || '', name: path.basename(s.path), reason: s.reason }));
  const timelines = buildTimelines(result, project.name || 'Untitled shoot');
  const report = buildReport(result, timelines.rate.fps);
  return { result, report, timelines };
}

/**
 * Camera clips too short to sync, which the scan kept aside, added to the sync as 'short': on the track of the camera whose
 * folder they are in, or one of their own. They are on no timeline but "All clips".
 */
function addShortClips(result, project) {
  const known = new Set(result.clips.map((c) => c.path));
  for (const { path: file, clip, track, reason } of project.skipped || []) {
    if (!clip || known.has(file)) continue;
    const folder = path.dirname(file);
    const near = result.clips.filter((c) => c.kind === 'video' && path.dirname(c.path) === folder);
    const from = near.find((c) => c.model === clip.model && c.serial === clip.serial) || near[0];
    let d = result.devices.find((x) => (from ? x.id === from.deviceId : x.type === 'camera' && x.name === (track || path.basename(folder))));
    if (!d) {
      d = { ...newDevice(track || path.basename(folder), 'camera'), model: clip.model || null, isReference: false, isClockMaster: false, locked: false, clipByClip: false, syncGroup: 0,
        offset: null, clockDifference: null, timecodeDifference: null, lockMethod: null, probes: [], driftPpm: null, residualSpread: null, counts: { confirmed: 0, estimated: 0, slowmo: 0, unsynced: 0 } };
      delete d.clips;
      result.devices.push(d);
    }
    result.clips.push({ ...clip, path: file, deviceId: d.id, deviceName: d.name, status: 'short', start: null, method: null, reason, uncertain: false });
    result.counts.short = (result.counts.short || 0) + 1;
    d.counts = { ...d.counts, short: (d.counts.short || 0) + 1 };
  }
}

const safeName = (s) => String(s).replace(/[\\/:*?"<>|]+/g, '_').trim() || 'AnySync';

/** The folder all the given files share, e.g. the shoot folder holding every camera card. */
function commonFolder(paths) {
  const dirs = paths.filter(Boolean).map((p) => path.resolve(path.dirname(p)));
  if (!dirs.length) return null;
  const split = (d) => d.split(/[\\/]+/);
  let common = split(dirs[0]);
  for (const d of dirs.slice(1)) {
    const parts = split(d);
    let i = 0;
    const same = (x, y) => (process.platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y);
    while (i < common.length && i < parts.length && same(common[i], parts[i])) i++;
    common = common.slice(0, i);
  }
  if (!common.length || (common.length === 1 && !common[0])) return path.parse(dirs[0]).root;
  const joined = common.join(path.sep);
  return /^[A-Za-z]:$/.test(joined) ? joined + path.sep : (joined || path.sep);
}

/**
 * The shoot's main folder. root is the first folder the person added, which is one camera's when they dropped the
 * cameras in one by one: then it is the folder all the clips share. A shoot already exported to root stays there,
 * so its Premiere project and timelines are not split over two places.
 */
function mainFolder(root, clipPaths) {
  const paths = (clipPaths || []).filter(Boolean);
  if (!root) return commonFolder(paths);
  const inside = (p) => { const r = path.relative(root, p); return r !== '..' && !r.startsWith('..' + path.sep) && !path.isAbsolute(r); };
  if (isShoot(root) || paths.every((p) => inside(path.resolve(p))) || fs.existsSync(path.join(root, 'SYNCS'))) return root;
  const shared = commonFolder([...paths, path.join(root, 'x')]);
  // clips from two drives, or from all over one, share no folder worth the name
  return !shared || shared === path.parse(shared).root || shared === os.homedir() ? root : shared;
}

/** Where exports go by default: into a shared shoot folder itself, else a SYNCS folder beside the rushes. */
function defaultExportDir(root, clipPaths) {
  const base = mainFolder(root, clipPaths);
  if (base && isShoot(base)) return base;
  return base ? path.join(base, 'SYNCS') : null;
}

/** "2026-12-20 22.41" */
function stamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}.${p(d.getMinutes())}`;
}

/**
 * Writes the chosen files into outDir and returns their paths.
 * Timelines go at the top of the folder, reports in Reports/. Files from an earlier
 * export that would be replaced are first moved to "Older exports/<date time>/".
 * In a shared shoot folder (one with a shoot.json) the timelines go in its XML folder, with
 * "synced" in their names so they never replace another app's, and the rest in Misc/AnySync.
 *   formats.sound       'all' (default), 'lavs' or 'both': lav-only timelines keep just
 *                       the recorders in formats.lavDevices (default: all of them)
 *   formats.multicam    { premiere, resolve, finalcut, autoCut, main, levels }: also write
 *                       multicam timelines for these editors. levels come from
 *                       multicamLevels() and are only needed for autoCut. Left out while
 *                       multicam is switched off (features.js)
 *   edits.removed       clips taken out on the Timeline tab
 */
function exportAll(synced, outDir, formats = { premiere: true, finalcut: true, report: true }, proxies = null, edits = {}) {
  // proxies: { [original path]: proxy path } for clips that have one
  // Only the Final Cut files link them, so one Final Cut would refuse is left out here.
  let proxiesLeftOut = 0;
  for (const c of synced.result.clips) {
    c.proxyPath = null;
    if (!proxies || !proxies[c.path]) continue;
    if (finalCutTakes(proxies[c.path])) c.proxyPath = proxies[c.path];
    else proxiesLeftOut++;
  }
  const t0 = Date.now();
  fs.mkdirSync(outDir, { recursive: true });
  const removed = edits.removed || [];
  const sound = formats.sound || 'all';
  const variants = [];
  if (sound !== 'lavs') variants.push(applyEdits(synced, { removed }));
  if (sound === 'lavs' || sound === 'both') variants.push(applyEdits(synced, { removed, sound: 'lavs', lavDevices: formats.lavDevices, suffix: ' (lavs only)' }));
  const { report, timelines } = synced;
  // project folders (Premiere project, Resolve and Final Cut folders, or the user's template)
  const folders = makeProjectFolders(outDir, safeName(timelines.projectName), {
    ...formats.projects,
    timeline: safeName(timelines.projectName) + (isShoot(outDir) ? ' synced' : ''),
    resolveMulticam: !!(multicamOn() && formats.multicam && formats.multicam.resolve),
  });
  const tlDir = folders.xmlDir;
  const libDir = folders.finalcutDir || outDir;
  const shared = isShoot(outDir);
  const ownDir = shared ? ownFolder(outDir) : outDir;
  const plan = [];
  for (const v of variants) {
    const base = safeName(v.timelines.projectName) + (shared ? ' synced' : '');
    if (formats.premiere) plan.push([path.join(tlDir, `${base}.xml`), () => exportXmeml(v.timelines, v.result)]);
    if (formats.finalcut) plan.push([path.join(tlDir, `${base}.fcpxml`), () => exportFcpxml(v.timelines, v.result, {
      // Only on a Mac: a library path written on Windows means nothing to Final Cut
      libraryPath: formats.fcpLibrary !== false && process.platform === 'darwin' ? path.join(libDir, `${safeName(timelines.projectName)}.fcpbundle`) : null,
    })]);
  }
  // multicam timelines, in files of their own so the everyday ones stay as they are
  const multicam = (multicamOn() && formats.multicam) || {};
  let multicamSkipped = false, multicamTakes = null;
  const finished = [];                       // Premiere projects with the timelines already in them
  const unchanged = [], replaced = [];       // of those: already there with these very timelines, and there from an earlier sync
  const earlierSync = [], sums = new Map();  // projects of an earlier sync that were left, as somebody may have worked in them
  const noteDir = shared ? ownDir : path.join(outDir, 'AnySync');
  const { template, premiereYear } = formats.projects || {};
  const year = folders.premiereYear || yearFor(premiereYear);
  const canFinish = multicamOn() && !!(multicam.premiere || folders.premiere) && CAN_WRITE.includes(year);
  if (multicam.premiere || multicam.resolve || multicam.finalcut) {
    for (const v of variants) {
      const mc = buildMulticam(v, multicam);
      if (!isMulticam(mc)) { multicamSkipped = true; continue; }
      if (!multicamTakes) multicamTakes = { takes: mc.takes.filter((t) => !t.gathered).length, short: Math.max(0, ...mc.takes.map((t) => t.gathered || 0)) };
      const file = (label) => path.join(tlDir, `${safeName(v.timelines.projectName)}${shared ? ' synced' : ''} ${label}`);
      if (multicam.premiere && !canFinish) plan.push([file('multicam.xml'), () => exportMulticamXmeml(mc, v.result, v.timelines)]);
      if (multicam.finalcut) plan.push([file('multicam.fcpxml'), () => exportMulticamFcpxml(mc, {
        libraryPath: formats.fcpLibrary !== false && process.platform === 'darwin' ? path.join(libDir, `${safeName(timelines.projectName)}.fcpbundle`) : null,
      })]);
      if (multicam.resolve) {
        // 1.9 is read by more versions of Resolve than 1.10
        plan.push([file('multicam for Resolve.fcpxml'), () => exportMulticamFcpxml(mc, { version: '1.9' })]);
        // the same cuts without multicam clips, in case Resolve does not bring those in well
        plan.push([file('cuts for Resolve.xml'), () => exportMulticamXmeml(mc, v.result, v.timelines, { plainCuts: true })]);
      }
    }
  }
  // The finished Premiere project: every timeline in it, and the multicam ones when they are wanted. A template's own project is left
  // alone unless there is a multicam to show.
  if (canFinish) {
    for (const v of multicam.premiere ? variants : variants.slice(0, 1)) {
      let mc = buildMulticam(v, multicam);
      if (isMulticam(mc) ? !multicam.premiere : template) { if (template) continue; mc = { ...mc, takes: [] }; }
      if (!mc.takes.length && !v.timelines.sequences.length) continue;
      const own = folders.cut ? folders.cut.name : safeName(timelines.projectName), more = safeName(v.timelines.projectName.slice(timelines.projectName.length).trim() || ' ');
      const name = path.join(folders.premiere ? path.dirname(folders.premiere) : tlDir, v === variants[0] && folders.cut ? own : folders.cut ? `${own} ${more}` : safeName(v.timelines.projectName));
      const cutdown = shared && !isMulticam(mc) ? editIn(tlDir, v) : null;
      const make = (target) => exportPremiereProject(mc, v.result, v.timelines, { blank: blankProject(target, year), target, cutdown });
      const xml = make(`${name}.prproj`), contents = contentsOf(xml), at = whereProjectGoes(name, noteDir, contents);
      finished.push(at.file);
      if (at.beside) earlierSync.push(at.beside);
      if (at.same) { unchanged.push(at.file); continue; }
      if (at.replaces) replaced.push(at.file);
      sums.set(at.file, contents);
      plan.push([at.file, () => packProject(at.file === `${name}.prproj` ? xml : make(at.file))]);
      plan.push(...spare(at.file, tlDir, mc, v));
    }
  }
  const base = safeName(timelines.projectName);
  if (formats.report) {
    plan.push([path.join(ownDir, 'Reports', `${base} sync report.csv`), () => reportCsv(report)]);
    plan.push([path.join(ownDir, 'Reports', `${base} sync report.txt`), () => reportText(report, timelines.projectName)]);
  }
  const older = path.join(ownDir, 'Older exports', stamp());
  // where a file was, so it can be put back; a part's cut is at the top of its project, outside the recording
  const inside = (file) => {
    const rel = path.relative([ownDir, outDir].find((d) => file.startsWith(d + path.sep)) || folders.home, file);
    return rel.startsWith('..') ? path.join(path.basename(path.dirname(file)), path.basename(file)) : rel;
  };
  const kept = [];
  const made = plan.map(([file, make]) => [file, make()]);   // nothing is moved aside until everything is ready
  for (const [file] of made) {
    if (!fs.existsSync(file) || (finished.includes(file) && !replaced.includes(file))) continue;
    const to = path.join(older, inside(file));
    try { fs.mkdirSync(path.dirname(to), { recursive: true }); fs.renameSync(file, to); kept.push(to); } catch (_) { /* overwritten instead */ }
  }
  // multicam files a test version left beside these are set aside, so nobody imports them by mistake
  if (!multicamOn()) for (const v of variants) for (const label of ['multicam.xml', 'multicam.fcpxml', 'multicam for Resolve.fcpxml', 'cuts for Resolve.xml']) {
    const file = path.join(tlDir, `${safeName(v.timelines.projectName)}${shared ? ' synced' : ''} ${label}`);
    if (!fs.existsSync(file)) continue;
    const to = path.join(older, inside(file));
    try { fs.mkdirSync(path.dirname(to), { recursive: true }); fs.renameSync(file, to); kept.push(to); } catch (_) { /* it stays where it is */ }
  }
  const written = [];
  for (const [file, text] of made) {
    writeWhole(file, text);
    written.push(file);
  }
  // only inside a shoot's own folder: any other may hold projects of several shoots
  if (finished.length && (shared || folders.home !== outDir) && finished[0].startsWith(folders.home + path.sep)) clearBlanks(finished[0]);
  noteProjects(noteDir, finished.filter((f) => !unchanged.includes(f)), sums);
  // Filmed for a part of a Studio project: the part's timeline for Resolve and for Final Cut is also put, as a copy, in
  // that editor's folder at the top of the project, under the part's name. The ones in the recording stay the ones
  // Studio reads. A timeline holds the whole path of each clip, so the copy works from there.
  if (folders.cut && variants.length) {
    const first = path.join(tlDir, safeName(variants[0].timelines.projectName) + (shared ? ' synced' : ''));
    for (const [dir, ext] of [[folders.resolveDir, '.xml'], [folders.finalcutDir, '.fcpxml']]) {
      const text = dir && (made.find(([file]) => file === first + ext) || [])[1];
      if (text == null) continue;
      const copy = path.join(dir, folders.cut.name + ext);
      writeWhole(copy, text);
      written.push(copy);
    }
  }
  return { files: written, dir: outDir, proxiesLeftOut, multicamSkipped, multicamTakes, older: kept.length ? older : null, olderDir: older, xmlDir: tlDir, ms: Date.now() - t0,
    projects: { home: folders.home, cut: folders.cut, premiere: finished[0] || folders.premiere, finished, unchanged, replaced, earlierSync, premiereYear: folders.premiereYear, earlierPremiere: folders.earlierPremiere, resolve: folders.resolveDir, finalcut: folders.finalcutDir, made: folders.made, kept: folders.kept } };
}

/**
 * The same cuts as a plain timeline to import, beside a finished Premiere project and under its name, for when Premiere won't open
 * that. Not where the timelines themselves are kept: Studio picks a recording's timeline from there.
 */
function spare(target, xmlDir, mc, { result, timelines }) {
  if (path.dirname(target) === xmlDir) return [];
  return [[target.replace(/\.prproj$/i, '.xml'), () => (mc.takes.length ? exportMulticamXmeml(mc, result, timelines, { plainCuts: true }) : exportXmeml(timelines, result))]];
}

/** The PiPrompter's edit of this shoot, or null when there is none or it can't be read: the takes are still there to edit from. */
function editIn(xmlDir, { result, timelines }) {
  const file = findCutdown(xmlDir, safeName(timelines.projectName));
  try { return file && readCutdown(file, result.clips, timelines.rate); } catch (_) { return null; }
}

/** Makes the subtitle files for an export that was just made (what exportAll returned). See subtitles.js. */
function subtitles(edited, exported, options, onEvent) {
  const base = safeName(edited.timelines.projectName) + (isShoot(exported.dir) ? ' synced' : '');
  const file = (label) => path.join(exported.xmlDir, `${base} - ${label}.srt`);
  return makeSubtitles(edited.timelines, { ...options, name: edited.timelines.projectName, files: { tight: file('Tight'), full: file('Full day') }, older: exported.olderDir }, onEvent);
}

module.exports = { safeName, stamp, isShoot, writeSync, readSync, syncedAt, buildMulticam, multicamLevels: levelsFor, applyEdits, recorders, projects, mainFolder, proxyTools: { info: proxy.proxyInfo, remove: proxy.deleteProxies, link: proxy.linkProxy, relink: proxy.relinkFromFolder, madeByAnySync: proxy.madeByAnySync }, defaultExportDir, commonFolder, renderReview, subtitles, speechEngines: heard.engines, deliver, planDelivery, findCloudFolders, makeProxies: proxy.makeProxies, proxyOptions: { resolutions: proxy.RESOLUTIONS, codecs: proxy.CODECS, quality: proxy.QUALITY, defaults: proxy.DEFAULTS }, scanFolder, probePaths, groupIntoDevices, newDevice, readAnchors, sync, exportAll, buildTimelines, buildReport };
