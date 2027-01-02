'use strict';
// Builds a delivery for a client: the media (proxies, full files or both), the
// synced timelines pointing at the delivered files, the timecode report and a
// read-me, all in one folder. Point it at a Google Drive or Dropbox folder and
// their desktop app uploads it.
const fs = require('fs');
const path = require('path');
const { probeFile } = require('./probe');
const { buildTimelines } = require('./timeline');
const { buildReport, reportCsv, reportText } = require('./report');
const { exportXmeml } = require('./export-xmeml');
const { exportFcpxml } = require('./export-fcpxml');
const { freeBytes } = require('./cloud');
const { removeQuietly, copyStream, moveFile, cleanLeftovers, Gate, Meter, grabStill } = require('./jobs');

const safe = (s) => String(s).replace(/[\\/:*?"<>|]+/g, '_').trim() || 'AnySync';

function gb(bytes) {
  return bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.max(0.1, bytes / 1e6).toFixed(1)} MB`;
}

/**
 * Works out what will be copied, without copying anything.
 * options: { media: 'proxies'|'full'|'both', audio: true|false, destination, folderName, proxies: {orig: proxy} }
 */
function planDelivery(synced, options) {
  const { result } = synced;
  const media = options.media || 'proxies';
  const root = path.join(options.destination, safe(options.folderName || `${synced.timelines.projectName} - delivery`));
  const files = [];        // { from, to, bytes, role }
  const warnings = [];
  const proxyFor = (c) => (options.proxies && options.proxies[c.path] && fs.existsSync(options.proxies[c.path]) ? options.proxies[c.path] : null);
  const size = (p) => { try { return fs.statSync(p).size; } catch (_) { return 0; } };
  const seen = new Set();
  const add = (from, to, role, clip) => {
    if (seen.has(to)) return;
    seen.add(to);
    files.push({ from, to, bytes: size(from), role, clip: clip.path });
  };
  // in the client's timeline each clip points at this file
  const timelinePath = new Map();
  let missingProxies = 0;
  for (const c of result.clips) {
    const dev = safe(c.deviceName || 'Device');
    if (c.kind !== 'video') {
      if (options.audio === false) continue;
      const to = path.join(root, 'Audio', dev, path.basename(c.path));
      add(c.path, to, 'audio', c);
      timelinePath.set(c.path, to);
      continue;
    }
    const proxy = proxyFor(c);
    if (media === 'full' || media === 'both' || (media === 'proxies' && !proxy)) {
      const folder = media === 'both' ? 'Originals' : 'Media';
      const to = path.join(root, folder, dev, path.basename(c.path));
      add(c.path, to, 'original', c);
      if (media !== 'both') timelinePath.set(c.path, to);
      if (media === 'proxies') missingProxies++;
    }
    if ((media === 'proxies' || media === 'both') && proxy) {
      // a camera's .LRF / .LRV is an MP4 that editors refuse to open under its own name
      const to = path.join(root, media === 'both' ? 'Proxies' : 'Media', dev, path.basename(proxy).replace(/\.(lrf|lrv)$/i, '.mp4'));
      add(proxy, to, 'proxy', c);
      timelinePath.set(c.path, to);
      if (media === 'both') timelinePath.set(c.path + '#original', path.join(root, 'Originals', dev, path.basename(c.path)));
    }
  }
  if (missingProxies) warnings.push(`${missingProxies} camera clip${missingProxies > 1 ? 's have' : ' has'} no proxy yet, so the full file${missingProxies > 1 ? 's' : ''} will be sent instead. Make proxies first to avoid this.`);
  const total = files.reduce((s, f) => s + f.bytes, 0);
  const already = files.reduce((s, f) => s + (size(f.to) === f.bytes ? f.bytes : 0), 0);
  const free = freeBytes(options.destination);
  if (free != null && free < total - already) warnings.push(`Not enough space: the delivery needs ${gb(total - already)} more and the destination has ${gb(free)} free.`);
  const needBytes = total - already;
  return { root, files, timelinePath, totalBytes: total, alreadyBytes: already, freeBytes: free, warnings, media, missingProxies, needBytes, noSpace: free != null && free < needBytes };
}

let partCounter = 0;
/**
 * Copies one file under a scratch name ("~name.tmp", which sync apps leave alone)
 * and renames it when complete, so the client never sees a half-copied file.
 */
async function copyFile(from, to, onBytes, isCancelled, gate) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  const tmp = path.join(path.dirname(to), `~${path.basename(to)}.${process.pid}-${++partCounter}.anysync-part.tmp`);
  try {
    await copyStream(from, tmp, onBytes, gate, isCancelled);
    await moveFile(tmp, to, { gate, isCancelled });
    try { const st = fs.statSync(from); fs.utimesSync(to, st.atime, st.mtime); } catch (_) { /* dates are a nicety */ }
  } catch (e) {
    removeQuietly(tmp);
    throw e;
  }
}

/** Copies the timeline's clips to their delivered paths, swapping in proxy sizes where needed. */
async function deliveredResult(synced, plan) {
  const result = JSON.parse(JSON.stringify(synced.result));
  for (const c of result.clips) {
    const to = plan.timelinePath.get(c.path);
    if (!to) { c.excluded = true; continue; }
    const delivered = plan.files.find((f) => f.to === to);
    if (delivered && delivered.role === 'proxy') {
      const info = await probeFile(delivered.from);
      if (info) { c.width = info.width; c.height = info.height; c.audioChannels = info.audioChannels; c.audioStreams = 1; }
    }
    const original = plan.timelinePath.get(c.path + '#original');
    c.originalPath = original || null;
    c.path = to;
    c.proxyPath = null;
  }
  result.clips = result.clips.filter((c) => !c.excluded);
  return result;
}

function readMe(name, plan, report, sequences) {
  const L = [];
  const usesProxies = plan.media === 'proxies' || plan.media === 'both';
  L.push(`${name}`, `Delivered with AnySync, free open-source multicam sync`, '');
  L.push('WHAT IS IN THIS FOLDER');
  if (plan.media === 'both') {
    L.push('  Proxies/     small copies of every camera clip, for editing');
    L.push('  Originals/   the full camera files, for the final export');
  } else L.push(`  Media/       ${usesProxies ? 'small proxy copies of every camera clip, for editing' : 'the full camera files'}`);
  if (plan.files.some((f) => f.role === 'audio')) L.push('  Audio/       the separate sound recordings');
  L.push(`  ${name}.xml      timelines for Premiere Pro and DaVinci Resolve`);
  L.push(`  ${name}.fcpxml   timelines for Final Cut Pro`);
  L.push(`  ${name} sync report.csv / .txt     how every clip was synced, with timecodes`, '');
  L.push('THE TIMELINES');
  for (const s of sequences) L.push(`  ${s.name.padEnd(Math.max(...sequences.map((x) => x.name.length)) + 2)}${s.items.length} clip${s.items.length === 1 ? "" : "s"}`);
  L.push('  Tight: everything confirmed in sync, with the gaps closed. Start editing here.');
  L.push('  Full day: real time, gaps included. Orange clips are placed by clock or timecode only, so check them.');
  L.push('  Slow Motion and Unsynced: clips that were not synced, in the order they were shot.', '');
  L.push('OPENING IT');
  L.push('  Download the whole folder first and keep its folders as they are.');
  L.push('  Premiere Pro: File > Import, choose the .xml. When it asks where the media is, point it at any one file');
  L.push('    and it finds the rest.');
  L.push('  DaVinci Resolve: File > Import > Timeline, choose the .xml. If clips show offline, select them and use');
  L.push('    Relink Clips with this folder.');
  L.push('  Final Cut Pro: File > Import > XML, choose the .fcpxml. If clips show missing, use File > Relink Files');
  L.push('    and point it at this folder.', '');
  if (plan.media === 'both') {
    L.push('SWITCHING TO THE FULL FILES');
    L.push('  The timelines use the proxies. For the final export, relink to the files in Originals/ instead:');
    L.push('  in Premiere use Proxy > Attach Full Resolution Media, in Resolve and Final Cut relink to Originals/.', '');
  } else if (usesProxies) {
    L.push('FINISHING');
    L.push('  The timelines use proxies, which share names, frame rates and timecode with the camera originals, so');
    L.push('  the edit can be relinked to the full files later for the final export.', '');
  }
  L.push(`CLIPS: ${report.counts.confirmed || 0} confirmed by audio, ${report.counts.estimated || 0} estimated, ${report.counts.slowmo || 0} slow motion, ${report.counts.unsynced || 0} unsynced${report.counts.short ? `, ${report.counts.short} very short` : ''}`);
  L.push('');
  return L.join('\r\n');
}

/**
 * Copies the delivery. Files already copied are skipped, so running it again after a
 * stop or a dropped drive carries on where it left off. Returns { promise, cancel, pause, resume }.
 */
function deliver(synced, options, onEventRaw = () => {}) {
  let cancelled = false;
  const gate = new Gate();
  const onEvent = (ev) => { try { onEventRaw(ev); } catch (_) { /* a listener must never stop the job */ } };
  const promise = (async () => {
    const t0 = Date.now();
    const plan = planDelivery(synced, options);
    for (const d of new Set(plan.files.map((f) => path.dirname(f.to)))) cleanLeftovers(d, /\.anysync-part(\.tmp)?$/i);
    const meter = new Meter(Math.max(1, plan.totalBytes - plan.alreadyBytes));
    let fresh = 0;          // bytes copied in this run (files already there do not count towards the speed)
    let currentFile = null; // { name, bytes, done }
    const name = synced.timelines.projectName;
    onEvent({ type: 'start', root: plan.root, files: plan.files.length, totalBytes: plan.totalBytes, alreadyBytes: plan.alreadyBytes, warnings: plan.warnings });
    if (plan.warnings.some((w) => w.startsWith('Not enough space'))) throw new Error(plan.warnings.find((w) => w.startsWith('Not enough space')));
    let done = 0;
    let copied = 0, skipped = 0;
    const failed = [];
    let lastReport = 0;
    const tick = (force) => {
      const now = Date.now();
      if (!force && now - lastReport < 250) return;
      lastReport = now;
      const m = meter.update(fresh, gate.activeMs(t0));
      onEvent({ type: 'progress', bytes: done, totalBytes: plan.totalBytes, fraction: plan.totalBytes ? done / plan.totalBytes : 1, copied, skipped, files: plan.files.length,
        current: currentFile ? { name: currentFile.name, fraction: currentFile.bytes ? Math.min(1, currentFile.done / currentFile.bytes) : 1 } : null,
        bytesPerSecond: m.rate, etaSeconds: m.etaSeconds, paused: gate.paused });
    };
    for (const f of plan.files) {
      await gate.wait();
      if (cancelled) break;
      let existing = -1;
      try { existing = fs.statSync(f.to).size; } catch (_) { /* not there yet */ }
      if (existing === f.bytes) { done += f.bytes; skipped++; tick(); continue; }
      onEvent({ type: 'file', name: path.basename(f.to), role: f.role });
      currentFile = { name: path.basename(f.to), bytes: f.bytes, done: 0 };
      if (f.role !== 'audio' && options.stills !== false) {
        const label = currentFile.name;
        grabStill((options.proxies && options.proxies[f.clip]) || f.from, 1).then((data) => { if (data && currentFile && currentFile.name === label) onEvent({ type: 'still', data, name: label }); });
      }
      const before = done;
      try {
        await copyFile(f.from, f.to, (n) => { done += n; fresh += n; currentFile.done += n; tick(); }, () => cancelled, gate);
        copied++;
      } catch (e) {
        if (cancelled) break;
        fresh -= done - before; done = before;   // a failed file does not count as delivered
        failed.push({ file: f.from, error: e.message });
      }
      currentFile = null;
      tick(true);
    }
    if (!cancelled) {
      // the timelines and paperwork, pointing at the delivered copies
      const result = await deliveredResult(synced, plan);
      const timelines = buildTimelines(result, name);
      const report = buildReport(result, timelines.rate.fps);
      const base = safe(name);
      fs.mkdirSync(plan.root, { recursive: true });
      fs.writeFileSync(path.join(plan.root, `${base}.xml`), exportXmeml(timelines, result));
      fs.writeFileSync(path.join(plan.root, `${base}.fcpxml`), exportFcpxml(timelines, result));
      fs.writeFileSync(path.join(plan.root, `${base} sync report.csv`), reportCsv(report));
      fs.writeFileSync(path.join(plan.root, `${base} sync report.txt`), reportText(report, name));
      fs.writeFileSync(path.join(plan.root, 'READ ME FIRST.txt'), readMe(name, plan, report, timelines.sequences));
    }
    const summary = { root: plan.root, copied, skipped, failed, cancelled, bytes: done, totalBytes: plan.totalBytes, ms: Date.now() - t0, warnings: plan.warnings, media: plan.media };
    onEvent({ type: 'done', summary });
    return summary;
  })();
  return {
    promise,
    cancel: () => { cancelled = true; gate.release(); },
    pause: async () => { const ok = await gate.pause(); if (ok) onEvent({ type: 'paused' }); return ok; },
    resume: async () => { const ok = await gate.resume(); if (ok) onEvent({ type: 'resumed' }); return ok; },
  };
}

module.exports = { planDelivery, deliver, gb };
