'use strict';
/* AnySync interface. All media work happens in the main process; this file only
   holds the track layout the user arranges and draws the results. */
const api = window.anysync;
const $ = (sel, el = document) => el.querySelector(sel);
const $$ = (sel, el = document) => [...el.querySelectorAll(sel)];
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

const state = {
  name: '',
  root: null,
  devices: [],        // { id, name, type: 'camera'|'audio', clips: [], open, manualText }
  anchors: null,
  synced: null,       // { report, sequences, rate }
  stale: false,
  selected: new Set(),
  filter: 'all',
  zoom: 1,
  lastOutDir: null,
  proxy: null,        // { running, fraction, done, total, encoder, hardware, summary }
  proxyStatus: new Map(), // original path -> { status, proxy, error }
  delivery: null,     // { running, fraction, summary, root }
  review: null,       // { running, fraction, out, summary }
  pendingReview: null, // review to render once a delivery finishes
  cloud: [],
  deliverDest: null,  // chosen destination folder
};
const PROXY_DEFAULTS = { auto: true, resolution: '1080', codec: 'h264', quality: 'balanced', location: 'beside', folder: null, hardware: true, useExisting: true, existingFolder: null };
function loadProxySettings() {
  try { return Object.assign({}, PROXY_DEFAULTS, JSON.parse(localStorage.getItem('anysync.proxy') || '{}')); } catch (_) { return { ...PROXY_DEFAULTS }; }
}
let proxySettings = loadProxySettings();
const saveProxySettings = () => localStorage.setItem('anysync.proxy', JSON.stringify(proxySettings));
// H.265 proxies are only offered when this computer's player can play them
const canPlayHevc = !!document.createElement('video').canPlayType('video/mp4; codecs="hvc1.1.6.L93.B0"');
if (!canPlayHevc && proxySettings.codec === 'hevc') proxySettings.codec = 'h264';
let localId = 1;

