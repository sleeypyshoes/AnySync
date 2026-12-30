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
const { makeProjectFolders, clearBlanks, noteProjects, isEmpty, blankProject, packProject, yearFor } = require('./projectfiles');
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
  result.skipped = (project.skipped || []).map((s) => ({ track: s.track || '', name: path.basename(s.path), reason: s.reason }));
  const timelines = buildTimelines(result, project.name || 'Untitled shoot');
  const report = buildReport(result, timelines.rate.fps);
  return { result, report, timelines };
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
  const finished = [];   // Premiere projects with the cuts already in them
  if (multicam.premiere || multicam.resolve || multicam.finalcut) {
    for (const v of variants) {
      const mc = buildMulticam(v, multicam);
      if (!isMulticam(mc)) { multicamSkipped = true; continue; }
      if (!multicamTakes) multicamTakes = { takes: mc.takes.filter((t) => !t.gathered).length, short: Math.max(0, ...mc.takes.map((t) => t.gathered || 0)) };
      const file = (label) => path.join(tlDir, `${safeName(v.timelines.projectName)}${shared ? ' synced' : ''} ${label}`);
      const year = multicam.premiere ? yearFor(formats.projects && formats.projects.premiereYear) : null;
      if (CAN_WRITE.includes(year)) {
        // the finished project: in place of the blank one just made, or beside a project that may hold an edit
        const target = freeProject(path.join(folders.premiere ? path.dirname(folders.premiere) : tlDir, folders.cut ? folders.cut.name + (v === variants[0] ? '' : ` ${safeName(v.timelines.projectName.slice(timelines.projectName.length).trim())}`) : safeName(v.timelines.projectName)), folders.premiereYear ? folders.premiere : null);
        plan.push([target, () => packProject(exportPremiereProject(mc, v.result, v.timelines, { blank: blankProject(target, year), target }))]);
        plan.push(...spare(target, tlDir, mc, v));
        finished.push(target);
      } else if (multicam.premiere) plan.push([file('multicam.xml'), () => exportMulticamXmeml(mc, v.result, v.timelines)]);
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
  // one camera has nothing to switch between, but its project comes with the timelines in it all the same
  const single = multicamOn() && !finished.length ? forOneCamera(folders, formats.projects || {}) : null;
  if (single) {
    const v = variants[0], mc = buildMulticam(v), { target, year } = single;
    if (mc.takes.length && !isMulticam(mc)) {
      const cutdown = shared ? editIn(tlDir, v) : null;
      plan.push([target, () => packProject(exportPremiereProject(mc, v.result, v.timelines, { blank: blankProject(target, year), target, cutdown }))]);
      plan.push(...spare(target, tlDir, mc, v));
      finished.push(target);
    }
  }
  const base = safeName(timelines.projectName);
  if (formats.report) {
    plan.push([path.join(ownDir, 'Reports', `${base} sync report.csv`), () => reportCsv(report)]);
    plan.push([path.join(ownDir, 'Reports', `${base} sync report.txt`), () => reportText(report, timelines.projectName)]);
  }
  const older = path.join(ownDir, 'Older exports', stamp());
  const kept = [];
  const made = plan.map(([file, make]) => [file, make()]);   // nothing is moved aside until everything is ready
  for (const [file] of made) {
    if (!fs.existsSync(file) || finished.includes(file)) continue;
    const to = path.join(older, path.relative([ownDir, outDir].find((d) => file.startsWith(d + path.sep)) || folders.home, file));
    try { fs.mkdirSync(path.dirname(to), { recursive: true }); fs.renameSync(file, to); kept.push(to); } catch (_) { /* overwritten instead */ }
  }
  // multicam files a test version left beside these are set aside, so nobody imports them by mistake
  if (!multicamOn()) for (const v of variants) for (const label of ['multicam.xml', 'multicam.fcpxml', 'multicam for Resolve.fcpxml', 'cuts for Resolve.xml']) {
    const file = path.join(tlDir, `${safeName(v.timelines.projectName)}${shared ? ' synced' : ''} ${label}`);
    if (!fs.existsSync(file)) continue;
    const to = path.join(older, path.relative([ownDir, outDir].find((d) => file.startsWith(d + path.sep)) || folders.home, file));
    try { fs.mkdirSync(path.dirname(to), { recursive: true }); fs.renameSync(file, to); kept.push(to); } catch (_) { /* it stays where it is */ }
  }
  const written = [];
  for (const [file, text] of made) {
    writeWhole(file, text);
    written.push(file);
  }
  // only inside a shoot's own folder: any other may hold projects of several shoots
  if (finished.length && (shared || folders.home !== outDir) && finished[0].startsWith(folders.home + path.sep)) clearBlanks(finished[0]);
  if (shared) noteProjects(ownDir, finished);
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
    projects: { home: folders.home, cut: folders.cut, premiere: finished[0] || folders.premiere, finished, premiereYear: folders.premiereYear, earlierPremiere: folders.earlierPremiere, resolve: folders.resolveDir, finalcut: folders.finalcutDir, made: folders.made, kept: folders.kept } };
}

