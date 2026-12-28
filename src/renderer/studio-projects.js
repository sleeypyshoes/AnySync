'use strict';
/* GORILLAGEAR Studio's projects in Shoots, by the same names as in Studio, and a whole one on the Timeline tab.
   Studio keeps them: AnySync asks it each time, and changes nothing there. Without Studio none of this is seen.
   Loaded after app.js and uses its helpers (state, api, $, esc, guard, toast, projView). */
const Studio = (() => {
  const FOLDER = 'studio';           // its place in the list of folders in Shoots
  let list = null, seen = false;     // null: Studio isn't here
  let asked = false;                 // a project was asked for, so nothing at the start opens over it

  async function refresh() {
    list = api.studioProjects && !api.practice ? await api.studioProjects().catch(() => null) : null;
    if (projView.folder === FOLDER && !(list && list.length)) projView.folder = 'all';
    if (!seen && list && list.some((p) => !p.archived && p.parts.some((q) => q.recordings.length))) { seen = true; projView.folder = FOLDER; }   // the first time, what was just filmed
  }
  const current = () => (list || []).filter((p) => !p.archived);

  function recording(r) {
    const why = !r.dir ? 'Not on this computer right now' : !r.pictures ? 'Sound only, so there is nothing to line up' : '';
    return `<div class="sp-rec"><span class="sp-what">${esc(r.name || 'A recording')}</span><span class="proj-when">${esc(whenText(r.started))}</span><span class="grow"></span>`
      + (why ? `<span class="muted">${why}</span>` : `<button class="btn small" data-rec="${esc(r.dir)}">Open its sync</button>`) + '</div>';
  }
  function project(p) {
    const some = p.parts.some((q) => q.recordings.length), edited = p.parts.some((q) => q.recordings.some((r) => r.edited));
    const whole = !p.pictures ? (some ? '<span class="muted">Sound only: Studio opens it in your sound editor</span>' : '')
      : edited ? `<button class="btn small primary" data-whole="${esc(p.id)}">Open the whole project</button>` : some ? '<span class="muted">Nothing is synced yet: open a recording first</span>' : '';
    return `<div class="proj sp" data-studio="${esc(p.id)}"><div class="proj-row"><span class="proj-name">${esc(p.name)}</span><span class="grow"></span>${whole}</div>
      <div class="sp-parts">${p.parts.map((q) => `<div class="sp-part"><b>${q.number}. ${esc(q.name)}</b>${q.recordings.length ? q.recordings.map(recording).join('') : '<div class="sp-rec muted">Nothing recorded yet</div>'}</div>`).join('') || '<div class="sp-part muted">No parts yet. Add them in Studio, under Projects.</div>'}</div></div>`;
  }
  function draw(box, search) {
    const found = current().filter((p) => !search || [p.name, ...p.parts.flatMap((q) => [q.name, ...q.recordings.map((r) => r.name)])].join(' ').toLowerCase().includes(search));
    box.innerHTML = found.length ? found.map(project).join('') : '<div class="empty small">No projects match that search.</div>';
  }

  /** Studio's layout, as the Timeline tab shows a sync. */
  function asShown(id, flat) {
    const devices = [], clips = [];
    flat.tracks.forEach((t, i) => {
      const dev = { id: `studio${i}`, name: t.name, type: t.kind === 'video' ? 'camera' : 'audio' };
      devices.push(dev);
      t.clips.forEach((c, n) => clips.push({ key: `${i}/${n}`, path: c.path, name: c.path.split(/[\\/]/).pop(), start: c.start, duration: c.length, inSec: c.in, resting: !c.on,
        kind: t.kind, deviceId: dev.id, device: t.name, status: 'confirmed', method: '' }));
    });
    return { id, name: flat.name, parts: flat.parts, rate: { fps: flat.fps || 25 }, removed: [], report: { devices, clips, counts: {}, warnings: [] } };
  }
  async function openWhole(id) {
    if (!$('#progress').classList.contains('hidden')) { toast('AnySync is busy. Open that project again when this has finished.'); return; }
    busy('Opening the project', '', null);
    const got = await guard(() => api.studioProject(id));
    idle();
    if (!got) return;
    if (clipCount()) await guard(() => api.newProject());   // the shoot that was open stays saved
    resetProject();
    $$('.overlay').forEach((o) => o.classList.add('hidden'));
    state.whole = asShown(id, got.flat);
    state.name = got.flat.name; state.nameAuto = true; $('#projectName').value = state.name;
    for (const [orig, v] of Object.entries(got.proxies)) state.proxyStatus.set(orig, { path: orig, proxy: v.proxy, status: v.status });
    showTab('timeline');
    render();
    const gaps = got.flat.parts.filter((p) => p.gap);
    if (gaps.length) toast(`Not in it yet: ${gaps.map((p) => p.name).join(', ')}.`, true);
  }

  // ---------- the whole project, for an editor
  const chips = () => $$('#wholePanel .ed-chip');
  const anyEditor = () => chips().some((b) => exportPrefs.editors[b.dataset.ed]);
  const wantsMulticam = () => !!(api.multicamOn && exportPrefs.wholeMulticam);
  function drawExport() {
    for (const b of chips()) { const on = !!exportPrefs.editors[b.dataset.ed]; b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on)); }
    const multicam = wantsMulticam();
    $('#wholePanel .mc-opts').classList.toggle('hidden', !api.multicamOn);
    $('#whMulticam').checked = multicam;
    $('#whAutoCut').checked = !!exportPrefs.cut;
    $('#whCutRow').classList.toggle('hidden', !multicam);
    whyOff('#btnWholeGo', multicam || anyEditor() ? '' : 'Pick at least one editor first.');
  }
  function openExport() {
    $('#wholeResult').innerHTML = '';
    drawExport();
    $('#wholePanel').classList.remove('hidden');
  }
  const HOW = {
    premiere: 'In Premiere, open your project, then File, Import.',
    resolve: 'In Resolve, open your project, then File, Import, Timeline.',
    finalcut: 'On your Mac, open the .fcpxml with Final Cut.',
  };
  const last = (p) => p.split(/[\\/]/).pop();
  const saved = (file) => `<div>Saved <a data-file="${esc(file)}">${esc(last(file))}</a></div>`;
  async function exportWhole() {
    const { id } = state.whole, parts = [];
    let dir = null;
    $('#wholeResult').innerHTML = '';
    busy('Reading the footage', '', null);
    if (anyEditor()) { const made = await guard(() => api.exportStudioProject(id, exportPrefs.editors)); if (made) { dir = made.dir; parts.push(aboutJoined(made)); } }
    if (wantsMulticam()) { const made = await guard(() => api.exportStudioMulticam(id, { autoCut: !!exportPrefs.cut })); if (made) { dir = made.dir; parts.push(aboutMulticam(made)); } }
    idle();
    if (!dir) return;
    state.lastOutDir = dir;
    $('#wholeResult').innerHTML = `${parts.join('')}<div><a data-open="${esc(dir)}">Open the folder</a></div>`;
  }
  const several = (n, what) => `${n} ${what}${n === 1 ? '' : 's'}`;
  const aboutMulticam = (made) => `${saved(made.file)}<div class="muted">${several(made.parts, 'part')}, ${several(made.takes, 'take')}. Open it in Premiere: the parts are in Sequences.</div>${made.notes.map((n) => `<div class="muted">${esc(n)}</div>`).join('')}`;
  function aboutJoined(made) {
    const n = made.missing.length;
    const files = made.files.map(({ file, editors }) => `${saved(file)}<div class="muted">${editors.map((e) => HOW[e]).join(' ')}</div>`).join('');
    const lost = n ? `<div class="warn">${n === 1 ? 'One file couldn\'t be read, so it isn\'t' : `${n} files couldn't be read, so they aren't`} in it: ${esc(made.missing.slice(0, 3).map(last).join(', '))}${n > 3 ? ' and more' : ''}. Is a drive unplugged?</div>` : '';
    return files + lost;
  }
  $('#wholePanel').addEventListener('click', (e) => {
    const chip = e.target.closest('.ed-chip'), { file, open } = e.target.dataset;
    if (chip) { exportPrefs.editors[chip.dataset.ed] = !exportPrefs.editors[chip.dataset.ed]; saveExportPrefs(); drawExport(); }
    else if (file) api.showInFolder(file);
    else if (open) api.openPath(open);
  });
  $('#whMulticam').addEventListener('change', (e) => { exportPrefs.wholeMulticam = e.target.checked; saveExportPrefs(); drawExport(); });
  $('#whAutoCut').addEventListener('change', (e) => { exportPrefs.cut = e.target.checked; saveExportPrefs(); });
  $('#btnWholeGo').addEventListener('click', exportWhole);
  $('#btnWholeClose').addEventListener('click', () => $('#wholePanel').classList.add('hidden'));

  /** One recording as a shoot of its own: on the timeline if it has been synced, or else ready to be. */
  async function openRecording(dir) {
    if (dir === state.root) $('#projectsPanel').classList.add('hidden');
    else await openFolder(dir);
    if (dir === state.root) showTab(state.synced ? 'timeline' : 'tracks');
  }

  $('#projectList').addEventListener('click', (e) => {
    const { whole, rec } = e.target.dataset;
    if (whole) openWhole(whole);
    else if (rec) openRecording(rec);
  });
  // Studio, or an AI in it, asks for a project to be shown
  document.addEventListener('studio-shows', (e) => { const m = /^project:(.+)$/.exec(e.detail || ''); if (m) { asked = true; openWhole(m[1]); } });

  return { FOLDER, refresh, draw, openExport, asked: () => asked, count: () => current().length };
})();
window.Studio = Studio;