// ---------- helpers
function dur(sec) {
  sec = Math.round(sec);
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}
function timeOfDay(epoch, withSeconds = true) {
  if (epoch == null) return '';
  const d = new Date(epoch * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}${withSeconds ? ':' + p(d.getSeconds()) : ''}`;
}
/** "7:30:00.5", "-459", "1:20" -> seconds, or null */
function parseOffset(text) {
  const t = String(text || '').trim();
  if (!t) return null;
  const m = /^([+-])?\s*(?:(\d+):)?(?:(\d+):)?(\d+(?:\.\d+)?)$/.exec(t);
  if (!m) return NaN;
  const parts = [m[2], m[3]].filter((x) => x != null).map(Number);
  let sec = Number(m[4]);
  if (parts.length === 2) sec += parts[0] * 3600 + parts[1] * 60;
  else if (parts.length === 1) sec += parts[0] * 60;
  return m[1] === '-' ? -sec : sec;
}
let toastTimer = null;
function toast(message, info) {
  const el = $('#toast');
  el.textContent = message;
  el.classList.toggle('info', !!info);
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 7000);
}
function busy(stage, detail, fraction) {
  $('#progress').classList.remove('hidden');
  $('#progressStage').textContent = stage || 'Working';
  $('#progressDetail').textContent = detail || '';
  const bar = $('#progressBar');
  if (fraction == null) { bar.classList.add('indeterminate'); bar.style.width = ''; }
  else { bar.classList.remove('indeterminate'); bar.style.width = `${Math.round(Math.min(1, fraction) * 100)}%`; }
}
const idle = () => { $('#progress').classList.add('hidden'); renderSyncDetail(null); };
api.onProgress((p) => {
  if ($('#progress').classList.contains('hidden')) return;
  busy(p.stage, p.detail, p.fraction);
  renderSyncDetail(p);
});
/** "+7:30:00.04", "-7:39.20": a clock difference, signed */
function signedClock(sec) {
  const sign = sec < 0 ? '-' : '+';
  let t = Math.abs(sec);
  const h = Math.floor(t / 3600); t -= h * 3600;
  const m = Math.floor(t / 60); t -= m * 60;
  const ss = t.toFixed(2).padStart(5, '0');
  return h ? `${sign}${h}:${String(m).padStart(2, '0')}:${ss}` : `${sign}${m}:${ss}`;
}
function audioLength(sec) {
  sec = Math.round(sec || 0);
  const h = Math.floor(sec / 3600), m = Math.round((sec % 3600) / 60);
  return h ? `${h} h ${String(m).padStart(2, '0')} min` : `${Math.max(sec ? 1 : 0, m)} min`;
}
/** The sync waiting screen: steps, what has been heard, and each device's clock as it is found. */
function renderSyncDetail(p) {
  const box = $('#progressMore');
  const card = $('#progress .progress-card');
  if (!p || !p.steps) { box.innerHTML = ''; card.classList.remove('rich'); return; }
  card.classList.add('rich');
  let html = `<div class="steps">${p.steps.map((name, i) => `<div class="st ${i + 1 < p.step ? 'done' : i + 1 === p.step ? 'now' : ''}">${i + 1 < p.step ? '✓ ' : ''}${esc(name)}</div>`).join('')}</div>`;
  const L = p.listen;
  if (L) {
    html += `<div class="stats"><span><b>${L.clipsDone}</b> of ${L.clips} clips heard</span><span><b>${audioLength(L.audioDone)}</b> of ${audioLength(L.audioTotal)} of sound</span>` +
      (L.speed ? `<span>${Math.round(L.speed)}× real time</span>` : '') +
      (p.step === 1 && L.etaSeconds != null ? `<span>${esc(timeLeft(L.etaSeconds))}</span>` : '') +
      (L.fromCache ? `<span>${L.fromCache} remembered from an earlier sync</span>` : '') + `</div>`;
    if (L.last && p.step === 1) {
      const bars = (L.last.wave || []).map((v) => `<i style="height:${Math.max(6, Math.round(v * 100))}%"></i>`).join('');
      html += `<div class="heard"><div class="wave ${L.last.usable ? '' : 'mute'}">${bars}</div><div class="what"><b>${esc(L.last.name)}</b> · ${dur(L.last.seconds)}<br>${L.last.usable ? 'good sound for matching' : esc((L.last.note || 'no usable sound') + ': it will be placed by its clock or timecode')}</div></div>`;
    }
  }
  if (p.devices && p.devices.length && p.step > 1) {
    const ref = p.devices.find((d) => d.state === 'reference');
    html += `<table class="devs">${p.devices.map((d) => {
      let st;
      if (d.state === 'reference') st = `<span class="ok">Reference: every other device is lined up to this one</span>`;
      else if (d.state === 'locked') st = `<span class="ok">Found: clock ${esc(signedClock(d.offset - 0))} against ${esc(ref ? ref.name : 'the reference')}</span> <span class="muted">· ${esc(d.method || '')}</span>`;
      else if (d.state === 'searching') st = `<span class="now">Listening for a match…</span>`;
      else if (d.state === 'not found') st = `<span class="bad">No match found yet</span>`;
      else st = 'Waiting';
      return `<tr><td>${d.type === 'audio' ? '🎙' : '🎥'} ${esc(d.name)}</td><td>${d.clips} clip${d.clips === 1 ? "" : "s"}</td><td class="state">${st}</td></tr>`;
    }).join('')}</table>`;
  }
  const bg = state.proxy && state.proxy.running ? 'Proxies carry on in the background.' : '';
  html += `<div class="progress-foot"><span>${esc(bg)}</span><span>Running for ${esc(took(p.elapsedMs || 0))}</span></div>`;
  box.innerHTML = html;
}

async function guard(fn) {
  try { return await fn(); }
  catch (e) { idle(); toast(String(e && e.message ? e.message : e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')); return null; }
}

function changed() {
  if (state.synced) state.stale = true;
  render();
}
const deviceById = (id) => state.devices.find((d) => d.id === id);
const clipCount = () => state.devices.reduce((n, d) => n + d.clips.length, 0);

// ---------- actions on the track layout
function addDevices(devices, forceType) {
  for (const d of devices) {
    state.devices.push({ id: d.id || `local${localId++}`, name: d.name, type: forceType || d.type, clips: d.clips, open: false, manualText: '' });
  }
}
function newTrack(type, name, clips) {
  const d = { id: `local${localId++}`, name, type, clips, open: true, manualText: '' };
  state.devices.push(d);
  return d;
}
function takeClips(paths) {
  const want = new Set(paths);
  const taken = [];
  for (const d of state.devices) {
    const keep = [];
    for (const c of d.clips) (want.has(c.path) ? taken : keep).push(c);
    d.clips = keep;
  }
  return taken;
}
function pruneEmpty() {
  state.devices = state.devices.filter((d) => d.clips.length);
}
function sortClips(d) {
  d.clips.sort((a, b) => (a.clockStart || 0) - (b.clockStart || 0) || a.name.localeCompare(b.name));
}
function moveClipsTo(target, paths) {
  const clips = takeClips(paths).filter(Boolean);
  target.clips.push(...clips);
  sortClips(target);
  for (const p of paths) state.selected.delete(p);
  pruneEmpty();
}
function mergeDevices(fromId, intoId) {
  const from = deviceById(fromId), into = deviceById(intoId);
  if (!from || !into || from === into) return;
  into.clips.push(...from.clips);
  sortClips(into);
  state.devices = state.devices.filter((d) => d !== from);
}

// ---------- top-level commands
async function scanFolder() {
  const root = await api.pickFolder();
  if (!root) return;
  busy('Reading files', root, 0);
  const res = await guard(() => api.scan(root));
  idle();
  if (!res) return;
  state.root = root;
  state.devices = [];
  state.synced = null; state.stale = false; state.selected.clear();
  addDevices(res.devices);
  if (!state.name || state.nameAuto) { state.name = root.replace(/[\\/]+$/, '').split(/[\\/]/).pop(); state.nameAuto = true; $('#projectName').value = state.name; }
  render();
  if (proxySettings.auto) startProxies();
  if (!res.devices.length) toast('No video or audio files were found in that folder.');
  else if (res.skipped.length) toast(`${res.skipped.length} file${res.skipped.length > 1 ? 's were' : ' was'} skipped (too short, empty or unreadable).`, true);
}

/** Sorts what was dropped into folders and loose files (as paths on disk). */
function splitDrop(dt) {
  const dirs = [], files = [];
  const items = dt.items ? [...dt.items].filter((it) => it.kind === 'file') : [];
  [...(dt.files || [])].forEach((f, i) => {
    const p = api.pathFor(f);
    if (!p) return;
    const entry = items[i] && items[i].webkitGetAsEntry ? items[i].webkitGetAsEntry() : null;
    (entry && entry.isDirectory ? dirs : files).push(p);
  });
  return { dirs, files };
}
/** A dropped folder is scanned like Scan folder; loose files join the column they were dropped on. */
async function addDropped({ dirs, files }, type) {
  if (!dirs.length && !files.length) return;
  const fresh = !clipCount();
  let added = 0, skipped = 0;
  for (const dir of dirs) {
    busy('Reading files', dir, 0);
    const res = await guard(() => api.scan(dir));
    if (!res) continue;
    addDevices(res.devices);
    added += res.devices.length; skipped += res.skipped.length;
    if (!state.root) state.root = dir;
    if (fresh && (!state.name || state.nameAuto)) { state.name = dir.replace(/[\\/]+$/, '').split(/[\\/]/).pop(); state.nameAuto = true; $('#projectName').value = state.name; }
  }
  if (files.length) {
    busy('Reading files', '', 0);
    const res = await guard(() => api.probePaths(files));
    if (res) { addDevices(res.devices, type || undefined); added += res.devices.length; skipped += res.skipped.length; }
  }
  idle();
  if (!added) { toast('No video or audio files were found in what you dropped.'); return; }
  changed();
  if (skipped) toast(`${skipped} file${skipped > 1 ? 's were' : ' was'} skipped (too short, empty or unreadable).`, true);
  if (proxySettings.auto) startProxies();
}

async function importAnchors() {
  const file = await api.pickXml();
  if (!file) return;
  const a = await guard(() => api.readAnchors(file));
  if (!a) return;
  if (!a.pairs.length) { toast('That timeline has no overlapping clips from different files, so there is nothing to learn from it.'); return; }
  state.anchors = a;
  changed();
  if (a.contradictions.length) toast(`${a.contradictions.length} pair${a.contradictions.length > 1 ? 's' : ''} in that timeline disagree with themselves. The middle value will be used.`, true);
}

async function runSync() {
  if (!clipCount()) return;
  const manualOffsets = {};
  for (const d of state.devices) {
    const v = parseOffset(d.manualText);
    if (Number.isNaN(v)) { toast(`"${d.manualText}" on ${d.name} is not a time. Use seconds or H:MM:SS.`); return; }
    if (v != null) manualOffsets[d.id] = v;
  }
  busy('Starting', '', null);
  const project = {
    name: state.name || 'Untitled shoot',
    devices: state.devices.map((d) => ({ id: d.id, name: d.name, type: d.type, clips: d.clips })),
    anchors: state.anchors,
    manualOffsets,
  };
  const res = await guard(() => api.sync(project));
  idle();
  if (!res) return;
  state.synced = res; state.stale = false;
  showTab(res.report.counts.unsynced || res.report.warnings.length ? 'report' : 'timeline');
  render();
}

async function runExport() {
  const formats = { premiere: $('#fmtPremiere').checked, finalcut: $('#fmtFinalCut').checked, report: $('#fmtReport').checked };
  if (!formats.premiere && !formats.finalcut && !formats.report && !$('#fmtReview').checked) { toast('Tick at least one thing to export.'); return; }
  const dir = await api.pickOutDir(state.lastOutDir || state.root);
  if (!dir) return;
  const res = await guard(() => api.exportAll(dir, formats));
  if (!res) return;
  state.lastOutDir = dir;
  if ($('#fmtReview').checked) startReview(dir, $('#fmtReviewSeq').value, $('#fmtReviewSize').value);
  const box = $('#exportResult');
  box.innerHTML = `<div>Wrote ${res.files.length} file${res.files.length > 1 ? 's' : ''} in ${res.ms} ms:</div>` +
    res.files.map((f) => `<div><a data-file="${esc(f)}">${esc(f.split(/[\\/]/).pop())}</a></div>`).join('');
  const ps = state.proxy && state.proxy.summary;
  if (ps && (ps.made || ps.reused)) {
    box.innerHTML += `<div class="muted" style="margin-top:8px">Proxies: Final Cut attaches them automatically. In Resolve, select the clips and use Link Proxy Media. In Premiere, select the clips, choose Proxy > Attach Proxies and point it at the first proxy.</div>`;
  }
}

// ---------- proxies
function allVideoClips() {
  const out = [];
  for (const d of state.devices) for (const c of d.clips) if (c.kind === 'video') out.push({ ...c, deviceName: d.name });
  return out;
}
async function startProxies() {
  const clips = allVideoClips();
  if (!clips.length) { toast('There are no camera clips to make proxies for yet.', true); return; }
  if (proxySettings.location === 'folder' && !proxySettings.folder) { toast('Choose a folder for the proxies first.'); return; }
  state.proxy = { running: true, checking: { done: 0, total: clips.length }, fraction: 0, done: 0, total: clips.length, encoder: null, summary: null };
  renderProxyBar();
  await guard(() => api.startProxies(clips, proxySettings));
}
function encoderLabel(enc) {
  if (!enc) return '';
  if (/nvenc/.test(enc)) return 'NVIDIA graphics card';
  if (/qsv/.test(enc)) return 'Intel graphics';
  if (/amf/.test(enc)) return 'AMD graphics card';
  if (/videotoolbox/.test(enc)) return 'Apple media engine';
  return 'processor (no graphics card encoder found)';
}
// ---------- background jobs: one bar each, with a live still, time left, Pause and Stop
function timeLeft(sec) {
  if (sec == null || !isFinite(sec)) return '';
  if (sec < 50) return 'under a minute left';
  if (sec < 3600) return `about ${Math.max(1, Math.round(sec / 60))} min left`;
  return `about ${Math.floor(sec / 3600)} h ${Math.round((sec % 3600) / 60)} min left`;
}
const pct = (f) => `${Math.round(Math.min(1, f || 0) * 100)}%`;
const bits = (list) => list.filter(Boolean).join(' · ');
/** Draws one job bar. m: null to hide, or { title, detail, fraction, sub, still, running, paused, busy }. */
function paintJob(kind, m) {
  const bar = $(`#${kind}Bar`);
  if (!m) { bar.classList.add('hidden'); return; }
  const K = kind[0].toUpperCase() + kind.slice(1);
  bar.classList.remove('hidden');
  bar.classList.toggle('done', !m.running);
  bar.classList.toggle('paused', !!m.running && !!m.paused);
  $(`#${kind}Text`).textContent = m.title || '';
  $(`#${kind}Detail`).textContent = m.detail || '';
  const fill = $(`#${kind}Fill`);
  fill.classList.toggle('indeterminate', !!m.busy && !m.paused);
  fill.style.width = m.busy ? '' : pct(m.fraction);
  $(`#${kind}SubFill`).style.width = m.sub == null ? '0%' : pct(m.sub);
  const img = $(`#${kind}Still`);
  const show = !!m.running && !!m.still;
  img.classList.toggle('hidden', !show);
  if (show && img.dataset.src !== m.still) { img.src = m.still; img.dataset.src = m.still; }
  if (show) img.title = m.stillName || '';
  const pause = $(`#btn${K}Pause`);
  pause.classList.toggle('hidden', !m.running);
  pause.textContent = m.paused ? 'Resume' : 'Pause';
  $(`#btn${K}Cancel`).textContent = m.running ? 'Stop' : 'Hide';
}
async function togglePause(job, call, what) {
  if (!job || !job.running || job.pausing) return;
  job.pausing = true;
  const want = !job.paused;
  const ok = await guard(() => call(want));
  job.pausing = false;
  if (ok) job.paused = want;
  else if (ok === false) toast(`${what} could not be ${want ? 'paused' : 'resumed'} on this computer. Stop still works.`);
}

