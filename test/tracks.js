'use strict';
// Tracks arranged, positions brought in, proxies made and AnySync's own shoots worked on with no window.
//   node test/tracks.js        (builds the fixtures on first run; needs ffmpeg on PATH)
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const E = require('../src/engine');
const { build } = require('./make-fixtures');
const { changeTracks, offsetSeconds } = require('../src/engine/arrange');

const fixtures = path.join(__dirname, 'fixtures', 'shoot'), work = path.join(__dirname, 'out', 'tracks');
const settings = path.join(work, 'settings'), projects = path.join(settings, 'projects');
let failed = 0;
function check(name, ok, detail) { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${!ok && detail ? '  (' + detail + ')' : ''}`); if (!ok) failed++; }
const until = async (ok, ms = 20000) => { for (let t = 0; t < ms; t += 50) { if (ok()) return true; await new Promise((r) => setTimeout(r, 50)); } return false; };
function start(...args) {
  const run = { lines: [] };
  const proc = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'cli.js'), ...args], { env: { ...process.env, XDG_CACHE_HOME: path.join(work, 'cache'), ANYSYNC_SETTINGS: settings, GORILLAGEAR_STUDIO_DIR: path.join(work, 'studio') } });
  let rest = '', err = '';
  proc.stdout.on('data', (d) => { const parts = (rest + d).split('\n'); rest = parts.pop(); run.lines.push(...parts.map((l) => JSON.parse(l))); });
  proc.stderr.on('data', (d) => { err += d; });
  run.done = new Promise((r) => proc.on('close', (code) => r({ code, ...run.lines[run.lines.length - 1], err })));
  return run;
}
const cli = (...args) => start(...args).done;
const changes = (list) => { const f = path.join(work, 'changes.json'); fs.writeFileSync(f, JSON.stringify(list)); return f; };
const tracks = (r) => JSON.stringify(((r.shoot && r.shoot.tracks) || []).map((t) => [t.name, t.kind, t.clips.length]).sort());

(async () => {
  if (!fs.existsSync(path.join(fixtures, 'truth.json'))) build(fixtures);
  fs.rmSync(work, { recursive: true, force: true });
  const day = path.join(work, 'day'), put = (from, to) => { fs.mkdirSync(path.dirname(path.join(day, to)), { recursive: true }); fs.cpSync(path.join(fixtures, from), path.join(day, to), { preserveTimestamps: true }); };
  for (const n of ['0001', '0003']) put(`CAM1_A7IV/C20260824_${n}.MP4`, `Cam/C20260824_${n}.MP4`);
  put('MIC1/20260824_2000_3746_32Float.wav', 'MIC1/A.wav');
  put('MIC1/20260824_2012_3747_32Float.wav', 'MIC1/B.wav');
  put('MIC2/20260824_2002_2800_32Float.wav', 'MIC2/C.wav');

  check('clock offsets are read as the window reads them', offsetSeconds('8:43:47') === 31427 && offsetSeconds('-459') === -459 && offsetSeconds('1:20.5') === 80.5 && offsetSeconds(' ') === null);

  // ---- a folder
  const seen = await cli('--sync', day, '--show');
  check('a folder is shown before it is synced, and nothing is written', seen.code === 0 && tracks(seen) === '[["Cam","camera",2],["MIC1","sound",2],["MIC2","sound",1]]' && !seen.shoot.synced && !fs.existsSync(path.join(day, 'SYNCS')), JSON.stringify(seen));
  const first = await cli('--sync', day, '--keep', '--editors', 'premiere');
  const synced = await cli('--sync', day, '--show');
  const cam = () => synced.shoot.tracks.find((t) => t.name === 'Cam');
  check('once synced, each clip has its place and how it was matched', first.code === 0 && synced.shoot.synced && cam().clips.every((c) => c.status === 'confirmed' && c.time && c.matched && c.score > 0) && cam().clips[0].file === 'Cam/C20260824_0001.MP4', JSON.stringify(synced));

  const merged = await cli('--sync', day, '--show', '--changes', changes([{ do: 'merge', track: 'mic2', into: 'MIC1' }, { do: 'rename', track: 'MIC1', name: 'Lavs' }]));
  check('tracks are put together and named, and the sync is out of date', tracks(merged) === '[["Cam","camera",2],["Lavs","sound",3]]' && !merged.shoot.synced, JSON.stringify(merged));
  const split = await cli('--sync', day, '--show', '--changes', changes([{ do: 'split', track: 'Lavs' }, { do: 'split', track: 'MIC1', files: ['B.wav'], name: 'Boom' }]));
  check('a track is split by its folders, and by files', tracks(split) === '[["Boom","sound",1],["Cam","camera",2],["MIC1","sound",1],["MIC2","sound",1]]', JSON.stringify(split));
  const bad = await cli('--sync', day, '--show', '--changes', changes([{ do: 'leave_out', track: 'Boom' }, { do: 'rename', track: 'Drone', name: 'X' }]));
  check('one that can\'t be made says which, and none is', bad.code === 1 && /^Change 2: .*Drone.*Nothing was changed\.$/.test(bad.notes[0]) && tracks(await cli('--sync', day, '--show')) === tracks(split), JSON.stringify(bad));
  const out = await cli('--sync', day, '--show', '--changes', changes([{ do: 'leave_out', files: ['MIC2'] }]));
  check('a folder is left out, and listed', out.shoot.left_out.join() === 'MIC2/C.wav' && !/MIC2/.test(tracks(out)), JSON.stringify(out.shoot.left_out));
  const again = await cli('--sync', day, '--keep', '--editors', 'premiere');
  check('the sync and timelines are made of those tracks', JSON.stringify(again.tracks.map((t) => t.name).sort()) === '["Boom","Cam","MIC1"]' && !fs.readFileSync(path.join(day, 'SYNCS', 'XML', 'day.xml'), 'utf8').includes('C.wav'), JSON.stringify(again));
  check('and it is not done again when nothing changed', (await cli('--sync', day, '--show')).shoot.synced);
  put('MIC1/20260824_2012_3747_32Float.wav', 'MIC2/D.wav');
  const more = await cli('--sync', day, '--show');
  check('a file added since gets a track, and what was left out stays out', /\["MIC2","sound",1\]/.test(tracks(more)) && more.shoot.left_out.length === 1, tracks(more));
  fs.rmSync(path.join(day, 'MIC2', 'D.wav'));
  const back = await cli('--sync', day, '--show', '--changes', changes([{ do: 'put_back' }, { do: 'offset', track: 'Cam', offset: '0:00:02' }]));
  check('what was left out is put back, and an offset is kept', /\["MIC2","sound",1\]/.test(tracks(back)) && back.shoot.tracks.find((t) => t.name === 'Cam').offset === '0:00:02', JSON.stringify(back.shoot));
  const typed = await cli('--sync', day, '--keep', '--editors', 'none');
  const typedAt = (await cli('--sync', day, '--show')).shoot.tracks.find((t) => t.name === 'Cam');
  check('the offset is used', typed.code === 0 && /you entered/.test(typedAt.placed_by), JSON.stringify(typedAt));
  await cli('--sync', day, '--show', '--changes', changes([{ do: 'offset', track: 'Cam', offset: '' }]));

  // ---- positions from a timeline that was synced already
  const xml = path.join(work, 'by hand.xml');
  fs.copyFileSync(path.join(day, 'SYNCS', 'XML', 'day.xml'), xml);
  const pos = await cli('--sync', day, '--show', '--positions', xml);
  check('positions are kept with the folder', pos.shoot.positions && pos.shoot.positions.pairs > 0, JSON.stringify(pos));
  await cli('--sync', day, '--keep', '--editors', 'none');
  check('and used', (await cli('--sync', day, '--show')).shoot.tracks.some((t) => /synced XML/.test(t.placed_by)));
  check('they can be forgotten', (await cli('--sync', day, '--show', '--positions', 'none')).shoot.positions === null);
  const other = path.join(work, 'other.xml');
  fs.writeFileSync(other, '<xmeml version="4"></xmeml>');
  check('a timeline with nothing in it is a plain answer', (await cli('--sync', day, '--show', '--positions', other)).code === 1);

  // ---- proxies
  const hold = path.join(work, 'hold');
  fs.writeFileSync(hold, '');
  const held = start('--sync', day, '--proxies', '540', '--pause-file', hold);
  await until(() => held.lines.some((l) => l.held));
  check('proxies wait while they are held', held.lines.some((l) => l.step === 'proxies' && l.held));
  fs.rmSync(hold);
  const made = await held.done;
  check('and are made afterwards', made.code === 0 && made.proxies.made === 2 && !made.proxies.failed && fs.existsSync(path.join(day, 'Cam', 'Proxies', 'C20260824_0001.mp4')), JSON.stringify(made));
  check('they are known from then on, and not made twice', (await cli('--sync', day, '--show')).shoot.tracks.find((t) => t.name === 'Cam').clips.every((c) => c.proxy && c.proxy.endsWith(path.basename(c.file).replace(/\.\w+$/, '.mp4'))) && (await cli('--sync', day, '--proxies', '540')).proxies.reused === 2);
  fs.writeFileSync(hold, '');
  const end = path.join(work, 'end'), ended = start('--sync', day, '--proxies', '720', '--pause-file', hold, '--stop-file', end);
  await until(() => ended.lines.some((l) => l.held));
  fs.writeFileSync(end, '');
  check('and can be stopped while they are held', (await ended.done).result !== undefined);
  fs.rmSync(hold);
  check('a size there isn\'t is a plain answer', (await cli('--sync', day, '--proxies', '300')).code === 2);

  // ---- a shoot of AnySync's own, of folders from two places
  const far = path.join(work, 'sound card', 'Recorder');
  fs.mkdirSync(far, { recursive: true });
  fs.cpSync(path.join(day, 'MIC1'), far, { recursive: true, preserveTimestamps: true });
  const own = await cli('--new-shoot', 'Two places', '--folder', path.join(day, 'Cam'), '--show');
  const id = own.shoot && own.shoot.id;
  check('a shoot is made of a folder', own.code === 0 && !!id && tracks(own) === '[["Cam","camera",2]]', JSON.stringify(own));
  const added = await cli('--shoot', id, '--add-folder', far, '--show');
  check('footage from another place is added to it', tracks(added) === '[["Cam","camera",2],["Recorder","sound",2]]', JSON.stringify(added));
  check('but not twice', (await cli('--shoot', id, '--add-folder', far, '--show')).code === 1);
  const done = await cli('--shoot', id, '--editors', 'premiere');
  const list = (await cli('--shoots')).shoots;
  check('it is synced and exported, and listed with that', done.code === 0 && done.files.some((f) => /Two places\.xml$/.test(f)) && list.length === 1 && list[0].synced && !list[0].stale && fs.existsSync(path.join(list[0].folder, 'SYNCS')), JSON.stringify([done, list]));
  const inApp = E.projects.loadProject(projects, id);
  check('the window can open it as one of its own', inApp.synced.result.clips.length === 4 && inApp.ui.devices.every((d) => d.id && d.clips.length && d.manualText === ''));
  inApp.edits = { removed: [inApp.ui.devices[0].clips[1].path] };
  E.projects.saveProject(projects, inApp);
  await cli('--shoot', id, '--show', '--changes', changes([{ do: 'rename', track: 'Recorder', name: 'Lav' }]));
  check('a change makes its sync out of date', (await cli('--shoots')).shoots[0].stale);
  await cli('--shoot', id, '--editors', 'premiere');
  check('synced again, a clip taken out in the window stays out', E.projects.loadProject(projects, id).edits.removed.length === 1 && !(await cli('--shoots')).shoots[0].stale);
  fs.writeFileSync(path.join(settings, 'open-shoot.json'), JSON.stringify({ pid: process.pid, root: inApp.ui.root }));
  check('open in the window it can be looked at, and not changed', (await cli('--shoot', id, '--show')).code === 0 && /open in AnySync/.test((await cli('--shoot', id, '--editors', 'premiere')).notes[0]));
  fs.rmSync(path.join(settings, 'open-shoot.json'));
  fs.renameSync(far, `${far} gone`);
  check('with its drive gone it says so', /files can't be found, such as .*drive/.test((await cli('--shoot', id, '--show')).notes[0]));
  check('an id there isn\'t is a plain answer', (await cli('--shoot', '../x')).code === 1);

  const clip = (p) => ({ path: p, name: path.basename(p), kind: 'audio', clockStart: 0 });
  const state = { devices: [{ id: 'a', name: 'sound2', type: 'audio', offset: '', clips: ['/d/sound2/MIC1/1.wav', '/d/sound2/MIC2/1.wav', '/d/sound2/0.wav'].map(clip) }], leftOut: [], positions: null };
  const parts = changeTracks(state, [{ do: 'split', track: 'sound2' }], '/d').devices.map((d) => d.name).sort().join();
  check('files beside the folders keep the track\'s name', parts === 'MIC1,MIC2,sound2', parts);
  let why = ''; try { changeTracks(state, [{ do: 'leave_out', files: ['1.wav'] }], '/d'); } catch (e) { why = e.message; }
  check('a name two files have needs a path', /2 files are called/.test(why), why);

  console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
