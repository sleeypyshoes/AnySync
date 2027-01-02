'use strict';
// Syncs and exports one shoot folder with nobody watching: no window and no questions.
// Used by --sync (src/cli.js), for example as a step in PiPrompter's after-shoot queue.
const fs = require('fs');
const os = require('os');
const path = require('path');
const engine = require('./index');
const { Gate, writeWhole } = require('./jobs');
const { freeBytes } = require('./cloud');
const { readSync, writeSync, syncFileOf, toRelative, toAbsolute } = require('./syncfile');
const { watchBusy } = require('./busy');
const { multicamOn } = require('./features');
const { applyMoves } = require('./moves');
const { isShoot } = require('./shootfolder');
const arrange = require('./arrange');
const shoots = require('./savedshoots');

const EDITORS = ['premiere', 'resolve', 'finalcut'];
const REVIEW_SIZES = ['540', '720', '1080'];
const REVIEW_BYTES = { 540: 0.6e6, 720: 0.9e6, 1080: 1.8e6 };   // for each second of a review video, while it is made
const NEEDS_BYTES = 200e6;   // timelines, reports and project files are small; this is plenty

/** Is this a camera's memory card? Those are only ever read. */
const isCard = (dir) => ['DCIM', path.join('PRIVATE', 'M4ROOT'), path.join('PRIVATE', 'AVCHD'), 'XDROOT', 'CONTENTS'].some((d) => fs.existsSync(path.join(dir, d)));

// ---------- where the shoot is: a folder of footage, or one of AnySync's own shoots

const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return null; } };

/** A folder. Its tracks are what is found in it, as arranged by hand if they were. */
function folderSource(root, options) {
  const outDir = engine.defaultExportDir(root), proxyFile = path.join(path.dirname(syncFileOf(root)), 'proxies.json');
  let scan, kept, state;
  return {
    root, home: root, outDir, shared: isShoot(root),
    async open(onProgress) {
      scan = await engine.scanFolder(root, (done, total) => onProgress(total ? done / total : 0));
      kept = arrange.readArrangement(root);
      state = arrange.arranged(root, scan.devices, kept);
      const out = new Set(state.leftOut.map((c) => c.path));
      return { state, name: scan.name || path.basename(root), note: [scan.note, kept && kept.note].filter(Boolean).join(' '), skipped: scan.skipped.filter((s) => !out.has(s.path)) };
    },
    keepTracks(next) { state = next; arrange.writeArrangement(root, state); kept = arrange.readArrangement(root); },
    saved: () => readSync(root, scan.files, { anywhere: options.keep, arranged: arrange.signature(kept) }),
    keepSync: (synced, removed) => writeSync(root, synced, { files: scan.files, removed, appVersion: options.appVersion, anywhere: options.keep, arranged: arrange.signature(kept) }),
    proxies() { return Object.fromEntries(Object.entries((readJson(proxyFile) || {}).proxies || {}).map(([a, b]) => [toAbsolute(root, a), b && toAbsolute(root, b)]).filter(([a, b]) => a && b && fs.existsSync(b))); },
    keepProxies(found) {
      const all = { ...this.proxies(), ...Object.fromEntries(found.map((r) => [r.path, r.proxy])) };
      writeWhole(proxyFile, JSON.stringify({ format: 'proxies', version: 1, proxies: Object.fromEntries(Object.entries(all).map(([a, b]) => [toRelative(root, a), toRelative(root, b)]).filter(([a, b]) => a && b)) }, null, 1));
    },
  };
}

