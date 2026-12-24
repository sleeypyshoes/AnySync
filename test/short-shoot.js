'use strict';
// One short take: every camera has a single clip under two minutes, and the PiPrompter's
// original and cleaned sound sit side by side in Audio.
//   node test/short-shoot.js        (builds the fixtures on first run; needs ffmpeg on PATH)
const fs = require('fs');
const path = require('path');
const E = require('../src/engine');
const { lesserVersions } = require('../src/engine/soundversions');
const { buildShort } = require('./make-fixtures');

const root = path.join(__dirname, 'fixtures', 'short');
let failed = 0;
function check(name, ok, detail) {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? '  (' + detail + ')' : ''}`);
  if (!ok) failed++;
}

(async () => {
  if (!fs.existsSync(path.join(root, 'truth.json'))) buildShort(root);
  const truth = JSON.parse(fs.readFileSync(path.join(root, 'truth.json'), 'utf8')).clips;
  const { devices } = await E.scanFolder(root);
  const only = (...names) => devices.filter((d) => names.includes(d.name)).map((d) => ({ ...d, clips: d.clips.map((c) => ({ ...c })) }));
  const RAW = 'Audio 1 Original', CLEAN = 'Audio 2 Cleaned';
  check('original and cleaned sound get a track each', only(RAW, CLEAN).map((d) => d.clips.length).join() === '1,1', devices.map((d) => d.name).join(', '));

  const room = ['Room 2 left', 'Room 2 right'];
  const synced = await E.sync({ name: 'SHORT', devices: devices.filter((d) => !room.includes(d.name)) }, {});
  const by = Object.fromEntries(synced.result.clips.map((c) => [c.name, c]));
  const same = Object.keys(truth).filter((n) => n !== 'T1.MP4');
  const base = by['C1.MP4'].start - truth['C1.MP4'];
  const worst = Math.max(...same.map((n) => Math.abs(by[n].start - base - truth[n]) * 1000));
  check('every short clip of the take is synced, one of them only partly covered', same.every((n) => by[n].status === 'confirmed') && worst < 10, `${same.map((n) => by[n].status).join(', ')}, ${worst.toFixed(1)} ms worst`);
  check('one long stray clip does not keep the rest apart, and is unsynced itself', by['X1.MP4'].status === 'unsynced' && synced.result.devices.find((d) => d.isReference).type === 'audio' && !synced.result.devices.find((d) => d.name === 'Stray').isReference);
  const how = synced.result.devices.find((d) => d.name === 'Wide').lockMethod;
  check('it says how it was sure', how === 'audio, two parts of one clip agree', how);
  check('clips of something else stay unsynced', ['S1.MP4', 'S2.MP4', 'S3.MP4'].every((n) => by[n].status === 'unsynced'));
  check('a clip too short for two halves stays unsynced', by['T1.MP4'].status === 'unsynced');

  // ---- two takes that have nothing in common
  const status = (r) => Object.fromEntries(r.result.clips.map((c) => [c.name, c]));
  const apart = (r) => Math.abs(r['R2.MP4'].start - r['R1.MP4'].start - 7.4) < 0.01;
  const both = await E.sync({ name: 'TWO', devices: only('Wide', 'Close', RAW, 'Stray', ...room) }, {});
  const two = status(both);
  check('two groups: each is synced within itself', ['W1.MP4', 'C1.MP4', 'R1.MP4', 'R2.MP4'].every((n) => two[n].status === 'confirmed') && two['X1.MP4'].status === 'unsynced' && apart(two) && Math.abs(two['C1.MP4'].start - two['W1.MP4'].start + 5.2) < 0.01);
  check('two groups: the report says so, and where the second one went', both.report.warnings.length === 1 && /^Room 2 left and Room 2 right match each other/.test(both.report.warnings[0]) && /by the clock\.$/.test(both.report.warnings[0]), both.report.warnings.join(' / '));
  const cell = (row, col) => { const i = both.report.matrix.findIndex((r) => r.name === row); return both.report.matrix[i].cells[both.report.matrix.findIndex((r) => r.name === col)].tc; };
  check('two groups: no clock difference is claimed between them', cell('Wide', 'Room 2 left') === '' && cell('Wide', 'Close') !== '' && cell('Room 2 left', 'Room 2 right') !== '');
  const clash = only('Wide', 'Close', RAW, ...room);
  for (const d of clash) for (const c of d.clips) if (/^R/.test(c.name)) c.clockStart -= 7000 - 5000;
  const late = await E.sync({ name: 'CLASH', devices: clash }, {});
  const l = status(late);
  check('two groups whose clocks clash never lie side by side', apart(l) && l['R1.MP4'].start > Math.max(...['W1.MP4', 'C1.MP4', 'Intro - Sound 1 Original.wav'].map((n) => l[n].start + l[n].duration)) && /after everything else/.test(late.report.warnings.join()), late.report.warnings.join(' / '));
  check('two groups: their takes are not mixed', E.buildMulticam(late).takes.every((t) => new Set(t.cameras.map((d) => /^Room/.test(d.name))).size === 1));
  const set = only('Stray', ...room);
  const byHand = status(await E.sync({ name: 'HAND', devices: set, manualOffsets: { [set.find((d) => d.name === 'Stray').id]: 100 } }, {}));
  check('a stray lined up by hand stays where it was put', byHand['X1.MP4'].start != null && byHand['X1.MP4'].status !== 'unsynced' && apart(byHand), byHand['X1.MP4'].status);

  for (const sound of [RAW, CLEAN]) {
    const { result } = await E.sync({ name: 'PAIR', devices: only('Wide', sound) }, {});
    check(`one camera and one recorder, a clip each: synced (${sound})`, result.clips.every((c) => c.status === 'confirmed'));
  }

  const whole = synced.timelines.sequences.find((s) => s.key === 'full').items.filter((i) => /Sound/.test(i.clip.name));
  check('neither version is cut down to a sliver', whole.length === 2 && whole.every((i) => i.durF === 110 * 25), whole.map((i) => i.durF).join(', '));
  const [take] = E.buildMulticam(synced).takes;
  const heard = take.recorders.map((d) => `${d.name} ${d.clips.every((p) => p.sound.every((s) => s.on))}`).join(', ');
  check('the multicam timeline plays the cleaned one only', heard === `${RAW} false, ${CLEAN} true`, heard);

  const f = (dir, v, part = '') => path.join(dir, `Intro - Sound ${v}${part}.wav`);
  const lesser = (...files) => [...lesserVersions(files)].map((x) => path.basename(x)).join();
  check('with no cleaned version the original is heard', lesser(f('a', '1 Original'), 'a/lav.wav') === '');
  check('a part with no cleaned version keeps its original', lesser(f('a', '1 Original', ', part 1'), f('a', '2 Cleaned', ', part 1'), f('a', '1 Original', ', part 2')) === 'Intro - Sound 1 Original, part 1.wav');
  check('another shoot\'s cleaned sound changes nothing', lesser(f('a', '1 Original'), f('b', '2 Cleaned')) === '');

  console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
