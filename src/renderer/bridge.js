'use strict';
/* AnySync as a page in GORILLAGEAR Studio's window: window.anysync as main/preload.js makes it, over the network of this
   computer (page/server.js) instead of Electron's messages. In AnySync's own window this does nothing. */
(() => {
  const begin = window.anysyncPage;
  if (window.anysync || !begin) return;
  for (const [key, value] of Object.entries(begin.kept)) if (localStorage.getItem(key) == null) localStorage.setItem(key, value);
  document.documentElement.classList.add('in-studio');
  document.documentElement.classList.toggle('away', begin.away);       // on another device than the one AnySync runs on
  if (begin.phone) document.documentElement.classList.add('on-phone', `on-${begin.phone}`);

  const client = crypto.randomUUID ? crypto.randomUUID() : String(Math.random()).slice(2);
  async function ask(channel, args) {
    let res;
    try {
      res = await fetch(`/api/call/${channel}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Client': client }, body: JSON.stringify(args) });
    } catch (_) { throw new Error('AnySync stopped. Open Sync again from Studio.'); }
    const said = await res.json().catch(() => ({ error: 'AnySync did not answer.' }));
    if (said && said.elsewhere) left();
    if (!res.ok) throw new Error(said.error);
    return said.value;
  }
  // a folder can only be asked for in the page once its line is open
  const settings = !!window.ONLY_SETTINGS;      // these change no shoot, so they are welcome beside a page that is used
  const line = new EventSource(`/api/events?client=${client}${settings ? '' : '&seat=1'}`);
  let begun;
  const opened = new Promise((r) => { begun = r; });
  line.addEventListener('open', () => { if (settings) begun(); else sit().catch(() => {}); });

  // ---------- AnySync has one shoot open at a time, so one page is used at a time: this one asks before it takes over from another
  const SEAT = 'anysync.seat', NOW = 'anysync.takeSeat';
  const seat = sessionStorage.getItem(SEAT) || client;
  sessionStorage.setItem(SEAT, seat);
  let gone = false;
  async function sit(now) {
    if (gone) return;
    now = now || !!sessionStorage.getItem(NOW);
    sessionStorage.removeItem(NOW);
    const { taken } = await ask('page-take', [seat, now]);
    if (taken) begun();
    else notHere('Sync is open somewhere else', 'It has one shoot open at a time, so it is used in one place at a time. Your work there is saved.', () => sit(true).catch(() => {}));
  }
  /** Another page took over: what is on this one is old, so it starts afresh if it is wanted again. */
  function left() {
    if (gone || settings) return;
    gone = true;
    notHere('Sync is being used somewhere else', 'It was opened on another screen or device. Your work is saved.', () => { sessionStorage.setItem(NOW, '1'); location.reload(); });
  }
  line.addEventListener('elsewhere', left);
  const page = new Promise((r) => (document.body ? r() : document.addEventListener('DOMContentLoaded', r, { once: true })));
  let note = null;
  async function notHere(title, say, here) {
    await page;
    if (note) note.remove();
    note = document.createElement('div');
    note.className = 'overlay elsewhere';
    note.innerHTML = `<div class="dialog" role="alertdialog" aria-label="${title}"><h2>${title}</h2><p>${say}</p><div class="dialog-actions"><button class="btn primary">Use it here</button></div></div>`;
    document.body.append(note);
    const b = note.querySelector('button');
    b.addEventListener('click', () => { note.remove(); note = null; here(); });
    b.focus();
  }
  const call = (channel) => async (...args) => { await opened; return ask(channel, args); };
  const heard = new Map();
  line.addEventListener('message', (e) => { const { channel, payload } = JSON.parse(e.data); (heard.get(channel) || []).forEach((fn) => fn(payload)); });
  line.addEventListener('choose', (e) => choose(JSON.parse(e.data)));
  const on = (channel) => (fn) => { heard.set(channel, [...(heard.get(channel) || []), fn]); };

  // in the phone app: it hands an address that isn't Studio's own to whatever opens it
  on('open-address')((address) => window.open(address, '_blank'));

  // ---------- choosing a folder or a file
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const FOLDER = '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path d="M3 6h6l2 2h10v11H3z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/></svg>';
  const DRIVE = '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path d="M8 3h8l3 3v15H5V6zM9 3v4M12 3v4M15 3v4" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/></svg>';
  const FILE = '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path d="M6 3h8l4 4v14H6z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/></svg>';
  let box = null;
  async function choose({ id, title, start, folder, make, types }) {
    if (box) box.done(null);
    const el = document.createElement('div');
    el.className = 'overlay chooser';
    el.innerHTML = `<div class="dialog" role="dialog" aria-label="${esc(title)}"><h2>${esc(title)}</h2>${begin.away ? `<p class="muted">Folders on ${esc(begin.machine)}</p>` : ''}
      <div class="ch-body"><nav class="ch-places" aria-label="Places"></nav><div class="ch-main"><div class="ch-at"><button class="btn small" data-up aria-label="Up a folder">Up</button><span class="path"></span></div><div class="ch-list"></div></div></div>
      <div class="dialog-actions">${make ? '<button class="btn" data-make>New folder</button>' : ''}<span class="grow"></span><button class="btn" data-no>Cancel</button>${folder ? '<button class="btn primary" data-yes>Choose this folder</button>' : ''}</div></div>`;
    document.body.append(el);
    const $ = (s) => el.querySelector(s);
    let at = null;
    const keys = (e) => { if (e.key === 'Escape') { e.stopImmediatePropagation(); done(null); } };
    function done(p) { el.remove(); removeEventListener('keydown', keys, true); box = null; ask('page-chosen', [id, p]).catch(() => {}); }
    box = { done };
    addEventListener('keydown', keys, true);
    const row = (o, icon, kind) => `<button class="ch-row" data-${kind}="${esc(o.path)}" title="${esc(o.path)}">${icon}<span>${esc(o.name)}</span></button>`;
    async function go(dir) {
      try { at = await ask('page-look', [dir, types]); } catch (e) { $('.ch-list').innerHTML = `<p class="muted">${esc(e.message)}</p>`; return false; }
      $('.ch-at .path').textContent = at.path;
      $('[data-up]').disabled = !at.up;
      $('.ch-list').innerHTML = at.dirs.map((d) => row(d, FOLDER, 'dir')).join('') + at.files.map((f) => row(f, FILE, 'file')).join('')
        || `<p class="muted">${folder ? 'No folders in here. Choose this folder if your files are in it.' : 'Nothing of that kind in here.'}</p>`;
      $('.ch-list').scrollTop = 0;
      return true;
    }
    el.addEventListener('click', async (e) => {
      const b = e.target.closest('button');
      if (!b) { if (e.target === el) done(null); return; }
      if (b.dataset.dir) go(b.dataset.dir);
      else if (b.dataset.file) done(b.dataset.file);
      else if ('up' in b.dataset) go(at.up);
      else if ('no' in b.dataset) done(null);
      else if ('yes' in b.dataset) { if (at) { localStorage.setItem('anysync.page.last', at.path); done(at.path); } }
      else if ('make' in b.dataset && at) {
        const name = prompt('Name of the new folder');
        if (name) try { await go(await ask('page-new-folder', [at.path, name])); } catch (err) { alert(err.message); }
      }
    });
    const places = await ask('page-starts', []);
    $('.ch-places').innerHTML = places.map((p) => row(p, p.kind === 'drive' ? DRIVE : FOLDER, 'dir')).join('');
    for (const dir of [start, localStorage.getItem('anysync.page.last'), ...places.map((p) => p.path)]) if (dir && await go(dir)) break;
    ($('[data-yes]') || $('[data-no]')).focus();
  }

  // ---------- things dropped on the page. The browser says what they are called and how big, not where they are
  const entryFile = (entry) => new Promise((r) => entry.file(r, () => r(null)));
  const entriesOf = (dir) => new Promise((r) => dir.createReader().readEntries(r, () => r([])));
  async function sample(dir) {
    const files = [], look = [[dir, '']];
    for (let i = 0; i < 12 && look.length && files.length < 6; i++) {
      const [d, at] = look.shift();
      for (const e of await entriesOf(d)) {
        if (e.isDirectory) look.push([e, `${at}${e.name}/`]);
        else if (files.length < 6) { const f = await entryFile(e); if (f) files.push({ at: at + e.name, size: f.size }); }
      }
    }
    return files;
  }
  async function findDropped(dt) {
    // the list is only there during the drop itself, so it is read before anything is waited for
    const got = [...(dt.items || [])].filter((it) => it.kind === 'file').map((it) => it.webkitGetAsEntry()).filter(Boolean);
    const things = await Promise.all(got.map(async (e) => ({ name: e.name, folder: e.isDirectory, files: e.isDirectory ? await sample(e) : [{ at: '', size: ((await entryFile(e)) || {}).size }] })));
    return things.length ? ask('page-find-dropped', [things]) : { dirs: [], files: [], lost: 0 };
  }

  // ---------- the practice is a page of its own, and comes back here
  const back = new URLSearchParams(location.search).get('back');
  if (begin.practice) window.close = () => { ask('leave-practice', []).catch(() => {}); location.replace(/^\d+$/.test(back || '') ? `http://${location.hostname}:${back}/?in=studio` : '/'); };
  const practise = async (look) => { const { port } = await ask('open-practice', [look]); location.assign(`http://${location.hostname}:${port}/?in=studio&back=${location.port}`); };

  const full = async (want) => {
    const now = !!document.fullscreenElement;
    if (want == null ? !now : want) { if (!now) await document.documentElement.requestFullscreen(); } else if (now) await document.exitFullscreen();
  };
  window.anysync = {
    multicamOn: begin.multicamOn, practice: begin.practice, phone: begin.phone, away: begin.away, practiceLook: begin.practiceLook, openPractice: practise, findDropped,
    mediaUrl: (p) => `/media?path=${encodeURIComponent(p)}`,
    fullScreen: full, isFullScreen: async () => !!document.fullscreenElement,
    onFullScreen: (fn) => document.addEventListener('fullscreenchange', () => fn(!!document.fullscreenElement)),
    studioHome: async () => false,             // Studio is all round this page already
    onOpenFolder: on('open-folder'), onUpdateState: on('update-state'), onProblem: on('app-problem'), onDeliverEvent: on('deliver-event'),
    onReviewEvent: on('review-event'), onSubtitlesEvent: on('subtitles-event'), onProxyEvent: on('proxy-event'), onProgress: on('progress'),
  };
  for (const [name, channel] of Object.entries({
    pickFolder: 'pick-folder', startFolder: 'start-folder', findShoot: 'find-shoot', sharedTheme: 'shared-theme', studioProjects: 'studio-projects', studioProject: 'studio-project', exportStudioProject: 'studio-project-export', carrySettings: 'carry-settings', pickXml: 'pick-xml', pickOutDir: 'pick-outdir', scan: 'scan',
    openSavedSync: 'open-saved-sync', probePaths: 'probe-paths', readAnchors: 'read-anchors', sync: 'sync', renameSync: 'sync-rename', exportAll: 'export', defaultExportDir: 'default-export-dir',
    mainFolder: 'main-folder', showInFolder: 'show-in-folder', version: 'version', updateState: 'update-state', checkForUpdates: 'update-check', installUpdate: 'update-install',
    openDownloadPage: 'update-download-page', proxyOptions: 'proxy-options', pickProxyFolder: 'pick-proxy-folder', startProxies: 'proxies-start', cancelProxies: 'proxies-cancel',
    pauseProxies: 'proxies-pause', pauseDelivery: 'deliver-pause', pauseReview: 'review-pause', openLog: 'open-log', cloudFolders: 'cloud-folders', planDelivery: 'deliver-plan',
    startDelivery: 'deliver-start', cancelDelivery: 'deliver-cancel', openPath: 'open-path', startReview: 'review-start', cancelReview: 'review-cancel',
    startSubtitles: 'subtitles-start', speechEngines: 'speech-engines', cancelSubtitles: 'subtitles-cancel', pauseSubtitles: 'subtitles-pause', listProjects: 'projects-list',
    saveProject: 'project-save', newProject: 'project-new', openProject: 'project-open', deleteProject: 'project-delete', currentProject: 'project-current',
    listFolders: 'folders-list', createFolder: 'folder-create', renameFolder: 'folder-rename', reorderFolders: 'folders-reorder', deleteFolder: 'folder-delete',
    moveProject: 'project-move', setRemoved: 'edits-set', listProxies: 'proxies-list', deleteProxies: 'proxies-delete', linkProxy: 'proxies-link', relinkProxies: 'proxies-relink',
  })) window.anysync[name] = call(channel);
})();