api.onProxyEvent((ev) => {
  const p = state.proxy || (state.proxy = { running: true, fraction: 0, done: 0, total: 0 });
  if (ev.type === 'checking') p.checking = { done: ev.done, total: ev.total };
  else if (ev.type === 'start') {
    p.checking = null; p.encoder = ev.encoder; p.total = ev.total; p.toMake = ev.toMake; p.reused = ev.reused; p.found = ev.found; p.made = 0;
    if (ev.found) toast(`Found ${ev.found} prox${ev.found > 1 ? 'ies' : 'y'} already made by your editor or camera. ${ev.found > 1 ? 'They' : 'It'} will be used as ${ev.found > 1 ? 'they are' : 'it is'}${ev.toMake ? `, and ${ev.toMake} will be made` : ''}.`, true);
  } else if (ev.type === 'progress') { p.fraction = ev.fraction; p.done = ev.done; p.total = ev.total; p.made = ev.made; p.toMake = ev.toMake; p.current = ev.current; p.speed = ev.speed; p.eta = ev.etaSeconds; p.paused = ev.paused; }
  else if (ev.type === 'still') { p.still = ev.data; p.stillName = ev.name; }
  else if (ev.type === 'paused') p.paused = true;
  else if (ev.type === 'resumed') p.paused = false;
  else if (ev.type === 'clip') {
    state.proxyStatus.set(ev.result.path, ev.result);
    renderTracks();
  } else if (ev.type === 'done') {
    p.running = false; p.paused = false; p.summary = ev.summary; p.fraction = 1; p.checking = null;
    if (ev.summary.failed) toast(`${ev.summary.failed} prox${ev.summary.failed > 1 ? 'ies' : 'y'} could not be made. See the Report tab.`);
    renderReport();
  } else if (ev.type === 'error') { p.running = false; p.error = ev.message; toast('Proxies stopped: ' + ev.message); }
  renderProxyBar();
});
function renderProxyBar() {
  const p = state.proxy;
  if (!p) return paintJob('proxy', null);
  const via = p.encoder ? `using the ${encoderLabel(p.encoder)}` : '';
  const had = (p.reused || 0) + (p.found || 0);
  if (p.running && p.checking) {
    return paintJob('proxy', { running: true, busy: !p.checking.done, fraction: p.checking.total ? p.checking.done / p.checking.total : 0,
      title: `Proxies: checking which already exist · ${p.checking.done} of ${p.checking.total} clips`, detail: 'Proxies run in the background. You can press Sync at any time.' });
  }
  if (p.running) {
    const cur = (p.current || []).map((c) => (c.stage === 'finishing' ? `${c.name} finishing file${c.fraction ? ' ' + pct(c.fraction) : ''}` : `${c.name} ${pct(c.fraction)}`)).join(', ');
    return paintJob('proxy', { running: true, paused: p.paused, fraction: p.fraction, sub: p.current && p.current[0] ? p.current[0].fraction : null, still: p.still, stillName: p.stillName,
      title: `${p.paused ? 'Proxies paused' : 'Making proxies in the background'} · ${p.made || 0} of ${p.toMake != null ? p.toMake : p.total} made · ${pct(p.fraction)}`,
      detail: bits([cur, p.paused ? '' : p.speed ? `${p.speed >= 10 ? Math.round(p.speed) : p.speed.toFixed(1)}× real time` : '', p.paused ? '' : timeLeft(p.eta),
        had ? `${had} already existed` : '', via, state.synced ? '' : 'you can Sync while this runs']) });
  }
  if (p.summary) {
    const s = p.summary;
    const there = s.reused + (s.found || 0);
    return paintJob('proxy', { running: false, fraction: 1,
      title: s.cancelled ? `Proxies stopped: ${s.made} made, ${there} already there, ${s.remaining || 0} still to do. Make proxies again to carry on.`
        : `Proxies ready: ${s.made} made, ${there} already there${s.found ? ` (${s.found} from your editor or camera)` : ''}${s.failed ? `, ${s.failed} failed` : ''} · ${took(s.ms)}${s.made && via ? ' · ' + via : ''}` });
  }
  paintJob('proxy', { running: false, fraction: 0, title: 'Proxies stopped' + (p.error ? ': ' + p.error : '') });
}
function openProxyPanel() {
  $('#pxAuto').checked = proxySettings.auto;
  $('#pxRes').value = proxySettings.resolution;
  $('#pxCodec').value = proxySettings.codec;
  $('#pxQuality').value = proxySettings.quality;
  $('#pxHardware').checked = proxySettings.hardware;
  $('#pxExisting').checked = proxySettings.useExisting !== false;
  showExistingFolder();
  $$('input[name=pxLoc]').forEach((r) => { r.checked = r.value === proxySettings.location; });
  $('#pxFolder').textContent = proxySettings.folder || '';
  const hevc = $('#pxCodec option[value=hevc]');
  hevc.disabled = !canPlayHevc;
  $('#pxNote').textContent = canPlayHevc ? 'Proxies keep each clip\'s file name, frame rate, timecode and audio channels, so editors can attach them.'
    : 'H.265 is turned off because this computer cannot play it in the viewer. Proxies keep each clip\'s file name, frame rate, timecode and audio channels, so editors can attach them.';
  $('#proxyPanel').classList.remove('hidden');
}
function showExistingFolder() {
  $('#pxExistingFolder').textContent = proxySettings.existingFolder || '';
  $('#pxClearExisting').classList.toggle('hidden', !proxySettings.existingFolder);
}
function readProxyPanel() {
  proxySettings = {
    auto: $('#pxAuto').checked,
    resolution: $('#pxRes').value,
    codec: $('#pxCodec').value === 'hevc' && canPlayHevc ? 'hevc' : 'h264',
    quality: $('#pxQuality').value,
    hardware: $('#pxHardware').checked,
    location: ($$('input[name=pxLoc]').find((r) => r.checked) || {}).value || 'beside',
    folder: proxySettings.folder,
    useExisting: $('#pxExisting').checked,
    existingFolder: proxySettings.existingFolder || null,
  };
  saveProxySettings();
}

