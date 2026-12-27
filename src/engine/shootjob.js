'use strict';
// Syncs and exports one shoot folder with nobody watching: no window and no questions.
// Used by --sync (src/cli.js), for example as a step in PiPrompter's after-shoot queue.
const fs = require('fs');
const path = require('path');
const engine = require('./index');
const { Gate } = require('./jobs');
const { freeBytes } = require('./cloud');
const { readSync, writeSync } = require('./syncfile');
const { watchBusy } = require('./busy');
const { multicamOn } = require('./features');
const { applyMoves } = require('./moves');
const { isShoot } = require('./shootfolder');

const EDITORS = ['premiere', 'resolve', 'finalcut'];
const NEEDS_BYTES = 200e6;   // timelines, reports and project files are small; this is plenty

/** Is this a camera's memory card? Those are only ever read. */
const isCard = (dir) => ['DCIM', path.join('PRIVATE', 'M4ROOT'), path.join('PRIVATE', 'AVCHD'), 'XDROOT', 'CONTENTS'].some((d) => fs.existsSync(path.join(dir, d)));

/**
 * options:
 *   editors      which to export for (default: all three); [] syncs without exporting
 *   multicam     also write the multicam timelines (default: true). Not while that is switched off (features.js):
 *                then they are left out, and asking for autoCut gets a note and the plain timelines
 *   autoCut      cut them too, changing camera in the pauses (default: false)
 *   premiereYear the Premiere the person edits with (default: worked out)
 *   again        sync even when the shoot already holds an up-to-date sync
 *   moves        tracks and clips to move by hand once it is synced, from readMove() (moves.js). Kept with the sync
 *   cacheDir, appVersion, studioDir
 *   openShoot    the folder open in AnySync's window, or null
 *   onStep       gets { step: 'sync' | 'conform', progress: 0..1, paused?: app id }
 *   signal       AbortSignal: stops cleanly
 * Returns { result: 'ready' | 'check' | 'stopped', notes: [text], files: [paths], timings: [text] }. Never throws.
 */