/** One of AnySync's own, by its id. */
function shootSource(id, options) {
  const dir = options.projectsDir;
  let s = shoots.openShoot(dir, id);
  // Proxies can be made while the same shoot is synced or arranged by another AnySync with no window: neither may undo the other
  const fresh = () => shoots.openShoot(dir, id).project, withProxies = (project) => ({ ...project, proxies: fresh().proxies });
  return {
    id, root: s.project.ui && s.project.ui.root, home: s.home, outDir: s.outDir, shared: !!s.outDir && isShoot(s.outDir),
    async open() {
      const clips = s.state.devices.flatMap((d) => d.clips), gone = clips.filter((c) => !fs.existsSync(c.path));
      if (!clips.length) throw new Error('That shoot has no footage in it.');
      if (gone.length) throw new Error(`${gone.length === clips.length ? 'None of that shoot\'s files can be found' : `${gone.length} of that shoot's ${clips.length} files can't be found`}, such as ${gone[0].path}. Is the drive plugged in?`);
      return { state: s.state, name: (s.project.ui && s.project.ui.name) || 'Untitled shoot', note: '', skipped: (s.project.ui && s.project.ui.skipped) || [] };
    },
    keepTracks(next, more) { const p = shoots.keepTracks(dir, withProxies(more && more.skipped ? { ...s.project, ui: { ...s.project.ui, skipped: [...(s.project.ui.skipped || []), ...more.skipped] } } : s.project), next); s = shoots.openShoot(dir, p.id); },
    saved: () => shoots.syncOf(s.project),
    keepSync(synced, removed) { s = { ...s, project: shoots.keepSync(dir, withProxies(s.project), synced, removed) }; return true; },
    removed: () => (s.project.edits && s.project.edits.removed) || [],
    proxies: () => Object.fromEntries(Object.entries(s.project.proxies || {}).filter(([, v]) => v && v.proxy && fs.existsSync(v.proxy)).map(([a, v]) => [a, v.proxy])),
    keepProxies(found) { const now = fresh(); s = { ...s, project: engine.projects.saveProject(dir, { ...now, proxies: { ...now.proxies, ...Object.fromEntries(found.map((r) => [r.path, { proxy: r.proxy, status: r.status }])) } }) }; },
  };
}

/**
 * Makes proxies for the cameras' clips, with a stop, a pause and room for recording. Those that are there already are kept and
 * used. Returns { made, reused, found, failed, left, problem }.
 */
async function makeProxies(source, state, options, step) {
  const clips = state.devices.flatMap((d) => d.clips.map((c) => ({ ...c, deviceName: d.name })));
  let held = false, recording = false, going = Promise.resolve(), paused = false;
  const job = engine.makeProxies(clips, { resolution: options.proxies }, (e) => {
    if (e.type === 'progress') step({ progress: e.fraction, left: e.etaSeconds || undefined });
    else if (e.type === 'clip' && e.result.proxy && e.result.status === 'made') source.keepProxies([e.result]);   // what is done is kept, whatever comes
  });
  const settle = () => { going = going.then(async () => { const want = held || recording; if (want !== paused && (await (want ? job.pause() : job.resume()))) paused = want; }); return going; };
  const gate = { get paused() { return recording; }, pause() { recording = true; return settle(); }, resume() { recording = false; return settle(); }, release() {} };
  const look = setInterval(() => {
    const now = !!options.pauseFile && fs.existsSync(options.pauseFile);
    if (now !== held) { held = now; step({ held: held || undefined }); settle(); }
  }, 300);
  const stop = () => job.cancel();
  if (options.signal) { options.signal.addEventListener('abort', stop); if (options.signal.aborted) stop(); }
  const unwatch = await watchBusy(gate, { dir: options.studioDir, everyMs: options.busyEveryMs, onChange: (app) => step({ paused: app || undefined }) });
  try {
    const r = await job.promise, bad = r.results.find((x) => x.status === 'failed');
    source.keepProxies(r.results.filter((x) => x.proxy));
    return { made: r.made, reused: r.reused, found: r.found, failed: r.failed, left: r.remaining, problem: bad ? `${bad.name}: ${String(bad.error).slice(0, 200)}` : null };
  } finally { clearInterval(look); unwatch(); if (options.signal) options.signal.removeEventListener('abort', stop); }
}