/**
 * The same cuts as a plain timeline to import, beside a finished Premiere project and under its name, for when Premiere won't open
 * that. Not where the timelines themselves are kept: Studio picks a recording's timeline from there.
 */
function spare(target, xmlDir, mc, { result, timelines }) {
  if (path.dirname(target) === xmlDir) return [];
  return [[target.replace(/\.prproj$/i, '.xml'), () => exportMulticamXmeml(mc, result, timelines, { plainCuts: true })]];
}

/** The PiPrompter's edit of this shoot, or null when there is none or it can't be read: the takes are still there to edit from. */
function editIn(xmlDir, { result, timelines }) {
  const file = findCutdown(xmlDir, safeName(timelines.projectName));
  try { return file && readCutdown(file, result.clips, timelines.rate); } catch (_) { return null; }
}

/** name.prproj, or "name 2.prproj" and so on where that is taken: a Premiere project may already hold an edit. mine is one that may be written over. */
function freeProject(name, mine) {
  for (let n = 1; ; n++) {
    const file = `${name}${n > 1 ? ` ${n}` : ''}.prproj`;
    if (file === mine || !fs.existsSync(file)) return file;
  }
}

/**
 * Where a one-camera shoot's finished Premiere project goes, and for which Premiere: { target, year }, or null for none.
 * It goes in place of the blank one just made. Somebody may have opened a blank one and saved it with nothing in it: that
 * is theirs and stays, and the finished one goes beside it with a number, once. Studio opens the one with something in it.
 */
function forOneCamera(folders, { template, premiereYear }) {
  if (folders.premiereYear) return CAN_WRITE.includes(folders.premiereYear) ? { target: folders.premiere, year: folders.premiereYear } : null;
  const year = yearFor(premiereYear);
  if (template || !folders.premiere || !CAN_WRITE.includes(year) || !isEmpty(folders.premiere)) return null;
  const target = freeProject(folders.premiere.replace(/\.prproj$/i, ''), null);
  const before = target.replace(/ (\d+)\.prproj$/, (_, n) => (n > 2 ? ` ${n - 1}.prproj` : '.prproj'));
  return isEmpty(before) ? { target, year } : null;
}

/** Makes the subtitle files for an export that was just made (what exportAll returned). See subtitles.js. */
function subtitles(edited, exported, options, onEvent) {
  const base = safeName(edited.timelines.projectName) + (isShoot(exported.dir) ? ' synced' : '');
  const file = (label) => path.join(exported.xmlDir, `${base} - ${label}.srt`);
  return makeSubtitles(edited.timelines, { ...options, name: edited.timelines.projectName, files: { tight: file('Tight'), full: file('Full day') }, older: exported.olderDir }, onEvent);
}

module.exports = { safeName, freeProject, isShoot, writeSync, readSync, syncedAt, buildMulticam, multicamLevels: levelsFor, applyEdits, recorders, projects, mainFolder, proxyTools: { info: proxy.proxyInfo, remove: proxy.deleteProxies, link: proxy.linkProxy, relink: proxy.relinkFromFolder, madeByAnySync: proxy.madeByAnySync }, defaultExportDir, commonFolder, renderReview, subtitles, speechEngines: heard.engines, deliver, planDelivery, findCloudFolders, makeProxies: proxy.makeProxies, proxyOptions: { resolutions: proxy.RESOLUTIONS, codecs: proxy.CODECS, quality: proxy.QUALITY, defaults: proxy.DEFAULTS }, scanFolder, probePaths, groupIntoDevices, newDevice, readAnchors, sync, exportAll, buildTimelines, buildReport };