async function runShoot(folder, options = {}) {
  const notes = [];
  const stop = (why) => ({ result: 'stopped', notes: [...notes, why], files: [] });
  const gate = new Gate();
  let unwatch = () => {}, state = { step: 'sync', progress: 0 };
  const step = (s) => {
    // the sync goes back and forth between its stages; what is shown only goes forward
    if (s.progress != null && !s.step) s = { ...s, progress: Math.max(state.progress, s.progress) };
    state = { ...state, ...s }; if (options.onStep) options.onStep(state);
  };
  const stopping = () => options.signal && options.signal.aborted;
  const onAbort = () => gate.stop();
  if (options.signal) options.signal.addEventListener('abort', onAbort);
  try {
    const root = path.resolve(folder);
    if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) return stop(`There is no folder at ${root}.`);
    if (isCard(root)) return stop('That is a camera\'s memory card, which is only ever read. Copy it into a shoot folder first.');
    const same = (a, b) => (process.platform === 'linux' ? a === b : a.toLowerCase() === b.toLowerCase());
    if (options.openShoot && same(path.resolve(options.openShoot), root)) return stop('This shoot is open in AnySync. Close it there first.');
    const free = freeBytes(root);
    if (free != null && free < NEEDS_BYTES) return stop(`Not enough space: ${Math.round(free / 1e6)} MB free, ${NEEDS_BYTES / 1e6} MB needed.`);

    unwatch = await watchBusy(gate, { dir: options.studioDir, everyMs: options.busyEveryMs, onChange: (app) => step({ paused: app || undefined }) });
    step({});
    await gate.wait();
    const scan = await engine.scanFolder(root, (done, total) => step({ progress: total ? 0.05 * done / total : 0 }));
    if (stopping()) return stop('Stopped before it finished.');
    if (scan.note) notes.push(scan.note);
    for (const s of scan.skipped) notes.push(`${path.basename(s.path)}${s.track ? ` (${s.track})` : ''} was left out: ${s.reason}`);
    if (!scan.devices.length) return stop('No video or audio files were found in that folder.');

    const saved = options.again ? null : readSync(root, scan.files);
    let synced, removed = [];
    if (saved) ({ synced, removed } = saved);
    else {
      synced = await engine.sync({ name: scan.name || path.basename(root), devices: scan.devices, skipped: scan.skipped }, {
        cacheDir: options.cacheDir, gate, signal: options.signal,
        onProgress: (p) => step({ progress: p.step === 1 ? 0.05 + 0.75 * (p.fraction || 0) : 0.8 + 0.05 * ((p.step || 2) - 2) }),
      });
      if (stopping()) return stop('Stopped before it finished. What was already listened to is kept.');
      writeSync(root, synced, { files: scan.files, appVersion: options.appVersion });
    }
    if (options.moves && options.moves.length) {
      synced = applyMoves(synced, options.moves);
      writeSync(root, synced, { files: scan.files, removed, appVersion: options.appVersion });
      if (!isShoot(root)) notes.push('This folder isn\'t a shared shoot, so the move is in these timelines only. Syncing again starts without it.');
    }
    step({ progress: 1 });

    const { report } = synced;
    notes.push(...report.warnings);
    const unsynced = report.clips.filter((c) => c.status === 'unsynced');
    for (const d of new Set(unsynced.map((c) => c.device))) {
      const n = unsynced.filter((c) => c.device === d).length;
      notes.push(`${d}: ${n} clip${n > 1 ? 's' : ''} could not be synced`);
    }

    let files = [];
    const editors = options.editors || EDITORS;
    if (editors.length) {
      step({ step: 'conform', progress: 0 });
      await gate.wait();
      if (stopping()) return stop('Stopped before the timelines were made. The sync is kept.');
      const on = Object.fromEntries(EDITORS.map((e) => [e, editors.includes(e)]));
      const cameras = new Set(synced.result.clips.filter((c) => c.kind === 'video').map((c) => c.deviceId));
      if (options.autoCut && !multicamOn()) notes.push('Cutting between the cameras is switched off in this version, so the timelines are synced but not cut.');
      const multicam = multicamOn() && options.multicam !== false && cameras.size > 1 ? { ...on, autoCut: !!options.autoCut } : null;
      if (multicam && multicam.autoCut) {
        // clips taken out on the Timeline tab are not in the cut, so they need no listening to
        multicam.levels = await engine.multicamLevels(engine.applyEdits(synced, { removed }), {
          cacheDir: options.cacheDir, gate, signal: options.signal,
          onProgress: (done, total) => step({ progress: 0.9 * done / total }),
        });
        await gate.wait();
        if (stopping()) return stop('Stopped before the timelines were made. The sync is kept.');
      }
      const out = engine.exportAll(synced, engine.defaultExportDir(root), {
        premiere: on.premiere || on.resolve, finalcut: on.finalcut, report: true, multicam, projects: { ...on, template: null, premiereYear: options.premiereYear },
      }, null, { removed });
      files = out.files;
      if (out.multicamSkipped) notes.push('No multicam timelines: two cameras were never confirmed rolling at the same time.');
      step({ progress: 1 });
    }
    // a mic test that was too short is worth a note, but nobody has to look at it
    const broken = scan.skipped.some((s) => !s.short);
    const check = broken || scan.note || unsynced.length || report.uncertain || report.warnings.length;
    return { result: check ? 'check' : 'ready', notes, files, timings: saved ? [] : report.timings.map((t) => `${t.label}: ${t.text}${t.note ? ` (${t.note})` : ''}`) };
  } catch (e) {
    return stop(stopping() ? 'Stopped before it finished.' : String((e && e.message) || e));
  } finally {
    unwatch();
    if (options.signal) options.signal.removeEventListener('abort', onAbort);
  }
}

module.exports = { runShoot, isCard, EDITORS };
