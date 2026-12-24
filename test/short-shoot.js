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

  const synced = await E.sync({ name: 'SHORT', devices }, {});
  const by = Object.fromEntries(synced.result.clips.map((c) => [c.name, c]));
  const same = Object.keys(truth).filter((n) => n !== 'T1.MP4');
  const base = by['C1.MP4'].start - truth['C1.MP4'];
  const worst = Math.max(...same.map((n) => Math.abs(by[n].start - base - truth[n]) * 1000));
  check('every short clip of the take is synced, one of them only partly covered', same.every((n) => by[n].status === 'confirmed') && worst < 10, `${same.map((n) => by[n].status).join(', ')}, ${worst.toFixed(1)} ms worst`);
  const how = synced.result.devices.find((d) => d.name === 'Wide').lockMethod;
  check('it says how it was sure', how === 'audio, two parts of one clip agree', how);
  check('clips of something else stay unsynced', ['S1.MP4', 'S2.MP4', 'S3.MP4'].every((n) => by[n].status === 'unsynced'));
  check('a clip too short for two halves stays unsynced', by['T1.MP4'].status === 'unsynced');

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