/** What there is to see of a shoot: its tracks, and where each clip was put if it is synced. */
function shown(source, { state, name, skipped }, saved) {
  const rel = (p) => (source.root && toRelative(source.root, p)) || p;
  const rows = new Map((saved ? saved.synced.report.clips : []).map((c) => [c.path, c])), proxies = source.proxies(), removed = new Set((saved && saved.removed) || []);
  const places = new Map((saved ? saved.synced.report.devices : []).map((d) => [d.id, d])), ids = new Map((saved ? saved.synced.result.clips : []).map((c) => [c.path, c.deviceId]));
  return {
    id: source.id || null, name, folder: source.home, root: source.root, synced: !!saved,
    positions: state.positions ? { file: state.positions.source, pairs: state.positions.pairs.length } : null,
    left_out: state.leftOut.map((c) => rel(c.path)), skipped: skipped.map((s) => ({ name: path.basename(s.path), track: s.track || '', reason: s.reason })),
    tracks: state.devices.map((d) => {
      const at = d.clips.length ? places.get(ids.get(d.clips[0].path)) : null;
      return {
        name: d.name, kind: d.type === 'audio' ? 'sound' : 'camera', offset: d.offset || '', ...(at ? { placed_by: at.lockMethod } : {}), proxies: d.clips.filter((c) => proxies[c.path]).length,
        clips: d.clips.map((c) => {
          const r = rows.get(c.path), round = (x, n) => (x == null ? undefined : Math.round(x * n) / n);
          return { file: rel(c.path), seconds: round(c.duration, 100), timecode: c.timecode || undefined, proxy: (proxies[c.path] && rel(proxies[c.path])) || undefined,
            ...(r ? { status: r.status, check: r.uncertain || undefined, time: r.timelineTime || undefined, off: round(r.residual, 1000), matched: r.matchedTo || undefined, score: round(r.score, 1000), note: r.reason || undefined, taken_out: removed.has(c.path) || undefined } : {}) };
        }),
      };
    }),
  };
}