// ---------- delivery
function gb(bytes) {
  if (bytes == null) return '?';
  return bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.max(0.1, bytes / 1e6).toFixed(1)} MB`;
}
function deliveryOptions() {
  return {
    media: ($$('input[name=dlMedia]').find((r) => r.checked) || {}).value || 'proxies',
    audio: $('#dlAudio').checked,
    destination: state.deliverDest,
    folderName: $('#dlName').value.trim() || `${state.name || 'Shoot'} - delivery`,
  };
}
function renderDestinations() {
  const box = $('#dlDest');
  const rows = state.cloud.map((c) => `<label class="check tight"><input type="radio" name="dlDest" value="${esc(c.path)}" ${state.deliverDest === c.path ? 'checked' : ''}> ${esc(c.label)}</label><div class="dest-path">${esc(c.path)}</div>`);
  const custom = state.deliverDest && !state.cloud.some((c) => c.path === state.deliverDest) ? state.deliverDest : null;
  rows.push(`<label class="check tight"><input type="radio" name="dlDest" value="__other" ${custom ? 'checked' : ''}> Another folder <button class="btn small" id="dlPick">Choose</button></label>${custom ? `<div class="dest-path">${esc(custom)}</div>` : ''}`);
  if (!state.cloud.length) rows.unshift('<div class="muted small-text" style="margin-bottom:6px">No Google Drive, Dropbox or OneDrive folder was found. Install Google Drive for desktop or the Dropbox app and sign in, or pick any folder.</div>');
  box.innerHTML = rows.join('');
}
let planTimer = null;
async function refreshPlan() {
  clearTimeout(planTimer);
  planTimer = setTimeout(async () => {
    const box = $('#dlPlan');
    if (!state.deliverDest) { box.textContent = 'Choose where to upload to.'; $('#btnDeliverGo').disabled = true; return; }
    const plan = await guard(() => api.planDelivery(deliveryOptions()));
    if (!plan) return;
    const parts = [];
    if (plan.proxies) parts.push(`${plan.proxies} proxies`);
    if (plan.originals) parts.push(`${plan.originals} full camera files`);
    if (plan.audio) parts.push(`${plan.audio} sound files`);
    box.innerHTML = `<div><b>${plan.files} files, ${gb(plan.totalBytes)}</b>: ${parts.join(', ')}, plus timelines, report and read-me.</div>` +
      (plan.alreadyBytes ? `<div>${gb(plan.alreadyBytes)} is already there from an earlier delivery and will be skipped.</div>` : '') +
      `<div>Goes to ${esc(plan.root)}${plan.freeBytes != null ? ` (${gb(plan.freeBytes)} free)` : ''}</div>` +
      plan.warnings.map((w) => `<div class="warn">${esc(w)}</div>`).join('');
    $('#btnDeliverGo').disabled = plan.warnings.some((w) => w.startsWith('Not enough space'));
  }, 120);
}
async function openDeliverPanel() {
  state.cloud = (await guard(() => api.cloudFolders())) || [];
  if (!state.deliverDest && state.cloud.length) state.deliverDest = state.cloud[0].path;
  if (!$('#dlName').value) $('#dlName').value = `${state.name || 'Shoot'} - delivery`;
  renderDestinations();
  $('#deliverPanel').classList.remove('hidden');
  refreshPlan();
}
async function startDelivery() {
  const opts = deliveryOptions();
  if (!opts.destination) { toast('Choose where to upload to.'); return; }
  $('#deliverPanel').classList.add('hidden');
  state.pendingReview = $('#dlReview').checked ? { sequence: $('#dlReviewSeq').value, size: $('#dlReviewSize').value } : null;
  state.delivery = { running: true, fraction: 0, summary: null, root: null, service: (state.cloud.find((c) => c.path === opts.destination) || {}).service || null };
  renderDeliverBar();
  await guard(() => api.startDelivery(opts));
}
api.onDeliverEvent((ev) => {
  const d = state.delivery || (state.delivery = { running: true, fraction: 0 });
  if (ev.type === 'start') { d.root = ev.root; d.totalBytes = ev.totalBytes; }
  else if (ev.type === 'progress') { d.fraction = ev.fraction; d.bytes = ev.bytes; d.totalBytes = ev.totalBytes; d.current = ev.current; d.bps = ev.bytesPerSecond; d.eta = ev.etaSeconds; d.paused = ev.paused; d.copied = ev.copied; d.skipped = ev.skipped; d.files = ev.files; }
  else if (ev.type === 'still') { d.still = ev.data; d.stillName = ev.name; }
  else if (ev.type === 'paused') d.paused = true;
  else if (ev.type === 'resumed') d.paused = false;
  else if (ev.type === 'done') {
    d.running = false; d.paused = false; d.summary = ev.summary; d.fraction = 1;
    if (ev.summary.failed.length) toast(`${ev.summary.failed.length} file${ev.summary.failed.length > 1 ? 's' : ''} could not be copied: ${ev.summary.failed[0].error}`);
    else if (!ev.summary.cancelled) toast(shareHint(d.service), true);
    if (!ev.summary.cancelled && state.pendingReview) { startReview(ev.summary.root, state.pendingReview.sequence, state.pendingReview.size); state.pendingReview = null; }
  } else if (ev.type === 'error') { d.running = false; d.error = ev.message; toast('Delivery stopped: ' + ev.message); }
  renderDeliverBar();
});
function shareHint(service) {
  if (service === 'Google Drive') return 'Delivery is in your Google Drive folder and uploading now. To send it, right-click the folder in Google Drive, choose Share, then Copy link.';
  if (service === 'Dropbox') return 'Delivery is in your Dropbox folder and uploading now. To send it, right-click the folder and choose Copy Dropbox link.';
  if (service === 'OneDrive') return 'Delivery is in your OneDrive folder and uploading now. To send it, right-click the folder and choose Share.';
  return 'Delivery is ready.';
}
function renderDeliverBar() {
  const d = state.delivery;
  if (!d) return paintJob('deliver', null);
  $('#btnDeliverOpen').classList.toggle('hidden', d.running || !d.root);
  const where = d.service ? ` to ${d.service}` : '';
  if (d.running) {
    return paintJob('deliver', { running: true, paused: d.paused, fraction: d.fraction, sub: d.current ? d.current.fraction : null, still: d.still, stillName: d.stillName,
      title: `${d.paused ? 'Delivery paused' : 'Delivering' + where} · ${gb(d.bytes || 0)} of ${gb(d.totalBytes || 0)} · ${pct(d.fraction)}`,
      detail: bits([d.current ? `${d.current.name} ${pct(d.current.fraction)}` : '', d.files ? `file ${Math.min(d.files, (d.copied || 0) + (d.skipped || 0) + 1)} of ${d.files}` : '',
        d.paused || !d.bps ? '' : `${gb(d.bps)}/s`, d.paused ? '' : timeLeft(d.eta)]) });
  }
  if (d.summary) {
    const s = d.summary;
    return paintJob('deliver', { running: false, fraction: 1, title: s.cancelled ? `Delivery stopped after ${gb(s.bytes)}. Deliver again to carry on where it left off.`
      : `Delivery ready${where}: ${s.copied} copied, ${s.skipped} already there${s.failed.length ? `, ${s.failed.length} failed` : ''} · ${took(s.ms)}${d.service ? ` · ${d.service} is uploading it` : ''}` });
  }
  paintJob('deliver', { running: false, fraction: 0, title: 'Delivery stopped: ' + (d.error || '') });
}

// ---------- review video
async function startReview(dir, sequence, size) {
  state.review = { running: true, fraction: 0, out: null, summary: null };
  renderReviewBar();
  const out = await guard(() => api.startReview({ dir, sequence, size }));
  if (out) state.review.out = out; else state.review = null;
  renderReviewBar();
}
api.onReviewEvent((ev) => {
  const r = state.review || (state.review = { running: true, fraction: 0 });
  if (ev.type === 'start') { r.seconds = ev.seconds; r.sequence = ev.sequence; }
  else if (ev.type === 'progress') { r.fraction = ev.fraction; r.joining = !!ev.joining; if (ev.position) { r.position = ev.position; r.length = ev.length; r.piece = ev.piece; r.pieces = ev.pieces; r.speed = ev.speed; r.eta = ev.etaSeconds; } if (ev.paused != null) r.paused = ev.paused; }
  else if (ev.type === 'still') { r.still = ev.data; r.stillName = ev.name; }
  else if (ev.type === 'paused') r.paused = true;
  else if (ev.type === 'resumed') r.paused = false;
  else if (ev.type === 'done') { r.running = false; r.paused = false; r.summary = ev.summary; r.out = ev.summary.out; r.fraction = 1; }
  else if (ev.type === 'error') { r.running = false; r.error = ev.message; if (ev.message !== 'cancelled') toast('Review video stopped: ' + ev.message); }
  renderReviewBar();
});
function renderReviewBar() {
  const r = state.review;
  if (!r) return paintJob('review', null);
  $('#btnReviewOpen').classList.toggle('hidden', r.running || !r.summary);
  if (r.running) {
    const name = `review video${r.sequence ? ' of ' + r.sequence : ''}`;
    if (r.joining) return paintJob('review', { running: true, paused: r.paused, busy: true, title: `Review video: joining the pieces`, detail: 'Nearly done.' });
    return paintJob('review', { running: true, paused: r.paused, fraction: r.fraction, still: r.still, stillName: r.stillName,
      title: `${r.paused ? 'Paused: ' + name : 'Rendering ' + name} · ${r.position ? `${r.position} of ${r.length} · ` : ''}${pct(r.fraction)}`,
      detail: bits([r.pieces ? `piece ${r.piece} of ${r.pieces}` : '', r.paused || !r.speed ? '' : `${r.speed >= 10 ? Math.round(r.speed) : r.speed.toFixed(1)}× real time`, r.paused ? '' : timeLeft(r.eta)]) });
  }
  if (r.summary) return paintJob('review', { running: false, fraction: 1, title: `Review video ready: ${r.summary.out.split(/[\\/]/).pop()} · ${dur(r.summary.seconds)} long · rendered in ${took(r.summary.ms)}` });
  paintJob('review', { running: false, fraction: 0, title: r.error === 'cancelled' ? 'Review video stopped.' : `Review video stopped: ${r.error || ''}` });
}

// ---------- rendering
function showTab(name) {
  $$('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === name));
  $$('.view').forEach((v) => v.classList.toggle('active', v.id === 'view-' + name));
}

function render() {
  $('#btnSync').disabled = !clipCount();
  $('#btnSync').textContent = state.synced && !state.stale ? 'Sync again' : 'Sync';
  $('#btnExport').disabled = !state.synced || state.stale;
  $('#btnDeliver').disabled = !state.synced || state.stale;
  const s = $('#statusLine');
  if (!clipCount()) s.textContent = '';
  else if (state.stale) s.innerHTML = '<span class="warn">Tracks changed since the last sync. Sync again before exporting.</span>';
  else if (state.synced) {
    const c = state.synced.report.counts;
    s.textContent = `${c.confirmed || 0} confirmed · ${c.estimated || 0} estimated · ${c.slowmo || 0} slow motion · ${c.unsynced || 0} unsynced`;
  } else s.textContent = `${state.devices.length} tracks · ${clipCount()} clips · not synced yet`;
  renderTracks();
  renderTimeline();
  renderReport();
}

function statusOf(path) {
  if (!state.synced || state.stale) return null;
  if (!state.statusMap || state.statusMapFor !== state.synced) {
    state.statusMap = new Map(state.synced.report.clips.map((c) => [c.path, c]));
    state.statusMapFor = state.synced;
  }
  return state.statusMap.get(path) || null;
}

function renderTracks() {
  const view = $('#view-tracks');
  const scroll = view.scrollTop;
  const zone = (type, title, hint) => {
    const list = state.devices.filter((d) => d.type === type);
    const cards = list.map((d, i) => card(d, i + 1, type)).join('');
    return `<div class="zone ${type}" data-zone="${type}"><h2>${title}</h2><div class="hint">${hint}</div>${cards ||
      `<div class="empty">Drop ${type === 'camera' ? 'camera folders or video files' : 'recorder folders or audio files'} here</div>`}</div>`;
  };
  const a = state.anchors;
  const anchorNote = a ? `<div class="anchor-note"><div class="grow"><b>Using your synced timeline.</b> ${a.pairs.length} pair${a.pairs.length > 1 ? 's' : ''} of clips from ${esc(a.source.split(/[\\/]/).pop())} will stay exactly where you put them, and the rest is worked out from them.</div><button class="btn small" data-act="clear-anchors">Remove</button></div>` : '';
  const dropHint = clipCount() ? '' : '<div class="drop-hint">Drop your whole shoot folder anywhere on this window, or press Scan folder.</div>';
  view.innerHTML = anchorNote + dropHint + `<div class="zones">` +
    zone('camera', 'Cameras', 'One track per camera. V1 is the first camera in this list, V2 the second, and so on.') +
    zone('audio', 'Audio', 'One track per recorder or microphone, below the camera audio.') + `</div>`;
  view.scrollTop = scroll;
}

function card(d, n, type) {
  const total = d.clips.reduce((s, c) => s + c.duration, 0);
  const model = (d.clips.find((c) => c.model) || {}).model;
  const sel = d.clips.filter((c) => state.selected.has(c.path)).length;
  let body = '';
  if (d.open) {
    const rows = d.clips.map((c) => {
      const st = statusOf(c.path);
      return `<div class="clip ${state.selected.has(c.path) ? 'sel' : ''}" draggable="true" data-clip="${esc(c.path)}" title="${esc(c.path)}">
        <input type="checkbox" data-act="select" ${state.selected.has(c.path) ? 'checked' : ''} aria-label="Select ${esc(c.name)}">
        <span class="n">${esc(c.name)}${proxyMark(c)}</span>
        <span class="m">${dur(c.duration)}</span>
        <span class="m">${timeOfDay(c.clockStart)}</span>
        <span class="m">${esc(c.timecode || '')}</span>
        <span>${st ? `<span class="badge ${st.status}">${labelOf(st.status)}</span>` : c.kind === 'video' ? `<button class="pill ${c.slowMotion ? 'on' : ''}" data-act="slowmo" title="Slow-motion clips are not synced. They go in their own sequence.">Slow-mo</button>` : ''}</span>
      </div>`;
    }).join('');
    body = `<div class="card-body">
      <div class="clip-tools">
        <span>${sel ? `${sel} selected` : 'Tick clips to move them'}</span>
        <button class="btn small" data-act="split" ${sel ? '' : 'disabled'}>Move to a new track</button>
        <span style="margin-left:auto" title="Only needed when AnySync cannot find this device. Positive means this device's clock is behind the first camera.">Clock is behind by</span>
        <input type="text" data-act="manual" value="${esc(d.manualText)}" placeholder="auto" aria-label="Clock offset for ${esc(d.name)}">
      </div>
      <div class="clips">${rows}</div>
    </div>`;
  }
  return `<div class="card" data-device="${d.id}">
    <div class="card-head">
      <span class="grip" draggable="true" data-drag-device="${d.id}" title="Drag onto another track to merge, or into the other column to change its type">⠿</span>
      <span class="track-no">${type === 'camera' ? 'V' : 'A'}${n}</span>
      <input class="card-name" data-act="rename" value="${esc(d.name)}" spellcheck="false" aria-label="Track name">
      <span class="card-meta">${d.clips.length} clip${d.clips.length > 1 ? 's' : ''} · ${dur(total)}${model ? ' · ' + esc(model) : ''}</span>
      <span class="card-tools">
        <button class="btn small ghost" data-act="up" title="Move up">↑</button>
        <button class="btn small ghost" data-act="down" title="Move down">↓</button>
        <button class="btn small" data-act="toggle">${d.open ? 'Hide clips' : 'Show clips'}</button>
        <button class="btn small ghost" data-act="remove" title="Remove this track from the project (files are not touched)">✕</button>
      </span>
    </div>${body}</div>`;
}

function proxyMark(c) {
  const p = state.proxyStatus.get(c.path);
  if (!p) return '';
  if (p.proxy) return `<span class="px" title="${p.status === 'found' ? 'Existing proxy found' : 'Proxy'}: ${esc(p.proxy)}">PROXY</span>`;
  if (p.status === 'failed') return `<span class="px failed" title="${esc(p.error || '')}">NO PROXY</span>`;
  return '';
}
const labelOf = (s) => ({ confirmed: 'Confirmed', estimated: 'Estimated', slowmo: 'Slow motion', unsynced: 'Unsynced' }[s] || s);

function renderTimeline() {
  const view = $('#view-timeline');
  if (!state.synced) { view.innerHTML = `<div class="empty">Nothing to show yet. Add your footage on the Tracks tab and press Sync.</div>`; return; }
  const rep = state.synced.report;
  const placed = rep.clips.filter((c) => c.start != null && (c.status === 'confirmed' || c.status === 'estimated'));
  const others = rep.clips.filter((c) => c.status === 'slowmo' || c.status === 'unsynced');
  let html = `<div class="tl-bar"><div class="legend"><span><i style="background:var(--green)"></i>Confirmed by audio</span><span><i style="background:var(--orange)"></i>Estimated from clock or timecode</span></div>
    <label style="margin-left:auto">Zoom <input type="range" id="zoom" min="1" max="40" step="1" value="${state.zoom}"></label></div>`;
  if (placed.length) {
    const t0 = Math.min(...placed.map((c) => c.start));
    const t1 = Math.max(...placed.map((c) => c.start + c.duration));
    const span = Math.max(1, t1 - t0);
    const pct = (t) => ((t - t0) / span) * 100;
    const devs = rep.devices.filter((d) => placed.some((c) => c.deviceId === d.id));
    const tickStep = [10, 30, 60, 120, 300, 600, 900, 1800, 3600].find((s) => span / s <= 10 * state.zoom) || 7200;
    let ticks = '';
    for (let t = Math.ceil(t0 / tickStep) * tickStep; t < t1; t += tickStep) ticks += `<div class="tick" style="left:${pct(t)}%">${timeOfDay(t, tickStep < 60)}</div>`;
    const lanes = devs.map((d) => `<div class="lane">${placed.filter((c) => c.deviceId === d.id).map((c) =>
      `<div class="blk ${c.status}" style="left:${pct(c.start)}%;width:${(c.duration / span) * 100}%" title="${esc(`${c.name}\n${labelOf(c.status)}: ${c.method}${c.matchedTo ? ' (' + c.matchedTo + ')' : ''}\nStarts ${c.timelineTime}, runs ${dur(c.duration)}${c.reason ? '\n' + c.reason : ''}`)}"></div>`).join('')}</div>`).join('');
    html += `<div class="tl-wrap"><div class="tl-labels"><div class="axis">Time of day</div>${devs.map((d) => `<div title="${esc(d.name)}">${esc(d.name)}</div>`).join('')}</div>
      <div class="tl-scroll"><div class="tl-lanes" style="width:${state.zoom * 100}%"><div class="axis">${ticks}</div>${lanes}</div></div></div>`;
  } else html += `<div class="empty">No clip could be placed on the timeline.</div>`;
  const chips = (status) => others.filter((c) => c.status === status).map((c) => `<span class="chip" title="${esc(c.reason || c.method)}">${esc(c.device)} · ${esc(c.name)}</span>`).join('') || '<span class="muted">None</span>';
  html += `<div class="side-lists"><div><h3>Slow Motion sequence</h3><div class="chips">${chips('slowmo')}</div></div><div><h3>Unsynced sequence</h3><div class="chips">${chips('unsynced')}</div></div></div>`;
  const keep = $('.tl-scroll', view) ? $('.tl-scroll', view).scrollLeft : 0;
  view.innerHTML = html;
  if ($('.tl-scroll', view)) $('.tl-scroll', view).scrollLeft = keep;
}

function renderReport() {
  const view = $('#view-report');
  if (!state.synced) { view.innerHTML = `<div class="empty">The report appears here after a sync: how each track was matched, the clock difference between tracks, and how long it took.</div>`; return; }
  const rep = state.synced.report;
  const c = rep.counts;
  const total = rep.timings[rep.timings.length - 1];
  const fmt = (x, d = 2) => (x == null ? '' : x.toFixed(d));
  let html = '<div class="user-select">';
  if (rep.warnings.length) html += `<div class="warns">${rep.warnings.map(esc).join('<br>')}</div>`;
  html += `<div class="tiles">
    <div class="tile confirmed"><div class="v">${c.confirmed || 0}</div><div class="l">Confirmed by audio</div></div>
    <div class="tile estimated"><div class="v">${c.estimated || 0}</div><div class="l">Estimated</div></div>
    <div class="tile slowmo"><div class="v">${c.slowmo || 0}</div><div class="l">Slow motion</div></div>
    <div class="tile"><div class="v">${c.unsynced || 0}</div><div class="l">Unsynced</div></div>
    <div class="tile"><div class="v">${esc(total.text)}</div><div class="l">Time taken${total.note ? ' · ' + esc(total.note) : ''}</div></div></div>`;

  html += `<h3 class="sec">Tracks</h3><p class="sub">Audio reference: ${esc(rep.reference || 'none')}. Time of day on the timeline follows ${esc(rep.clockMaster || 'none')}. Differences are shown as hours:minutes:seconds:frames at ${fmt(rep.fps, rep.fps % 1 ? 2 : 0)} fps.</p>
    <table><tr><th>Track</th><th>Clock difference</th><th>Timecode difference</th><th>How it was locked</th><th class="num">Time taken</th><th class="num">Drift</th><th>Clips</th></tr>`;
  for (const d of rep.devices) {
    const probes = d.probes.map((p) => `<div class="probe">${p.agreed ? '<b>✓</b>' : '·'} ${esc(p.clip)}: ${p.agreed ? 'matched ' + esc(p.matchedTo) : p.strong ? 'matched ' + esc(p.matchedTo) + ' but disagreed with the other probes, so it was ignored' : 'no match'}${p.score != null ? `, score ${fmt(p.score)}, strength ${fmt(p.z, 1)}` : ''}</div>`).join('');
    html += `<tr><td><b>${esc(d.name)}</b><div class="probe">${d.type}${d.isReference ? ' · audio reference' : ''}</div></td>
      <td class="mono">${d.isClockMaster ? 'sets the time of day' : d.locked ? `${esc(d.clockDifferenceTc)}<div class="probe">${esc(d.clockDifferenceWords)}</div>` : '<span class="badge unsynced">not found</span>'}</td>
      <td class="mono">${d.timecodeDifference != null ? esc(d.timecodeDifferenceTc) + '<div class="probe">free-run timecode</div>' : d.tcMode === 'record run' ? '<span class="probe">record run, not usable</span>' : '<span class="probe">no timecode</span>'}</td>
      <td>${esc(d.lockMethod || '')}${d.lockStage ? `<div class="probe">found ${esc(d.lockStage)}</div>` : ''}${probes}</td>
      <td class="num">${d.lockMs ? esc(took(d.lockMs)) : ''}</td>
      <td class="num">${d.driftPpm != null ? `${fmt(d.driftPpm, 1)} ppm<div class="probe">${fmt(d.driftPpm * 3.6, 1)} ms per hour</div>` : ''}</td>
      <td>${['confirmed', 'estimated', 'slowmo', 'unsynced'].filter((k) => d.counts[k]).map((k) => `<span class="badge ${k}">${d.counts[k]} ${labelOf(k).toLowerCase()}</span>`).join(' ')}</td></tr>`;
  }
  html += '</table>';

  if (rep.matrix.length > 1) {
    html += `<h3 class="sec">Clock difference between every pair of tracks</h3><p class="sub">Each cell is the row's clock minus the column's clock. A plus sign means the row's clock is ahead.</p><table><tr><th></th>${rep.matrix.map((r) => `<th>${esc(r.name)}</th>`).join('')}</tr>`;
    for (const r of rep.matrix) html += `<tr><th>${esc(r.name)}</th>${r.cells.map((x) => `<td class="mono">${x.tc ? esc(x.tc) : '<span class="muted">·</span>'}</td>`).join('')}</tr>`;
    html += '</table>';
  }

  html += `<h3 class="sec">Time taken</h3><table>${rep.timings.map((t) => `<tr><td>${esc(t.label)}</td><td class="num">${esc(t.text)}</td><td class="muted">${esc(t.note)}</td></tr>`).join('')}</table>`;
  html += `<h3 class="sec">Sequences in the export</h3><table><tr><th>Sequence</th><th class="num">Clips</th><th class="num">Length</th></tr>${state.synced.sequences.map((s) => `<tr><td>${esc(s.name)}</td><td class="num">${s.clips}</td><td class="num">${dur(s.seconds)}</td></tr>`).join('')}</table>`;

  const ps = state.proxy && state.proxy.summary;
  if (ps) {
    const st = ps.settings;
    const failed = ps.results.filter((r) => r.status === 'failed');
    html += `<h3 class="sec">Proxies</h3><table>
      <tr><td>Made</td><td class="num">${ps.made}</td><td class="muted">${esc(st.codec === 'hevc' ? 'H.265' : 'H.264')}, ${esc($(`#pxRes option[value="${st.resolution}"]`).textContent)}, ${esc(st.quality)}</td></tr>
      <tr><td>Already there, reused</td><td class="num">${ps.reused}</td><td></td></tr>
      <tr><td>Found from your editor or camera</td><td class="num">${ps.found || 0}</td><td class="muted">${ps.results.filter((r) => r.status === 'found').slice(0, 3).map((r) => esc(r.proxy)).join('<br>')}</td></tr>
      <tr><td>Failed</td><td class="num">${ps.failed}</td><td class="muted">${failed.map((r) => esc(r.name + ': ' + r.error)).join('<br>')}</td></tr>
      <tr><td>Time taken</td><td class="num">${esc(took(ps.ms))}</td><td class="muted">using the ${esc(encoderLabel(ps.encoder))}</td></tr></table>`;
  }
  const filters = ['all', 'confirmed', 'estimated', 'slowmo', 'unsynced'];
  const rows = rep.clips.filter((x) => state.filter === 'all' || x.status === state.filter)
    .sort((a, b) => (a.start == null) - (b.start == null) || (a.start || 0) - (b.start || 0));
  html += `<h3 class="sec">Clips</h3><p class="sub">"Moved" is how far the clip sits from where its own clock put it. "Off device offset" is how far it sits from the device's single offset, in frames: large values on a clock-based camera are normal, because camera clocks only record whole seconds.</p>
    <div class="filters">${filters.map((f) => `<button class="pill ${state.filter === f ? 'on' : ''}" data-filter="${f}">${f === 'all' ? 'All' : labelOf(f)}</button>`).join('')}</div>
    <table><tr><th>Track</th><th>Clip</th><th>Status</th><th>Placed by</th><th>Timeline time</th><th>Own clock</th><th>Timecode</th><th>Moved</th><th class="num">Off device offset</th><th>Matched to</th><th class="num">Score</th><th class="num">Strength</th><th class="num">Length</th></tr>`;
  for (const x of rows) {
    html += `<tr><td>${esc(x.device)}</td><td title="${esc(x.path)}">${esc(x.name)}</td><td><span class="badge ${x.status}">${labelOf(x.status)}</span></td>
      <td>${esc(x.method)}${x.reason ? `<div class="probe">${esc(x.reason)}</div>` : ''}</td><td class="mono">${esc(x.timelineTime)}</td><td class="mono">${esc(x.clockTime)}</td><td class="mono">${esc(x.timecode)}</td>
      <td class="mono">${esc(x.shiftTc)}</td><td class="num">${x.residualFrames != null ? fmt(x.residualFrames, 1) + ' fr' : ''}</td><td>${esc(x.matchedTo)}</td>
      <td class="num">${fmt(x.score)}</td><td class="num">${fmt(x.z, 1)}</td><td class="num">${dur(x.duration)}</td></tr>`;
  }
  html += '</table></div>';
  const keep = view.scrollTop;
  view.innerHTML = html;
  view.scrollTop = keep;
}

function took(ms) {
  return ms < 1000 ? `${Math.round(ms)} ms` : ms < 60000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.floor(ms / 60000)} min ${Math.round((ms % 60000) / 1000)} s`;
}

