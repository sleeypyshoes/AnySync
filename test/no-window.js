'use strict';
// --sync: a shared shoot folder synced and exported with no window, and the sync it leaves behind.
//   node test/no-window.js        (builds the fixtures on first run; needs ffmpeg on PATH)
// ANYSYNC_CLI=<path to an installed src/cli.js> tries that copy instead, such as the Raspberry Pi one.
const fs = require('fs');
const http = require('http');
const path = require('path');
const zlib = require('zlib');
const { spawn } = require('child_process');
const E = require('../src/engine');
const { build } = require('./make-fixtures');

const fixtures = path.join(__dirname, 'fixtures', 'shoot');
const work = path.join(__dirname, 'out', 'no-window');
const cli = process.env.ANYSYNC_CLI || path.join(__dirname, '..', 'src', 'cli.js');   // or an installed copy's
let failed = 0;
function check(name, ok, detail) {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? '  (' + detail + ')' : ''}`);
  if (!ok) failed++;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const files = (dir) => fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.relative(dir, path.join(e.parentPath || e.path, e.name)).split(path.sep).join('/')).sort();

/** Starts --sync. Resolves { code, lines, last }; run.lines fills as it goes, run.proc can be stopped. */
function sync(folder, args = [], env = {}) {
  const run = { lines: [] };
  run.proc = spawn(process.execPath, [cli, '--sync', folder, ...args], { env: { ...process.env, XDG_CACHE_HOME: path.join(work, 'cache'), GORILLAGEAR_STUDIO_DIR: path.join(work, 'studio'), ...env } });
  let rest = '';
  run.proc.stdout.on('data', (d) => { const parts = (rest + d).split('\n'); rest = parts.pop(); run.lines.push(...parts.map((l) => JSON.parse(l))); });
  let err = ''; run.proc.stderr.on('data', (d) => { err += d; });
  run.done = new Promise((r) => run.proc.on('close', (code) => r({ code, lines: run.lines, last: run.lines[run.lines.length - 1], err })));
  return run;
}
const until = async (ok, ms = 20000) => { for (let t = 0; t < ms; t += 50) { if (ok()) return true; await sleep(50); } return false; };

(async () => {
  if (!fs.existsSync(path.join(fixtures, 'truth.json'))) build(fixtures);
  fs.rmSync(work, { recursive: true, force: true });
  const shoot = path.join(work, 'on the pi', 'Panettone');
  const put = (from, to) => { fs.mkdirSync(path.dirname(path.join(shoot, to)), { recursive: true }); fs.cpSync(path.join(fixtures, from), path.join(shoot, to), { preserveTimestamps: true }); };
  put('CAM1_A7IV/C20260824_0001.MP4', 'Footage/Wide/C20260824_0001.MP4');
  put('CAM1_A7IV/C20260824_0003.MP4', 'Footage/Wide/C20260824_0003.MP4');
  for (const n of ['C0001', 'C0003']) for (const x of ['.MP4', 'M01.XML']) put(`CAM2_FX30/${n}${x}`, `Footage/Close/${n}${x}`);
  put('MIC1/20260824_2000_3746_32Float.wav', 'Audio/Lav/20260824_2000_3746_32Float.wav');
  put('MIC1/20260824_2012_3747_32Float.wav', 'Audio/Lav/20260824_2012_3747_32Float.wav');
  fs.writeFileSync(path.join(shoot, 'shoot.json'), JSON.stringify({ format: 'shoot', version: 1, name: 'Panettone' }));
  fs.mkdirSync(path.join(shoot, 'XML'));
  fs.writeFileSync(path.join(shoot, 'XML', 'Panettone.xml'), 'the edit another app made');
  fs.mkdirSync(path.join(shoot, 'Premiere'));
  fs.writeFileSync(path.join(shoot, 'Premiere', 'Panettone.prproj'), 'somebody\'s edit');

  // ---- a whole run
  const one = await sync(shoot).done;
  check('it finishes ready, with nothing to look at', one.code === 0 && one.last.result === 'ready' && !one.last.notes.length, JSON.stringify(one.last) + one.err);
  const steps = one.lines.filter((l) => l.step);
  check('progress only goes forward, through sync and conform', [...new Set(steps.map((l) => l.step))].join() === 'sync,conform' && ['sync', 'conform'].every((s) => steps.filter((l) => l.step === s).every((l, i, a) => !i || l.progress >= a[i - 1].progress) && steps.filter((l) => l.step === s).pop().progress === 1));
  const made = files(shoot);
  check('timelines go in XML, everything else of its own in Misc/AnySync', ['XML/Panettone synced.xml', 'XML/Panettone synced.fcpxml', 'Misc/AnySync/sync.json', 'Misc/AnySync/Reports/Panettone sync report.txt'].every((f) => made.includes(f)) && !made.some((f) => /^(SYNCS|Reports)\//.test(f)), made.filter((f) => !/^(Footage|Audio)/.test(f)).join(', '));
  const multicam = ['multicam.xml', 'multicam.fcpxml', 'multicam for Resolve.fcpxml', 'cuts for Resolve.xml'].map((f) => `XML/Panettone synced ${f}`);
  const cutIn = (dir) => / - Auto cut</.test(fs.readFileSync(path.join(dir, multicam[0]), 'utf8'));
  check('multicam timelines are made for every editor, and not cut unless asked', multicam.every((f) => made.includes(f)) && !cutIn(shoot), made.filter((f) => /^XML/.test(f)).join(', '));
  for (const f of multicam) fs.rmSync(path.join(shoot, f));
  const OFF = { ANYSYNC_MULTICAM: '0' };
  const asked = await sync(shoot, ['--auto-cut', '--no-multicam', '--not-an-option'], OFF).done;
  check('switched off and asked to cut all the same: it finishes ready with the plain timelines, and says so', asked.code === 0 && asked.last.result === 'ready' && asked.last.notes.length === 1 && /switched off/.test(asked.last.notes[0]) && !files(shoot).some((f) => /multicam|cuts for/i.test(f)), JSON.stringify(asked.last));
  const both = await sync(shoot, ['--auto-cut', '--no-multicam']).done;
  check('--auto-cut can\'t go with --no-multicam', both.code === 2);
  check('another app\'s timeline and an existing project are left alone', fs.readFileSync(path.join(shoot, 'XML', 'Panettone.xml'), 'utf8') === 'the edit another app made' && fs.readFileSync(path.join(shoot, 'Premiere', 'Panettone.prproj'), 'utf8') === 'somebody\'s edit');
  const how = fs.readFileSync(path.join(shoot, 'DaVinci Resolve', 'HOW TO OPEN IN RESOLVE.txt'), 'utf8');
  check('the Resolve note names the timeline that is there', how.includes('Panettone synced.xml'));
  const text = fs.readFileSync(path.join(shoot, 'Misc', 'AnySync', 'sync.json'), 'utf8');
  check('sync.json holds no path of this machine', JSON.parse(text).result.clips.length === 6 && !text.includes('on the pi') && !text.includes(JSON.stringify(work).slice(1, -1)));

  // ---- carried on from on another machine
  const moved = path.join(work, 'on the computer', 'Panettone');
  fs.mkdirSync(path.dirname(moved)); fs.renameSync(shoot, moved);
  const cache = { XDG_CACHE_HOME: path.join(work, 'no cache here') };
  const two = await sync(moved, ['--editors', 'premiere'], cache).done;
  const xml = fs.readFileSync(path.join(moved, 'XML', 'Panettone synced.xml'), 'utf8');
  check('the moved shoot is exported from its saved sync, without listening again', two.last.result === 'ready' && !fs.existsSync(cache.XDG_CACHE_HOME), JSON.stringify(two.last));
  check('its timelines point at where the clips are now', xml.includes('on%20the%20computer') && !xml.includes('on%20the%20pi'));
  check('the timelines it replaced are kept', files(path.join(moved, 'Misc', 'AnySync', 'Older exports')).some((f) => /^[^/]+\/XML\/Panettone synced\.xml$/.test(f)), files(path.join(moved, 'Misc', 'AnySync', 'Older exports')).join(', '));

  const cutCache = { XDG_CACHE_HOME: path.join(work, 'cut cache') };
  const cut = await sync(moved, ['--auto-cut', '--editors', 'premiere'], cutCache).done;
  const kept = files(cutCache.XDG_CACHE_HOME);
  check('auto cut: the multicam timeline is cut, from the saved sync', cut.last.result === 'ready' && cutIn(moved) && kept.length > 0 && kept.every((f) => f.endsWith('.lvl')), JSON.stringify(cut.last) + kept.join(', '));
  const conform = cut.lines.filter((l) => l.step === 'conform').map((l) => l.progress);
  check('auto cut: progress moves while it listens', conform.some((p) => p > 0 && p < 1) && conform.every((p, i) => !i || p >= conform[i - 1]), conform.join(', '));
  for (const f of multicam) fs.rmSync(path.join(moved, f), { force: true });
  const none = await sync(moved, ['--no-multicam', '--editors', 'premiere'], cache).done;
  check('--no-multicam leaves them out', none.last.result === 'ready' && !multicam.some((f) => fs.existsSync(path.join(moved, f))));

  // ---- moved by hand after the sync
  const placedAt = () => Object.fromEntries(JSON.parse(fs.readFileSync(path.join(moved, 'Misc', 'AnySync', 'sync.json'), 'utf8')).result.clips.map((c) => [c.path, c.start]));
  const by = (a, b) => Object.fromEntries(Object.keys(a).filter((k) => Math.abs(b[k] - a[k]) > 1e-6).map((k) => [k, Math.round((b[k] - a[k]) * 1000) / 1000]));
  const xmlNow = () => fs.readFileSync(path.join(moved, 'XML', 'Panettone synced.xml'), 'utf8');
  const at0 = placedAt(), xml0 = xmlNow();
  const nudged = await sync(moved, ['--move', 'wide=+5f', '--editors', 'premiere'], cache).done;
  const fps = E.readSync(moved, (await E.scanFolder(moved)).files).synced.timelines.rate.fps, five = Math.round(5000 / fps) / 1000;
  check('a whole track is moved by frames, from the saved sync, and no other', nudged.last.result === 'ready' && JSON.stringify(by(at0, placedAt())) === JSON.stringify({ 'Footage/Wide/C20260824_0001.MP4': five, 'Footage/Wide/C20260824_0003.MP4': five }) && !fs.existsSync(cache.XDG_CACHE_HOME), JSON.stringify([nudged.last, by(at0, placedAt())]) + nudged.err);
  check('the timelines are made again with the move, and the report says who moved it', xmlNow() !== xml0 && /moved 0\.\d+ s later by hand/.test(fs.readFileSync(path.join(moved, 'Misc', 'AnySync', 'Reports', 'Panettone sync report.csv'), 'utf8')));
  await sync(moved, ['--editors', 'premiere'], cache).done;
  check('the move stays when the timelines are made again', Object.keys(by(at0, placedAt())).length === 2);
  await sync(moved, ['--move', 'Wide=-5f', '--move', 'C0001.MP4=-0.5', '--editors', 'premiere'], cache).done;
  check('moved back it is where it was, and one clip can be moved by itself', JSON.stringify(by(at0, placedAt())) === '{"Footage/Close/C0001.MP4":-0.5}', JSON.stringify(by(at0, placedAt())));
  await sync(moved, ['--move', 'C0001.MP4=0.5', '--editors', 'premiere'], cache).done;
  const lost = await sync(moved, ['--move', 'Close=1', '--move', 'Drone=1', '--editors', 'premiere'], cache).done;
  check('a name that isn\'t there is a plain answer, and nothing is moved', lost.code === 1 && /called Drone\. The tracks are .*Wide/.test(lost.last.notes[0]) && !Object.keys(by(at0, placedAt())).length && xmlNow() === xml0, JSON.stringify(lost.last));
  for (const bad of ['Wide', 'Wide=', 'Wide=0', '=2', 'Wide=lots']) check(`--move "${bad}" is a plain answer`, (await sync(moved, ['--move', bad]).done).code === 2);

  const scan = await E.scanFolder(moved);
  const saved = E.readSync(moved, scan.files);
  const removed = [saved.synced.result.clips[0].path];
  E.writeSync(moved, saved.synced, { removed });
  const again = E.readSync(moved, scan.files);
  check('clips taken out on the Timeline tab stay out', again.removed.length === 1 && again.removed[0] === removed[0]);
  check('ids stay the same length however often it is saved', again.synced.result.devices.every((d, i) => d.id === saved.synced.result.devices[i].id));
  fs.cpSync(path.join(fixtures, 'CAM1_A7IV', 'C20260824_0002.MP4'), path.join(moved, 'Footage', 'Wide', 'C20260824_0002.MP4'), { preserveTimestamps: true });
  check('a clip added since means the saved sync is not used', E.readSync(moved, (await E.scanFolder(moved)).files) === null);

  // ---- while something is recording
  let busy = ['recording'];
  const server = http.createServer((q, s) => { s.end(JSON.stringify(q.url === '/api/ping' ? { id: 'multicam', busy } : {})); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  fs.mkdirSync(path.join(work, 'studio', 'running'), { recursive: true });
  fs.writeFileSync(path.join(work, 'studio', 'running', 'multicam.json'), JSON.stringify({ port: server.address().port, pid: 1 }));
  const wait = sync(moved, [], cache);
  await until(() => wait.lines.some((l) => l.paused === 'multicam'));
  const at = wait.lines.length;
  await sleep(1500);
  check('it waits while Multicam is recording, and says so', wait.lines[at - 1] && wait.lines[at - 1].paused === 'multicam' && wait.lines.length === at && !fs.existsSync(cache.XDG_CACHE_HOME));
  busy = [];
  const waited = await wait.done;
  check('it carries on by itself afterwards', waited.last.result === 'ready', JSON.stringify(waited.last) + waited.err);
  server.close();
  fs.rmSync(path.join(work, 'studio'), { recursive: true });

  // ---- stopping
  if (process.platform !== 'win32') {   // Windows has no polite stop to send
    const halt = sync(moved, ['--again'], { XDG_CACHE_HOME: path.join(work, 'cache 2') });
    await until(() => halt.lines.some((l) => l.progress > 0.02));
    halt.proc.kill('SIGTERM');
    const h = await halt.done;
    check('asked to stop, it says so and leaves the saved sync whole', h.code === 1 && h.last.result === 'stopped' && !!E.readSync(moved, (await E.scanFolder(moved)).files), JSON.stringify(h.last));
    // stopped while auto cut is listening: hold it at that point, then stop it
    const { runShoot } = require('../src/engine/shootjob');
    const stopper = new AbortController();
    const before = fs.readFileSync(path.join(moved, 'XML', 'Panettone synced.xml'), 'utf8');
    const scanned = (await E.scanFolder(moved)).files;
    E.writeSync(moved, E.readSync(moved, scanned).synced, { files: scanned });
    const cutStop = await runShoot(moved, { autoCut: true, editors: ['premiere'], studioDir: path.join(work, 'studio'), signal: stopper.signal, onStep: (s) => { if (s.step === 'conform' && s.progress > 0) stopper.abort(); } });
    check('stopped while auto cut listens: no timeline is touched', cutStop.result === 'stopped' && !cutStop.files.length && fs.readFileSync(path.join(moved, 'XML', 'Panettone synced.xml'), 'utf8') === before, JSON.stringify(cutStop));
    check('nothing half-made is left', !files(moved).some((f) => /anysync-part/.test(f)));
  }

  // ---- what it won't do
  const card = path.join(work, 'card');
  fs.mkdirSync(path.join(card, 'PRIVATE', 'M4ROOT', 'CLIP'), { recursive: true });
  const c = await sync(card).done;
  check('a memory card is left untouched', c.code === 1 && /memory card/.test(c.last.notes[0]) && files(card).length === 0);
  check('a missing folder is a plain answer', (await sync(path.join(work, 'nowhere')).done).last.result === 'stopped');
  check('a mistyped editor is a plain answer', (await sync(moved, ['--editors', 'avid']).done).code === 2);
  check('auto cut without multicam is a plain answer', (await sync(moved, ['--auto-cut', '--no-multicam']).done).code === 2);
  const { runShoot } = require('../src/engine/shootjob');
  const open = await runShoot(moved, { openShoot: moved });
  check('the shoot open in the window is left alone', open.result === 'stopped' && /open in AnySync/.test(open.notes[0]));

  // ---- a folder that isn't a shared shoot, with a broken clip
  const plain = path.join(work, 'plain');
  fs.cpSync(path.join(moved, 'Footage'), plain, { recursive: true, preserveTimestamps: true });
  fs.writeFileSync(path.join(plain, 'Wide', 'BROKEN.MP4'), fs.readFileSync(path.join(plain, 'Wide', 'C20260824_0001.MP4')).subarray(0, 3000));
  const p = await sync(plain).done;
  check('any other folder gets a SYNCS folder as before, and no sync.json', files(plain).includes('SYNCS/XML/plain.xml') && files(plain).includes('Premiere/plain.prproj') && !files(plain).some((f) => /sync\.json|Misc/.test(f)));
  check('a broken clip is listed and the rest is finished', p.code === 0 && p.last.result === 'check' && p.last.notes.some((n) => /BROKEN\.MP4 \(Wide\) was left out/.test(n)), JSON.stringify(p.last));

  // ---- the sync of such a folder kept, and the review video
  const plainCache = { XDG_CACHE_HOME: path.join(work, 'plain cache') };
  const video = path.join(plain, 'SYNCS', 'Review videos', 'plain - Tight review.mp4');
  const kept1 = await sync(plain, ['--keep', '--editors', 'premiere'], plainCache).done;
  check('--keep: the sync is kept in SYNCS, and the last line says what was made and of what', files(plain).includes('SYNCS/AnySync/sync.json') && kept1.last.files.every((f) => fs.existsSync(f)) && kept1.last.review === null
    && JSON.stringify(kept1.last.tracks.map((t) => [t.name, t.kind, t.clips, t.synced])) === JSON.stringify([['Close', 'camera', 2, 2], ['Wide', 'camera', 3, 3]]) && kept1.last.tracks.every((t) => t.seconds > 0), JSON.stringify(kept1.last));
  fs.rmSync(plainCache.XDG_CACHE_HOME, { recursive: true });
  const moveKept = await sync(plain, ['--keep', '--move', 'Wide=+5f', '--editors', 'premiere'], plainCache).done;
  check('a move there is kept too, and said nothing about', !moveKept.last.notes.some((n) => /shared shoot/.test(n)) && /by hand/.test(fs.readFileSync(path.join(plain, 'SYNCS', 'Reports', 'plain sync report.csv'), 'utf8')), JSON.stringify(moveKept.last));
  // below, no cache of AnySync's means it didn't listen again. The system may keep its list of fonts beside it
  const timeline = fs.statSync(path.join(plain, 'SYNCS', 'XML', 'plain.xml')).mtimeMs;
  const filmed = await sync(plain, ['--keep', '--editors', 'none', '--review', '540'], plainCache).done;
  const told = filmed.lines.filter((l) => l.step === 'review').map((l) => l.progress);
  check('--review makes the review video from the kept sync, and leaves the timelines alone', filmed.last.review === video && fs.statSync(video).size > 10000 && fs.statSync(path.join(plain, 'SYNCS', 'XML', 'plain.xml')).mtimeMs === timeline && !fs.existsSync(path.join(plainCache.XDG_CACHE_HOME, 'anysync')), JSON.stringify(filmed.last) + filmed.err);
  check('its progress goes forward to the end', told.length > 1 && told[told.length - 1] === 1 && told.every((x, i) => !i || x >= told[i - 1]), told.join());
  const before = fs.statSync(video).mtimeMs, stopFile = path.join(work, 'stop');
  const ended = sync(plain, ['--keep', '--editors', 'none', '--review', '1080', '--stop-file', stopFile], plainCache);
  await until(() => ended.lines.some((l) => l.step === 'review'));
  fs.writeFileSync(stopFile, '');
  const end = await ended.done;
  check('--stop-file stops it, and the video made before is still whole', end.code === 1 && /Stopped before the review video/.test(end.last.notes.join()) && fs.statSync(video).mtimeMs === before, JSON.stringify(end.last) + end.err);
  for (const bad of [['--review', '400'], ['--review'], ['--review', '540', '--review-of', 'half']]) check(`${bad.join(' ')} is a plain answer`, (await sync(plain, bad).done).code === 2);

  // ---- which Premiere the project is for, on a machine that has none
  const { installedPremiere } = require('../src/engine/projectfiles');
  if (!installedPremiere()) {
    const prproj = path.join(plain, 'Premiere', 'plain.prproj'), settings = path.join(work, 'studio', 'settings.json');
    const yearMade = async (...args) => {
      fs.rmSync(prproj, { force: true });
      await sync(plain, ['--editors', 'premiere', ...args]).done;
      return { 45: 2026, 46: 2027 }[/ClassID="62ad66dd-0dcd-42da-a660-6d8fbde94876" Version="(\d+)"/.exec(zlib.gunzipSync(fs.readFileSync(prproj)).toString('utf8'))[1]];
    };
    const say = (text) => { fs.mkdirSync(path.dirname(settings), { recursive: true }); fs.writeFileSync(settings, text); };
    say('{"version":1,"theme":"midnight","editors":{"premiere":2027}}');
    check('the shared settings say which Premiere to make the project for', await yearMade() === 2027);
    check('--premiere-year goes before them', await yearMade('--premiere-year', '2026') === 2026);
    say('{"version":1,"editors":{"premiere":"newest"}}');
    check('settings that make no sense: the project most versions open', await yearMade() === 2026);
  }
  check('a mistyped Premiere year is a plain answer', (await sync(plain, ['--premiere-year', '27']).done).code === 2);

  console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
