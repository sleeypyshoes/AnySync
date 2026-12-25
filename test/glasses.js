'use strict';
// Glasses mostly used on their own, with clocks that say nothing, and a recorder file from another day.
//   node test/glasses.js        (builds the fixtures on first run; needs ffmpeg on PATH)
const fs = require('fs');
const os = require('os');
const path = require('path');
const E = require('../src/engine');
const { probeFile } = require('../src/engine/probe');
const { nameTime, nameOrder, guessFromNames } = require('../src/engine/wholeclip');
const { reportText } = require('../src/engine/report');
const { buildGlasses } = require('./make-fixtures');

const root = path.join(__dirname, 'fixtures', 'glasses');
let failed = 0;
function check(name, ok, detail) {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? '  (' + detail + ')' : ''}`);
  if (!ok) failed++;
}

(async () => {
  if (!fs.existsSync(path.join(root, 'truth.json'))) buildGlasses(root);
  const truth = JSON.parse(fs.readFileSync(path.join(root, 'truth.json'), 'utf8'));
  const scan = await E.scanFolder(root);
  const synced = await E.sync({ name: 'GLASSES', devices: scan.devices }, {});
  const by = Object.fromEntries(synced.result.clips.map((c) => [c.name, c]));
  const base = by['MIC.wav'].start;
  const mine = Object.keys(truth.clips).filter((n) => /^GLASSES/.test(n));
  const off = (n) => (by[n].start == null ? Infinity : Math.abs(by[n].start - base - truth.clips[n]) * 1000);
  const sure = mine.filter((n) => n !== truth.faint);
  check('glasses: every clip that overlaps is found, though the probes disagree', sure.length === 3 && sure.every((n) => by[n].status === 'confirmed' && off(n) < 10), sure.map((n) => `${by[n].method} ${off(n).toFixed(1)} ms`).join(', '));
  check('glasses: a faint one is found by listening where its name says', by[truth.faint].status === 'confirmed' && off(truth.faint) < 20 && /in its name$|by name$/.test(by[truth.faint].method), `${by[truth.faint].method}, ${off(truth.faint).toFixed(1)} ms`);
  check('glasses: the ones recorded on their own stay unsynced, and it says why', truth.apart.length === 4 && truth.apart.every((n) => by[n].status === 'unsynced' && by[n].start == null && /time in its name/.test(by[n].reason)), truth.apart.map((n) => by[n].reason).join(' / '));
  const g = synced.report.devices.find((d) => d.name === 'GLASSES');
  check('glasses: no clock difference is claimed for them', g.clipByClip && !g.locked && g.clockDifference == null && /^audio, every clip searched in full: 3 of 8/.test(g.lockMethod), g.lockMethod);
  check('another day: the silent file is left off the timeline, with a warning', by['MIC later.wav'].status === 'unsynced' && synced.report.warnings.some((w) => /^MIC later\.wav was left off the timeline/.test(w)), by['MIC later.wav'].reason);
  const full = synced.timelines.sequences.find((s) => s.key === 'full');
  const minutes = Math.max(...full.items.map((i) => i.startF + i.durF)) / synced.timelines.rate.fps / 60;
  check('another day: the full day is as long as the shoot', minutes < 30, `${minutes.toFixed(1)} min`);
  check('the report explains the last resort', /Import synced XML/.test(reportText(synced.report, 'GLASSES')));

  // ---- the same clips, numbered instead
  const again = (await E.scanFolder(root)).devices, real = new Map();
  again.find((d) => d.name === 'GLASSES').clips.forEach((c, i) => { real.set(`G${i + 1}.MP4`, c.name); c.name = `G${i + 1}.MP4`; });
  const numbered = (await E.sync({ name: 'NUMBERED', devices: again }, {})).result.clips.filter((c) => real.has(c.name));
  const missed = numbered.filter((c) => (truth.apart.includes(real.get(c.name)) ? c.status !== 'unsynced' : c.status !== 'confirmed' || Math.abs(c.start - base - truth.clips[real.get(c.name)]) > 0.02));
  const faint = numbered.find((c) => real.get(c.name) === truth.faint);
  check('numbered: the same clips are found, the faint one between its neighbours', !missed.length && /between its neighbours/.test(faint.method), `${faint.method}; wrong: ${missed.map((c) => c.name).join(' ') || 'none'}`);

  // ---- times and numbers in names
  const names = (...list) => nameOrder(list.map((name) => ({ name })));
  const order = (...list) => (names(...list) || []).map((c) => c.name).join();
  check('names: a date and time is read, a date and a clip number is not', nameTime('X_20260824-170855.mp4') === new Date(2026, 7, 24, 17, 8, 55).getTime() / 1000 && nameTime('C20260824_0001.MP4') == null && nameTime('20260824_2000_3746_32Float.wav') == null);
  check('names: numbers give the order, past 9999 too', order('C0010.MP4', 'C0002.MP4') === 'C0002.MP4,C0010.MP4' && order('C0001.MP4', 'C9999.MP4', 'C9998.MP4') === 'C9998.MP4,C9999.MP4,C0001.MP4');
  check('names: no order from the same number twice, or none', names('a1.mp4', 'b1.mp4') === null && names('a.mp4', 'b2.mp4') === null);
  check('names: times that fit no pattern guess nothing', guessFromNames([{ name: 'X_20260824-170855.mp4', start: 0, duration: 5 }, { name: 'X_20260824-171855.mp4', start: 5000, duration: 5 }], 2.5) === null);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'anysync-test-'));
  try {
    const copied = path.join(tmp, 'REC_20260824-120000.wav');
    fs.copyFileSync(path.join(root, 'MIC', 'MIC later.wav'), copied);   // its modified time is now
    const c = await probeFile(copied);
    check('names: used when the modified time is only when the file was copied', c.clockSource === 'time in the file name' && c.clockStart === nameTime('REC_20260824-120000.wav'), c.clockSource);

    // ---- the shoot's main folder
    const shoot = path.join(tmp, 'Shoot'), a = path.join(shoot, 'CAM A', '1.mp4'), b = path.join(shoot, 'CAM B', '1.mp4');
    for (const f of [a, b]) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, ''); }
    const first = path.dirname(a);
    check('main folder: cameras dropped in one by one export beside them all', E.defaultExportDir(first, [a, b]) === path.join(shoot, 'SYNCS'), E.defaultExportDir(first, [a, b]));
    check('main folder: the whole shoot, or one camera, stays the folder that was picked', E.defaultExportDir(shoot, [a]) === path.join(shoot, 'SYNCS') && E.defaultExportDir(first, [a]) === path.join(first, 'SYNCS'));
    const far = process.platform === 'win32' ? 'Q:\\CARD\\1.mp4' : '/zz-elsewhere/1.mp4';
    check('main folder: clips with no folder in common keep the first one', E.defaultExportDir(first, [a, far]) === path.join(first, 'SYNCS'), E.defaultExportDir(first, [a, far]));
    fs.mkdirSync(path.join(first, 'SYNCS'));
    check('main folder: a shoot already exported stays where it is', E.defaultExportDir(first, [a, b]) === path.join(first, 'SYNCS'));
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }

  console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