// ---------- events
$('#btnScan').addEventListener('click', scanFolder);
$('#btnAnchors').addEventListener('click', importAnchors);
$('#btnSync').addEventListener('click', runSync);
$('#btnExport').addEventListener('click', () => { $('#exportResult').innerHTML = ''; $('#exportPanel').classList.remove('hidden'); });
$('#btnExportClose').addEventListener('click', () => $('#exportPanel').classList.add('hidden'));
$('#btnExportGo').addEventListener('click', runExport);
$('#btnProxies').addEventListener('click', openProxyPanel);
$('#btnDeliver').addEventListener('click', openDeliverPanel);
$('#btnDeliverClose').addEventListener('click', () => $('#deliverPanel').classList.add('hidden'));
$('#btnDeliverGo').addEventListener('click', startDelivery);
$('#deliverPanel').addEventListener('change', (e) => {
  if (e.target.name === 'dlDest' && e.target.value !== '__other') state.deliverDest = e.target.value;
  refreshPlan();
});
$('#dlName').addEventListener('input', refreshPlan);
$('#deliverPanel').addEventListener('click', async (e) => {
  if (e.target.id !== 'dlPick') return;
  e.preventDefault();
  const dir = await api.pickOutDir(state.deliverDest);
  if (!dir) return;
  state.deliverDest = dir;
  renderDestinations();
  refreshPlan();
});
$('#btnDeliverCancel').addEventListener('click', () => {
  if (state.delivery && state.delivery.running) api.cancelDelivery();
  else { state.delivery = null; renderDeliverBar(); }
});
$('#btnReviewCancel').addEventListener('click', () => {
  if (state.review && state.review.running) api.cancelReview();
  else { state.review = null; renderReviewBar(); }
});
$('#btnReviewOpen').addEventListener('click', () => { if (state.review && state.review.out) api.openPath(state.review.out); });
$('#btnDeliverOpen').addEventListener('click', () => { if (state.delivery && state.delivery.root) api.openPath(state.delivery.root); });
$('#btnProxyClose').addEventListener('click', () => { readProxyPanel(); $('#proxyPanel').classList.add('hidden'); });
$('#btnProxyGo').addEventListener('click', () => { readProxyPanel(); $('#proxyPanel').classList.add('hidden'); startProxies(); });
$('#pxPickFolder').addEventListener('click', async () => {
  const dir = await api.pickProxyFolder();
  if (!dir) return;
  proxySettings.folder = dir;
  $('#pxFolder').textContent = dir;
  $$('input[name=pxLoc]').forEach((r) => { r.checked = r.value === 'folder'; });
});
$('#btnProxyPause').addEventListener('click', async () => { await togglePause(state.proxy, api.pauseProxies, 'Proxies'); renderProxyBar(); });
$('#btnDeliverPause').addEventListener('click', async () => { await togglePause(state.delivery, api.pauseDelivery, 'The delivery'); renderDeliverBar(); });
$('#btnReviewPause').addEventListener('click', async () => { await togglePause(state.review, api.pauseReview, 'The review video'); renderReviewBar(); });
$('#pxPickExisting').addEventListener('click', async () => {
  const dir = await api.pickProxyFolder('Which folder holds proxies you already made?');
  if (!dir) return;
  proxySettings.existingFolder = dir;
  $('#pxExisting').checked = true;
  showExistingFolder();
});
$('#pxClearExisting').addEventListener('click', () => { proxySettings.existingFolder = null; showExistingFolder(); });
api.onProblem((ev) => toast('Something went wrong, but AnySync is still running: ' + ev.message));
$('#btnProxyCancel').addEventListener('click', () => {
  if (state.proxy && state.proxy.running) api.cancelProxies();
  else { state.proxy = null; renderProxyBar(); }
});
$('#exportResult').addEventListener('click', (e) => { const f = e.target.dataset && e.target.dataset.file; if (f) api.showInFolder(f); });
$('#projectName').addEventListener('input', (e) => { state.name = e.target.value.trim(); state.nameAuto = false; if (state.synced) { state.stale = true; render(); } });
$$('.tab').forEach((t) => t.addEventListener('click', () => showTab(t.dataset.tab)));

