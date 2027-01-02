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

  const all = (p) => p.parts.flatMap((q) => q.recordings.map((r) => ({ q, r })));
  const shootOf = (r) => (r.dir && projView.list.find((s) => s.root === r.dir)) || null;   // AnySync's own work on it, if there is any
  const synced = (r) => { const s = shootOf(r); return s ? Shoots.stateOf(s) : r.edited ? 'synced' : 'none'; };
  const latest = (p) => all(p).reduce((at, { r }) => (r.started > at ? r.started : at), '');
  let opened, line = null;            // the one project that is open (undefined: the newest), and the one recording

  function recording({ q, r }) {
    const s = shootOf(r), why = !r.dir ? 'Not on this computer' : !r.pictures ? 'Sound only' : '', id = `${q.number}/${r.dir || r.name}`;
    const name = `${q.number}. ${q.name}${q.recordings.length > 1 && r.name ? `, ${r.name}` : ''}`, about = [whenText(r.started), s && `${s.cameras} camera${s.cameras === 1 ? '' : 's'}`].filter(Boolean).join(', ');
    const more = s ? Shoots.details(s) : `<div class="proj-details"><p class="muted">${!r.dir ? 'Its files are on another computer or a drive that isn\'t connected.' : !r.pictures ? 'There is no video, so there is nothing to line up.' : 'AnySync hasn\'t opened this one yet.'}</p></div>`;
    return Shoots.line({ id: `data-line="${esc(id)}"`, open: line === id, name, about, state: synced(r), why, go: why ? '' : synced(r) === 'synced' ? 'Open' : 'Sync it', act: `data-rec="${esc(r.dir || '')}"`, menu: false, now: !!s && s.id === projView.currentId, more });
  }
  function project(p, open) {
    const mine = all(p).filter(({ r }) => r.pictures), done = mine.filter(({ r }) => synced(r) === 'synced').length, edited = all(p).some(({ r }) => r.edited);
    const says = !mine.length ? (all(p).length ? 'Sound only' : 'Nothing recorded yet') : done === mine.length ? `<i class="ck">${ICON.tick}</i>All synced` : `${done} of ${mine.length} synced`;
    const empty = p.parts.filter((q) => !q.recordings.length).map((q) => q.name);
    const inside = !open ? '' : all(p).map(recording).join('') + (!p.parts.length ? '<p class="proj-say">No parts yet. Add them in Studio, under Projects.</p>'
      : empty.length ? `<p class="proj-say">Not recorded yet: ${esc(empty.join(', '))}</p>` : '') + (all(p).length && !mine.length ? '<p class="proj-say">Studio opens this one in your sound editor.</p>' : '');
    return `<div class="group sp${open ? ' on' : ''}" data-studio="${esc(p.id)}"><div class="group-row"><button class="tw" data-turn aria-expanded="${open}" aria-label="What is in ${esc(p.name)}">${ICON.turn}</button>
      <button class="proj-go" data-turn tabindex="-1"><span class="pxi small" style="--x:1" aria-hidden="true"></span><span class="proj-name">${esc(p.name)}</span></button>
      <span class="proj-bars" aria-hidden="true">${mine.map(({ r }) => `<i${synced(r) === 'synced' ? ' class="on"' : ''}></i>`).join('')}</span><span class="group-says${mine.length && done === mine.length ? ' ok' : ''}">${says}</span>
      ${p.pictures && edited ? `<button class="btn small" data-whole="${esc(p.id)}">Open the whole project</button>` : ''}</div>${inside}</div>`;
  }
  function draw(box, search) {
    const by = projView.sort === 'name' ? (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }) : projView.sort === 'recent' ? (a, b) => latest(b).localeCompare(latest(a)) : () => 0;
    const found = current().filter((p) => !search || [p.name, ...p.parts.flatMap((q) => [q.name, ...q.recordings.map((r) => r.name)])].join(' ').toLowerCase().includes(search)).sort(by);
    if (opened === undefined && found.length && !search) opened = found[0].id;
    box.innerHTML = found.length ? found.map((p) => project(p, !!search || p.id === opened)).join('') : '<div class="empty small">No projects match that search.</div>';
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
  function drawExport() {
    for (const b of chips()) { const on = !!exportPrefs.editors[b.dataset.ed]; b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on)); }
    whyOff('#btnWholeGo', chips().some((b) => b.classList.contains('on')) ? '' : 'Pick at least one editor first.');
  }
  function openExport() {
    $('#wholeResult').innerHTML = '';
    drawExport();
    $('#wholePanel').classList.remove('hidden');
  }
  const HOW = {
    premiere: 'In Premiere, open your project, then File, Import.',
    project: 'Open it in Premiere. Each part has its own folder in Sequences.',
    resolve: 'In Resolve, open your project, then File, Import, Timeline.',
    finalcut: 'On your Mac, open the .fcpxml with Final Cut.',
  };
  const last = (p) => p.split(/[\\/]/).pop();
  const saved = (file) => `<div>Saved <a data-file="${esc(file)}">${esc(last(file))}</a></div>`;
  async function exportWhole() {
    $('#wholeResult').innerHTML = '';
    busy('Reading the footage', '', null);
    const made = await guard(() => api.exportStudioProject(state.whole.id, exportPrefs.editors, { autoCut: !!exportPrefs.cut }));
    idle();
    if (!made) return;
    state.lastOutDir = made.dir;
    const n = made.missing.length;
    const files = made.files.map(({ file, editors }) => `${saved(file)}<div class="muted">${file === made.premiere ? HOW.project : `${made.premiere && editors.includes('premiere') ? 'A spare, with no multicams. ' : ''}${editors.map((e) => HOW[e]).join(' ')}`}</div>`).join('');
    const lost = n ? `<div class="warn">${n === 1 ? 'One file couldn\'t be read, so it isn\'t' : `${n} files couldn't be read, so they aren't`} in it: ${esc(made.missing.slice(0, 3).map(last).join(', '))}${n > 3 ? ' and more' : ''}. Is a drive unplugged?</div>` : '';
    $('#wholeResult').innerHTML = `${files}${made.notes.map((x) => `<div class="muted">${esc(x)}</div>`).join('')}${lost}<div><a data-open="${esc(made.dir)}">Open the folder</a></div>`;
  }
  $('#wholePanel').addEventListener('click', (e) => {
    const chip = e.target.closest('.ed-chip'), { file, open } = e.target.dataset;
    if (chip) { exportPrefs.editors[chip.dataset.ed] = !exportPrefs.editors[chip.dataset.ed]; saveExportPrefs(); drawExport(); }
    else if (file) api.showInFolder(file);
    else if (open) api.openPath(open);
  });
  $('#btnWholeGo').addEventListener('click', exportWhole);
  $('#btnWholeClose').addEventListener('click', () => $('#wholePanel').classList.add('hidden'));

  /** One recording as a shoot of its own: on the timeline if it has been synced, or else ready to be. */
  async function openRecording(dir) {
    if (dir !== state.root) await openFolder(dir);
    if (dir === state.root) showTab(state.synced ? 'timeline' : 'tracks');
  }

  $('#projectList').addEventListener('click', (e) => {
    const b = e.target.closest('button'), group = e.target.closest('[data-studio]');
    if (!b || !group) return;
    if (b.dataset.whole) openWhole(b.dataset.whole);
    else if (b.dataset.act === 'open') openRecording(b.dataset.rec);
    else {
      const key = b.dataset.act === 'turn' ? b.closest('.proj').dataset.line : null;
      if (key) line = line === key ? null : key; else { opened = opened === group.dataset.studio ? null : group.dataset.studio; line = null; }
      Shoots.draw();
      const at = $(key ? `[data-line="${CSS.escape(key)}"] .tw` : `[data-studio="${CSS.escape(group.dataset.studio)}"] .tw`);
      if (at) at.focus();
    }
  });
  // Studio, or an AI in it, asks for a project to be shown
  document.addEventListener('studio-shows', (e) => { const m = /^project:(.+)$/.exec(e.detail || ''); if (m) { asked = true; openWhole(m[1]); } });

  return { FOLDER, refresh, draw, openExport, asked: () => asked, count: () => current().length };
})();
window.Studio = Studio;
