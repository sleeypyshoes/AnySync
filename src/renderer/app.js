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
  skipped: [],        // files the scan could not use: { path, track, reason }
  synced: null,       // { report, sequences, rate }
  whole: null,        // a whole Studio project, shown in place of a sync (studio-projects.js)
  stale: false,
  selected: new Set(),
  filter: 'all',
  zoom: 1,
  lastOutDir: null,
  proxy: null,        // { running, fraction, done, total, encoder, hardware, summary }
  proxyStatus: new Map(), // original path -> { status, proxy, error }
  delivery: null,     // { running, fraction, summary, root }
  review: null,       // { running, fraction, out, summary }
  subs: null,         // { running, fraction, file, summary }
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
  if (root) await scanRoot(root);
}
/** Opens a shoot folder another app or the hub asked for: carries on with it if AnySync has it already. */
async function openFolder(root) {
  if (!root || root === state.root) return;
  if (!$('#progress').classList.contains('hidden')) { toast('AnySync is busy. Open that shoot again when this has finished.'); return; }
  $$('.overlay').forEach((o) => { if (o.id !== 'progress') o.classList.add('hidden'); });
  const id = await api.findShoot(root).catch(() => null);
  if (id) await openProject(id); else await scanRoot(root);
}
async function scanRoot(root) {
  busy('Reading files', root, 0);
  const res = await guard(() => api.scan(root));
  idle();
  if (!res) return;
  if (clipCount()) { await guard(() => api.newProject()); resetProject(); }   // the old project stays saved
  state.root = root;
  state.exportDir = null;
  state.devices = [];
  state.synced = null; state.stale = false; state.selected.clear();
  state.skipped = [];
  noteSkipped(res.skipped);
  addDevices(res.devices);
  if (!state.name || state.nameAuto) { state.name = res.name || root.replace(/[\\/]+$/, '').split(/[\\/]/).pop(); state.nameAuto = true; $('#projectName').value = state.name; }
  showFilmedFor(res.filmedFor);
  const kept = await openSavedSync(res);
  render();
  if (proxySettings.auto) startProxies();
  if (kept) toast(kept, true);
  else if (!res.devices.length) toast('No video or audio files were found in that folder.');
  else if (res.note) toast(res.note, true);
  else if (res.skipped.length) toast(`${res.skipped.length} file${res.skipped.length > 1 ? 's were' : ' was'} skipped (too short, empty or unreadable).`, true);
}

/** Carries on from the sync kept in a shared shoot folder. Returns what to tell the person, or null when there is none. */
async function openSavedSync(res) {
  const saved = res.savedSync ? await guard(() => api.openSavedSync(res.root)) : null;
  if (!saved) return null;
  state.devices = [];
  addDevices(saved.devices);
  state.synced = saved.synced; state.stale = false;
  state.name = saved.name; state.nameAuto = true; $('#projectName').value = saved.name;
  if (window.TL) window.TL.built = null;
  showTab('timeline');
  return `Already synced${saved.machine ? ` on ${saved.machine}` : ''}, ${whenText(saved.at)}. Press Sync again if you want it done afresh.`;
}
/** Remembers files that could not be used, for the report. */
function noteSkipped(list) {
  const known = new Set(state.skipped.map((s) => s.path));
  state.skipped.push(...list.filter((s) => !known.has(s.path)));
}
/** Sorts what was dropped into folders and loose files (as paths on disk). A page in Studio's window has to look for them. */
function splitDrop(dt) {
  if (api.findDropped) return api.findDropped(dt);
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
async function addDropped(dropped, type) {
  if (dropped.then) busy('Finding what you dropped', '');
  const { dirs, files, lost } = await guard(() => dropped) || { dirs: [], files: [] };
  if (lost) { idle(); toast(lost > 1 || files.length + dirs.length ? 'Some of that could not be found on this computer. Press Scan folder and choose it there.' : 'That could not be found on this computer. Press Scan folder and choose it there.'); }
  if (!dirs.length && !files.length) return;
  const fresh = !clipCount();
  let added = 0, skipped = 0, note = null, kept = null;
  for (const dir of dirs) {
    busy('Reading files', dir, 0);
    const res = await guard(() => api.scan(dir));
    if (!res) continue;
    addDevices(res.devices);
    noteSkipped(res.skipped);
    note = note || res.note;
    added += res.devices.length; skipped += res.skipped.length;
    if (!state.root) state.root = dir;
    if (fresh && (!state.name || state.nameAuto)) { state.name = res.name || dir.replace(/[\\/]+$/, '').split(/[\\/]/).pop(); state.nameAuto = true; $('#projectName').value = state.name; }
    if (fresh) showFilmedFor(dirs.length === 1 && !files.length ? res.filmedFor : null);
    if (fresh && dirs.length === 1 && !files.length) kept = await openSavedSync(res);
  }
  if (files.length) {
    busy('Reading files', '', 0);
    const res = await guard(() => api.probePaths(files));
    if (res) { noteSkipped(res.skipped); addDevices(res.devices, type || undefined); added += res.devices.length; skipped += res.skipped.length; }
  }
  if (added && state.root) {
    // cameras dropped in one by one belong to the folder that holds them all
    const main = await guard(() => api.mainFolder(state.root, state.devices.flatMap((d) => d.clips.map((c) => c.path))));
    if (main && main !== state.root) {
      state.root = main;
      if (state.nameAuto) { state.name = main.replace(/[\\/]+$/, '').split(/[\\/]/).pop(); $('#projectName').value = state.name; }
    }
  }
  idle();
  if (kept) { render(); toast(kept, true); if (proxySettings.auto) startProxies(); return; }
  if (!added) { toast('No video or audio files were found in what you dropped.'); return; }
  changed();
  if (note) toast(note, true);
  else if (skipped) toast(`${skipped} file${skipped > 1 ? 's were' : ' was'} skipped (too short, empty or unreadable).`, true);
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
    skipped: state.skipped,
    manualOffsets,
  };
  const res = await guard(() => api.sync(project));
  idle();
  if (!res) return;
  state.synced = res; state.stale = false;
  if (window.TL) window.TL.built = null;
  showTab(res.report.counts.unsynced || res.report.warnings.length ? 'report' : 'timeline');
  render();
}