const tracks = $('#view-tracks');
tracks.addEventListener('click', (e) => {
  const act = e.target.dataset.act;
  if (!act) return;
  if (act === 'clear-anchors') { state.anchors = null; changed(); return; }
  const cardEl = e.target.closest('.card');
  const d = cardEl && deviceById(cardEl.dataset.device);
  if (!d) return;
  const clipEl = e.target.closest('.clip');
  if (act === 'toggle') { d.open = !d.open; renderTracks(); }
  else if (act === 'remove') { for (const c of d.clips) state.selected.delete(c.path); state.devices = state.devices.filter((x) => x !== d); changed(); }
  else if (act === 'up' || act === 'down') {
    const same = state.devices.filter((x) => x.type === d.type);
    const i = same.indexOf(d), j = act === 'up' ? i - 1 : i + 1;
    if (j < 0 || j >= same.length) return;
    const a = state.devices.indexOf(d), b = state.devices.indexOf(same[j]);
    [state.devices[a], state.devices[b]] = [state.devices[b], state.devices[a]];
    changed();
  } else if (act === 'split') {
    const paths = d.clips.filter((c) => state.selected.has(c.path)).map((c) => c.path);
    if (!paths.length) return;
    const t = newTrack(d.type, d.name + ' B', []);
    moveClipsTo(t, paths);
    changed();
  } else if (act === 'select' && clipEl) {
    const p = clipEl.dataset.clip;
    if (e.target.checked) state.selected.add(p); else state.selected.delete(p);
    renderTracks();
  } else if (act === 'slowmo' && clipEl) {
    const c = d.clips.find((x) => x.path === clipEl.dataset.clip);
    if (c) { c.slowMotion = !c.slowMotion; changed(); }
  }
});
tracks.addEventListener('change', (e) => {
  const act = e.target.dataset.act;
  const cardEl = e.target.closest('.card');
  const d = cardEl && deviceById(cardEl.dataset.device);
  if (!d) return;
  if (act === 'rename') { d.name = e.target.value.trim() || d.name; changed(); }
  if (act === 'manual') { d.manualText = e.target.value.trim(); changed(); }
});

