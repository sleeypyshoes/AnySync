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
const { buildReport, reportCsv, reportText } = require('./report');
const proxy = require('./proxy');
const { deliver, planDelivery } = require('./deliver');
const { findCloudFolders } = require('./cloud');
const { renderReview } = require('./review');

/** Syncs and returns { result, report, timelines }. */
async function sync(project, options) {
  const result = await runSync(project, options);
  const timelines = buildTimelines(result, project.name || 'Untitled shoot');
  const report = buildReport(result, timelines.rate.fps);
  return { result, report, timelines };
}

const safeName = (s) => String(s).replace(/[\\/:*?"<>|]+/g, '_').trim() || 'AnySync';

/** Writes the chosen files into outDir and returns their paths. */
function exportAll(synced, outDir, formats = { premiere: true, finalcut: true, report: true }, proxies = null) {
  const { result, report, timelines } = synced;
  // proxies: { [original path]: proxy path } for clips that have one
  for (const c of result.clips) c.proxyPath = proxies && proxies[c.path] ? proxies[c.path] : null;
  const t0 = Date.now();
  fs.mkdirSync(outDir, { recursive: true });
  const base = safeName(timelines.projectName);
  const written = [];
  const write = (name, data) => { const p = path.join(outDir, name); fs.writeFileSync(p, data); written.push(p); };
  if (formats.premiere) write(`${base} (Premiere - Resolve).xml`, exportXmeml(timelines, result));
  if (formats.finalcut) write(`${base} (Final Cut Pro).fcpxml`, exportFcpxml(timelines, result));
  if (formats.report) {
    write(`${base} sync report.csv`, reportCsv(report));
    write(`${base} sync report.txt`, reportText(report, timelines.projectName));
  }
  return { files: written, ms: Date.now() - t0 };
}

module.exports = { renderReview, deliver, planDelivery, findCloudFolders, makeProxies: proxy.makeProxies, proxyOptions: { resolutions: proxy.RESOLUTIONS, codecs: proxy.CODECS, quality: proxy.QUALITY, defaults: proxy.DEFAULTS }, scanFolder, probePaths, groupIntoDevices, newDevice, readAnchors, sync, exportAll, buildTimelines, buildReport };