/**
 * folder: the folder, or nothing with options.shoot or options.newShoot.
 * options:
 *   editors      which to export for (default: all three); [] syncs without exporting
 *   multicam     also write the multicam timelines (default: true). With them switched off (features.js)
 *                they are left out, and asking for autoCut gets a note and the plain timelines
 *   autoCut      cut them too, changing camera in the pauses (default: false)
 *   premiereYear the Premiere the person edits with (default: worked out)
 *   again        sync even when the shoot already holds an up-to-date sync
 *   moves        tracks and clips to move by hand once it is synced, from readMove() (moves.js). Kept with the sync
 *   keep         keep the sync in a folder that isn't a shared shoot too, for its next export, move or review video
 *   shoot        the id of one of AnySync's own shoots, in projectsDir, in place of the folder
 *   newShoot     { name, folders }: make one first, of the footage in those folders
 *   addFolders   folders whose footage is added to it first, as tracks of their own. Only for AnySync's own
 *   changes      changes to its tracks first, for changeTracks() (arrange.js). Kept, for every later sync
 *   positions    a timeline that was synced already, whose positions are kept and used from now on, or 'none' to forget those
 *   show         only make those changes and say what the shoot has, as "shoot" in the answer. Nothing is synced or exported
 *   proxies      '1080' | '720' | '540' | 'half' | 'quarter': only make the cameras' proxies, and say so as "proxies"
 *   pauseFile    proxies wait while there is a file there
 *   review       { size: '540' | '720' | '1080', sequence: 'tight' | 'full' }: also make the review video
 *   cacheDir, appVersion, studioDir
 *   openShoot    the folder open in AnySync's window, or null
 *   onStep       gets { step: 'sync' | 'conform' | 'review' | 'proxies', progress: 0..1, paused?: app id, held?: true, left?: seconds }
 *   signal       AbortSignal: stops cleanly
 * Returns { result: 'ready' | 'check' | 'stopped', notes: [text], files: [paths], timings: [text],
 *   tracks: [{ name, kind: 'camera' | 'sound', clips, synced, seconds }], review: path | null }. Never throws.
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
  let reviewing = null;
  const onAbort = () => { if (reviewing) reviewing.cancel(); gate.stop(); };
  if (options.signal) options.signal.addEventListener('abort', onAbort);
  try {
    const resolved = options.newShoot || options.shoot ? null : path.resolve(folder);
    for (const dir of [resolved, ...((options.newShoot && options.newShoot.folders) || []), ...(options.addFolders || [])].filter(Boolean)) {
      if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return stop(`There is no folder at ${dir}.`);
      if (isCard(dir)) return stop('That is a camera\'s memory card, which is only ever read. Copy it into a shoot folder first.');
    }
    let made = options.shoot;
    if (options.newShoot) {
      step({});
      made = (await shoots.makeShoot(options.projectsDir, options.newShoot.name, options.newShoot.folders.map((f) => path.resolve(f)), (p) => step({ progress: 0.05 * p }))).project.id;
    }
    const source = made ? shootSource(made, options) : folderSource(resolved, options);
    const { root, outDir } = source;
    const same = (a, b) => (process.platform === 'linux' ? a === b : a.toLowerCase() === b.toLowerCase());
    if (options.openShoot && root && !options.newShoot && !(options.show && !options.changes && !options.positions && !options.addFolders) && same(path.resolve(options.openShoot), path.resolve(root))) return stop('This shoot is open in AnySync. Close it there first.');
    const free = options.show ? null : freeBytes(outDir || root);
    if (free != null && free < NEEDS_BYTES) return stop(`Not enough space: ${Math.round(free / 1e6)} MB free, ${NEEDS_BYTES / 1e6} MB needed.`);

    if (!options.show && !options.proxies) {
      unwatch = await watchBusy(gate, { dir: options.studioDir, everyMs: options.busyEveryMs, onChange: (app) => step({ paused: app || undefined }) });
      step({});
      await gate.wait();
    }
    const open = await source.open((p) => step({ progress: 0.05 * p }));
    if (stopping()) return stop('Stopped before it finished.');
    if (options.addFolders || options.changes || options.positions) {
      if (options.addFolders) {
        if (!source.id) return stop('Footage from other folders can only be added to a shoot of AnySync\'s own.');
        const more = await shoots.tracksIn(options.addFolders.map((f) => path.resolve(f)), open.state.devices);
        if (!more.found) return stop('No video or audio files that aren\'t in the shoot already were found in there.');
        open.state = { ...open.state, devices: more.devices };
        open.added = more.skipped;
      }
      if (options.changes) open.state = arrange.changeTracks(open.state, options.changes, root);
      if (options.positions) open.state = { ...open.state, positions: options.positions === 'none' ? null : arrange.positionsFrom(path.resolve(options.positions), open.state) };
      source.keepTracks(open.state, { skipped: open.added });
      if (open.added) open.skipped = [...open.skipped, ...open.added];
      const odd = open.state.positions && options.positions ? open.state.positions.contradictions.length : 0;
      if (odd) notes.push(`${odd} pair${odd > 1 ? 's' : ''} of clips in that timeline disagree with themselves. The middle value is used.`);
    }
    if (options.show) return { result: 'ready', notes, files: [], shoot: shown(source, open, source.saved()) };
    if (open.note) notes.push(open.note);
    if (!open.state.devices.length) return stop('No video or audio files were found in that folder.');
    if (options.proxies) {
      if (!open.state.devices.some((d) => d.type === 'camera')) return stop('There are no camera clips there to make proxies of.');
      step({ step: 'proxies', progress: 0 });
      const proxies = await makeProxies(source, open.state, options, step);
      if (stopping()) return { ...stop('Stopped before every proxy was made. The finished ones are kept, and the next time only the others are made.'), proxies };
      if (proxies.failed) notes.push(`${proxies.failed} clip${proxies.failed > 1 ? 's' : ''} got no proxy. ${proxies.problem}`);
      return { result: proxies.failed ? 'check' : 'ready', notes, files: [], proxies };
    }
    for (const s of open.skipped) notes.push(`${path.basename(s.path)}${s.track ? ` (${s.track})` : ''} ${s.clip ? `is ${s.reason}: it is only on the "All clips" timeline` : `was left out: ${s.reason}`}`);

    const saved = options.again ? null : source.saved();
    let synced, removed = source.removed ? source.removed() : [];   // clips taken out on the Timeline tab stay out
    if (saved) ({ synced, removed } = saved);
    else {
      synced = await engine.sync(arrange.toSync(open.state, open.name, open.skipped), {
        cacheDir: options.cacheDir, gate, signal: options.signal,
        onProgress: (p) => step({ progress: p.step === 1 ? 0.05 + 0.75 * (p.fraction || 0) : 0.8 + 0.05 * ((p.step || 2) - 2) }),
      });
      if (stopping()) return stop('Stopped before it finished. What was already listened to is kept.');
      source.keepSync(synced, removed);
    }
    if (options.moves && options.moves.length) {
      synced = applyMoves(synced, options.moves);
      const kept = source.keepSync(synced, removed);
      if (!kept && !source.shared) notes.push('This folder isn\'t a shared shoot, so the move is in these timelines only. Syncing again starts without it.');
    }
    step({ progress: 1 });

    const { report } = synced;
    notes.push(...report.warnings);
    const unsynced = report.clips.filter((c) => c.status === 'unsynced');
    for (const d of new Set(unsynced.map((c) => c.device))) {
      const n = unsynced.filter((c) => c.device === d).length;
      notes.push(`${d}: ${n} clip${n > 1 ? 's' : ''} could not be synced. ${n > 1 ? 'They are' : 'It is'} on the "All clips" timeline, where the clock says`);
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
      const out = engine.exportAll(synced, outDir, {
        premiere: on.premiere || on.resolve, finalcut: on.finalcut, report: true, multicam, projects: { ...on, template: null, premiereYear: options.premiereYear },
      }, source.proxies(), { removed });
      files = out.files;
      for (const f of out.projects.earlierSync) notes.push(`Open ${path.basename(out.projects.premiere)} in Premiere. ${path.basename(f)} has an earlier sync in it, and was left as it was in case somebody has worked in it`);
      if (out.multicamSkipped) notes.push('No multicam timelines: two cameras were never confirmed rolling at the same time.');
      step({ progress: 1 });
    }
    let review = null;
    if (options.review) {
      if (!saved && !editors.length) notes.push('It was synced afresh for this, and no timelines were made. Sync it to make them.');
      await gate.wait();
      if (stopping()) return stop('Stopped before the review video was made. The sync is kept.');
      const { timelines } = engine.applyEdits(synced, { removed });
      const sequence = options.review.sequence === 'full' ? 'full' : 'tight';
      const seq = timelines.sequences.find((s) => s.key === sequence) || timelines.sequences[0];
      const seconds = seq ? Math.max(0, ...seq.items.map((i) => i.startF + i.durF)) / timelines.rate.fps : 0;
      const out = path.join(outDir, 'Review videos', `${engine.safeName(timelines.projectName)} - ${sequence === 'full' ? 'Full day' : 'Tight'} review.mp4`);
      const needs = seconds * REVIEW_BYTES[options.review.size];
      for (const dir of [os.tmpdir(), out]) {
        const room = freeBytes(dir);
        if (room != null && room < needs) { notes.push(`The review video wasn't made: it needs about ${(needs / 1e9).toFixed(1)} GB free while it is made, and there is ${(room / 1e9).toFixed(1)} GB where ${dir === out ? 'the footage is' : 'this machine keeps temporary files'}.`); return { ...stop('The sync and timelines are kept.'), files }; }
      }
      step({ step: 'review', progress: 0 });
      reviewing = engine.renderReview(timelines, { sequence, size: options.review.size, out, gate, proxies: source.proxies() }, (e) => {
        if (e.type === 'progress') step({ progress: e.fraction, left: e.joining ? undefined : e.etaSeconds || undefined });
      });
      if (stopping()) reviewing.cancel();
      try { review = (await reviewing.promise).out; }
      catch (e) { return { ...stop(stopping() ? 'Stopped before the review video was finished. The sync and timelines are kept.' : `The review video couldn't be made: ${(e && e.message) || e}. The sync and timelines are kept.`), files }; }
      files = [...files, review];
      step({ progress: 1, left: undefined });
    }
    const tracks = synced.result.devices.map((d) => {
      const clips = synced.result.clips.filter((c) => c.deviceId === d.id && c.status !== 'short'), lost = unsynced.filter((c) => c.deviceId === d.id).length;
      return { name: d.name, kind: d.type === 'audio' ? 'sound' : 'camera', clips: clips.length, synced: Math.max(0, clips.length - lost), seconds: Math.round(clips.reduce((s, c) => s + (c.duration || 0), 0)) };
    });
    // a mic test that was too short is worth a note, but nobody has to look at it
    const broken = open.skipped.some((s) => !s.short);
    const check = broken || open.note || unsynced.length || report.uncertain || report.warnings.length;
    return { result: check ? 'check' : 'ready', notes, files, tracks, review, timings: saved ? [] : report.timings.map((t) => `${t.label}: ${t.text}${t.note ? ` (${t.note})` : ''}`) };
  } catch (e) {
    return stop(stopping() ? 'Stopped before it finished.' : String((e && e.message) || e));
  } finally {
    unwatch();
    if (options.signal) options.signal.removeEventListener('abort', onAbort);
  }
}

module.exports = { runShoot, isCard, EDITORS, REVIEW_SIZES };