// drag and drop: clips between tracks, tracks onto tracks (merge) or columns, files from the desktop
let dragging = null;
tracks.addEventListener('dragstart', (e) => {
  const grip = e.target.closest('[data-drag-device]');
  const clipEl = e.target.closest('.clip');
  if (grip) dragging = { kind: 'device', id: grip.dataset.dragDevice };
  else if (clipEl) {
    const p = clipEl.dataset.clip;
    dragging = { kind: 'clips', paths: state.selected.has(p) ? [...state.selected] : [p] };
  } else return;
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData('text/plain', 'anysync');
});
tracks.addEventListener('dragend', () => { dragging = null; $$('.over', tracks).forEach((x) => x.classList.remove('over')); });
tracks.addEventListener('dragover', (e) => {
  const target = e.target.closest('.card') || e.target.closest('.zone');
  if (!target) return;
  e.preventDefault();
  $$('.over', tracks).forEach((x) => x.classList.remove('over'));
  target.classList.add('over');
});
tracks.addEventListener('dragleave', (e) => { if (!tracks.contains(e.relatedTarget)) $$('.over', tracks).forEach((x) => x.classList.remove('over')); });
tracks.addEventListener('drop', (e) => {
  e.preventDefault();
  $$('.over', tracks).forEach((x) => x.classList.remove('over'));
  const cardEl = e.target.closest('.card');
  const zoneEl = e.target.closest('.zone');
  if (!zoneEl) return;
  const type = zoneEl.dataset.zone;
  const drag = dragging;
  dragging = null;
  if (!drag) { e.anysyncHandled = true; document.body.classList.remove('dropping'); addDropped(splitDrop(e.dataTransfer), type); return; }
  if (drag.kind === 'device') {
    if (cardEl && cardEl.dataset.device !== drag.id) mergeDevices(drag.id, cardEl.dataset.device);
    else if (!cardEl) { const d = deviceById(drag.id); if (d && d.type !== type) { d.type = type; state.devices = state.devices.filter((x) => x !== d).concat(d); } }
  } else if (drag.kind === 'clips') {
    if (cardEl) moveClipsTo(deviceById(cardEl.dataset.device), drag.paths);
    else moveClipsTo(newTrack(type, type === 'camera' ? 'New camera' : 'New audio', []), drag.paths);
  }
  changed();
});
// anything from the desktop can be dropped anywhere on the window
const fromDesktop = (e) => !dragging && e.dataTransfer && [...(e.dataTransfer.types || [])].includes('Files');
const dialogOpen = () => $$('.overlay').some((o) => !o.classList.contains('hidden'));
window.addEventListener('dragover', (e) => { e.preventDefault(); if (fromDesktop(e) && !dialogOpen()) document.body.classList.add('dropping'); });
window.addEventListener('dragleave', (e) => { if (!e.relatedTarget) document.body.classList.remove('dropping'); });
window.addEventListener('drop', (e) => {
  e.preventDefault();
  document.body.classList.remove('dropping');
  if (e.anysyncHandled || dragging || dialogOpen() || !e.dataTransfer.files || !e.dataTransfer.files.length) return;
  showTab('tracks');
  addDropped(splitDrop(e.dataTransfer), null);
});

