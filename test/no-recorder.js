'use strict';
// A shoot with cameras only, where just one clip of a camera overlaps the others.
//   node test/no-recorder.js        (builds the fixtures on first run; needs ffmpeg on PATH)
const fs = require('fs');
const path = require('path');
const E = require('../src/engine');
const { buildNoRecorder } = require('./make-fixtures');

const root = path.join(__dirname, 'fixtures', 'no-recorder');
let failed = 0;
function check(name, ok, detail) {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? '  (' + detail + ')' : ''}`);
  if (!ok) failed++;
}

(async () => {
  if (!fs.existsSync(path.join(root, 'truth.json'))) buildNoRecorder(root);
  const truth = JSON.parse(fs.readFileSync(path.join(root, 'truth.json'), 'utf8'));
  const scan = await E.scanFolder(root);
  const { result } = await E.sync({ name: 'NO RECORDER', devices: scan.devices }, {});
  const by = Object.fromEntries(result.clips.map((c) => [c.name, c]));
  const fx = result.devices.find((d) => d.name === 'FX30');
  check('no recorder: the camera with the most sound is the reference', result.devices.find((d) => d.isReference).name === 'ACTION');
  check('no recorder: a camera with one overlapping clip is found, though the reference clips are 0.9 s out', fx.locked && fx.lockMethod === 'audio, two parts of one clip agree', String(fx.lockMethod));
  check('no recorder: only the clip left on the card three days earlier is unsynced', result.counts.unsynced === 1 && by['A0.MP4'].status === 'unsynced', String(result.counts.unsynced));
  check('no recorder: the clip from another day is named in a warning', result.warnings.some((w) => /^A0\.MP4 was left off the timeline/.test(w)));
  const long = by[truth.long];
  const worst = Math.max(...['A1.MP4', 'A2.MP4'].map((n) => Math.abs((by[n].start - long.start) - (truth.clips[n] - truth.clips[truth.long])) * 1000));
  check('no recorder: overlapping clips are within 10 ms of the truth', long.status === 'confirmed' && worst < 10, worst.toFixed(1) + ' ms worst');
  console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
