'use strict';
// Drives the real app window end to end and saves screenshots.
//   xvfb-run -a npx electron --no-sandbox test/smoke-main.js <shoot folder> <output folder>
const { app, dialog, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');

const args = process.argv.slice(process.argv.findIndex((a) => a.endsWith('smoke-main.js')) + 1);
const shoot = path.resolve(args[0] || path.join(__dirname, 'fixtures', 'shoot'));
const out = path.resolve(args[1] || path.join(__dirname, 'out', 'smoke'));
fs.mkdirSync(out, { recursive: true });
let nextDir = shoot;
dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [nextDir] });
app.commandLine.appendSwitch('no-sandbox');
app.commandLine.appendSwitch('disable-gpu');
// a stand-in for PiPrompter's listening program: it hears a word every two seconds. Plain node, as the app's own would open a window
const studio = process.env.GORILLAGEAR_STUDIO_DIR = path.join(out, 'studio');
fs.rmSync(studio, { recursive: true, force: true });
fs.mkdirSync(path.join(studio, 'apps'), { recursive: true });
fs.writeFileSync(path.join(studio, 'ears.js'), "if (process.argv.includes('--engines')) { console.log(JSON.stringify({ engines: [{ id: 'quick', ready: true }, { id: 'accurate', ready: false, mb: 460 }, { id: 'online', ready: false }] })); process.exit(); } if (process.argv.includes('--get')) { console.log(JSON.stringify({ done: true })); process.exit(); } for (let t = 0; t < 600; t += 2) console.log(JSON.stringify({ words: [['word', t, t + 1, 1]] })); console.log(JSON.stringify({ done: true }));");
const node = (process.env.PATH || process.env.Path || '').split(path.delimiter).map((d) => path.join(d, process.platform === 'win32' ? 'node.exe' : 'node')).find((f) => fs.existsSync(f));
fs.writeFileSync(path.join(studio, 'apps', 'piprompter.json'), JSON.stringify({ id: 'piprompter', launch: [node, path.join(studio, 'ears.js')], provides: { 'hear.file': 2 } }));
require('../src/main/main.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
app.whenReady().then(async () => {
  await sleep(1500);
  const win = BrowserWindow.getAllWindows()[0];
  const js = (code) => win.webContents.executeJavaScript(code, true);
  const shot = async (name) => fs.writeFileSync(path.join(out, name + '.png'), (await win.webContents.capturePage()).toPNG());
  const waitIdle = async () => { for (let i = 0; i < 600; i++) { await sleep(250); if (await js(`document.querySelector('#progress').classList.contains('hidden')`)) return; } throw new Error('timed out'); };
  const errors = [];
  win.webContents.on('console-message', (_e, level, message) => { if (level >= 2) errors.push(message); });
  try {
    await js(`localStorage.setItem('anysync.showMeSeen', '1')`);
    await js(`localStorage.setItem('anysync.proxy', JSON.stringify({ auto: true, resolution: '540', codec: 'h264', quality: 'small', location: 'folder', folder: ${JSON.stringify(path.join(out, 'proxies'))} }))`);
    await js(`location.reload()`); await sleep(1500);
    // every look can be chosen, and is still there after the window is reloaded
    await shot('0-empty');
    await js(`document.querySelector('#lookLink').click()`); await sleep(200);
    const looks = await js(`[...document.querySelectorAll('.theme')].map((b) => b.dataset.ggTheme)`);
    const backs = new Set();
    for (const look of looks) { await js(`document.querySelector('.theme[data-gg-theme=${look}]').click()`); await sleep(150); backs.add(await js(`getComputedStyle(document.body).backgroundColor`)); }
    await shot('0-look-light');
    await js(`location.reload()`); await sleep(1500);
    if (looks.length !== 5 || backs.size !== 5 || await js(`document.documentElement.dataset.ggTheme`) !== 'light') errors.push('looks failed');
    await js(`Theme.choose('midnight')`);
    await js(`document.querySelector('#btnProxies').click()`); await sleep(300); await shot('0-proxy-settings');
    await js(`document.querySelector('#btnProxyClose').click()`); await sleep(200);
    // cameras dropped in one by one: the shoot is the folder that holds them both, not the first camera's
    await js(`proxySettings.auto = false`);
    for (const cam of ['CAM1_A7IV', 'CAM2_FX30']) { await js(`addDropped({ dirs: [${JSON.stringify(path.join(shoot, cam))}], files: [] }, null)`); await sleep(500); await waitIdle(); }
    const dropped = await js(`exportDir().then((dir) => ({ root: state.root, name: state.name, dir }))`);
    console.log('cameras dropped one by one:', JSON.stringify(dropped));
    if (dropped.root !== shoot || dropped.name !== path.basename(shoot) || dropped.dir !== path.join(shoot, 'SYNCS')) errors.push('the main folder is wrong');
    await js(`api.newProject().then(() => { resetProject(); proxySettings = loadProxySettings(); render(); })`); await sleep(300);
    // a folder dropped on the window is scanned; its proxy job shows a live still and time left, and can be paused
    const longDir = path.join(__dirname, 'out', 'long');
    if (fs.existsSync(longDir)) {
      await js(`proxySettings.resolution = '720'; proxySettings.quality = 'high'; addDropped({ dirs: [${JSON.stringify(longDir)}], files: [] }, null)`); await sleep(500); await waitIdle();
      console.log('after drop:', await js(`document.querySelector('#statusLine').textContent`));
      for (let i = 0; i < 200; i++) { await sleep(250); if (await js(`!document.querySelector('#proxyStill').classList.contains('hidden') && /left/.test(document.querySelector('#proxyDetail').textContent)`)) break; }
      console.log('proxy bar running:', await js(`document.querySelector('#proxyText').textContent + ' | ' + document.querySelector('#proxyDetail').textContent`));
      await shot('0b-proxy-running');
      // Windows freezes the encoder through PowerShell, which can take some seconds: wait until it says it has, then nothing may move
      const settled = async (paused) => { for (let i = 0; i < 80; i++) { await sleep(250); if (await js(`!state.proxy.pausing && !!state.proxy.paused === ${paused}`)) break; } await sleep(500); };
      await js(`document.querySelector('#btnProxyPause').click()`); await settled(true);
      const p1 = await js(`document.querySelector('#proxyText').textContent`); await sleep(1500);
      const p2 = await js(`document.querySelector('#proxyText').textContent`);
      console.log('paused:', p2, '| button:', await js(`document.querySelector('#btnProxyPause').textContent`));
      await shot('0c-proxy-paused');
      if (!/Proxies paused/.test(p2) || p1 !== p2) errors.push('pause did not hold');
      await js(`document.querySelector('#btnProxyPause').click()`); await settled(false);
      const p3 = await js(`document.querySelector('#proxyText').textContent`);
      if (!/Making proxies/.test(p3)) errors.push('resume failed: ' + p3);
      await js(`document.querySelector('#btnProxyCancel').click()`); await sleep(1500);
      const p4 = await js(`document.querySelector('#proxyText').textContent`);
      console.log('stopped:', p4);
      if (!/Proxies stopped/.test(p4)) errors.push('stop failed: ' + p4);
      await js(`proxySettings = loadProxySettings()`);
    }
    await js(`document.querySelector('#btnScan').click()`); await sleep(500); await waitIdle();
    console.log('after scan:', await js(`document.querySelector('#statusLine').textContent + ' | toast: ' + document.querySelector('#toast').textContent`));
    if (!/Proxies stopped/.test(await js(`document.querySelector('#proxyText').textContent`))) errors.push('a scan started the proxies again after Stop');
    await js(`startProxies()`);
    await js(`document.querySelector('[data-act=toggle]').click()`); await sleep(200);
    await shot('1-tracks');
    await js(`document.querySelector('#btnSync').click()`);
    // the waiting screen while it works
    for (let i = 0; i < 12; i++) {
      await sleep(350);
      const t = await js(`document.querySelector('#progress').classList.contains('hidden') ? '' : document.querySelector('#progressStage').textContent + ' | ' + document.querySelector('#progressMore').textContent.replace(/\\s+/g, ' ').slice(0, 160)`);
      if (!t) break;
      if (i === 2 || /offset|Placing|Checking/.test(t)) { await shot(/Listening/.test(t) ? '1b-sync-listening' : '1c-sync-devices'); console.log('waiting screen:', t); }
    }
    await waitIdle(); await sleep(300);
    await js(`document.querySelector('[data-tab=timeline]').click()`); await sleep(200); await shot('2-timeline');
    await js(`document.querySelector('[data-tab=report]').click()`); await sleep(200); await shot('3-report');
    await js(`document.querySelector('#view-report').scrollTop = 620`); await sleep(200); await shot('4-report-clips');
    // a new name needs no new sync, and a folder that is in the shoot already adds nothing to it
    const named = (to) => js(`(async () => { const f = document.querySelector('#projectName'); f.value = ${JSON.stringify(to)}; f.dispatchEvent(new Event('input')); await new Promise((r) => setTimeout(r, 900)); return state.stale + '|' + state.synced.sequences.map((s) => s.name).join(); })()`);
    const was = await js(`state.name`), renamed = await named('Renamed');
    if (!/^false\|Renamed - Tight,Renamed - Full day,Renamed - All clips/.test(renamed)) errors.push('renaming the shoot: ' + renamed);
    await named(was);
    const again = await js(`(async () => { const n = clipCount(); await addDropped({ dirs: [state.root], files: [] }); return [clipCount() - n, state.stale, document.querySelector('#toast').textContent].join('|'); })()`);
    if (again !== '0|false|Everything in there is in this shoot already.') errors.push('adding the same folder again: ' + again);
    const left = await js(`(() => { const keep = [state.devices, state.skipped], d = state.devices[0], other = state.devices[1], dir = (c) => c.path.replace(/[^\\\\/]*$/, ''); state.skipped = [{ path: dir(d.clips[0]) + 'x.MP4', track: d.name }, { path: dir(other.clips[0]) + 'y.MP4', track: other.name }]; state.devices = state.devices.slice(1); forgetSkipped(d); const n = state.skipped.length; [state.devices, state.skipped] = keep; return n; })()`);
    if (left !== 1) errors.push('files of a track that was taken out stay in the report');
    // wait for the background proxies, then check one plays in the app's own player
    for (let i = 0; i < 240; i++) { await sleep(500); if (await js(`document.querySelector('#proxyText').textContent.startsWith('Proxies ready')`)) break; }
    const proxyText = await js(`document.querySelector('#proxyText').textContent`);
    console.log('proxy bar:', proxyText);
    await shot('6-proxies');
    const proxyDir = path.join(out, 'proxies', 'CAM1_A7IV');
    const proxyFile = path.join(proxyDir, fs.readdirSync(proxyDir).find((f) => f.endsWith('.mp4')));
    const play = await js(`new Promise((resolve) => {
      const v = document.createElement('video'); v.muted = true; v.src = ${JSON.stringify(require('url').pathToFileURL(proxyFile).href)};
      v.onerror = () => resolve({ ok: false, error: v.error && v.error.code });
      v.oncanplay = () => v.play().then(() => setTimeout(() => resolve({ ok: v.currentTime > 0, w: v.videoWidth, h: v.videoHeight, t: v.currentTime, audio: v.mozHasAudio || (v.webkitAudioDecodedByteCount > 0) }), 800), (e) => resolve({ ok: false, error: String(e) }));
      setTimeout(() => resolve({ ok: false, error: 'timeout' }), 8000);
    })`);
    console.log('proxy playback in app:', JSON.stringify(play));
    if (!play.ok || !/Proxies ready: 13 made/.test(proxyText)) errors.push('proxy check failed');
    // viewer: play, check the camera tiles move and the timeline zooms on Ctrl + wheel
    await js(`document.querySelector('[data-tab=timeline]').click()`); await sleep(400);
    await js(`TL.render(); document.querySelector('#tlListen').value = 'all'; document.querySelector('#tlListen').dispatchEvent(new Event('change'))`);
    const pps0 = await js(`TL.pps`);
    await js(`(() => { const l = document.querySelector('#tlLanes'); const r = l.getBoundingClientRect(); for (let i = 0; i < 6; i++) l.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, ctrlKey: true, clientX: r.left + 200, clientY: r.top + 40, bubbles: true, cancelable: true })); })()`); await sleep(300);
    const pps1 = await js(`TL.pps`);
    await js(`document.querySelector('#tlFit').click()`); await sleep(200);
    await js(`document.querySelector('#tlPlay').click()`); await sleep(2500);
    const vstate = await js(`[...document.querySelectorAll('.vgrid .vtile')].map((t) => ({ off: t.classList.contains('off'), bad: t.classList.contains('bad'), time: t.querySelector('video').currentTime, ready: t.querySelector('video').readyState, clip: t.querySelector('.vtile-clip').textContent }))`);
    const tc = await js(`document.querySelector('#tlTc').textContent`);
    await shot('2b-viewer-playing');
    await js(`document.querySelector('#tlPlay').click()`);
    console.log('zoom', pps0.toFixed(4), '->', pps1.toFixed(4), '| playing at', tc, '|', JSON.stringify(vstate));
    if (!(pps1 > pps0 * 1.5)) errors.push('ctrl+wheel did not zoom');
    if (!vstate.some((v) => !v.off && v.time > 0.5 && v.ready >= 2)) errors.push('no camera tile played');
    // clean-up: click a clip, press Delete, undo, redo (real mouse and key events).
    // leftButtonDown matters: without it the pointer isn't captured, as it is with a real mouse
    await js(`document.querySelector('#tlFit').click()`); await sleep(300);
    const pt = await js(`(() => { const b = [...document.querySelectorAll('.blk2.confirmed')].find((x) => x.getBoundingClientRect().width > 12); const r = b.getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), path: b.dataset.path }; })()`);
    win.webContents.sendInputEvent({ type: 'mouseDown', x: pt.x, y: pt.y, button: 'left', clickCount: 1, modifiers: ['leftButtonDown'] });
    win.webContents.sendInputEvent({ type: 'mouseUp', x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
    await sleep(300);
    const lanesTop = `document.querySelector('#tlLanes').getBoundingClientRect().top`;
    const top0 = await js(lanesTop);
    const picked = await js(`JSON.stringify({ sel: [...TL.sel], off: document.querySelector('#tlRemove').disabled })`);
    if (picked !== JSON.stringify({ sel: [pt.path], off: false })) errors.push('clicking a clip did not select it: ' + picked);
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Delete' }); win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Delete' });
    await sleep(700);
    const rm1 = await js(`JSON.stringify({ removed: state.synced.removed, cls: document.querySelector('.blk2[data-path="' + CSS.escape(${JSON.stringify(pt.path)}) + '"]').className, status: document.querySelector('#statusLine').textContent, note: document.querySelector('#tlEditNote').textContent })`);
    await shot('2c-clip-removed');
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Z', modifiers: ['control'] }); win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Z', modifiers: ['control'] });
    await sleep(700);
    const rm2 = await js(`state.synced.removed.length`);
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Z', modifiers: ['control', 'shift'] }); win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Z', modifiers: ['control', 'shift'] });
    await sleep(700);
    const rm3 = await js(`state.synced.removed.length`);
    console.log('remove clip:', rm1, '| after undo', rm2, '| after redo', rm3);
    if (!/"removed":\["/.test(rm1) || !/removed/.test(JSON.parse(rm1).cls) || rm2 !== 0 || rm3 !== 1) errors.push('removing a clip on the timeline failed');
    const top1 = await js(lanesTop);
    if (top1 !== top0) errors.push(`the tracks jumped when a clip was taken out: ${top0} -> ${top1}`);
    // a double click zooms in on the clip
    const zoom0 = await js(`TL.pps`);
    for (const clickCount of [1, 2]) {
      win.webContents.sendInputEvent({ type: 'mouseDown', x: pt.x, y: pt.y, button: 'left', clickCount, modifiers: ['leftButtonDown'] });
      win.webContents.sendInputEvent({ type: 'mouseUp', x: pt.x, y: pt.y, button: 'left', clickCount });
    }
    await sleep(300);
    const zoom1 = await js(`TL.pps`);
    if (!(zoom1 > zoom0 * 1.5)) errors.push(`double click did not zoom in on the clip: ${zoom0} -> ${zoom1}`);
    await js(`document.querySelector('#tlFit').click()`); await sleep(300);
    // zoomed in, scrubbing to either edge scrolls the timeline along until the button is let go
    await js(`document.querySelector('#tlIn').click(); document.querySelector('#tlIn').click(); document.querySelector('#tlIn').click(); TL.scroll = TL.t0; TL.render()`); await sleep(300);
    const er = await js(`(() => { const r = document.querySelector('#tlRuler').getBoundingClientRect(); return { x: Math.round(r.left), y: Math.round(r.top + 10), w: Math.round(r.width) }; })()`);
    const where = `({ scroll: TL.scroll, head: TL.playhead, t0: TL.t0, t1: TL.t1, seen: document.querySelector('#tlHead').style.display !== 'none' })`;
    const e0 = await js(where);
    const dragTo = (x) => win.webContents.sendInputEvent({ type: 'mouseMove', x, y: er.y, button: 'left', modifiers: ['leftButtonDown'] });
    win.webContents.sendInputEvent({ type: 'mouseDown', x: er.x + 300, y: er.y, button: 'left', clickCount: 1, modifiers: ['leftButtonDown'] });
    dragTo(er.x + er.w - 3); await sleep(1000);
    const e1 = await js(where); await sleep(5000);
    const e2 = await js(where);
    dragTo(er.x + 3); await sleep(1000);
    const e3 = await js(where);
    win.webContents.sendInputEvent({ type: 'mouseUp', x: er.x + 3, y: er.y, button: 'left', clickCount: 1 }); await sleep(100);
    const e4 = await js(where); await sleep(400);
    const e5 = await js(where);
    console.log('scrub to the edges:', JSON.stringify([e0, e1, e2, e3, e4, e5]));
    if (!(e1.scroll > e0.scroll && e1.head > e0.head && e1.seen && e2.head > e1.head && e2.seen && e3.scroll < e2.scroll && e3.seen && e5.scroll === e4.scroll)) errors.push('the timeline did not follow the playhead to the edges');
    await js(`document.querySelector('#tlFit').click()`); await sleep(300);
    // scrubbing along the ruler must not move the page
    const rr = await js(`(() => { const v = document.querySelector('#view-timeline'); v.scrollTop = v.scrollHeight; const r = document.querySelector('#tlRuler').getBoundingClientRect(); return { x: Math.round(r.left + 20), y: Math.round(r.top + 10), w: Math.round(r.width) }; })()`);
    const probe = `(() => { const v = document.querySelector('#view-timeline'); return v.scrollTop + ':' + Math.round(document.querySelector('#tlRuler').getBoundingClientRect().top) + ':' + v.scrollHeight; })()`;
    const seen = new Set([await js(probe)]);
    win.webContents.sendInputEvent({ type: 'mouseDown', x: rr.x, y: rr.y, button: 'left', clickCount: 1, modifiers: ['leftButtonDown'] });
    for (let i = 1; i <= 40; i++) {
      win.webContents.sendInputEvent({ type: 'mouseMove', x: rr.x + Math.round((rr.w - 40) * i / 40), y: rr.y, button: 'left', modifiers: ['leftButtonDown'] });
      await sleep(60);
      seen.add(await js(probe));
    }
    win.webContents.sendInputEvent({ type: 'mouseUp', x: rr.x + rr.w - 40, y: rr.y, button: 'left', clickCount: 1 });
    await sleep(300);
    console.log('scrub page positions:', [...seen].join(' | '));
    if (seen.size !== 1) errors.push('the page moved while scrubbing');
    // the timeline tab fits the window: every track is reachable and the bar between video and timeline resizes them
    const fitInfo = await js(`(() => { const ts = document.querySelector('#tlTrackScroll').getBoundingClientRect(); const v = document.querySelector('#view-timeline'); return JSON.stringify({ bottom: Math.round(ts.bottom), win: innerHeight, pageScroll: v.scrollHeight - v.clientHeight, viewer: Math.round(document.querySelector('.viewer').getBoundingClientRect().height) }); })()`);
    const sp = await js(`(() => { const r = document.querySelector('#tlSplit').getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`);
    win.webContents.sendInputEvent({ type: 'mouseDown', x: sp.x, y: sp.y, button: 'left', clickCount: 1, modifiers: ['leftButtonDown'] });
    for (let i = 1; i <= 8; i++) { win.webContents.sendInputEvent({ type: 'mouseMove', x: sp.x, y: sp.y - i * 10, button: 'left', modifiers: ['leftButtonDown'] }); await sleep(40); }
    win.webContents.sendInputEvent({ type: 'mouseUp', x: sp.x, y: sp.y - 80, button: 'left', clickCount: 1 });
    await sleep(300);
    const after = await js(`Math.round(document.querySelector('.viewer').getBoundingClientRect().height)`);
    await shot('2d-timeline-resized');
    console.log('timeline fit:', fitInfo, '| viewer after dragging the bar up 80px:', after);
    const fi = JSON.parse(fitInfo);
    if (fi.bottom > fi.win || fi.pageScroll > 1) errors.push('the timeline tab does not fit the window');
    if (!(after < fi.viewer - 50)) errors.push('dragging the bar did not resize the video');
    await js(`localStorage.removeItem('anysync.viewerHeight')`);
    // the proxies window lists the proxies already made
    await js(`document.querySelector('#btnProxies').click()`); await sleep(1500);
    const pxList = await js(`document.querySelector('#pxMine').classList.contains('hidden') ? 'hidden' : document.querySelector('#pxMine .px-head').textContent.replace(/\\s+/g, ' ')`);
    await js(`document.querySelector('#pxMine details').open = true`); await sleep(200);
    await shot('6b-proxy-list');
    await js(`document.querySelector('#btnProxyClose').click()`); await sleep(200);
    console.log('proxy list:', pxList);
    if (!/have proxies/.test(pxList)) errors.push('proxy list missing');
    await js(`document.querySelector('[data-tab=tracks]').click()`);
    nextDir = out;
    await js(`state.exportDir = ${JSON.stringify(out)}`);
    await js(`document.querySelector('#btnExport').click()`); await sleep(400);
    await shot('5a-export-simple');
    const chips0 = await js(`[...document.querySelectorAll('.ed-chip.on')].map((c) => c.dataset.ed).join(',')`);
    await js(`for (const ed of ['resolve', 'finalcut']) { const c = document.querySelector('.ed-chip[data-ed=' + ed + ']'); if (!c.classList.contains('on')) c.click(); }`);
    await js(`document.querySelector('#exMore').open = true; const s = document.querySelector('#fmtSound'); s.value = 'both'; s.dispatchEvent(new Event('change', { bubbles: true }))`); await sleep(200);
    await js(`const r = document.querySelector('#fmtReview'); r.checked = true; r.dispatchEvent(new Event('change', { bubbles: true })); document.querySelector('#fmtReviewSize').value = '540'; document.querySelector('#fmtReviewSize').dispatchEvent(new Event('change', { bubbles: true }))`); await sleep(200);
    const mcOn = process.env.ANYSYNC_MULTICAM !== '0';
    if ((await js(`document.querySelector('.mc-opts').offsetParent === null`)) === mcOn) errors.push('the multicam choices should only show when multicam is switched on');
    if (mcOn && !(await js(`document.querySelector('#exMulticam').checked && document.querySelector('#exAutoCut').checked`))) errors.push('multicam timelines and auto cut should start ticked');
    await js(`const u = document.querySelector('#fmtSubs'); u.checked = true; u.dispatchEvent(new Event('change', { bubbles: true }))`); await sleep(200);
    await js(`document.querySelector('.export-dialog').scrollTop = 0`);
    await shot('5b-export-more');
    const engines = await js(`[...document.querySelectorAll('#fmtSubsEngine option')].map((o) => o.value + (o.disabled ? ' off' : '')).join(', ') + ' | ' + document.querySelector('#fmtSubsEngine').value`);
    if (engines !== 'quick, accurate, online off | quick') errors.push('what can listen for the subtitles is wrong: ' + engines);
    await js(`const g = document.querySelector('#fmtSubsEngine'); g.value = 'accurate'; g.dispatchEvent(new Event('change', { bubbles: true }))`); await sleep(200);
    await js(`document.querySelector('#subsOpts').scrollIntoView({ block: 'center' })`); await sleep(200); await shot('5c-export-subtitles');
    console.log('export editors on at first:', chips0, '| summary:', await js(`document.querySelector('#exMoreSum').textContent`));
    if (chips0 !== 'premiere') errors.push('Premiere should be the default editor');
    await js(`document.querySelector('#btnExportGo').click()`); await sleep(500); await waitIdle(); await sleep(1000); await shot('5-export');
    const prefs = await js(`localStorage.getItem('anysync.exportPrefs')`);
    if (!/"resolve":true/.test(prefs) || !/"subsEngine":"accurate"/.test(prefs) || !/"sound":"both"/.test(prefs)) errors.push('export choices were not remembered');
    const exportText = await js(`document.querySelector('#exportResult').textContent.replace(/\\s+/g, ' ')`);
    console.log('export result:', exportText.slice(0, 400));
    if (!fs.existsSync(path.join(out, 'Premiere', 'shoot.prproj')) || !fs.existsSync(path.join(out, 'XML', 'shoot.xml'))) errors.push('project folders on export failed');
    for (const f of ['multicam.xml', 'multicam.fcpxml', 'multicam for Resolve.fcpxml', 'cuts for Resolve.xml']) if (fs.existsSync(path.join(out, 'XML', `shoot ${f}`)) !== mcOn) errors.push(`${f} is ${mcOn ? 'missing from' : 'in'} the export`);
    if (!mcOn && /multicam|auto cut/i.test(exportText)) errors.push('the export mentions multicam');
    if (mcOn && !/ - Auto cut</.test(fs.readFileSync(path.join(out, 'XML', 'shoot multicam.xml'), 'utf8'))) errors.push('auto cut was not exported');
    for (let i = 0; i < 400; i++) { await sleep(500); if (await js(`/ready|stopped/.test(document.querySelector('#reviewText').textContent)`)) break; }
    const rText = await js(`document.querySelector('#reviewText').textContent`);
    console.log('review bar:', rText);
    if (!/Review video ready/.test(rText)) errors.push('review video failed');
    const subs = await js(`document.querySelector('#subsText').textContent + ' | ' + document.querySelector('#subsDetail').textContent`);
    console.log('subtitles:', subs);
    if (!/Subtitles ready: \d+/.test(subs) || !/Read them through/.test(subs)) errors.push('subtitles failed');
    // the accurate engine writes its own capitals, so its words are left as they are
    for (const f of ['Tight', 'Full day']) if (!/^1\r\n00:.* --> .*\r\nword\r\n/.test(fs.readFileSync(path.join(out, 'XML', `shoot - ${f}.srt`), 'utf8'))) errors.push(`the ${f} subtitles are wrong`);
    // deliver to a (fake) Dropbox folder found through the Dropbox app's settings file
    await js(`document.querySelector('#btnExportClose').click(); document.querySelector('#btnDeliver').click()`); await sleep(1500);
    await shot('7-deliver');
    const destText = await js(`document.querySelector('#dlDestSel').selectedOptions[0].textContent + ' | ' + document.querySelector('#dlPlan').textContent`);
    // full files to a nearly full place shows the fix-it buttons instead of paragraphs
    const fixes = await js(`(async () => { const m = document.querySelector('#dlMedia'); m.value = 'full'; m.dispatchEvent(new Event('change', { bubbles: true })); await new Promise((r) => setTimeout(r, 600)); const t = [...document.querySelectorAll('#dlPlan [data-fix]')].map((b) => b.textContent).join(','); m.value = 'proxies'; m.dispatchEvent(new Event('change', { bubbles: true })); await new Promise((r) => setTimeout(r, 600)); return t; })()`);
    console.log('deliver fix buttons for full files:', fixes || 'none (there is space)');
    console.log('deliver dialog:', destText.replace(/\s+/g, ' ').slice(0, 300));
    await js(`document.querySelector('#btnDeliverGo').click()`);
    for (let i = 0; i < 360; i++) { await sleep(500); if (await js(`/Delivery ready|stopped/.test(document.querySelector('#deliverText').textContent)`)) break; }
    const dText = await js(`document.querySelector('#deliverText').textContent`);
    console.log('deliver bar:', dText, '|', await js(`document.querySelector('#deliverDetail').textContent`));
    await shot('8-delivered');
    if (!/Delivery ready to Dropbox/.test(dText)) errors.push('delivery failed');
    // projects: listed, a new one, then the synced one reopened with its clean-up
    await js(`document.querySelector('#btnProjects').click()`); await sleep(800);
    const projs = await js(`[...document.querySelectorAll('.proj')].map((p) => p.querySelector('.proj-name').textContent.trim() + ' | ' + p.querySelector('.proj-dot').title)`);
    await shot('9-projects');
    // Escape goes back to the shoot that is open
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' }); win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' }); await sleep(300);
    const escClosed = await js(`document.querySelector('#projectsPanel').classList.contains('hidden') && clipCount() > 0`);
    await js(`document.querySelector('#btnProjects').click()`); await sleep(800);
    console.log('Escape goes back from the shoots to the open one:', escClosed);
    if (!escClosed) errors.push('Escape did not go back from the shoots');
    // the arrow opens up the details, and shuts them
    const synced = `[...document.querySelectorAll('.proj')].find((p) => p.querySelector('.proj-dot.synced'))`;
    await js(`${synced}.querySelector('.tw').click()`); await sleep(300);
    const details = await js(`(document.querySelector('.proj.open .proj-details') || {}).textContent || ''`);
    await shot('9c-project-details');
    await js(`${synced}.querySelector('.tw').click()`); await sleep(200);
    if (await js(`!!document.querySelector('.proj-details')`)) errors.push('the arrow did not shut the details');
    console.log('project details:', details.replace(/\s+/g, ' ').slice(0, 200));
    if (!/Footage/.test(details) || !/confirmed/.test(details)) errors.push('project details did not open');
    console.log('projects:', JSON.stringify(projs));
    // folders: make one, move the synced project into it with the menu, check the counts
    await js(`document.querySelector('#btnAddFolder').click()`); await sleep(200);
    await js(`(() => { const i = document.querySelector('.pf-input'); i.value = 'Day 1'; i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); })()`); await sleep(700);
    await js(`document.querySelector('.pf[data-folder=all] .pf-go').click()`); await sleep(200);
    await js(`${synced}.querySelector('.proj-row').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 500, clientY: 300 }))`); await sleep(200);
    await shot('9d-menu');
    await js(`[...document.querySelectorAll('.menu button')].find((b) => b.textContent === 'Move to Day 1').click()`); await sleep(800);
    const folderView = await js(`[...document.querySelectorAll('.pf[data-folder]')].map((f) => f.querySelector('.pf-name').textContent.trim() + ' (' + f.querySelector('.pf-count').textContent + ')').join(' / ')`);
    await js(`[...document.querySelectorAll('.pf[data-folder]')].find((f) => /Day 1/.test(f.textContent)).querySelector('.pf-go').click()`); await sleep(300);
    const inDay = await js(`document.querySelectorAll('#projectList .proj').length`);
    await shot('9a-project-folders');
    console.log('folders:', folderView, '| in Day 1:', inDay);
    if (!/Day 1 \(1\)/.test(folderView) || inDay !== 1) errors.push('project folders failed');
    await js(`document.querySelector('.pf[data-folder=all] .pf-go').click()`); await sleep(200);
    await js(`document.querySelector('#btnNewProject').click()`); await sleep(600);
    const blank = await js(`clipCount() === 0 && !state.synced`);
    await js(`document.querySelector('#btnProjects').click()`); await sleep(800);
    await js(`[...document.querySelectorAll('.proj')].find((p) => p.querySelector('.proj-dot.synced')).querySelector('[data-act=open]').click()`); await sleep(1500);
    const reopened = await js(`JSON.stringify({ clips: clipCount(), synced: !!state.synced, removed: state.synced && state.synced.removed.length, tab: document.querySelector('.tab.active').dataset.tab, blocks: document.querySelectorAll('.blk2').length, proxies: state.proxyStatus.size })`);
    await shot('9b-reopened');
    console.log('new project blank:', blank, '| reopened:', reopened);
    if (projs.length < 2 || !blank || !/"synced":true/.test(reopened) || !/"removed":1/.test(reopened) || /"proxies":0/.test(reopened)) errors.push('projects failed');
    const status = await js(`document.querySelector('#statusLine').textContent`);
    const files = fs.readdirSync(out, { recursive: true }).map(String).filter((f) => /\.(xml|fcpxml|csv|txt)$/.test(f) && !/HOW TO OPEN/.test(f));
    console.log(JSON.stringify({ status, files, errors }, null, 1));
    app.exit(errors.length || files.length !== (process.env.ANYSYNC_MULTICAM !== '0' ? 14 : 6) ? 1 : 0); // full and lav-only timelines, the same two as multicam when it is on, and Reports/
  } catch (e) { console.error(e, errors); app.exit(1); }
});
