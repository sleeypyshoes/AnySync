'use strict';
// Public face of the engine. The app's main process and the tests both use this.
const fs = require('fs');
const path = require('path');
const { scanFolder, probePaths, groupIntoDevices, newDevice } = require('./scan');
const { runSync } = require('./sync');
const { readAnchors } = require('./anchors');
const { buildTimelines } = require('./timeline');
const { exportXmeml } = require('./export-xmeml');
const { exportFcpxml } = require('./export-fcpxml');
const { exportMulticamXmeml } = require('./export-multicam-xmeml');
const { exportMulticamFcpxml } = require('./export-multicam-fcpxml');
const { buildMulticam, isMulticam, levelsFor } = require('./multicam');
const { buildReport, reportCsv, reportText } = require('./report');
const proxy = require('./proxy');
const { deliver, planDelivery } = require('./deliver');
const { findCloudFolders } = require('./cloud');
const { renderReview } = require('./review');
const { applyEdits, recorders } = require('./edits');
const projects = require('./projects');
const { makeProjectFolders } = require('./projectfiles');

/** Syncs and returns { result, report, timelines }. */
async function sync(project, options) {
  const result = await runSync(project, options);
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

/** Where exports go by default: a SYNCS folder in the shoot folder, beside the rushes. */
function defaultExportDir(root, clipPaths) {
  const base = root || commonFolder(clipPaths || []);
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
 *   formats.sound       'all' (default), 'lavs' or 'both': lav-only timelines keep just
 *                       the recorders in formats.lavDevices (default: all of them)
 *   formats.multicam    { premiere, resolve, finalcut, autoCut, main, levels }: also write
 *                       multicam timelines for these editors. levels come from
 *                       multicamLevels() and are only needed for autoCut
 *   edits.removed       clips taken out on the Timeline tab
 */
function exportAll(synced, outDir, formats = { premiere: true, finalcut: true, report: true }, proxies = null, edits = {}) {
  // proxies: { [original path]: proxy path } for clips that have one
  for (const c of synced.result.clips) c.proxyPath = proxies && proxies[c.path] ? proxies[c.path] : null;
  const t0 = Date.now();
  fs.mkdirSync(outDir, { recursive: true });
  const removed = edits.removed || [];
  const sound = formats.sound || 'all';
  const variants = [];
  if (sound !== 'lavs') variants.push(applyEdits(synced, { removed }));
  if (sound === 'lavs' || sound === 'both') variants.push(applyEdits(synced, { removed, sound: 'lavs', lavDevices: formats.lavDevices, suffix: ' (lavs only)' }));
  const { report, timelines } = synced;
  // project folders (Premiere project, Resolve and Final Cut folders, or the user's template)
  const folders = makeProjectFolders(outDir, safeName(timelines.projectName), { ...formats.projects, resolveMulticam: !!(formats.multicam && formats.multicam.resolve) });
  const tlDir = folders.xmlDir;
  const libDir = folders.finalcutDir || outDir;
  const plan = [];
  for (const v of variants) {
    const base = safeName(v.timelines.projectName);
    if (formats.premiere) plan.push([path.join(tlDir, `${base}.xml`), () => exportXmeml(v.timelines, v.result)]);
    if (formats.finalcut) plan.push([path.join(tlDir, `${base}.fcpxml`), () => exportFcpxml(v.timelines, v.result, {
      // Only on a Mac: a library path written on Windows means nothing to Final Cut
      libraryPath: formats.fcpLibrary !== false && process.platform === 'darwin' ? path.join(libDir, `${safeName(timelines.projectName)}.fcpbundle`) : null,
    })]);
  }
  // multicam timelines, in files of their own so the everyday ones stay as they are
  const multicam = formats.multicam || {};
  let multicamSkipped = false;
  if (multicam.premiere || multicam.resolve || multicam.finalcut) {
    for (const v of variants) {
      const mc = buildMulticam(v, multicam);
      if (!isMulticam(mc)) { multicamSkipped = true; continue; }
      const file = (label) => path.join(tlDir, `${safeName(v.timelines.projectName)} ${label}`);
      if (multicam.premiere) plan.push([file('multicam.xml'), () => exportMulticamXmeml(mc, v.result, v.timelines)]);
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
  const base = safeName(timelines.projectName);
  if (formats.report) {
    plan.push([path.join(outDir, 'Reports', `${base} sync report.csv`), () => reportCsv(report)]);
    plan.push([path.join(outDir, 'Reports', `${base} sync report.txt`), () => reportText(report, timelines.projectName)]);
  }
  const older = path.join(outDir, 'Older exports', stamp());
  const kept = [];
  for (const [file] of plan) {
    if (!fs.existsSync(file)) continue;
    const to = path.join(older, path.relative(outDir, file));
    try { fs.mkdirSync(path.dirname(to), { recursive: true }); fs.renameSync(file, to); kept.push(to); } catch (_) { /* overwritten instead */ }
  }
  const written = [];
  for (const [file, make] of plan) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, make());
    written.push(file);
  }
  return { files: written, dir: outDir, older: kept.length ? older : null, multicamSkipped, ms: Date.now() - t0,
    projects: { premiere: folders.premiere, resolve: folders.resolveDir, finalcut: folders.finalcutDir, made: folders.made, kept: folders.kept } };
}

module.exports = { buildMulticam, multicamLevels: levelsFor, applyEdits, recorders, projects, proxyTools: { info: proxy.proxyInfo, remove: proxy.deleteProxies, link: proxy.linkProxy, relink: proxy.relinkFromFolder, madeByAnySync: proxy.madeByAnySync }, defaultExportDir, commonFolder, renderReview, deliver, planDelivery, findCloudFolders, makeProxies: proxy.makeProxies, proxyOptions: { resolutions: proxy.RESOLUTIONS, codecs: proxy.CODECS, quality: proxy.QUALITY, defaults: proxy.DEFAULTS }, scanFolder, probePaths, groupIntoDevices, newDevice, readAnchors, sync, exportAll, buildTimelines, buildReport };