$('#view-timeline').addEventListener('input', (e) => { if (e.target.id === 'zoom') { state.zoom = Number(e.target.value); renderTimeline(); $('#zoom').focus(); } });
$('#view-report').addEventListener('click', (e) => { const f = e.target.dataset.filter; if (f) { state.filter = f; renderReport(); } });

// ---------- updates
let updateState = null;
let updateHidden = null;   // version the user said "Later" to
function renderUpdate() {
  const u = updateState;
  const link = $('#versionLink');
  if (u) link.textContent = `v${u.current}`;
  const bar = $('#updateBar');
  const show = u && ['downloading', 'ready', 'available'].includes(u.status) && updateHidden !== `${u.status}${u.version}`;
  bar.classList.toggle('hidden', !show);
  if (!show) return;
  $('#updateNotes').classList.toggle('hidden', !u.notes);
  const go = $('#btnUpdateGo');
  go.classList.toggle('hidden', u.status === 'downloading');
  if (u.status === 'downloading') $('#updateText').textContent = `AnySync ${u.version} is downloading in the background · ${u.percent || 0}%`;
  else if (u.status === 'ready') { $('#updateText').textContent = `AnySync ${u.version} is ready. It installs next time you close AnySync, or now.`; go.textContent = 'Restart now'; }
  else { $('#updateText').textContent = `AnySync ${u.version} is out.`; go.textContent = 'Download'; }
}
api.onUpdateState((st) => { updateState = st; renderUpdate(); });
api.updateState().then((st) => { updateState = st; renderUpdate(); });
$('#versionLink').addEventListener('click', async () => {
  if (!updateState || updateState.status === 'off') { toast('This copy does not update itself. Install AnySync with the installer to get automatic updates.', true); return; }
  if (!updateState.selfUpdate && updateState.status !== 'available') toast('This copy does not update itself, but AnySync will tell you when a new version is out.', true);
  updateHidden = null;
  updateState.manual = true;
  const st = await guard(() => api.checkForUpdates());
  if (st) { updateState = { ...st, manual: true }; renderUpdate(); }
  const until = Date.now() + 20000;
  const poll = setInterval(async () => {
    const now = await api.updateState();
    if (now.status !== 'checking' || Date.now() > until) {
      clearInterval(poll);
      if (now.status === 'latest') toast(`You have the latest version, ${now.current}.`, true);
      else if (now.status === 'error') toast(`Could not check for updates: ${now.error}`);
      updateState = now; renderUpdate();
    }
  }, 700);
});
$('#btnUpdateLater').addEventListener('click', () => { if (updateState) updateHidden = `${updateState.status}${updateState.version}`; renderUpdate(); });
$('#btnUpdateGo').addEventListener('click', async () => {
  if (!updateState) return;
  if (updateState.status === 'available') { api.openDownloadPage(); return; }
  let r = await guard(() => api.installUpdate(false));
  if (r && r.busy && confirm(`${r.reason}\n\nRestart anyway? They will stop, and you can start them again afterwards (finished proxies are kept).`)) r = await guard(() => api.installUpdate(true));
  if (r && !r.ok && !r.busy) toast(r.reason);
});
$('#updateNotes').addEventListener('click', () => {
  if (!updateState) return;
  $('#notesTitle').textContent = `What's new in AnySync ${updateState.version}`;
  $('#notesBody').textContent = updateState.notes || '';
  $('#notesPanel').classList.remove('hidden');
});
$('#btnNotesClose').addEventListener('click', () => $('#notesPanel').classList.add('hidden'));

render();
