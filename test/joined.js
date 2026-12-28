'use strict';
// A whole Studio project as one timeline: what the editors are given is what the Timeline tab showed.
//   node test/joined.js        (needs ffmpeg on PATH; makes its own tiny files)
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { exportJoined, editFolder } = require('../src/engine/joined');
const { parseXml, walk } = require('../src/engine/xml');

const root = path.join(__dirname, 'out', 'joined');
let failed = 0;
function check(name, ok, detail) {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${!ok && detail !== undefined ? '  (' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) + ')' : ''}`);
  if (!ok) failed++;
}
const ff = (args) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args]);
const all = (n, name) => [...walk(n)].filter((x) => x.name === name);
const kid = (n, name) => n.children.find((c) => c.name === name);
const text = (n, name) => { const k = kid(n, name); return k ? k.text.trim() : ''; };
/** Every clip of the .xml's sequence: "video1 WIDE.MP4 0-50 from 25 off". */
function readXml(file) {
  const seq = all(parseXml(fs.readFileSync(file, 'utf8')), 'sequence')[0], out = [];
  for (const kind of ['video', 'audio']) {
    kid(kid(seq, 'media'), kind).children.filter((t) => t.name === 'track').forEach((t, i) => {
      for (const c of t.children.filter((x) => x.name === 'clipitem')) out.push(`${kind}${i + 1} ${text(c, 'name')} ${text(c, 'start')}-${text(c, 'end')} from ${text(c, 'in')}${text(c, 'enabled') === 'FALSE' ? ' off' : ''}`);
    });
  }
  return { seq, clips: out, links: all(seq, 'clipitem').filter((c) => c.children.some((x) => x.name === 'link')).length };
}

(async () => {
  fs.rmSync(root, { recursive: true, force: true });
  const project = path.join(root, 'The Last Shot'), one = path.join(project, '1 Storm', 'First'), two = path.join(project, '3 Dawn', 'Second');
  const at = (dir, ...to) => { const f = path.join(dir, ...to); fs.mkdirSync(path.dirname(f), { recursive: true }); return f; };
  const film = (f, s) => { ff(['-f', 'lavfi', '-i', `testsrc=s=64x36:r=25:d=${s}`, '-f', 'lavfi', '-i', `sine=f=300:d=${s}`, '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-shortest', f]); return f; };
  const wide = film(at(one, 'Footage', 'Wide', 'WIDE.MP4'), 6), close = film(at(one, 'Footage', 'Close', 'CLOSE.MP4'), 6), dawn = film(at(two, 'Footage', 'Wide', 'DAWN.MP4'), 4);
  const clean = at(one, 'Audio', 'S - Sound 2 Cleaned.wav');
  ff(['-f', 'lavfi', '-i', 'sine=f=440:d=6', '-ac', '2', clean]);
  fs.writeFileSync(path.join(project, 'project.json'), '{}');

  const clip = (p, start, length, from, on = true) => ({ path: p, name: path.basename(p), start, length, in: from, on });
  const flat = {
    name: 'The Last Shot', fps: 25, width: 1920, height: 1080, seconds: 16,
    parts: [{ number: 1, name: 'Storm', start: 0, length: 4 }, { number: 2, name: 'Red & light', start: 4, length: 10, gap: 'Not filmed yet' }, { number: 3, name: 'Dawn', start: 14, length: 2 }],
    tracks: [
      { name: 'Wide', kind: 'video', clips: [clip(wide, 0, 2, 1), clip(wide, 2, 2, 3, false), clip(dawn, 14, 2, 0.4)] },
      { name: 'Close', kind: 'video', clips: [clip(close, 0, 2, 0.5, false), clip(close, 2, 2, 2.5)] },
      { name: '2 Cleaned', kind: 'audio', clips: [clip(clean, 0, 4, 1)] },
      { name: 'Wide', kind: 'audio', clips: [clip(wide, 0, 2, 1, false), clip(dawn, 14, 2, 0.4)] },
    ],
  };
  const dir = editFolder([one, two]);
  check('it goes in the project\'s Edit folder', dir === path.join(project, 'Edit'), dir);

  const made = await exportJoined(flat, dir, { editors: { premiere: true, resolve: true, finalcut: true } });
  const names = made.files.map((f) => `${path.basename(f.file)}: ${f.editors.join('+')}`);
  check('one file for Premiere and Resolve, one for Final Cut', names.join(' | ') === 'The Last Shot - whole project.xml: premiere+resolve | The Last Shot - whole project.fcpxml: finalcut', names);

  const got = readXml(made.files[0].file);
  const want = ['video1 WIDE.MP4 0-50 from 25', 'video1 WIDE.MP4 50-100 from 75 off', 'video1 DAWN.MP4 350-400 from 10', 'video2 CLOSE.MP4 0-50 from 13 off', 'video2 CLOSE.MP4 50-100 from 63',
    'audio1 S - Sound 2 Cleaned.wav 0-100 from 25', 'audio2 S - Sound 2 Cleaned.wav 0-100 from 25', 'audio3 WIDE.MP4 0-50 from 25 off', 'audio3 DAWN.MP4 350-400 from 10'];
  check('every clip where it was shown, and what isn\'t used switched off', got.clips.join('|') === want.join('|'), got.clips);
  check('a camera\'s own sound stays joined to its picture', got.links === 6, got.links);   // two pairs, and the two sides of the clean sound
  const marks = got.seq.children.filter((c) => c.name === 'marker').map((m) => `${text(m, 'in')} ${text(m, 'name')}`);
  check('a marker for each part, and why one is empty', marks.join('|') === '0 1. Storm|100 2. Red & light (not filmed yet)|350 3. Dawn', marks);
  check('the size of the project\'s own timeline', /<width>1920<\/width><height>1080<\/height><anamorphic>/.test(fs.readFileSync(made.files[0].file, 'utf8')));

  const fcp = parseXml(fs.readFileSync(made.files[1].file, 'utf8')), gap = all(fcp, 'gap')[0];
  const placed = gap.children.filter((c) => c.name === 'asset-clip').map((c) => `${c.attrs.lane} ${c.attrs.name} ${c.attrs.offset} ${c.attrs.duration}${c.attrs.srcEnable ? ' ' + c.attrs.srcEnable : ''}${c.attrs.enabled === '0' ? ' off' : ''}`);
  check('Final Cut: the same clips', placed.length === 7 && ['1 WIDE 0s 50/25s video', '-2 WIDE 0s 50/25s audio off', '1 WIDE 50/25s 50/25s video off', '1 DAWN 350/25s 50/25s', '-1 S - Sound 2 Cleaned 0s 100/25s'].every((x) => placed.includes(x)), placed);
  const order = gap.children.map((c) => c.name).join();
  check('Final Cut: a marker for each part, after the clips', /^(asset-clip,)+marker,marker,marker$/.test(order), order);

  const again = await exportJoined(flat, dir, { editors: { resolve: true } });
  check('what is there already is never replaced', again.files.length === 1 && path.basename(again.files[0].file) === 'The Last Shot - whole project 2.xml', again.files);

  fs.renameSync(dawn, dawn + '.away');
  const short = await exportJoined(flat, dir, { editors: { premiere: true } });
  check('a file that isn\'t there is named, and the rest is made', short.missing.join() === dawn && readXml(short.files[0].file).clips.length === 7, short.missing);
  const gone = { ...flat, tracks: [{ name: 'Wide', kind: 'video', clips: [clip(dawn, 0, 2, 0)] }] };
  check('with nothing left it says why', /drive plugged in/.test(await exportJoined(gone, dir, { editors: { premiere: true } }).then(() => '', (e) => e.message)));

  console.log(failed ? `\n${failed} failed` : '\nAll passed');
  process.exit(failed ? 1 : 0);
})();
