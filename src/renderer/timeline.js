'use strict';
/* Timeline tab: a viewer that plays every camera at once from its proxy, with sound
   from the track you choose, above a timeline you can zoom and scrub smoothly.
   Loaded after app.js and uses its helpers (state, api, $, esc, dur, labelOf, toast). */
(() => {
  const LANE_H = 34;
  const LABEL_W = 170;
  const MIN_PPS = 0.002;      // pixels per second when zoomed right out
  const MAX_PPS = 400;        // about 16 px per frame at 25 fps

  const tl = {
    built: null,         // the synced result this view was built for
    clips: [], devs: [], t0: 0, t1: 1,
    pps: null,           // pixels per second (null = fit on next draw)
    scroll: 0,           // seconds at the left edge
    playhead: null,      // seconds (same clock as clip.start)
    playing: false, wallStart: 0, headStart: 0,
    listen: 'auto',      // device id, 'auto' or 'all'
    volume: 0.9,
    selected: null,      // the clip the info line describes
    sel: new Set(),      // selected clips (Ctrl or Shift click adds)
    undo: [], redo: [],  // earlier and later lists of removed clips
    tiles: new Map(),    // device id -> { el, video, clip }
    audio: new Map(),    // device id -> { el, clip }
    raf: 0, lastSync: 0,
  };
  window.TL = tl;

  // ---------- helpers
  function fileUrl(p) {
    if (window.anysync.mediaUrl) return window.anysync.mediaUrl(p);
    let s = String(p).replace(/\\/g, '/');
    if (!s.startsWith('/')) s = '/' + s;                 // C:/x -> /C:/x
    return 'file://' + s.split('/').map((seg, i) => (i === 1 && /^[A-Za-z]:$/.test(seg) ? seg : encodeURIComponent(seg))).join('/');
  }
  function clockText(sec, fps) {
    if (sec == null) return '--:--:--:--';
    const f = Math.round(fps || 25);
    const day = ((sec % 86400) + 86400) % 86400;
    const whole = Math.floor(day + 1e-6);
    const fr = Math.floor((day - whole) * f + 1e-6);
    const p = (n) => String(n).padStart(2, '0');
    return `${p(Math.floor(whole / 3600))}:${p(Math.floor(whole / 60) % 60)}:${p(whole % 60)}:${p(fr)}`;
  }
  function spanText(sec) {
    sec = Math.max(0, sec);
    const h = Math.floor(sec / 3600), m = Math.floor(sec / 60) % 60, s = Math.floor(sec % 60);
    return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
  }
  const fps = () => (shown() && shown().rate && shown().rate.fps) || 25;
  const proxyOf = (clip) => { const p = state.proxyStatus.get(clip.path); return p && p.proxy ? p.proxy : null; };
  const playable = (clip) => proxyOf(clip) || clip.path;
  // What is shown: this shoot's sync, or the whole of a Studio project (studio-projects.js), which is only looked at
  const shown = () => state.whole || state.synced;
  const keyOf = (c) => c.key || c.path;                  // a file can be on a project's timeline many times
  // where in its file a clip is at that moment: later parts of a file with sound missing from its middle sit further on
  const into = (c, t) => {
    let at = t - c.start;
    for (const g of [...(c.gaps || [])].reverse()) {
      const before = c.gaps.slice(0, c.gaps.indexOf(g)).reduce((n, x) => n + x.by, 0);
      if (at >= g.at + before + g.by) { at -= before + g.by; break; }
      if (at > g.at + before) { at = g.at; break; }
    }
    return at + (c.inSec || 0);
  };
  const lengthOf = (c) => c.duration + (c.gaps || []).reduce((n, g) => n + g.by, 0);
  const removedSet = () => new Set((shown() && shown().removed) || []);
  const isRemoved = (c) => removedSet().has(c.path);
  // removed clips are skipped by the viewer, just as they are left out of the exports
  const clipAt = (devId, t) => { const out = removedSet(); return tl.clips.find((c) => c.deviceId === devId && t >= c.start && t < c.start + lengthOf(c) && !out.has(c.path)) || null; };
  const lanesW = () => Math.max(100, ($('#tlLanes') || { clientWidth: 800 }).clientWidth);

  function build() {
    const rep = shown().report;
    tl.built = shown();
    tl.clips = rep.clips.filter((c) => c.start != null && (c.status === 'confirmed' || c.status === 'estimated'));
    tl.devs = rep.devices.filter((d) => tl.clips.some((c) => c.deviceId === d.id));
    tl.t0 = tl.clips.length ? Math.min(...tl.clips.map((c) => c.start)) : 0;
    tl.t1 = tl.clips.length ? Math.max(...tl.clips.map((c) => c.start + lengthOf(c))) : 1;
    tl.pps = null;
    // start where the first camera is rolling, so there is a picture straight away
    const firstCam = tl.clips.filter((c) => c.kind === 'video').sort((a, b) => a.start - b.start)[0];
    tl.playhead = firstCam ? firstCam.start : tl.t0;
    tl.selected = null;
    tl.sel.clear();
    tl.undo = []; tl.redo = [];
    stop();
  }

  // ---------- clean-up: taking clips out of the exports
  async function setRemoved(list, record = true) {
    if (state.whole) return;
    const before = (state.synced.removed || []).slice();
    const res = await guard(() => api.setRemoved(list));
    if (!res) return;
    if (record) { tl.undo.push(before); if (tl.undo.length > 200) tl.undo.shift(); tl.redo = []; }
    // keep the same object so the view keeps its zoom and playhead
    Object.assign(state.synced, res);
    drawLanes(); drawOthers(); drawEditBar(); syncMedia(true);
    if (tl.selected) showInfo(tl.clips.find((c) => c.path === tl.selected) || state.synced.report.clips.find((c) => c.path === tl.selected));
    if (typeof renderStatus === 'function') renderStatus();
  }
  /** Delete key: takes the selected clips out, or puts them back if they are all out already. */
  function toggleSelected() {
    if (state.whole) { toast('This is the whole project, to look at. To take a clip out, open its recording in Shoots.', true); return; }
    if (!tl.sel.size) { toast('Click a clip first, then press Delete to take it out of the exports.', true); return; }
    const out = removedSet();
    const all = [...tl.sel].every((p) => out.has(p));
    for (const p of tl.sel) { if (all) out.delete(p); else out.add(p); }
    setRemoved([...out]);
  }
  function undo() { if (!tl.undo.length) return; tl.redo.push((state.synced.removed || []).slice()); setRemoved(tl.undo.pop(), false); }
  function redo() { if (!tl.redo.length) return; tl.undo.push((state.synced.removed || []).slice()); setRemoved(tl.redo.pop(), false); }
  tl.undoRemove = undo; tl.redoRemove = redo; tl.toggleSelected = toggleSelected;

  function drawEditBar() {
    if (!$('#tlRemove')) return;
    for (const id of ['#tlRemove', '#tlUndo', '#tlRedo']) $(id).classList.toggle('hidden', !!state.whole);
    if (state.whole) { $('#tlRestore').classList.add('hidden'); $('#tlEditNote').textContent = 'The whole project, as it goes to your editor. Export makes it for Premiere, Resolve or Final Cut. To change a sync, open that recording in Shoots.'; return; }
    const n = (state.synced.removed || []).length;
    const out = removedSet();
    const selN = tl.sel.size;
    const allOut = selN && [...tl.sel].every((p) => out.has(p));
    $('#tlRemove').disabled = !selN;
    $('#tlRemove').textContent = allOut ? (selN > 1 ? `Put ${selN} clips back` : 'Put clip back') : (selN > 1 ? `Remove ${selN} clips` : 'Remove clip');
    $('#tlUndo').disabled = !tl.undo.length;
    $('#tlRedo').disabled = !tl.redo.length;
    $('#tlRestore').classList.toggle('hidden', !n);
    $('#tlEditNote').textContent = n ? `${n} clip${n === 1 ? '' : 's'} taken out: left out of exports, deliveries and review videos` : 'Select clips and press Delete to leave them out of the exports. Ctrl or Shift click selects more.';
  }

  // ---------- page
  tl.render = function render() {
    const view = $('#view-timeline');
    if (!shown()) { stop(); tl.built = null; view.innerHTML = `<div class="empty">Nothing to show yet. Add your footage on the Tracks tab and press Sync.</div>`; return; }
    if (tl.built !== shown() || !$('#tlRoot', view)) {
      if (tl.built !== shown()) build();
      paintPage(view);
    }
    drawLanes();
    drawOthers();
    drawEditBar();
  };

  function paintPage(view) {
    const cams = tl.devs.filter((d) => d.type === 'camera');
    const sound = tl.devs;
    view.innerHTML = `<div id="tlRoot" class="tl-root">
      <div class="viewer">
        <div id="tlGrid" class="vgrid n${Math.min(cams.length, 9)}">${cams.map((d) => `<div class="vtile" data-dev="${esc(d.id)}"><video muted playsinline preload="auto"></video><div class="vtile-name">${esc(d.name)}</div><div class="vtile-clip"></div><div class="vtile-off">Not recording</div></div>`).join('') || '<div class="vtile-none">No cameras on the timeline.</div>'}</div>
        <div class="transport">
          <button id="tlPlay" class="btn primary play" title="Play / pause (Space)">▶</button>
          <button id="tlBack" class="btn small" title="Back one second (←)">−1s</button>
          <button id="tlFwd" class="btn small" title="Forward one second (→)">+1s</button>
          <div class="tc"><div id="tlTc" class="tc-main">--:--:--:--</div><div id="tlPos" class="tc-sub"></div></div>
          <label class="listen">Sound from <select id="tlListen"><option value="auto">Recorders (lavs)</option>${sound.map((d) => `<option value="${esc(d.id)}">${esc(d.name)}</option>`).join('')}<option value="all">Everything at once (an echo means a clip is off)</option></select></label>
          <input id="tlVol" type="range" min="0" max="1" step="0.05" value="${tl.volume}" title="Volume">
          <div id="tlNote" class="tl-note"></div>
        </div>
      </div>
      <div id="tlSplit" class="tl-split" title="Drag to change the size of the video and the timeline. Double-click to reset."><i></i></div>
      <div class="tl-lower">
        <div class="tl-bar">
          <button id="tlRemove" class="btn small" title="Take the selected clips out of the exports (Delete)">Remove clip</button>
          <button id="tlUndo" class="btn small" title="Undo (Ctrl+Z)">Undo</button>
          <button id="tlRedo" class="btn small" title="Redo (Ctrl+Shift+Z)">Redo</button>
          <span id="tlEditNote" class="muted tl-editnote"></span>
          <a id="tlRestore" class="link hidden">Put everything back</a>
          <span class="grow"></span>
          <div class="legend" title="Ctrl + scroll or pinch to zoom · scroll or drag to move · click to jump · Space to play">${state.whole ? '<span><i style="background:var(--green)"></i>In the edit</span><span><i class="lg-resting"></i>There to swap in</span><span><i class="lg-removed"></i>Nothing yet</span>' : '<span><i style="background:var(--green)"></i>Confirmed</span><span><i style="background:var(--orange)"></i>Estimated</span><span><i class="lg-unsure"></i>Check</span><span><i class="lg-removed"></i>Taken out</span>'}</div>
          <button id="tlOut" class="btn small" title="Zoom out (−)">−</button>
          <input id="tlZoom" type="range" min="0" max="1000" step="1" title="Zoom (Ctrl + scroll)">
          <button id="tlIn" class="btn small" title="Zoom in (+)">+</button>
          <button id="tlFit" class="btn small" title="Show ${state.whole ? 'the whole project' : 'the whole day'} (F)">Fit</button>
        </div>
        <div class="tl2">
          <div class="ruler-label">${state.whole ? 'Time in the video' : 'Time of day'}</div>
          <div id="tlLabels" class="tl2-labels">${state.whole ? '<div class="lab">Parts</div>' : ''}${tl.devs.map((d) => `<div class="lab" title="${esc(d.name)}">${d.type === 'audio' ? '🎙' : '🎥'} ${esc(d.name)}</div>`).join('')}</div>
          <div id="tlLanes" class="tl2-lanes" tabindex="0">
            <div id="tlRuler" class="ruler"></div>
            <div id="tlTrackScroll" class="track-scroll"><div id="tlTracks"></div></div>
            <div id="tlHead" class="head"></div>
          </div>
        </div>
        <div id="tlInfo" class="tl-info"></div>
        <div id="tlOthers" class="tl-others"></div>
      </div>
    </div>`;
    tl.tiles.clear();
    for (const el of $$('.vtile[data-dev]', view)) tl.tiles.set(el.dataset.dev, { el, video: $('video', el), clip: null });
    tl.audio.forEach((a) => { a.el.pause(); a.el.removeAttribute('src'); });
    tl.audio.clear();
    $('#tlListen').value = tl.listen;
    wire();
    const saved = Number(localStorage.getItem('anysync.viewerHeight'));
    requestAnimationFrame(() => setViewerHeight(saved > 0 ? saved : null));
    updateHead();
    syncMedia(true);
  }

  // ---------- layout: viewer height and the camera grid
  function setViewerHeight(px) {
    const root = $('#tlRoot');
    if (!root) return;
    const viewer = $('.viewer', root);
    const total = root.getBoundingClientRect().height;
    if (px == null) { viewer.style.height = ''; }
    else viewer.style.height = `${Math.round(Math.max(150, Math.min(px, total - 200)))}px`;
    layoutGrid();
    drawLanes();
  }
  /** Picks the number of columns that shows the cameras biggest in the space there is. */
  function layoutGrid() {
    const grid = $('#tlGrid');
    if (!grid) return;
    const n = grid.querySelectorAll('.vtile').length;
    if (!n) return;
    const W = grid.clientWidth, H = grid.clientHeight;
    let best = 1, bestArea = 0;
    for (let cols = 1; cols <= n; cols++) {
      const rows = Math.ceil(n / cols);
      const w = W / cols, h = H / rows;
      const vw = Math.min(w, h * 16 / 9);
      if (vw * vw * 9 / 16 > bestArea + 1) { bestArea = vw * vw * 9 / 16; best = cols; }
    }
    grid.style.gridTemplateColumns = `repeat(${best}, 1fr)`;
    grid.style.gridTemplateRows = `repeat(${Math.ceil(n / best)}, 1fr)`;
  }

  // ---------- lanes, ruler, zoom
  function fitPps() { return Math.max(MIN_PPS, Math.min(MAX_PPS, (lanesW() - 24) / Math.max(1, tl.t1 - tl.t0))); }
  function clampScroll() {
    const visible = lanesW() / tl.pps;
    const pad = visible * 0.05;
    tl.scroll = Math.min(Math.max(tl.scroll, tl.t0 - pad), Math.max(tl.t0 - pad, tl.t1 - visible + pad));
  }
  const xOf = (t) => (t - tl.scroll) * tl.pps;
  const tOf = (x) => tl.scroll + x / tl.pps;
  const zoomToSlider = (pps) => Math.round((Math.log(pps / MIN_PPS) / Math.log(MAX_PPS / MIN_PPS)) * 1000);
  const sliderToZoom = (v) => MIN_PPS * Math.pow(MAX_PPS / MIN_PPS, v / 1000);

  function zoomAt(newPps, x) {
    const anchor = tOf(x);
    tl.pps = Math.max(Math.min(newPps, MAX_PPS), Math.min(fitPps(), MIN_PPS * 10));
    tl.scroll = anchor - x / tl.pps;
    clampScroll();
    drawLanes();
  }
  function fit() { tl.pps = fitPps(); tl.scroll = tl.t0 - 12 / tl.pps; drawLanes(); }

  let drawQueued = false;
  function drawLanes() {
    if (drawQueued) return;
    drawQueued = true;
    requestAnimationFrame(() => { drawQueued = false; drawNow(); });
  }
  function drawNow() {
    const lanes = $('#tlLanes');
    if (!lanes) return;
    if (tl.pps == null) fit();
    clampScroll();
    const W = lanesW();
    const a = tOf(0), b = tOf(W);
    // ruler: pick a step that leaves ~110 px between labels
    const steps = [1 / fps(), 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 14400];
    const step = steps.find((s) => s * tl.pps >= 110) || 14400;
    const minor = steps.filter((s) => s < step).reverse().find((s) => s * tl.pps >= 14) || null;
    let ruler = '';
    if (minor) for (let t = Math.ceil(a / minor) * minor; t < b; t += minor) ruler += `<i class="mt" style="left:${xOf(t).toFixed(1)}px"></i>`;
    for (let t = Math.ceil(a / step) * step; t < b; t += step) {
      const label = step < 1 ? clockText(t, fps()) : clockText(t, fps()).slice(0, step < 60 ? 8 : 5);
      ruler += `<div class="tk" style="left:${xOf(t).toFixed(1)}px">${label}</div>`;
    }
    $('#tlRuler').innerHTML = ruler;
    // clips: only those on screen, positioned in pixels
    let html = '';
    const out = removedSet();
    const parts = state.whole ? state.whole.parts : null, first = parts ? 1 : 0;
    if (parts) {
      html += '<div class="lane2" style="top:0">';
      for (const p of parts) {
        if (p.start > b || p.start + p.length < a) continue;
        const said = `${p.number}. ${p.name}${p.gap ? `: ${p.gap.toLowerCase()}` : ''}`;
        html += `<div class="blk2 part${p.gap ? ' gap' : ''}" title="${esc(said)}" style="left:${xOf(p.start).toFixed(1)}px;width:${Math.max(2, p.length * tl.pps - 1).toFixed(1)}px"><span>${esc(said)}</span></div>`;
      }
      html += '</div>';
    }
    tl.devs.forEach((d, row) => {
      html += `<div class="lane2" style="top:${(row + first) * LANE_H}px">`;
      for (const c of tl.clips) {
        if (c.deviceId !== d.id || c.start > b || c.start + lengthOf(c) < a) continue;
        const x = xOf(c.start), w = Math.max(2, lengthOf(c) * tl.pps);
        const sel = tl.sel.has(keyOf(c)) ? ' sel' : '';
        const px = proxyOf(c) ? ' has-proxy' : '';
        const gone = out.has(c.path) ? ' removed' : '';
        const unsure = c.uncertain ? ' unsure' : '';
        html += `<div class="blk2 ${c.status}${unsure}${sel}${px}${gone}${c.resting ? ' resting' : ''}" data-path="${esc(keyOf(c))}" style="left:${x.toFixed(1)}px;width:${w.toFixed(1)}px">${w > 46 ? `<span>${c.uncertain ? 'Check · ' : ''}${esc(c.name)}</span>` : c.uncertain && w > 10 ? '?' : ''}</div>`;
      }
      html += '</div>';
    });
    const tracksEl = $('#tlTracks');
    tracksEl.style.height = `${(tl.devs.length + first) * LANE_H}px`;
    tracksEl.innerHTML = html;
    const z = $('#tlZoom');
    if (z && document.activeElement !== z) z.value = zoomToSlider(tl.pps);
    updateHead();
  }

  function updateHead() {
    const head = $('#tlHead');
    if (!head || tl.playhead == null) return;
    const x = xOf(tl.playhead);
    head.style.transform = `translateX(${x.toFixed(1)}px)`;
    head.style.display = x < -2 || x > lanesW() + 2 ? 'none' : 'block';
    $('#tlTc').textContent = clockText(tl.playhead, fps());
    $('#tlPos').textContent = `${spanText(tl.playhead - tl.t0)} of ${spanText(tl.t1 - tl.t0)}${state.whole ? '' : ' · time of day'}`;
  }

  function drawOthers() {
    const box = $('#tlOthers');
    if (!box) return;
    const others = shown().report.clips.filter((c) => ['slowmo', 'unsynced', 'short'].includes(c.status));
    box.classList.toggle('hidden', !others.length);
    if (!others.length) { box.innerHTML = ''; return; }
    const out = removedSet();
    const group = (st, label) => {
      const list = others.filter((c) => c.status === st);
      if (!list.length) return '';
      return `<span class="tlo-label">${label} (${list.length})</span>` + list.map((c) => `<span class="chip clickable${out.has(c.path) ? ' removed' : ''}" data-path="${esc(c.path)}" title="${out.has(c.path) ? 'Taken out of the exports. Click to put it back.' : 'On the All clips timeline in the exports. Click to take it out.'} ${esc(c.reason || c.method || '')}">${esc(c.device)} · ${esc(c.name)}</span>`).join('');
    };
    box.onclick = (e) => {
      const chip = e.target.closest('.chip[data-path]');
      if (!chip) return;
      const set = removedSet();
      if (set.has(chip.dataset.path)) set.delete(chip.dataset.path); else set.add(chip.dataset.path);
      setRemoved([...set]);
    };
    box.innerHTML = `<span class="tlo-title">Not on the timeline:</span>${group('slowmo', 'Slow Motion')}${group('unsynced', 'Unsynced')}${group('short', 'Very short')}`;
  }

  function showInfo(c) {
    const box = $('#tlInfo');
    if (!c) { box.innerHTML = ''; return; }
    const px = proxyOf(c);
    if (state.whole) {
      const part = state.whole.parts.find((p) => c.start >= p.start - 0.01 && c.start < p.start + p.length);
      box.innerHTML = `<b>${esc(c.device)} · ${esc(c.name)}</b>${part ? ` · ${esc(`${part.number}. ${part.name}`)}` : ''} · ${c.resting ? 'there to swap in, not in the edit' : c.kind === 'video' ? 'the camera in the edit' : 'the sound in the edit'} · from ${spanText(c.inSec)} in its file, for ${dur(c.duration)}`;
      return;
    }
    const gone = isRemoved(c) ? `<span class="badge removed">Taken out</span> ` : '';
    box.innerHTML = `${gone}<b>${esc(c.device)} · ${esc(c.name)}</b> · ${syncBadge(c)} ${esc(c.method)}${c.matchedTo ? ` (matched to ${esc(c.matchedTo)})` : ''} · starts ${esc(c.timelineTime)}, runs ${dur(c.duration)}${c.shiftTc ? ` · moved ${esc(c.shiftTc)} from its own clock` : ''}${c.reason ? ` · ${esc(c.reason)}` : ''} · ${px ? 'previewing its proxy' : c.kind === 'video' ? 'no proxy yet, previewing the original' : 'sound file'}`;
  }

  // ---------- playback
  function now() { return tl.playing ? tl.headStart + (performance.now() - tl.wallStart) / 1000 : tl.playhead; }
  function play() {
    if (!tl.clips.length) return;
    if (tl.playhead >= tl.t1 - 0.05) tl.playhead = tl.t0;
    tl.playing = true; tl.wallStart = performance.now(); tl.headStart = tl.playhead;
    $('#tlPlay').textContent = '❚❚';
    syncMedia(true);
    loop();
  }
  function stop() {
    tl.playing = false;
    cancelAnimationFrame(tl.raf);
    const btn = $('#tlPlay');
    if (btn) btn.textContent = '▶';
    for (const t of tl.tiles.values()) { try { t.video.pause(); } catch (_) { /* gone */ } }
    for (const a of tl.audio.values()) { try { a.el.pause(); } catch (_) { /* gone */ } }
  }
  tl.stop = stop;
  /** Stops playback and lets go of every file, so proxies can be deleted or swapped. */
  tl.release = function release() {
    stop();
    for (const t of tl.tiles.values()) { try { t.video.removeAttribute('src'); t.video.load(); } catch (_) { /* gone */ } t.clip = null; }
    for (const a of tl.audio.values()) { try { a.el.removeAttribute('src'); a.el.load(); } catch (_) { /* gone */ } a.clip = null; }
  };
  function loop() {
    if (!tl.playing) return;
    tl.playhead = now();
    if (tl.playhead >= tl.t1) { tl.playhead = tl.t1; stop(); }
    // keep the playhead on screen while playing
    const x = xOf(tl.playhead), W = lanesW();
    if (x > W * 0.92) { tl.scroll = tl.playhead - (W * 0.1) / tl.pps; drawLanes(); }
    updateHead();
    if (performance.now() - tl.lastSync > 250) syncMedia(false);
    tl.raf = requestAnimationFrame(loop);
  }
  function seek(t) {
    tl.playhead = Math.min(Math.max(t, tl.t0), tl.t1);
    if (tl.playing) { tl.wallStart = performance.now(); tl.headStart = tl.playhead; }
    updateHead();
    syncMedia(true);
  }

  function listenSet() {
    if (tl.listen === 'all') return new Set(tl.devs.map((d) => d.id));
    if (tl.listen !== 'auto') return new Set([tl.listen]);
    const rec = tl.devs.filter((d) => d.type === 'audio');
    const at = rec.filter((d) => { const c = clipAt(d.id, tl.playhead); return c && !c.resting; });
    if (at.length) return new Set(at.map((d) => d.id));
    // no recorder rolling: the first camera that is
    const cam = tl.devs.find((d) => d.type === 'camera' && clipAt(d.id, tl.playhead));
    return new Set(cam ? [cam.id] : []);
  }

  /** Points each camera tile and each sound at the right file and moment. */
  function syncMedia(force) {
    tl.lastSync = performance.now();
    const t = tl.playhead;
    const ears = listenSet();
    const notes = [];
    for (const [devId, tile] of tl.tiles) {
      const c = clipAt(devId, t);
      tile.el.classList.toggle('off', !c);
      tile.el.classList.toggle('live', !!state.whole && !!c && !c.resting);
      $('.vtile-clip', tile.el).textContent = c ? `${c.name}${proxyOf(c) ? '' : ' · original'}` : '';
      if (!c) { if (tile.clip) { tile.video.pause(); tile.video.removeAttribute('src'); tile.video.load(); tile.clip = null; } continue; }
      const want = into(c, t);
      if (tile.clip !== c && tile.clip && playable(tile.clip) === playable(c)) tile.clip = c;   // a cut in the same file: it plays on
      if (tile.clip !== c) {
        tile.clip = c;
        tile.el.classList.remove('bad');
        tile.video.src = fileUrl(playable(c));
        tile.video.onerror = () => { tile.el.classList.add('bad'); $('.vtile-clip', tile.el).textContent = `${c.name} · can't play here, make proxies to preview`; };
        tile.video.currentTime = want;
      } else if (force || Math.abs(tile.video.currentTime - want) > (tl.playing ? 0.12 : 0.02)) {
        try { tile.video.currentTime = want; } catch (_) { /* not loaded yet */ }
      }
      tile.video.muted = !ears.has(devId);
      tile.video.volume = tl.volume;
      if (tl.playing && tile.video.paused) tile.video.play().catch(() => {});
      if (!tl.playing && !tile.video.paused) tile.video.pause();
      if (!proxyOf(c)) notes.push(c.name);
    }
    // recorders (and cameras with no picture tile) are played as sound only
    for (const d of tl.devs) {
      if (tl.tiles.has(d.id)) continue;
      const c = ears.has(d.id) ? clipAt(d.id, t) : null;
      let a = tl.audio.get(d.id);
      if (!c) { if (a) { a.el.pause(); } continue; }
      if (!a) { a = { el: new Audio(), clip: null }; a.el.preload = 'auto'; tl.audio.set(d.id, a); }
      const want = into(c, t);
      if (a.clip && a.clip !== c && a.clip.path === c.path) a.clip = c;   // a cut in the same file: it plays on
      if (a.clip !== c) { a.clip = c; a.el.src = fileUrl(c.path); a.el.currentTime = want; }
      else if (force || Math.abs(a.el.currentTime - want) > (tl.playing ? 0.12 : 0.02)) { try { a.el.currentTime = want; } catch (_) { /* not loaded */ } }
      a.el.volume = tl.volume;
      if (tl.playing && a.el.paused) a.el.play().catch(() => {});
      if (!tl.playing && !a.el.paused) a.el.pause();
    }
    for (const [id, a] of tl.audio) if (!ears.has(id)) a.el.pause();
    const note = $('#tlNote');
    if (note) note.textContent = notes.length ? `No proxy yet for ${notes.length > 1 ? notes.length + ' of these clips' : notes[0]}: previewing the original, which may not play.` : '';
  }

  // ---------- input
  function wire() {
    const lanes = $('#tlLanes');
    $('#tlPlay').onclick = () => (tl.playing ? stop() : play());
    $('#tlBack').onclick = () => seek(tl.playhead - 1);
    $('#tlFwd').onclick = () => seek(tl.playhead + 1);
    $('#tlListen').onchange = (e) => { tl.listen = e.target.value; syncMedia(true); };
    $('#tlVol').oninput = (e) => { tl.volume = Number(e.target.value); syncMedia(false); };
    $('#tlFit').onclick = fit;
    // the bar between the video and the timeline sets their sizes
    const split = $('#tlSplit');
    split.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      const root = $('#tlRoot'), viewer = $('.viewer', root);
      const y0 = e.clientY, h0 = viewer.getBoundingClientRect().height;
      split.classList.add('dragging'); document.body.classList.add('resizing-rows');
      const move = (ev) => setViewerHeight(h0 + ev.clientY - y0);
      const up = () => {
        split.classList.remove('dragging'); document.body.classList.remove('resizing-rows');
        window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up);
        localStorage.setItem('anysync.viewerHeight', String(Math.round(viewer.getBoundingClientRect().height)));
      };
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
    });
    split.addEventListener('dblclick', () => { localStorage.removeItem('anysync.viewerHeight'); setViewerHeight(null); });
    const scroller = $('#tlTrackScroll'), labels = $('#tlLabels');
    scroller.addEventListener('scroll', () => { labels.scrollTop = scroller.scrollTop; });
    labels.addEventListener('wheel', (e) => { e.preventDefault(); scroller.scrollTop += e.deltaY; }, { passive: false });
    if (tl.ro) tl.ro.disconnect();
    if (window.ResizeObserver) { tl.ro = new ResizeObserver(() => { layoutGrid(); drawLanes(); }); tl.ro.observe($('#tlRoot')); }
    $('#tlRemove').onclick = toggleSelected;
    $('#tlUndo').onclick = undo;
    $('#tlRedo').onclick = redo;
    $('#tlRestore').onclick = () => setRemoved([]);
    $('#tlIn').onclick = () => zoomAt(tl.pps * 1.6, lanesW() / 2);
    $('#tlOut').onclick = () => zoomAt(tl.pps / 1.6, lanesW() / 2);
    $('#tlZoom').oninput = (e) => zoomAt(sliderToZoom(Number(e.target.value)), Math.max(0, Math.min(lanesW(), xOf(tl.playhead))));

    lanes.addEventListener('wheel', (e) => {
      e.preventDefault();
      const x = e.clientX - lanes.getBoundingClientRect().left;
      if (e.altKey) { $('#tlTrackScroll').scrollTop += e.deltaY; return; }
      if (e.ctrlKey || e.metaKey) {
        // pinch on a trackpad arrives as ctrl + wheel with small steps
        zoomAt(tl.pps * Math.exp(-e.deltaY * (Math.abs(e.deltaY) < 20 ? 0.02 : 0.0025)), x);
      } else {
        const d = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
        tl.scroll += (d * (e.deltaMode === 1 ? 30 : 1)) / tl.pps;
        drawLanes();
      }
    }, { passive: false });

    // the lanes capture the pointer, so the event's own target is always the lanes: look under the pointer instead
    const clipUnder = (e) => {
      const el = document.elementFromPoint(e.clientX, e.clientY);
      const blk = el && el.closest('.blk2');
      return blk ? tl.clips.find((q) => keyOf(q) === blk.dataset.path) || null : null;
    };
    // click to jump, drag on the ruler to scrub, drag on the lanes to move the view
    let drag = null, lastClick = null;
    // scrubbing near or past either edge scrolls the timeline along, faster the further out the pointer is
    const EDGE = 40;
    const scrubTo = (x) => seek(tOf(Math.max(0, Math.min(lanesW(), x))));
    function scrollAtEdge(time) {
      if (!drag || !drag.scrub) return;
      const W = lanesW(), dt = Math.min(0.05, (time - (drag.last || time)) / 1000);
      drag.last = time;
      const past = drag.x > W - EDGE ? drag.x - (W - EDGE) : drag.x < EDGE ? drag.x - EDGE : 0;
      const more = past > 0 ? xOf(tl.t1) - (W - 12) : 12 - xOf(tl.t0);   // pixels still hidden that way
      if (drag.moved && past && more > 0) {
        const px = Math.min(more, Math.min(Math.abs(past), 160) * 10 * dt);
        tl.scroll += (Math.sign(past) * px) / tl.pps;
        drawLanes();
        scrubTo(drag.x);
      }
      requestAnimationFrame(scrollAtEdge);
    }
    lanes.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      lanes.focus({ preventScroll: true });
      const r = lanes.getBoundingClientRect();
      const x = e.clientX - r.left;
      const onRuler = e.clientY - r.top < 26;
      drag = { x0: e.clientX, scroll0: tl.scroll, moved: false, x, scrub: onRuler, wasPlaying: tl.playing };
      lanes.setPointerCapture(e.pointerId);
      if (onRuler) { if (tl.playing) stop(); seek(tOf(x)); requestAnimationFrame(scrollAtEdge); }
    });
    lanes.addEventListener('pointermove', (e) => {
      if (!drag) return;
      const dx = e.clientX - drag.x0;
      if (Math.abs(dx) > 3) drag.moved = true;
      if (drag.scrub) { drag.x = e.clientX - lanes.getBoundingClientRect().left; scrubTo(drag.x); }
      else if (drag.moved) { tl.scroll = drag.scroll0 - dx / tl.pps; drawLanes(); lanes.classList.add('grabbing'); }
    });
    lanes.addEventListener('pointerup', (e) => {
      if (!drag) return;
      lanes.classList.remove('grabbing');
      const d = drag; drag = null;
      if (d.scrub) { if (d.wasPlaying) play(); return; }
      if (d.moved) return;
      const x = e.clientX - lanes.getBoundingClientRect().left;
      const c = clipUnder(e);
      const add = e.ctrlKey || e.metaKey || e.shiftKey;
      if (!c) { if (!add) tl.sel.clear(); }
      else if (add) { if (tl.sel.has(keyOf(c))) tl.sel.delete(keyOf(c)); else tl.sel.add(keyOf(c)); }
      else { tl.sel.clear(); tl.sel.add(keyOf(c)); }
      tl.selected = c ? c.path : null;
      showInfo(c);
      seek(tOf(x));
      drawLanes();
      drawEditBar();
      // double click zooms in. Timed here: the browser drops its own dblclick when the clips are redrawn mid-click
      const again = c && !add && lastClick && lastClick.path === keyOf(c) && e.timeStamp - lastClick.at < 500;
      lastClick = c && !add && !again ? { path: keyOf(c), at: e.timeStamp } : null;
      if (again) zoomToClip(c);
    });
    lanes.addEventListener('pointercancel', () => { drag = null; lanes.classList.remove('grabbing'); });
    function zoomToClip(c) {
      tl.pps = Math.max(MIN_PPS, Math.min(MAX_PPS, (lanesW() * 0.8) / c.duration));
      tl.scroll = c.start - (lanesW() * 0.1) / tl.pps;
      seek(c.start);
      drawLanes();
    }
    window.addEventListener('resize', () => { if ($('#tlLanes')) drawLanes(); });
  }

  document.addEventListener('keydown', (e) => {
    if (!$('#view-timeline').classList.contains('active') || !$('#tlRoot')) return;
    if (document.querySelector('.overlay:not(.hidden)')) return;
    if (/^(INPUT|SELECT|TEXTAREA)$/.test(e.target.tagName) && e.target.type !== 'range') return;
    if ($$('.overlay').some((o) => !o.classList.contains('hidden'))) return;
    const frame = 1 / fps();
    if (e.code === 'Space') { e.preventDefault(); tl.playing ? stop() : play(); }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); seek(tl.playhead - (e.shiftKey ? 1 : frame)); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); seek(tl.playhead + (e.shiftKey ? 1 : frame)); }
    else if (e.key === '+' || e.key === '=') zoomAt(tl.pps * 1.6, Math.max(0, Math.min(lanesW(), xOf(tl.playhead))));
    else if (e.key === '-' || e.key === '_') zoomAt(tl.pps / 1.6, Math.max(0, Math.min(lanesW(), xOf(tl.playhead))));
    else if ((e.key === 'f' || e.key === 'F') && !e.ctrlKey && !e.metaKey) fit();
    else if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); toggleSelected(); }
    else if ((e.ctrlKey || e.metaKey) && (e.key === 'z' || e.key === 'Z')) { e.preventDefault(); if (e.shiftKey) redo(); else undo(); }
    else if ((e.ctrlKey || e.metaKey) && (e.key === 'y' || e.key === 'Y')) { e.preventDefault(); redo(); }
    else if (e.key === 'Escape') { tl.sel.clear(); drawLanes(); drawEditBar(); }
    else if (e.key === 'Home') seek(tl.t0);
    else if (e.key === 'End') seek(tl.t1);
  });

  tl.fileUrl = fileUrl;
  tl.seek = (t) => seek(t);
  tl.play = () => play();
  // leaving the tab pauses playback
  document.addEventListener('click', (e) => { const t = e.target.closest('.tab'); if (t && t.dataset.tab !== 'timeline') stop(); });
  if (shown()) tl.render();
})();