/** The export folder: the one the user picked for this shoot, else SYNCS beside the rushes. */
async function exportDir() {
  if (state.exportDir) return state.exportDir;
  const paths = state.devices.flatMap((d) => d.clips.map((c) => c.path));
  return (await guard(() => api.defaultExportDir(state.root, paths))) || null;
}
const soundChoice = () => ($('#fmtSound') && $('#fmtSound').value) || 'all';
function renderLavList() {
  const recs = (state.synced && state.synced.recorders) || [];
  const box = $('#fmtLavs');
  if (!state.lavPick) state.lavPick = {};
  box.classList.toggle('hidden', soundChoice() === 'all');
  box.innerHTML = recs.length
    ? `<div class="muted small-text">Keep these recorders:</div>` + recs.map((r) => `<label class="check tight"><input type="checkbox" data-lav="${esc(r.id)}" ${state.lavPick[r.id] === false ? '' : 'checked'}> 🎙 ${esc(r.name)}</label>`).join('')
    : '<div class="warn small-text">There are no separate sound recorders in this shoot, so a lav-only timeline would have no sound.</div>';
}
// Export choices are remembered, so most days it's open and press Export. ("autoCut" was kept as off by versions that hid it, so it is "cut" now.)
const EXPORT_DEFAULTS = { editors: { premiere: true, resolve: false, finalcut: false }, multicam: true, cut: true, projectFolders: true, template: null, sound: 'all', report: true, subtitles: false, subsEngine: null, subsNames: true, review: false, reviewSeq: 'tight', reviewSize: '720' };
function loadExportPrefs() {
  let p = null;
  try { p = JSON.parse(localStorage.getItem('anysync.exportPrefs') || 'null'); } catch (_) { p = null; }
  if (!p) {
    p = {};
    // carry over the 0.9 project folder settings
    try {
      const old = JSON.parse(localStorage.getItem('anysync.projectFolders') || 'null');
      if (old) p = { editors: { premiere: old.premiere !== false, resolve: !!old.resolve, finalcut: !!old.finalcut }, template: old.template || null };
    } catch (_) { /* ignore */ }
  }
  return { ...EXPORT_DEFAULTS, ...p, editors: { ...EXPORT_DEFAULTS.editors, ...(p.editors || {}) } };
}
let exportPrefs = loadExportPrefs();
const saveExportPrefs = () => localStorage.setItem('anysync.exportPrefs', JSON.stringify(exportPrefs));
function readExportForm() {
  for (const b of $$('#exportPanel .ed-chip')) exportPrefs.editors[b.dataset.ed] = b.classList.contains('on');
  exportPrefs.sound = soundChoice();
  exportPrefs.multicam = $('#exMulticam').checked;
  exportPrefs.cut = $('#exAutoCut').checked;
  state.mainCam = $('#exMainCam').value || null;
  exportPrefs.projectFolders = $('#exProjects').checked;
  exportPrefs.report = $('#fmtReport').checked;
  exportPrefs.subtitles = $('#fmtSubs').checked;
  exportPrefs.subsNames = $('#fmtSubsNames').checked;
  exportPrefs.review = $('#fmtReview').checked;
  exportPrefs.reviewSeq = $('#fmtReviewSeq').value;
  exportPrefs.reviewSize = $('#fmtReviewSize').value;
  saveExportPrefs();
}
const exportCameras = () => state.devices.filter((d) => d.clips.some((c) => c.kind === 'video'));
function showExportForm() {
  for (const b of $$('#exportPanel .ed-chip')) { const on = !!exportPrefs.editors[b.dataset.ed]; b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on)); }
  $('#fmtSound').value = exportPrefs.sound;
  $('#exMulticam').checked = !!exportPrefs.multicam;
  $('#exAutoCut').checked = !!exportPrefs.cut;
  $('#exMainCam').innerHTML = exportCameras().map((d) => `<option value="${esc(d.id)}">${esc(d.name)}</option>`).join('');
  if (exportCameras().some((d) => d.id === state.mainCam)) $('#exMainCam').value = state.mainCam;
  $('#exProjects').checked = !!exportPrefs.projectFolders;
  $('#fmtReport').checked = !!exportPrefs.report;
  $('#fmtSubs').checked = !!exportPrefs.subtitles;
  $('#fmtSubsNames').checked = exportPrefs.subsNames !== false;
  showEngines();
  const from = $('#fmtSubsFrom').value;
  $('#fmtSubsFrom').innerHTML = '<option value="">Listen to the best sound</option>' + state.devices.filter((d) => d.clips.some((c) => c.hasAudio)).map((d) => `<option value="${esc(d.id)}">Listen to ${esc(d.name)} first</option>`).join('');
  if ([...$('#fmtSubsFrom').options].some((o) => o.value === from)) $('#fmtSubsFrom').value = from;
  $('#fmtReview').checked = !!exportPrefs.review;
  $('#fmtReviewSeq').value = exportPrefs.reviewSeq;
  $('#fmtReviewSize').value = exportPrefs.reviewSize;
  $('#pjTemplate').textContent = exportPrefs.template || 'none';
  $('#pjClearTemplate').classList.toggle('hidden', !exportPrefs.template);
  updateExportSummary();
}
// ---------- what listens for the subtitles
const engineAbout = (id) => ({
  accurate: 'Listens on this computer and sends nothing anywhere. Few mistakes, with capitals and full stops. English only.',
  online: 'Uploads the sound to AssemblyAI over the internet, and they charge your account for each hour of it. English only.',
}[id] || 'Listens on this computer and sends nothing anywhere. A good few words will need putting right. English only.');
function showEngines() {
  const list = state.engines || [], of = (id) => list.find((e) => e.id === id), better = of('accurate'), online = of('online');
  $('#fmtSubsEngine').innerHTML = '<option value="quick">Quick, on this computer</option>' +
    (better ? `<option value="accurate">Accurate, on this computer${better.ready ? '' : ` (downloads ${Number(better.mb) || 460} MB, once)`}</option>` : '') +
    (online ? `<option value="online"${online.ready ? '' : ' disabled'}>Online, paid: AssemblyAI${online.ready ? '' : " (add a key in PiPrompter's settings)"}</option>` : '');
  const wanted = exportPrefs.subsEngine || (better && better.ready ? 'accurate' : 'quick');
  $('#fmtSubsEngine').value = [...$('#fmtSubsEngine').options].some((o) => o.value === wanted && !o.disabled) ? wanted : 'quick';
}
function updateExportSummary() {
  const bits = [{ all: 'all sound', lavs: 'lav tracks only', both: 'both sound versions' }[soundChoice()]];
  if ($('#exProjects').checked) bits.push('project folders');
  if ($('#fmtReport').checked) bits.push('sync report');
  if ($('#fmtSubs').checked) bits.push('subtitles');
  if ($('#fmtReview').checked) bits.push('review video');
  $('#subsAbout').textContent = engineAbout($('#fmtSubsEngine').value);
  $('#subsOpts').classList.toggle('hidden', !$('#fmtSubs').checked);
  $('#subsNamesRow').classList.toggle('hidden', !state.devices.some((d) => /^guest$| mic$/i.test(d.name)));      // where people have a recording each
  $('#exMoreSum').textContent = '· ' + bits.join(', ');
  $('#reviewOpts').classList.toggle('hidden', !$('#fmtReview').checked);
  renderLavList();
  const editors = $$('#exportPanel .ed-chip.on').length;
  const several = exportCameras().length > 1;
  $('.mc-opts').classList.toggle('hidden', !api.multicamOn);
  $('#exMulticam').disabled = !several || !editors;
  $('#autoCutRow').classList.toggle('hidden', !several || !editors || !$('#exMulticam').checked);
  $('#mainCamRow').classList.toggle('hidden', !$('#exAutoCut').checked);
  $('#mcOneCam').classList.toggle('hidden', several);
  const any = editors || $('#fmtReport').checked || $('#fmtSubs').checked || $('#fmtReview').checked;
  $('#btnExportGo').disabled = !any;
  $('#btnExportGo').textContent = editors ? 'Export' : any ? 'Save' : 'Pick an editor';
}
async function openExportPanel() {
  $('#exportResult').innerHTML = '';
  showExportForm();
  $('#exportDir').textContent = (await exportDir()) || 'Choose a folder';
  $('#exportPanel').classList.remove('hidden');
  const list = await guard(() => api.speechEngines());
  if (list) { state.engines = list; showEngines(); updateExportSummary(); }
}
async function changeExportDir() {
  const dir = await api.pickOutDir(await exportDir());
  if (!dir) return;
  state.exportDir = dir;
  $('#exportDir').textContent = dir;
}
async function runExport() {
  readExportForm();
  const ed = exportPrefs.editors;
  const sound = exportPrefs.sound;
  const lavDevices = ((state.synced && state.synced.recorders) || []).filter((r) => state.lavPick && state.lavPick[r.id] !== false).map((r) => r.id);
  const timelines = ed.premiere || ed.resolve || ed.finalcut;
  if (sound !== 'all' && !lavDevices.length && timelines) { toast('Tick at least one recorder to keep, or choose Everything for the sound.'); $('#exMore').open = true; return; }
  const projects = exportPrefs.projectFolders
    ? { premiere: !!ed.premiere, resolve: !!ed.resolve, finalcut: !!ed.finalcut, template: exportPrefs.template || null }
    : { premiere: false, resolve: false, finalcut: false, template: null };
  const multicam = api.multicamOn && exportPrefs.multicam && exportCameras().length > 1
    ? { premiere: !!ed.premiere, resolve: !!ed.resolve, finalcut: !!ed.finalcut, autoCut: !!exportPrefs.cut, main: state.mainCam || null } : null;
  const formats = { multicam, premiere: !!(ed.premiere || ed.resolve), finalcut: !!ed.finalcut, report: !!exportPrefs.report, sound, lavDevices, projects };
  if (!formats.premiere && !formats.finalcut && !formats.report && !exportPrefs.subtitles && !exportPrefs.review) { toast('Pick at least one editor to export for.'); return; }
  let dir = await exportDir();
  if (!dir) { await changeExportDir(); dir = state.exportDir; }
  if (!dir) return;
  if (multicam && multicam.autoCut) busy('Finding the pauses for auto cut', '', null);
  const res = await guard(() => api.exportAll(dir, formats));
  idle();
  if (!res) return;
  state.lastOutDir = dir;
  const sep = dir.includes('\\') ? '\\' : '/';
  if (exportPrefs.review) startReview(dir.replace(/[\\/]+$/, '') + sep + 'Review videos', $('#fmtReviewSeq').value, $('#fmtReviewSize').value);
  if (exportPrefs.subtitles) startSubtitles($('#fmtSubsFrom').value || null, $('#fmtSubsEngine').value, exportPrefs.subsNames !== false);
  const box = $('#exportResult');
  // a path as it is inside the export folder, or inside the shoot when it is beside that folder
  const shown = (f) => { const base = [dir, res.projects.home].find((d) => d && f.startsWith(d.replace(/[\\/]+$/, '') + sep)); return base ? f.slice(base.length).replace(/^[\\/]/, '') : f; };
  box.innerHTML = `<div>Saved ${res.files.length} file${res.files.length === 1 ? '' : 's'}<a data-open="${esc(dir)}"> · Open the folder</a></div>` +
    res.files.map((f) => `<div><a data-file="${esc(f)}">${esc(shown(f))}</a></div>`).join('') +
    (res.projects && (res.projects.made.length || res.projects.kept.length) ? `<div class="muted">${[
      res.projects.premiere ? `Premiere project: <a data-file="${esc(res.projects.premiere)}">${esc(shown(res.projects.premiere))}</a>${res.projects.kept.includes(res.projects.premiere) ? ' (already there, left as it was)' : res.projects.premiereYear ? `, for Premiere ${res.projects.premiereYear}` : ''}. ${res.projects.finished.length ? 'Open it: the timelines are already in it, in the Sequences bin.' : 'Open it and import the .xml.'}` : '',
      res.projects.earlierPremiere ? `An earlier project is still in <a data-file="${esc(res.projects.earlierPremiere)}">${esc(shown(res.projects.earlierPremiere))}</a>, untouched.` : '',
      res.projects.resolve ? 'Resolve folder made, with how to open it.' : '',
      res.projects.finalcut ? 'Final Cut folder made: open the .fcpxml on your Mac and the library is made there.' : '',
    ].filter(Boolean).join(' ')}</div>` : '') +
    (multicam && !res.multicamSkipped ? `<div class="muted">${[
      res.multicamTakes ? `Multicam: ${res.multicamTakes.takes} take${res.multicamTakes.takes === 1 ? '' : 's'}${res.multicamTakes.short ? `, and ${res.multicamTakes.short} short recordings together in Short clips` : ''}.` : '',
      multicam.premiere && !res.projects.finished.length ? 'In Premiere, import the file ending multicam.xml.' : '',
      multicam.finalcut ? 'In Final Cut, open the one ending multicam.fcpxml.' : '',
      multicam.resolve ? 'In Resolve, import multicam for Resolve.fcpxml, or cuts for Resolve.xml if the multicam clips do not come in well.' : '',
    ].filter(Boolean).join(' ')}</div>` : '') +
    (res.multicamSkipped ? '<div class="muted">No multicam timelines: two cameras were never confirmed rolling at the same time.</div>' : '') +
    ((state.synced.removed || []).length ? `<div class="muted">${state.synced.removed.length} clip${state.synced.removed.length === 1 ? ' you took out is' : 's you took out are'} left out.</div>` : '') +
    (res.older ? `<div class="muted">The previous export was moved to ${esc(res.older.slice(dir.length).replace(/^[\\/]/, ''))}.</div>` : '') +
    (exportPrefs.subtitles ? `<div class="muted">The subtitles go beside the timelines when they are ready; their progress is at the bottom of the window. Import the .srt for the timeline you cut with, and put it at the very start of it before you cut.</div>` : '') +
    (exportPrefs.review ? `<div class="muted">The review video is rendering into Review videos; its progress is at the bottom of the window.</div>` : '');
  const ps = state.proxy && state.proxy.summary;
  const left = ed.finalcut ? res.proxiesLeftOut : 0;
  if (left) {
    box.innerHTML += `<div class="muted" style="margin-top:8px">${left} prox${left === 1 ? 'y is' : 'ies are'} in a format Final Cut can't open, so ${left === 1 ? 'that clip uses its' : 'those clips use their'} original file${left === 1 ? '' : 's'} there. To get proxies for ${left === 1 ? 'it' : 'them'} in Final Cut, open Proxies, untick "Use proxies that already exist" and make them again.</div>`;
  }
  if (ps && (ps.made || ps.reused || ps.found)) {
    box.innerHTML += `<div class="muted" style="margin-top:8px">Proxies: Final Cut attaches ${left ? 'the ones it can open' : 'them'} automatically. In Resolve, select the clips and use Link Proxy Media. In Premiere, select the clips, choose Proxy > Attach Proxies and point it at the first proxy.</div>`;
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
function fillProxyForm() {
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
}
function openProxyPanel() {
  fillProxyForm();
  $('#proxyPanel').classList.remove('hidden');
  renderMyProxies();
}

// ---------- proxies you already have
const PROXY_SOURCE = { made: 'Made by AnySync', reused: 'Made by AnySync', found: 'Made by your editor or camera', linked: 'Linked by you' };
const mineToDelete = (i) => i.status === 'made' || i.status === 'reused';
async function renderMyProxies() {
  const box = $('#pxMine');
  const clips = allVideoClips();
  const info = clips.length ? ((await guard(() => api.listProxies(clips.map((c) => c.path)))) || []) : [];
  const byPath = new Map(info.filter((i) => i.exists).map((i) => [i.path, i]));
  // forget proxies whose files have gone
  for (const i of info) if (!i.exists) state.proxyStatus.delete(i.path);
  const have = [...byPath.values()];
  const missing = clips.filter((c) => !byPath.has(c.path));
  $('#btnProxyGo').textContent = !have.length ? 'Make proxies now' : missing.length ? `Make the ${missing.length} missing` : 'Check them again';
  if (!have.length) { box.classList.add('hidden'); box.innerHTML = ''; $('#pxSettings').open = true; return; }
  $('#pxSettings').open = false;
  box.classList.remove('hidden');
  const total = have.reduce((n, i) => n + i.bytes, 0);
  const mine = have.filter(mineToDelete);
  const mineBytes = mine.reduce((n, i) => n + i.bytes, 0);
  const running = !!(state.proxy && state.proxy.running);
  const devices = state.devices.filter((d) => d.clips.some((c) => c.kind === 'video'));
  box.innerHTML = `<div class="px-head"><div><b>${have.length} of ${clips.length} camera clip${clips.length === 1 ? ' has a proxy' : 's have proxies'}</b> · ${gb(total)} on disk${mine.length < have.length ? ` (${gb(mineBytes)} made by AnySync)` : ''}</div>
      <div class="px-actions">
        <button class="btn small" data-px="relink-folder" title="Point AnySync at a folder of proxies, for example after moving them">Find proxies in a folder</button>
        <button class="btn small danger" data-px="delete-all" ${running || !have.length ? 'disabled' : ''} title="${running ? 'Stop the proxies being made first' : ''}">Delete all proxies</button>
      </div></div>` +
    devices.map((d) => {
      const vc = d.clips.filter((c) => c.kind === 'video');
      const got = vc.filter((c) => byPath.has(c.path));
      const bytes = got.reduce((n, c) => n + byPath.get(c.path).bytes, 0);
      const rows = vc.map((c) => {
        const i = byPath.get(c.path);
        if (!i) return `<div class="px-row none" data-path="${esc(c.path)}"><span class="px-name">${esc(c.name)}</span><span class="muted">No proxy</span><span class="grow"></span><button class="btn small" data-px="link">Link a file</button></div>`;
        return `<div class="px-row" data-path="${esc(c.path)}"><span class="px-name" title="${esc(i.proxy)}">${esc(c.name)}</span><span class="muted">${gb(i.bytes)} · ${esc(PROXY_SOURCE[i.status] || 'Found')}</span><span class="grow"></span>
          <button class="btn small" data-px="show">Show</button><button class="btn small" data-px="link">Relink</button><button class="btn small" data-px="delete" ${running ? 'disabled' : ''}>${mineToDelete(i) ? 'Delete' : 'Unlink'}</button></div>`;
      }).join('');
      return `<details class="px-dev"><summary>🎥 ${esc(d.name)} · ${got.length} of ${vc.length} · ${gb(bytes)}</summary>${rows}</details>`;
    }).join('') +
    `<div class="muted small-text">Delete removes the files AnySync made. Proxies made by your editor or camera are only unlinked, never deleted.${running ? ' Proxies are being made now, so deleting is off until they finish or you press Stop.' : ''}</div>`;
}
function proxyTarget(path) {
  return allVideoClips().find((c) => c.path === path) || null;
}
async function deleteProxyPaths(paths, label) {
  const entries = paths.map((p) => state.proxyStatus.get(p)).filter((e) => e && e.proxy);
  if (!entries.length) return;
  const del = entries.filter(mineToDelete).length;
  const unl = entries.length - del;
  const what = [del ? `delete ${del} prox${del === 1 ? 'y' : 'ies'} AnySync made` : '', unl ? `unlink ${unl} made by your editor or camera (their files stay)` : ''].filter(Boolean).join(' and ');
  if (!confirm(`${label}\n\nThis will ${what}. Your camera files are not touched.`)) return;
  if (window.TL && window.TL.release) window.TL.release();   // let go of files the viewer is playing
  const r = await guard(() => api.deleteProxies(paths));
  if (!r) return;
  for (const p of [...r.deleted, ...r.unlinked, ...r.failed.map((f) => f.path)]) state.proxyStatus.delete(p);
  toast([r.deleted.length ? `Deleted ${r.deleted.length} prox${r.deleted.length === 1 ? 'y' : 'ies'}, freeing ${gb(r.bytes)}.` : '', r.unlinked.length ? `Unlinked ${r.unlinked.length}.` : '',
    r.failed.length ? `${r.failed.length} could not be deleted yet because another program is using ${r.failed.length === 1 ? 'it' : 'them'}; AnySync will keep trying for a few seconds.` : ''].filter(Boolean).join(' '), !r.failed.length);
  renderTracks(); renderTimeline();
  renderMyProxies();
}
$('#pxMine').addEventListener('click', async (e) => {
  const act = e.target.dataset.px;
  if (!act) return;
  const row = e.target.closest('.px-row');
  const path = row ? row.dataset.path : null;
  if (act === 'show') { const st = state.proxyStatus.get(path); if (st) api.showInFolder(st.proxy); }
  else if (act === 'link') {
    const clip = proxyTarget(path);
    if (!clip) return;
    if (window.TL && window.TL.release) window.TL.release();
    const r = await guard(() => api.linkProxy(clip));
    if (r) { state.proxyStatus.set(r.path, r); toast(`Linked ${clip.name} to ${r.proxy.split(/[\\/]/).pop()}.`, true); renderTracks(); renderTimeline(); renderMyProxies(); }
  } else if (act === 'delete') {
    const clip = proxyTarget(path);
    deleteProxyPaths([path], `Remove the proxy for ${clip ? clip.name : 'this clip'}?`);
  } else if (act === 'delete-all') {
    deleteProxyPaths([...state.proxyStatus.keys()].filter((p) => proxyTarget(p)), 'Remove every proxy in this shoot?');
  } else if (act === 'relink-folder') {
    if (window.TL && window.TL.release) window.TL.release();
    const r = await guard(() => api.relinkProxies(allVideoClips()));
    if (!r) return;
    for (const f of r.found) state.proxyStatus.set(f.path, f);
    toast(r.found.length ? `Found ${r.found.length} prox${r.found.length === 1 ? 'y' : 'ies'} in that folder and linked ${r.found.length === 1 ? 'it' : 'them'}.` : 'No proxies of these clips were found in that folder. They need the same name, length and frame rate as the camera files.', true);
    renderTracks(); renderTimeline(); renderMyProxies();
  }
});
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
// Deliver choices are remembered between shoots.
const DELIVER_DEFAULTS = { media: 'proxies', audio: true, review: false, reviewSeq: 'tight', reviewSize: '720' };
function loadDeliverPrefs() {
  try { return { ...DELIVER_DEFAULTS, ...(JSON.parse(localStorage.getItem('anysync.deliverPrefs') || 'null') || {}) }; } catch (_) { return { ...DELIVER_DEFAULTS }; }
}
let deliverPrefs = loadDeliverPrefs();
function readDeliverForm() {
  deliverPrefs = { media: $('#dlMedia').value, audio: $('#dlAudio').checked, review: $('#dlReview').checked, reviewSeq: $('#dlReviewSeq').value, reviewSize: $('#dlReviewSize').value };
  localStorage.setItem('anysync.deliverPrefs', JSON.stringify(deliverPrefs));
  $('#dlReviewOpts').classList.toggle('hidden', !deliverPrefs.review);
}
function showDeliverForm() {
  $('#dlMedia').value = deliverPrefs.media;
  $('#dlAudio').checked = !!deliverPrefs.audio;
  $('#dlReview').checked = !!deliverPrefs.review;
  $('#dlReviewSeq').value = deliverPrefs.reviewSeq;
  $('#dlReviewSize').value = deliverPrefs.reviewSize;
  $('#dlReviewOpts').classList.toggle('hidden', !deliverPrefs.review);
}
function deliveryOptions() {
  return {
    media: $('#dlMedia').value || 'proxies',
    audio: $('#dlAudio').checked,
    destination: state.deliverDest,
    folderName: $('#dlName').value.trim() || `${state.name || 'Shoot'} - delivery`,
  };
}
function destLabel(p) {
  const c = state.cloud.find((x) => x.path === p);
  return c ? c.label : p ? p.split(/[\\/]/).filter(Boolean).pop() : 'nowhere yet';
}
function renderDestinations() {
  const sel = $('#dlDestSel');
  const custom = state.deliverDest && !state.cloud.some((c) => c.path === state.deliverDest) ? state.deliverDest : null;
  sel.innerHTML = state.cloud.map((c) => `<option value="${esc(c.path)}">${esc(c.label)}</option>`).join('') +
    (custom ? `<option value="${esc(custom)}">${esc(destLabel(custom))}</option>` : '') +
    (state.deliverDest ? '' : '<option value="" disabled>Choose a folder</option>') +
    '<option value="__other">Another folder…</option>';
  sel.value = state.deliverDest || '';
  $('#dlDestPath').textContent = state.deliverDest || (state.cloud.length ? '' : 'No Google Drive, Dropbox or OneDrive folder found on this computer. Install one of their desktop apps and sign in, or pick any folder.');
}
async function pickDeliverFolder() {
  const dir = await api.pickOutDir(state.deliverDest);
  if (dir) state.deliverDest = dir;
  renderDestinations();
  refreshPlan();
}
let planTimer = null;
async function refreshPlan() {
  clearTimeout(planTimer);
  planTimer = setTimeout(async () => {
    const box = $('#dlPlan');
    const go = $('#btnDeliverGo');
    if (!state.deliverDest) { box.innerHTML = '<div class="plan-main">Choose where to send it.</div>'; go.disabled = true; return; }
    const plan = await guard(() => api.planDelivery(deliveryOptions()));
    if (!plan) return;
    const fix = [];
    if (plan.missingProxies && plan.media === 'proxies') {
      const allMissing = !plan.proxies;
      fix.push(`<div class="plan-issue"><span>${allMissing ? `None of the ${plan.missingProxies} camera clips have proxies yet` : `${plan.missingProxies} camera clip${plan.missingProxies === 1 ? ' has' : 's have'} no proxy yet`}, so ${allMissing ? 'the full files' : plan.missingProxies === 1 ? 'its full file' : 'their full files'} would be sent.</span><button class="btn small" data-fix="proxies">Make proxies first</button></div>`);
    }
    if (plan.noSpace) {
      fix.push(`<div class="plan-issue bad"><span>Not enough space: it needs ${gb(plan.needBytes)} and there's ${gb(plan.freeBytes)} free.</span>${plan.media !== 'proxies' ? '<button class="btn small" data-fix="sendProxies">Send proxies instead</button>' : ''}<button class="btn small" data-fix="pick">Pick another place</button></div>`);
    }
    const what = [plan.proxies && `${plan.proxies} proxies`, plan.originals && `${plan.originals} full files`, plan.audio && `${plan.audio} sound files`].filter(Boolean).join(', ');
    box.innerHTML = `<div class="plan-main"><b>${gb(plan.totalBytes)}</b> to ${esc(destLabel(state.deliverDest))}${plan.freeBytes != null ? ` <span class="muted">· ${gb(plan.freeBytes)} free</span>` : ''}</div>` +
      `<div class="muted small-text">${plan.files} files: ${what || 'no media'}, plus timelines, report and read-me.${plan.alreadyBytes ? ` ${gb(plan.alreadyBytes)} is already there and will be skipped.` : ''}</div>` + fix.join('');
    go.disabled = !!plan.noSpace;
  }, 120);
}
async function openDeliverPanel() {
  state.cloud = (await guard(() => api.cloudFolders())) || [];
  if (!state.deliverDest && state.cloud.length) state.deliverDest = state.cloud[0].path;
  if (!$('#dlName').value) $('#dlName').value = `${state.name || 'Shoot'} - delivery`;
  showDeliverForm();
  renderDestinations();
  $('#deliverPanel').classList.remove('hidden');
  refreshPlan();
}
async function startDelivery() {
  const opts = deliveryOptions();
  if (!opts.destination) { toast('Choose where to send it.'); return; }
  readDeliverForm();
  $('#deliverPanel').classList.add('hidden');
  state.pendingReview = deliverPrefs.review ? { sequence: deliverPrefs.reviewSeq, size: deliverPrefs.reviewSize } : null;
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

// ---------- subtitles
async function startSubtitles(first, engine, names) {
  state.subs = { running: true, fraction: 0 };
  renderSubsBar();
  if (!(await guard(() => api.startSubtitles(first, engine, names)))) { state.subs = null; renderSubsBar(); }
}
api.onSubtitlesEvent((ev) => {
  const s = state.subs || (state.subs = { running: true, fraction: 0 });
  if (ev.type === 'getting') Object.assign(s, { getting: true, fraction: ev.fraction });
  else if (ev.type === 'progress') Object.assign(s, { getting: false, fraction: ev.fraction, file: ev.file, eta: ev.etaSeconds, paused: ev.paused });
  else if (ev.type === 'paused') s.paused = true;
  else if (ev.type === 'resumed') s.paused = false;
  else if (ev.type === 'done') Object.assign(s, { running: false, paused: false, summary: ev.summary });
  else if (ev.type === 'error') { Object.assign(s, { running: false, error: ev.message }); if (ev.message !== 'cancelled') toast('No subtitles were made: ' + ev.message); }
  renderSubsBar();
});
function renderSubsBar() {
  const s = state.subs;
  if (!s) return paintJob('subs', null);
  $('#btnSubsOpen').classList.toggle('hidden', s.running || !s.summary);
  if (s.running) {
    if (s.getting) return paintJob('subs', { running: true, paused: s.paused, fraction: s.fraction, title: `${s.paused ? 'Paused: getting' : 'Getting'} the accurate engine, only this once · ${pct(s.fraction)}` });
    return paintJob('subs', { running: true, paused: s.paused, busy: !s.file, fraction: s.fraction, title: `${s.paused ? 'Subtitles paused' : 'Listening for the subtitles'} · ${pct(s.fraction)}`,
      detail: bits([s.file, s.paused ? '' : timeLeft(s.eta)]) });
  }
  if (s.summary) {
    const { count, missed, heard, ms } = s.summary;
    return paintJob('subs', { running: false, fraction: 1, title: `Subtitles ready: ${count} · ${took(ms)}`,
      detail: bits([heard ? 'Read them through: some words will be wrong' : '', missed.length ? `${missed.length} file${missed.length === 1 ? '' : 's'} could not be listened to (${missed[0].name}: ${missed[0].problem})` : '']) });
  }
  paintJob('subs', { running: false, fraction: 0, title: s.error === 'cancelled' ? 'Subtitles stopped. What was already listened to is kept.' : `No subtitles were made: ${s.error || ''}` });
}

// ---------- rendering
function showTab(name) {
  if (name !== 'timeline' && window.TL) window.TL.stop();
  $$('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === name));
  $$('.view').forEach((v) => v.classList.toggle('active', v.id === 'view-' + name));
}

/** Switches a button off and keeps why, which it says when it is pointed at or pressed. No reason: it is on. */
function whyOff(id, why) {
  const b = $(id);
  if (b.dataset.about === undefined) b.dataset.about = b.title;
  b.setAttribute('aria-disabled', String(!!why));
  b.title = why || b.dataset.about;
}
document.addEventListener('click', (e) => {
  const b = e.target.closest && e.target.closest('.btn[aria-disabled="true"]');
  if (!b) return;
  e.stopImmediatePropagation(); e.preventDefault();
  toast(b.title, true);
}, true);

function render() {
  if (clipCount()) state.whole = null;   // a shoot was opened over it
  whyOff('#btnSync', clipCount() ? '' : state.whole ? 'Each recording in this project is synced on its own. To sync one again, press Shoots and open that recording.' : 'There is nothing to sync yet. Scan a folder or drop your shoot here first.');
  $('#btnSync').textContent = state.synced && !state.stale ? 'Sync again' : 'Sync';
  const first = state.whole ? '' : !clipCount() ? 'There is nothing here yet. Scan a folder or drop your shoot here, then press Sync.'
    : !state.synced ? 'Press Sync first. Then this is ready.' : state.stale ? 'The tracks changed since the last sync. Press Sync again first.' : '';
  whyOff('#btnExport', first);
  whyOff('#btnDeliver', first || (state.whole ? 'Deliver sends one recording at a time. Press Shoots and open the recording to send, or press Export to make the whole project for your editor.' : ''));
  renderStatus();
  renderTracks();
  renderTimeline();
  renderReport();
  persist();
}

function renderStatus() {
  const s = $('#statusLine');
  if (!clipCount()) s.textContent = '';
  else if (state.stale) s.innerHTML = '<span class="warn">Tracks changed since the last sync. Sync again before exporting.</span>';
  else if (state.synced) {
    const c = state.synced.report.counts;
    const out = (state.synced.removed || []).length;
    s.textContent = `${c.confirmed || 0} confirmed · ${c.estimated || 0} estimated${state.synced.report.uncertain ? ` (${state.synced.report.uncertain} to check)` : ''} · ${c.slowmo || 0} slow motion · ${c.unsynced || 0} unsynced${out ? ` · ${out} taken out` : ''}`;
  } else s.textContent = `${state.devices.length} tracks · ${clipCount()} clips · not synced yet`;
}

// ---------- projects: saved inside the app as you work
function snapshotUi() {
  return {
    name: state.name, nameAuto: !!state.nameAuto, filmedFor: state.filmedFor || null, root: state.root, exportDir: state.exportDir || null, anchors: state.anchors, skipped: state.skipped,
    devices: state.devices.map((d) => ({ id: d.id, name: d.name, type: d.type, clips: d.clips, manualText: d.manualText || '' })),
  };
}
function persist() {
  if (!clipCount()) return;
  api.saveProject(snapshotUi(), !!state.stale).catch(() => {});
}
// The part of a Studio project this shoot was filmed for (shoot.json says), beside its name. Only shown: AnySync changes nothing there.
function showFilmedFor(f) {
  state.filmedFor = f && typeof f.project === 'string' && f.project ? { project: f.project, part: typeof f.part === 'string' && f.part ? f.part : null } : null;
  const el = $('#filmedFor'), said = state.filmedFor ? [state.filmedFor.project, state.filmedFor.part].filter(Boolean).join(' · ') : '';
  el.textContent = said;
  el.title = said ? `Filmed for ${said}` : '';
  el.classList.toggle('hidden', !said);
}
function resetProject() {
  if (window.TL) window.TL.stop();
  Object.assign(state, { name: '', nameAuto: false, root: null, devices: [], skipped: [], anchors: null, synced: null, whole: null, stale: false, exportDir: null, lastOutDir: null, deliverDest: null });
  state.selected.clear();
  state.proxyStatus = new Map();
  $('#projectName').value = '';
  showFilmedFor(null);
}
async function newProject() {
  const inFolder = !['all', 'none', 'studio'].includes(projView.folder) && !$('#projectsPanel').classList.contains('hidden') ? projView.folder : null;
  await guard(() => api.newProject(inFolder));
  resetProject();
  $('#projectsPanel').classList.add('hidden');
  showTab('tracks');
  render();
}
async function openProject(id) {
  busy('Opening shoot', '', null);
  const res = await guard(() => api.openProject(id));
  idle();
  if (!res) return;
  resetProject();
  const ui = res.ui || {};
  state.name = ui.name || ''; state.nameAuto = !!ui.nameAuto; state.root = ui.root || null; state.exportDir = ui.exportDir || null; state.anchors = ui.anchors || null; state.skipped = ui.skipped || [];
  state.devices = (ui.devices || []).map((d) => ({ ...d, open: false, manualText: d.manualText || '' }));
  for (const d of state.devices) { const m = /^local(\d+)$/.exec(d.id); if (m) localId = Math.max(localId, Number(m[1]) + 1); }
  state.synced = res.synced; state.stale = !!res.stale && !!res.synced;
  for (const [orig, v] of Object.entries(res.proxies || {})) state.proxyStatus.set(orig, { path: orig, proxy: v.proxy, status: v.status });
  $('#projectName').value = state.name;
  showFilmedFor(ui.filmedFor);
  $('#projectsPanel').classList.add('hidden');
  showTab(state.synced ? 'timeline' : 'tracks');
  render();
}
function whenText(iso) {
  if (!iso) return '';
  const d = new Date(iso), now = new Date();
  const t = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  if (d.toDateString() === now.toDateString()) return `today at ${t}`;
  const y = new Date(now); y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return `yesterday at ${t}`;
  return `${d.toLocaleDateString([], { day: 'numeric', month: 'short', year: d.getFullYear() === now.getFullYear() ? undefined : 'numeric' })} at ${t}`;
}
const projView = { folder: 'all', sort: 'recent', search: '', list: [], folders: [], currentId: null, renaming: null, expanded: null };
async function openProjectsPanel() {
  await refreshProjects();
  $('#projectsPanel').classList.remove('hidden');
}
async function refreshProjects() {
  const [list, folders, currentId] = await Promise.all([
    guard(() => api.listProjects()), guard(() => api.listFolders()), api.currentProject().catch(() => null), window.Studio && window.Studio.refresh()]);
  projView.list = list || []; projView.folders = folders || []; projView.currentId = currentId;
  if (!['all', 'none', 'studio'].includes(projView.folder) && !projView.folders.some((f) => f.id === projView.folder)) projView.folder = 'all';
  renderProjects();
}
function renderProjects() {
  const { list, folders, currentId } = projView;
  const count = (id) => list.filter((p) => (id === 'none' ? !p.folder : p.folder === id)).length;
  const row = (id, icon, name, n, editable) => {
    if (projView.renaming === id) return `<div class="pf editing" data-folder="${esc(id)}"><input class="text-input pf-input" value="${esc(name)}" spellcheck="false"></div>`;
    return `<div class="pf${projView.folder === id ? ' on' : ''}${editable ? ' real' : ''}" data-folder="${esc(id)}"${editable ? ' draggable="true" title="Drag to reorder. Drop shoots here to move them in."' : ''}><span class="pf-name">${icon} ${esc(name)}</span><span class="pf-count">${n}</span>` +
      (editable ? `<button class="pf-btn" data-fact="rename" title="Rename">✎</button><button class="pf-btn" data-fact="delete" title="Delete folder (keeps its shoots)">×</button>` : '') + '</div>';
  };
  const ofStudio = window.Studio ? window.Studio.count() : 0;
  $('#projFolders').innerHTML = (ofStudio ? row('studio', '🎬', 'Studio projects', ofStudio, false) : '') + row('all', '🗂', ofStudio ? 'Shoots in AnySync' : 'All shoots', list.length, false) +
    folders.map((f) => row(f.id, '📁', f.name, count(f.id), true)).join('') +
    (folders.length ? row('none', '·', 'Not in a folder', count('none'), false) : '');
  const input = $('.pf-input');
  if (input) { input.focus(); input.select(); }
  const q = projView.search.trim().toLowerCase();
  $('#projSort').classList.toggle('hidden', projView.folder === 'studio');
  if (projView.folder === 'studio') { window.Studio.draw($('#projectList'), q); return; }
  let shown = list.filter((p) => projView.folder === 'all' || (projView.folder === 'none' ? !p.folder : p.folder === projView.folder));
  if (q) shown = shown.filter((p) => `${p.name} ${p.root || ''}`.toLowerCase().includes(q));
  const by = { recent: (a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)), created: (a, b) => String(b.createdAt).localeCompare(String(a.createdAt)),
    name: (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }) };
  shown.sort(by[projView.sort] || by.recent);
  const box = $('#projectList');
  const where = projView.folder === 'all' ? '' : projView.folder === 'none' ? ' outside folders' : ' in this folder';
  if (!list.length) { box.innerHTML = '<div class="empty small">No shoots yet. Scan a folder or drop your footage on the window, and AnySync saves the shoot as you work.</div>'; return; }
  if (!shown.length) { box.innerHTML = `<div class="empty small">${q ? 'No shoots match that search.' : `No shoots${where} yet. Drag a shoot onto this folder on the left, or press New shoot.`}</div>`; return; }
  const folderName = (id) => (folders.find((f) => f.id === id) || {}).name;
  box.innerHTML = shown.map((p) => {
    const c = p.counts || {};
    const open = projView.expanded === p.id;
    const dot = p.synced ? (p.stale ? 'stale' : 'synced') : 'none';
    const dotTitle = p.synced ? (p.stale ? 'Synced, then changed' : 'Synced') : 'Not synced yet';
    const tag = projView.folder === 'all' && p.folder && folderName(p.folder) ? `<span class="proj-folder">📁 ${esc(folderName(p.folder))}</span>` : '';
    let details = '';
    if (open) {
      const sync = p.synced ? `${c.confirmed || 0} confirmed${c.estimated ? `, ${c.estimated} estimated` : ''}${c.unsynced ? `, ${c.unsynced} unsynced` : ''}${c.slowmo ? `, ${c.slowmo} slow motion` : ''}${p.stale ? ' (changed since, sync again)' : ''}` : 'Not synced yet';
      const move = !folders.length ? '<span class="muted small-text">Make a folder on the left to file it.</span>' : `<select class="proj-move" title="Move to a folder"><option value="">${p.folder ? 'Take out of its folder' : 'Move to folder…'}</option>${folders.filter((f) => f.id !== p.folder).map((f) => `<option value="${esc(f.id)}">📁 ${esc(f.name)}</option>`).join('')}</select>`;
      details = `<div class="proj-details">
        <div class="kv"><span>Footage</span><b>${p.cameras} camera${p.cameras === 1 ? '' : 's'}, ${p.tracks} track${p.tracks === 1 ? '' : 's'}, ${p.clips} clip${p.clips === 1 ? '' : 's'}</b></div>
        <div class="kv"><span>Sync</span><b>${esc(sync)}</b></div>
        ${p.removed ? `<div class="kv"><span>Taken out</span><b>${p.removed} clip${p.removed === 1 ? '' : 's'}</b></div>` : ''}
        <div class="kv"><span>Proxies</span><b>${p.proxies ? `${p.proxies} clip${p.proxies === 1 ? '' : 's'}` : 'None yet'}</b></div>
        ${p.root ? `<div class="kv"><span>Rushes</span><b class="path" title="${esc(p.root)}">${esc(p.root)}</b></div>` : ''}
        <div class="kv"><span>Made</span><b>${esc(whenText(p.createdAt))}</b></div>
        <div class="proj-actions">${move}<span class="grow"></span><button class="btn small danger" data-act="delete">Delete</button></div>
      </div>`;
    }
    return `<div class="proj${p.id === currentId ? ' current' : ''}${open ? ' open' : ''}" data-id="${esc(p.id)}" draggable="true">
      <div class="proj-row"><span class="proj-caret">${open ? '▾' : '▸'}</span><i class="proj-dot ${dot}" title="${dotTitle}"></i>
        <span class="proj-name">${esc(p.name)}</span>${p.id === currentId ? '<span class="badge">Open now</span>' : ''}${tag}
        <span class="grow"></span><span class="proj-when">${esc(whenText(p.updatedAt))}</span>
        <button class="btn small primary" data-act="open">Open</button></div>${details}
    </div>`;
  }).join('');
}
async function moveProjectTo(id, folderId) {
  const r = await guard(() => api.moveProject(id, folderId || null));
  if (r === null && folderId) return;
  await refreshProjects();
}
async function addFolder() {
  const name = $('#newFolderName').value.trim();
  if (!name) { $('#newFolderName').focus(); return; }
  const f = await guard(() => api.createFolder(name));
  if (!f) return;
  $('#newFolderName').value = '';
  projView.folder = f.id;
  await refreshProjects();
}
async function finishRename(input, save) {
  const id = projView.renaming;
  projView.renaming = null;
  if (save && input && input.value.trim()) await guard(() => api.renameFolder(id, input.value));
  await refreshProjects();
}
async function deleteProjectAsk(id) {
  const row = $(`.proj[data-id="${CSS.escape(id)}"]`);
  const name = row ? $('.proj-name', row).textContent.replace('Open now', '').trim() : 'this shoot';
  if (!confirm(`Delete "${name}" from AnySync?\n\nOnly AnySync's copy of the work is deleted. Your footage, proxies and exported files are not touched.`)) return;
  const currentId = await api.currentProject().catch(() => null);
  await guard(() => api.deleteProject(id));
  if (id === currentId) { await guard(() => api.newProject()); resetProject(); render(); }
  await refreshProjects();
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
  const signature = clipCount() ? '' : '<div class="signature"><span class="gg-lockup centre" style="font-size:26px"><b>AnySync</b><span>by <i class="gg-wordmark" role="img" aria-label="GorillaGear"></i></span></span></div>';
  view.innerHTML = anchorNote + dropHint + `<div class="zones">` +
    zone('camera', 'Cameras', 'One track per camera. V1 is the first camera in this list, V2 the second, and so on.') +
    zone('audio', 'Audio', 'One track per recorder or microphone, below the camera audio.') + `</div>` + signature;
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
        <button class="btn small ghost" data-act="remove" title="Remove this track from the shoot (files are not touched)">✕</button>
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
const syncBadge = (c) => (c.uncertain ? '<span class="badge estimated unsure">Check</span>' : `<span class="badge ${c.status}">${labelOf(c.status)}</span>`);
const labelOf = (s) => ({ confirmed: 'Confirmed', estimated: 'Estimated', slowmo: 'Slow motion', unsynced: 'Unsynced' }[s] || s);

function renderTimeline() {
  if (window.TL) window.TL.render();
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
    <div class="tile estimated"><div class="v">${c.estimated || 0}</div><div class="l">Estimated${rep.uncertain ? ` · ${rep.uncertain} to check` : ''}</div></div>
    <div class="tile slowmo"><div class="v">${c.slowmo || 0}</div><div class="l">Slow motion</div></div>
    <div class="tile"><div class="v">${c.unsynced || 0}</div><div class="l">Unsynced</div></div>
    <div class="tile"><div class="v">${esc(total.text)}</div><div class="l">Time taken${total.note ? ' · ' + esc(total.note) : ''}</div></div></div>`;

  html += `<h3 class="sec">Tracks</h3><p class="sub">Audio reference: ${esc(rep.reference || 'none')}. Time of day on the timeline follows ${esc(rep.clockMaster || 'none')}. Differences are shown as hours:minutes:seconds:frames at ${fmt(rep.fps, rep.fps % 1 ? 2 : 0)} fps.</p>
    <table><tr><th>Track</th><th>Clock difference</th><th>Timecode difference</th><th>How it was locked</th><th class="num">Time taken</th><th class="num">Drift</th><th>Clips</th></tr>`;
  for (const d of rep.devices) {
    const probes = d.probes.map((p) => `<div class="probe">${p.agreed ? '<b>✓</b>' : '·'} ${esc(p.clip)}: ${p.agreed ? 'matched ' + esc(p.matchedTo) : p.strong ? 'matched ' + esc(p.matchedTo) + ' but disagreed with the other probes, so it was ignored' : 'no match'}${p.score != null ? `, score ${fmt(p.score)}, strength ${fmt(p.z, 1)}` : ''}</div>`).join('');
    html += `<tr><td><b>${esc(d.name)}</b><div class="probe">${d.type}${d.isReference ? ' · audio reference' : ''}</div></td>
      <td class="mono">${d.isClockMaster ? 'sets the time of day' : d.locked ? `${esc(d.clockDifferenceTc)}<div class="probe">${esc(d.clockDifferenceWords)}</div>` : d.clipByClip ? '<span class="probe">not the same for every clip</span>' : '<span class="badge unsynced">not found</span>'}</td>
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

  if (rep.byHand && rep.byHand.length) {
    html += `<h3 class="sec">If an unsynced clip should have matched</h3><p class="sub">AnySync compares all of its sound with every other recording first. Clips recorded with nothing else rolling have nothing to match, and can stay as they are.</p><ol class="sub">${rep.byHand.map((s) => `<li>${esc(s)}</li>`).join('')}</ol>`;
  }

  if (rep.skipped && rep.skipped.length) {
    html += `<h3 class="sec">Files left out</h3><table><tr><th>Track</th><th>File</th><th>Why</th></tr>${rep.skipped.map((s) => `<tr><td>${esc(s.track)}</td><td>${esc(s.name)}</td><td>${esc(s.reason)}</td></tr>`).join('')}</table>`;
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
    html += `<tr><td>${esc(x.device)}</td><td title="${esc(x.path)}">${esc(x.name)}</td><td>${syncBadge(x)}</td>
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
$('#btnExport').addEventListener('click', () => (state.whole ? Studio.openExport() : openExportPanel()));
$('#btnExportChange').addEventListener('click', changeExportDir);
$('#btnExportClose').addEventListener('click', () => $('#exportPanel').classList.add('hidden'));
$('#btnExportGo').addEventListener('click', runExport);
$('#pjPickTemplate').addEventListener('click', async () => {
  const dir = await api.pickProxyFolder('Choose your project template folder');
  if (!dir) return;
  exportPrefs.template = dir; saveExportPrefs(); showExportForm();
});
$('#pjClearTemplate').addEventListener('click', () => { exportPrefs.template = null; saveExportPrefs(); showExportForm(); });
$('#exportPanel').addEventListener('click', (e) => {
  const chip = e.target.closest('#exportPanel .ed-chip');
  if (!chip) return;
  chip.classList.toggle('on');
  chip.setAttribute('aria-pressed', String(chip.classList.contains('on')));
  readExportForm(); updateExportSummary();
});
$('#fmtSubsEngine').addEventListener('change', (e) => { exportPrefs.subsEngine = e.target.value; });
$('#exportPanel').addEventListener('change', (e) => {
  if (e.target.dataset && e.target.dataset.lav) { state.lavPick = state.lavPick || {}; state.lavPick[e.target.dataset.lav] = e.target.checked; }
  readExportForm(); updateExportSummary();
});
$('#btnProxies').addEventListener('click', openProxyPanel);
$('#btnDeliver').addEventListener('click', openDeliverPanel);
$('#btnDeliverClose').addEventListener('click', () => $('#deliverPanel').classList.add('hidden'));
$('#btnDeliverGo').addEventListener('click', startDelivery);
$('#deliverPanel').addEventListener('change', (e) => {
  if (e.target.id === 'dlDestSel') {
    if (e.target.value === '__other') { pickDeliverFolder(); return; }
    state.deliverDest = e.target.value;
    renderDestinations();
  }
  readDeliverForm();
  refreshPlan();
});
$('#dlName').addEventListener('input', refreshPlan);
$('#deliverPanel').addEventListener('click', (e) => {
  const b = e.target.closest('[data-fix]');
  if (!b) return;
  e.preventDefault();
  if (b.dataset.fix === 'pick') pickDeliverFolder();
  else if (b.dataset.fix === 'sendProxies') { $('#dlMedia').value = 'proxies'; readDeliverForm(); refreshPlan(); }
  else if (b.dataset.fix === 'proxies') { $('#deliverPanel').classList.add('hidden'); openProxyPanel(); }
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
$('#btnSubsCancel').addEventListener('click', () => {
  if (state.subs && state.subs.running) api.cancelSubtitles();
  else { state.subs = null; renderSubsBar(); }
});
$('#btnSubsOpen').addEventListener('click', () => { if (state.subs && state.subs.summary) api.showInFolder(state.subs.summary.files[0]); });
$('#btnSubsPause').addEventListener('click', async () => { await togglePause(state.subs, api.pauseSubtitles, 'Listening'); renderSubsBar(); });
$('#btnDeliverOpen').addEventListener('click', () => { if (state.delivery && state.delivery.root) api.openPath(state.delivery.root); });
$('#btnProxyClose').addEventListener('click', () => { readProxyPanel(); $('#proxyPanel').classList.add('hidden'); });
// Studio has the one Settings, and these are in it (settings-page.js). A change made there is taken up here
$('#pxInStudio').addEventListener('click', () => { $('#proxyPanel').classList.add('hidden'); window.toStudioSettings('sync', 'Proxies'); });
window.addEventListener('storage', (e) => {
  if (e.key === 'anysync.proxy') { proxySettings = loadProxySettings(); fillProxyForm(); }
  if (e.key === 'anysync.deliverPrefs') deliverPrefs = loadDeliverPrefs();
  if (e.key === 'anysync.exportPrefs') { exportPrefs = loadExportPrefs(); if (!$('#exportPanel').classList.contains('hidden')) showExportForm(); }
});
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
$('#exportResult').addEventListener('click', (e) => { const d = e.target.dataset || {}; if (d.file) api.showInFolder(d.file); else if (d.open) api.openPath(d.open); });
$('#projectName').addEventListener('input', (e) => { state.name = e.target.value.trim(); state.nameAuto = false; if (state.synced) { state.stale = true; render(); } else persist(); });
$('#btnProjects').addEventListener('click', openProjectsPanel);
$('#btnNewProject').addEventListener('click', newProject);
$('#btnProjectsClose').addEventListener('click', () => $('#projectsPanel').classList.add('hidden'));
$('#btnAddFolder').addEventListener('click', addFolder);
$('#newFolderName').addEventListener('keydown', (e) => { if (e.key === 'Enter') addFolder(); });
$('#projSearch').addEventListener('input', (e) => { projView.search = e.target.value; renderProjects(); });
$('#projSort').addEventListener('change', (e) => { projView.sort = e.target.value; renderProjects(); });
$('#projFolders').addEventListener('click', async (e) => {
  const rowEl = e.target.closest('.pf');
  if (!rowEl || rowEl.classList.contains('editing')) return;
  const id = rowEl.dataset.folder;
  const act = e.target.dataset.fact;
  if (act === 'rename') { projView.renaming = id; renderProjects(); return; }
  if (act === 'delete') {
    const f = projView.folders.find((x) => x.id === id);
    const n = projView.list.filter((p) => p.folder === id).length;
    if (!confirm(`Delete the folder "${f ? f.name : ''}"?\n\n${n ? `Its ${n} shoot${n === 1 ? ' is' : 's are'} kept and moved out of the folder.` : 'It is empty.'}`)) return;
    if (projView.folder === id) projView.folder = 'all';
    await guard(() => api.deleteFolder(id));
    await refreshProjects();
    return;
  }
  projView.folder = id;
  renderProjects();
});
$('#projFolders').addEventListener('keydown', (e) => {
  if (!e.target.classList.contains('pf-input')) return;
  if (e.key === 'Enter') { e.preventDefault(); finishRename(e.target, true); }
  else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finishRename(e.target, false); }
});
$('#projFolders').addEventListener('focusout', (e) => { if (e.target.classList.contains('pf-input') && projView.renaming) finishRename(e.target, true); });
// drag projects onto folders to move them; drag folders to put them in order
const PROJ_TYPE = 'application/x-anysync-project', FOLDER_TYPE = 'application/x-anysync-folder';
const clearDropMarks = () => $$('.pf.drop, .pf.before, .pf.after').forEach((x) => x.classList.remove('drop', 'before', 'after'));
$('#projectList').addEventListener('dragstart', (e) => {
  const row = e.target.closest('.proj');
  if (!row) return;
  e.dataTransfer.setData(PROJ_TYPE, row.dataset.id);
  e.dataTransfer.effectAllowed = 'move';
  row.classList.add('dragging-proj');
  $('#projectsPanel').classList.add('dragging-project');
});
$('#projectList').addEventListener('dragend', (e) => {
  const row = e.target.closest('.proj'); if (row) row.classList.remove('dragging-proj');
  $('#projectsPanel').classList.remove('dragging-project'); clearDropMarks();
});
$('#projFolders').addEventListener('dragstart', (e) => {
  const f = e.target.closest('.pf.real');
  if (!f) return;
  e.dataTransfer.setData(FOLDER_TYPE, f.dataset.folder);
  e.dataTransfer.effectAllowed = 'move';
  f.classList.add('dragging-folder');
});
$('#projFolders').addEventListener('dragend', (e) => { const f = e.target.closest('.pf'); if (f) f.classList.remove('dragging-folder'); clearDropMarks(); });
$('#projFolders').addEventListener('dragover', (e) => {
  const rowEl = e.target.closest('.pf');
  const types = [...e.dataTransfer.types];
  if (!rowEl) return;
  if (types.includes(PROJ_TYPE)) {
    if (['all', 'studio'].includes(rowEl.dataset.folder)) return;
    e.preventDefault(); e.stopPropagation();
    clearDropMarks(); rowEl.classList.add('drop');
  } else if (types.includes(FOLDER_TYPE)) {
    if (!rowEl.classList.contains('real')) return;
    e.preventDefault(); e.stopPropagation();
    const r = rowEl.getBoundingClientRect();
    clearDropMarks(); rowEl.classList.add(e.clientY < r.top + r.height / 2 ? 'before' : 'after');
  }
});
$('#projFolders').addEventListener('dragleave', (e) => { const rowEl = e.target.closest('.pf'); if (rowEl && !rowEl.contains(e.relatedTarget)) rowEl.classList.remove('drop', 'before', 'after'); });
$('#projFolders').addEventListener('drop', async (e) => {
  const rowEl = e.target.closest('.pf');
  if (!rowEl) return;
  const pid = e.dataTransfer.getData(PROJ_TYPE), fid = e.dataTransfer.getData(FOLDER_TYPE);
  if (pid && !['all', 'studio'].includes(rowEl.dataset.folder)) {
    e.preventDefault(); e.stopPropagation(); e.anysyncHandled = true;
    clearDropMarks();
    moveProjectTo(pid, rowEl.dataset.folder === 'none' ? null : rowEl.dataset.folder);
  } else if (fid && rowEl.classList.contains('real') && fid !== rowEl.dataset.folder) {
    e.preventDefault(); e.stopPropagation(); e.anysyncHandled = true;
    const after = rowEl.classList.contains('after');
    clearDropMarks();
    const ids = projView.folders.map((f) => f.id).filter((id) => id !== fid);
    ids.splice(ids.indexOf(rowEl.dataset.folder) + (after ? 1 : 0), 0, fid);
    await guard(() => api.reorderFolders(ids));
    await refreshProjects();
  } else clearDropMarks();
});
$('#projectList').addEventListener('change', (e) => {
  if (!e.target.classList.contains('proj-move')) return;
  const row = e.target.closest('.proj');
  if (!e.target.value && !projView.folders.length) return;
  moveProjectTo(row.dataset.id, e.target.value || null);
});
$('#projectList').addEventListener('click', (e) => {
  const row = e.target.closest('.proj');
  if (!row || row.dataset.studio || e.target.closest('select')) return;
  const act = e.target.dataset.act;
  if (act === 'open') { openProject(row.dataset.id); return; }
  if (act === 'delete') { deleteProjectAsk(row.dataset.id); return; }
  if (e.target.closest('.proj-details')) return;
  projView.expanded = projView.expanded === row.dataset.id ? null : row.dataset.id;
  renderProjects();
});
$('#projectList').addEventListener('dblclick', (e) => {
  const row = e.target.closest('.proj');
  if (!row || row.dataset.studio || e.target.closest('.proj-details, button, select')) return;
  openProject(row.dataset.id);
});

// any window closes with Escape or a click outside it (a drag that starts inside and ends outside doesn't count)
let backdropDown = null;
document.addEventListener('mousedown', (e) => { backdropDown = e.target.classList && e.target.classList.contains('overlay') ? e.target : null; }, true);
document.addEventListener('click', (e) => {
  const o = e.target;
  if (o === backdropDown && o.classList.contains('overlay') && o.id !== 'progress') o.classList.add('hidden');
  backdropDown = null;
});
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || e.defaultPrevented) return;
  const open = $$('.overlay').filter((o) => !o.classList.contains('hidden') && o.id !== 'progress');
  if (!open.length) { api.isFullScreen().then((on) => { if (on) api.fullScreen(false); }); return; }
  e.preventDefault();
  open[open.length - 1].classList.add('hidden');
});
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

// ---------- look
function renderThemes() {
  $('#themes').innerHTML = Theme.NAMES.map(([id, name]) => `<button class="theme" data-gg-theme="${id}" aria-pressed="${id === Theme.current()}"><i></i>${name}</button>`).join('');
}
$('#lookLink').addEventListener('click', () => { renderThemes(); $('#lookPanel').classList.remove('hidden'); });
$('#btnLookClose').addEventListener('click', () => $('#lookPanel').classList.add('hidden'));
$('#themes').addEventListener('click', (e) => {
  const pick = e.target.closest('.theme');
  if (!pick) return;
  Theme.choose(pick.dataset.ggTheme);
  renderThemes();
  $(`#themes [data-gg-theme="${Theme.current()}"]`).focus();
});

/** The colours chosen in any of the studio's apps, picked up when this window comes forward. */
async function followTheme() {
  const name = await api.sharedTheme().catch(() => null);
  if (!name || name === localStorage.getItem('anysync.studioLook') || !Theme.NAMES.some(([id]) => id === name)) return;
  localStorage.setItem('anysync.studioLook', name);
  if (name !== Theme.current()) Theme.choose(name);
}
window.addEventListener('focus', followTheme);
followTheme();

// ---------- full screen
function showFullScreen(on) {
  $('#btnFull').setAttribute('aria-pressed', String(!!on));
  const keys = /^Mac/.test(navigator.platform) ? 'Ctrl+Cmd+F' : 'F11';   // a Mac keeps F11 for itself
  $('#btnFull').title = on ? `Leave full screen (${keys} or Escape)` : `Full screen (${keys})`;
}
$('#btnFull').addEventListener('click', () => api.fullScreen());

// Back to GORILLAGEAR Studio, while it is running on this computer
async function lookForStudio() { $('#btnHome').classList.toggle('hidden', api.practice || !(await api.studioHome(false))); }
$('#btnHome').addEventListener('click', async () => { if (!(await api.studioHome(true))) lookForStudio(); });
lookForStudio();
setInterval(lookForStudio, 10000);
api.onFullScreen(showFullScreen);
api.isFullScreen().then(showFullScreen).catch(() => {});

render();
const pageReady = new Promise((r) => document.addEventListener('DOMContentLoaded', r, { once: true }));   // show-me.js comes after this file
api.onOpenFolder(openFolder);
if (!window.ONLY_SETTINGS) api.startFolder().then(async (dir) => {
  if (dir) { await openFolder(dir); return; }
  const list = await api.listProjects();
  await pageReady;   // studio-projects.js comes after this file too
  if (window.Studio) await window.Studio.refresh();
  if (clipCount() || state.whole || window.Studio && window.Studio.asked()) return;
  if (list && list.length || window.Studio && window.Studio.count()) openProjectsPanel();
  else if (list) ShowMe.offer();   // the first time
}).catch(() => {});
