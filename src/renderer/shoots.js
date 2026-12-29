'use strict';
/* Your shoots, the first page. The folders are down the side. A line opens with the arrow in front of it, and its name or Open goes
   to it. Studio's own projects come first (studio-projects.js). Loaded after app.js and uses its helpers. */
const projView = { folder: 'all', sort: 'recent', search: '', list: [], folders: [], currentId: null, naming: null, expanded: null };
const Shoots = (() => {
  const panel = $('#projectsPanel'), box = $('#projectList'), side = $('#projFolders');
  const shown = () => !panel.classList.contains('hidden');
  const real = (id) => !['all', 'none', 'studio'].includes(id);
  const folderOf = (id) => projView.folders.find((f) => f.id === id);
  const some = (n, what) => `${n} ${what}${n === 1 ? '' : 's'}`;

  async function open() {
    if (window.TL) window.TL.stop();
    await refresh();
    panel.classList.remove('hidden');
    document.body.classList.add('at-shoots');
  }
  function leave() {
    if (!shown()) return;
    panel.classList.add('hidden');
    document.body.classList.remove('at-shoots');
    render();                              // the timeline is as wide as its page, which wasn't there
  }
  /** Back to the shoot that is open, if there is one. */
  function back() {
    if (!shown() || !(clipCount() || state.whole)) return false;
    leave();
    return true;
  }
  async function refresh() {
    const [list, folders, currentId] = await Promise.all([
      guard(() => api.listProjects()), guard(() => api.listFolders()), api.currentProject().catch(() => null), window.Studio && window.Studio.refresh()]);
    projView.list = list || []; projView.folders = folders || []; projView.currentId = currentId;
    if (real(projView.folder) && !folderOf(projView.folder)) projView.folder = 'all';
    draw();
  }

  function drawFolders() {
    const { list, folders } = projView, ofStudio = window.Studio ? window.Studio.count() : 0;
    const count = (id) => list.filter((p) => (id === 'none' ? !p.folder : p.folder === id)).length;
    const row = (id, picture, name, n) => {
      if (projView.naming === id) return naming(name);
      const own = real(id);
      return `<div class="pf${projView.folder === id ? ' on' : ''}${own ? ' real' : ''}" data-folder="${esc(id)}"${own ? ' draggable="true"' : ''}><button class="pf-go"${projView.folder === id ? ' aria-current="true"' : ''}><span class="pxi small" style="--x:${picture}" aria-hidden="true"></span><span class="pf-name">${esc(name)}</span><span class="pf-count">${n}</span></button>`
        + `${own ? `<button class="ic" data-fact="menu" aria-haspopup="menu" aria-label="Menu for ${esc(name)}">${ICON.dots}</button>` : ''}</div>`;
    };
    const naming = (name) => `<div class="pf editing"><input class="text-input pf-input" value="${esc(name)}" placeholder="Folder name, e.g. Day 2" aria-label="Folder name" spellcheck="false"></div>`;
    side.innerHTML = (ofStudio ? row('studio', 1, 'Studio projects', ofStudio) : '') + row('all', 12, ofStudio ? 'Shoots in AnySync' : 'All shoots', list.length)
      + folders.map((f) => row(f.id, 21, f.name, count(f.id))).join('') + (projView.naming === 'new' ? naming('') : '') + (folders.length ? row('none', 24, 'Not in a folder', count('none')) : '');
    const input = $('.pf-input');
    if (input) { input.focus(); input.select(); }
  }

  /** One line: the arrow, the name, when, whether it is synced, and the button that goes to it. */
  function line({ id, open, name, about, state: st, why, go, act, menu = true, now, more = '' }) {
    const said = why ? [why, ''] : { synced: ['Synced', `<i class="ck proj-dot synced" title="Synced">${ICON.tick}</i>`], stale: ['Changed since', '<i class="spot proj-dot stale" title="Synced, then changed"></i>'], none: ['Not synced yet', '<i class="ck no proj-dot none" title="Not synced yet"></i>'] }[st];
    return `<div class="proj${now ? ' current' : ''}${open ? ' open' : ''}" ${id}><div class="proj-row">`
      + `<button class="tw" data-act="turn" aria-expanded="${!!open}" aria-label="More about ${esc(name)}">${ICON.turn}</button>`
      + `<button class="proj-go" data-act="${go ? 'open' : 'turn'}" ${act || ''}><span class="proj-name">${esc(name)}</span>${now ? '<span class="badge now">Open now</span>' : ''}<span class="proj-when">${esc(about)}</span></button>`
      + `<span class="proj-state ${why ? 'why' : st}">${said[1]}<span>${said[0]}</span></span>${go ? `<button class="btn small" data-act="open" ${act || ''}>${go}</button>` : ''}`
      + `${menu ? `<button class="ic" data-act="menu" aria-haspopup="menu" aria-label="Menu for ${esc(name)}">${ICON.dots}</button>` : ''}</div>${open ? more : ''}</div>`;
  }
  /** What is known of a saved shoot. */
  function details(p) {
    const c = p.counts || {};
    const sync = p.synced ? `${c.confirmed || 0} confirmed${c.estimated ? `, ${c.estimated} estimated` : ''}${c.unsynced ? `, ${c.unsynced} unsynced` : ''}${c.slowmo ? `, ${c.slowmo} slow motion` : ''}${p.stale ? ' (changed since, sync again)' : ''}` : 'Not synced yet';
    const kv = (k, v, more = '') => `<div class="kv"><span>${k}</span><b${more}>${esc(v)}</b></div>`;
    return `<div class="proj-details">${kv('Footage', `${some(p.cameras, 'camera')}, ${some(p.tracks, 'track')}, ${some(p.clips, 'clip')}`)}${kv('Sync', sync)}`
      + `${p.removed ? kv('Taken out', some(p.removed, 'clip')) : ''}${kv('Proxies', p.proxies ? some(p.proxies, 'clip') : 'None yet')}`
      + `${p.root ? kv('Rushes', p.root, ` class="path" title="${esc(p.root)}"`) : ''}${kv('Made', whenText(p.createdAt))}</div>`;
  }
  const stateOf = (p) => (p.synced ? (p.stale ? 'stale' : 'synced') : 'none');

  function draw() {
    drawFolders();
    const { list, folders, folder, currentId } = projView, q = projView.search.trim().toLowerCase();
    const where = folder === 'studio' || folder === 'all' ? (window.IN_STUDIO ? 'Sync' : 'Your shoots') : folder === 'none' ? 'Not in a folder' : folderOf(folder).name;
    $('#shootsTitle').textContent = where;
    if (folder === 'studio') { window.Studio.draw(box, q); return; }
    let of = list.filter((p) => folder === 'all' || (folder === 'none' ? !p.folder : p.folder === folder));
    if (q) of = of.filter((p) => `${p.name} ${p.root || ''}`.toLowerCase().includes(q));
    const by = { recent: (a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)), created: (a, b) => String(b.createdAt).localeCompare(String(a.createdAt)),
      name: (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }) };
    of.sort(by[projView.sort] || by.recent);
    if (!of.length) {
      box.innerHTML = `<div class="empty small">${!list.length ? 'No shoots yet. Press New shoot, then scan the folder your footage is in. AnySync saves it as you work.'
        : q ? 'No shoots match that search.' : 'No shoots here yet. Drag one onto this folder, or press New shoot.'}</div>`;
      return;
    }
    box.innerHTML = `<div class="group">${of.map((p) => line({ id: `data-id="${esc(p.id)}" draggable="true"`, open: projView.expanded === p.id, name: p.name, state: stateOf(p), go: 'Open', now: p.id === currentId,
      about: [whenText(p.updatedAt), folder === 'all' && p.folder && (folderOf(p.folder) || {}).name].filter(Boolean).join(', '), more: details(p) })).join('')}</div>`;
  }

  // ---------- what the menus do
  async function moveTo(id, folderId) {
    const r = await guard(() => api.moveProject(id, folderId || null));
    if (r === null && folderId) return;
    await refresh();
  }
  async function remove(p) {
    if (!confirm(`Delete "${p.name}" from AnySync?\n\nOnly AnySync's copy of the work is deleted. Your footage, proxies and exported files are not touched.`)) return;
    const currentId = await api.currentProject().catch(() => null);
    await guard(() => api.deleteProject(p.id));
    if (p.id === currentId) { await guard(() => api.newProject()); resetProject(); render(); }
    await refresh();
  }
  function shootMenu(id, x, y) {
    const p = projView.list.find((q) => q.id === id);
    if (!p) return;
    Menu.show(p.name, [['Open', () => openProject(id)], [projView.expanded === id ? 'Hide the details' : 'Show the details', () => turn(id)], null,
      ...projView.folders.filter((f) => f.id !== p.folder).map((f) => [`Move to ${f.name}`, () => moveTo(id, f.id)]),
      !!p.folder && ['Take out of its folder', () => moveTo(id, null)], (p.folder || projView.folders.length) && null, ['Delete', () => remove(p), 'bad']].filter((w) => w !== 0 && w !== '' && w !== false), x, y);
  }
  function name(id) { projView.naming = id; drawFolders(); }
  async function named(input, save) {
    const id = projView.naming, to = input.value.trim();
    if (!id) return;
    projView.naming = null;
    if (save && to) {
      const f = await guard(() => (id === 'new' ? api.createFolder(to) : api.renameFolder(id, to)));
      if (f && id === 'new') projView.folder = f.id;
    }
    await refresh();
  }
  async function shift(id, by) {
    const ids = projView.folders.map((f) => f.id), at = ids.indexOf(id);
    ids.splice(at + by, 0, ...ids.splice(at, 1));
    await guard(() => api.reorderFolders(ids));
    await refresh();
  }
  async function removeFolder(f) {
    const n = projView.list.filter((p) => p.folder === f.id).length;
    if (!confirm(`Delete the folder "${f.name}"?\n\n${n ? `Its ${n} shoot${n === 1 ? ' is' : 's are'} kept and moved out of the folder.` : 'It is empty.'}`)) return;
    if (projView.folder === f.id) projView.folder = 'all';
    await guard(() => api.deleteFolder(f.id));
    await refresh();
  }
  function folderMenu(id, x, y) {
    const f = folderOf(id), at = projView.folders.indexOf(f);
    if (!f) return;
    Menu.show(f.name, [['Open', () => go(id)], ['Rename', () => name(id)], at > 0 && ['Move up', () => shift(id, -1)], at < projView.folders.length - 1 && ['Move down', () => shift(id, 1)], null,
      ['Delete, and keep its shoots', () => removeFolder(f), 'bad']], x, y);
  }
  const go = (id) => { projView.folder = id; draw(); };
  function turn(id) { projView.expanded = projView.expanded === id ? null : id; draw(); const b = $(`.proj[data-id="${CSS.escape(id)}"] .tw`, box); if (b) b.focus(); }
  const corner = (el) => { const r = el.getBoundingClientRect(); return [r.right - 284, r.bottom + 4]; };

  // ---------- pressing and typing
  $('#btnProjects').addEventListener('click', open);
  $('#btnNewProject').addEventListener('click', newProject);
  $('#btnMore').addEventListener('click', () => Menu.under($('#moreMenu'), $('#btnMore')));
  $('#btnShootsMore').addEventListener('click', (e) => Menu.show('Sync', [(clipCount() || state.whole) && [`Back to ${state.name || 'the open shoot'}`, back], ['Scan a folder', scanFolder], ['New folder', () => name('new')], ['Proxies', openProxyPanel],
    !(window.IN_STUDIO && api.phone) && ['Show me how', () => $('#btnShowMe').click()]].map((w) => w || false), ...corner(e.currentTarget)));
  $('#btnAddFolder').addEventListener('click', () => name('new'));
  $('#projSearch').addEventListener('input', (e) => { projView.search = e.target.value; draw(); });
  $('#projSort').addEventListener('change', (e) => { projView.sort = e.target.value; draw(); });
  side.addEventListener('click', (e) => {
    const row = e.target.closest('.pf');
    if (!row || row.classList.contains('editing')) return;
    if (e.target.closest('[data-fact]')) folderMenu(row.dataset.folder, ...corner(e.target.closest('button')));
    else go(row.dataset.folder);
  });
  side.addEventListener('dblclick', (e) => { const row = e.target.closest('.pf.real'); if (row && !e.target.closest('[data-fact]')) name(row.dataset.folder); });
  Menu.over(side, '.pf.real', (el, x, y) => folderMenu(el.dataset.folder, x, y));
  side.addEventListener('keydown', (e) => {
    if (e.key === 'F2' && e.target.closest('.pf.real')) { e.preventDefault(); name(e.target.closest('.pf').dataset.folder); return; }
    if (!e.target.classList.contains('pf-input')) return;
    if (e.key === 'Enter') { e.preventDefault(); named(e.target, true); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); named(e.target, false); }
  });
  side.addEventListener('focusout', (e) => { if (e.target.classList.contains('pf-input')) named(e.target, true); });
  box.addEventListener('click', (e) => {
    const row = e.target.closest('.proj[data-id]'), act = e.target.closest('[data-act]');
    if (!row || !act) return;
    if (act.dataset.act === 'open') openProject(row.dataset.id);
    else if (act.dataset.act === 'turn') turn(row.dataset.id);
    else shootMenu(row.dataset.id, ...corner(act));
  });
  Menu.over(box, '.proj[data-id]', (el, x, y) => shootMenu(el.dataset.id, x, y));

  // ---------- dragging: shoots onto folders to move them, folders to put them in order
  const SHOOT = 'application/x-anysync-project', FOLDER = 'application/x-anysync-folder';
  const clear = () => $$('.pf.drop, .pf.before, .pf.after').forEach((x) => x.classList.remove('drop', 'before', 'after'));
  const takes = (id) => !['all', 'studio'].includes(id);
  panel.addEventListener('dragstart', (e) => {
    const p = e.target.closest('.proj[data-id]'), f = e.target.closest('.pf.real');
    if (!p && !f) return;
    e.dataTransfer.setData(p ? SHOOT : FOLDER, p ? p.dataset.id : f.dataset.folder);
    e.dataTransfer.effectAllowed = 'move';
    (p || f).classList.add('dragged');
    if (p) panel.classList.add('dragging-project');
  });
  panel.addEventListener('dragend', () => { $$('.dragged', panel).forEach((x) => x.classList.remove('dragged')); panel.classList.remove('dragging-project'); clear(); });
  side.addEventListener('dragover', (e) => {
    const row = e.target.closest('.pf'), types = [...e.dataTransfer.types], shoot = types.includes(SHOOT);
    if (!row || !(shoot ? takes(row.dataset.folder) : types.includes(FOLDER) && row.classList.contains('real'))) return;
    e.preventDefault(); e.stopPropagation();
    const r = row.getBoundingClientRect();
    clear(); row.classList.add(shoot ? 'drop' : e.clientY < r.top + r.height / 2 ? 'before' : 'after');
  });
  side.addEventListener('dragleave', (e) => { const row = e.target.closest('.pf'); if (row && !row.contains(e.relatedTarget)) row.classList.remove('drop', 'before', 'after'); });
  side.addEventListener('drop', async (e) => {
    const row = e.target.closest('.pf'), p = e.dataTransfer.getData(SHOOT), f = e.dataTransfer.getData(FOLDER);
    if (!row || !(p || f)) return;
    e.preventDefault(); e.stopPropagation(); e.anysyncHandled = true;
    const to = row.dataset.folder, after = row.classList.contains('after');
    clear();
    if (p && takes(to)) moveTo(p, to === 'none' ? null : to);
    else if (f && row.classList.contains('real') && f !== to) {
      const ids = projView.folders.map((x) => x.id).filter((id) => id !== f);
      ids.splice(ids.indexOf(to) + (after ? 1 : 0), 0, f);
      await guard(() => api.reorderFolders(ids));
      await refresh();
    }
  });
  return { open, shown, leave, back, refresh, draw, line, details, stateOf, folder: () => (shown() && real(projView.folder) ? projView.folder : null) };
})();
