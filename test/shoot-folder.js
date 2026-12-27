'use strict';
// How a shoot folder becomes tracks: Footage/<camera>, Audio/<recorder>, shoot.json, and
// what AnySync made itself being left alone.
//   node test/shoot-folder.js        (needs ffmpeg on PATH; makes its own tiny files)
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const E = require('../src/engine');
const { reportText, reportCsv } = require('../src/engine/report');

const root = path.join(__dirname, 'out', 'shoot-folder');
let failed = 0;
function check(name, ok, detail) {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? '  (' + detail + ')' : ''}`);
  if (!ok) failed++;
}
const ff = (args) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args]);
const put = (from, ...to) => { const f = path.join(root, ...to); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.copyFileSync(from, f); };
const sidecar = (serial, ...to) => fs.writeFileSync(path.join(root, ...to), `<NonRealTimeMeta><Device manufacturer="Sony" modelName="ILCE-7M4" serialNo="${serial}"/></NonRealTimeMeta>`);

(async () => {
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(root, { recursive: true });
  const clip = path.join(root, '..', 'shoot-folder.mp4'), sound = path.join(root, '..', 'shoot-folder.wav');
  ff(['-f', 'lavfi', '-i', 'testsrc=s=64x36:r=25:d=3', '-f', 'lavfi', '-i', 'anoisesrc=d=3:a=0.2:seed=4', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-shortest', clip]);
  ff(['-f', 'lavfi', '-i', 'anoisesrc=d=3:a=0.2:seed=4', sound]);

  put(clip, 'Footage', 'Wide', 'A1.MP4');
  put(clip, 'Footage', 'Close', 'PRIVATE', 'M4ROOT', 'CLIP', 'B1.MP4');
  put(clip, 'Footage', 'Close', 'PRIVATE', 'M4ROOT', 'CLIP', 'B2.MP4');
  sidecar('1', 'Footage', 'Close', 'PRIVATE', 'M4ROOT', 'CLIP', 'B1M01.XML');
  sidecar('2', 'Footage', 'Close', 'PRIVATE', 'M4ROOT', 'CLIP', 'B2M01.XML');
  put(clip, 'Footage', 'Wide', 'Proxy', 'A1.MP4');
  put(clip, 'Footage', 'LOOSE.MP4');
  put(sound, 'Audio', 'prompter.wav');
  put(sound, 'Audio', 'Lav 1', 'l1.wav');
  put(sound, 'Audio', 'Lav 2', 'l2.wav');
  put(clip, 'Review videos', 'Intro - Tight review.mp4');
  put(clip, 'SYNCS', 'Review videos', 'old review.mp4');
  fs.writeFileSync(path.join(root, 'Footage', 'Wide', 'BROKEN.MP4'), fs.readFileSync(clip).subarray(0, 2000));

  const list = (s) => s.devices.map((d) => `${d.type}:${d.name}:${d.clips.map((c) => c.name).join('+')}`).sort().join(' | ');
  const shoot = (data) => fs.writeFileSync(path.join(root, 'shoot.json'), typeof data === 'string' ? data : JSON.stringify(data));

  const plain = await E.scanFolder(root);
  const folders = 'audio:Audio:prompter.wav | audio:Lav 1:l1.wav | audio:Lav 2:l2.wav | camera:Close ILCE-7M4:B1.MP4 | camera:Close ILCE-7M4:B2.MP4 | camera:Footage:LOOSE.MP4 | camera:Wide:A1.MP4';
  check('every camera and recorder folder is a track of its own', list(plain) === folders, list(plain));
  check('review videos, exports and proxies are not read as footage', !plain.devices.some((d) => d.clips.some((c) => /review/i.test(c.name) || /Proxy/.test(c.path))));
  check('no shoot.json: no name and nothing to say', plain.name === null && plain.note === null);

  const good = {
    format: 'shoot', version: 1, name: 'Intro', 'x-other': { kept: true },
    devices: [
      { id: 'a', kind: 'camera', name: 'Main camera', folder: 'footage/wide' },
      { id: 'b', kind: 'camera', name: 'Second camera', folder: 'Footage/Close/' },
      { id: 'c', kind: 'recorder', name: 'Prompter mic', folder: 'Audio' },
      { id: 'd', kind: 'recorder', name: 'Outside', folder: '../Audio/Lav 1' },
      { id: 'e', kind: 'recorder', name: 'Elsewhere', folder: 'C:\\Audio\\Lav 2' },
      null,
    ],
  };
  shoot(good);
  const named = await E.scanFolder(root);
  check('shoot.json names the shoot and its devices, and keeps a listed folder whole', named.name === 'Intro' && !named.note
    && list(named) === 'audio:Lav 1:l1.wav | audio:Lav 2:l2.wav | audio:Prompter mic:prompter.wav | camera:Footage:LOOSE.MP4 | camera:Main camera:A1.MP4 | camera:Second camera:B1.MP4+B2.MP4', list(named));

  check('a shoot with no part says none', named.filmedFor === null, named.filmedFor);
  shoot({ ...good, for: { project: 'a1', part: 'b2', project_name: 'Potato history', part_name: ' The\nfamine ' } });
  const filmed = (await E.scanFolder(root)).filmedFor;
  check('the part of a project it was filmed for is read, by name', filmed && filmed.project === 'Potato history' && filmed.part === 'The famine', filmed);
  shoot({ ...good, for: { project: 'a1', project_name: 'Potato history' } });
  const noPart = (await E.scanFolder(root)).filmedFor;
  check('a project with no part chosen is still said', noPart && noPart.project === 'Potato history' && noPart.part === null, noPart);
  shoot({ ...good, for: 'Potato history' });
  check('anything else there is left alone', (await E.scanFolder(root)).filmedFor === null);
  shoot({ ...good, version: 2 });
  const newer = await E.scanFolder(root);
  check('a newer shoot.json is not guessed at: folder names, and a word to update', list(newer) === folders && /newer version/.test(newer.note));
  shoot('{"format": "sho');
  const broken = await E.scanFolder(root);
  check('a damaged shoot.json does not stop the scan', list(broken) === folders && /could not be read/.test(broken.note));
  fs.rmSync(path.join(root, 'shoot.json'));

  const { report, result } = await E.sync({ name: 'Intro', devices: plain.devices, skipped: plain.skipped }, {});
  const line = reportCsv(report).split('\r\n').find((l) => l.includes('BROKEN.MP4')) || '';
  const width = reportCsv(report).split('\r\n')[0].split(',').length;
  check('the report lists the file that was left out, and why', result.skipped.length === 1 && /FILES LEFT OUT\n {2}Wide: BROKEN\.MP4, unreadable or empty/.test(reportText(report, 'Intro'))
    && line.startsWith('Wide,BROKEN.MP4,left out,') && line.split(',').length === width, line);
  const without = await E.sync({ name: 'Intro', devices: (await E.scanFolder(root)).devices }, {});
  check('nothing left out: the report does not mention it', !/LEFT OUT/.test(reportText(without.report, 'Intro')));

  // ---- Sony's small preview copies
  {
    const day = path.join(root, '..', 'shoot-previews');
    const at = (...to) => { const f = path.join(day, ...to); fs.mkdirSync(path.dirname(f), { recursive: true }); return f; };
    const add = (from, ...to) => fs.copyFileSync(from, at(...to));
    fs.rmSync(day, { recursive: true, force: true });
    add(clip, 'Footage', 'Wide', 'C0011.MP4'); add(clip, 'Footage', 'Wide', 'C0011S03.MP4');
    add(clip, 'Footage', 'Card', 'PRIVATE', 'M4ROOT', 'CLIP', 'C0001.MP4'); add(clip, 'Footage', 'Card', 'PRIVATE', 'M4ROOT', 'SUB', 'C0001S03.MP4');
    const full = await E.scanFolder(day);
    check('a preview copy is left alone when its clip is there', list(full) === 'camera:Card:C0001.MP4 | camera:Wide:C0011.MP4', list(full));
    add(clip, 'Footage', 'Close', 'C0011S03.MP4');      // the same number and length as another camera's
    fs.writeFileSync(at('Footage', 'Close', 'C0011M01.XML'), '<NonRealTimeMeta><CreationDate value="2026-08-24T12:30:00+01:00"/><Device manufacturer="Sony" modelName="ILCE-7M4" serialNo="7"/></NonRealTimeMeta>');
    fs.writeFileSync(at('Footage', 'Wide', 'C0011.MP4'), fs.readFileSync(clip).subarray(0, 2000));
    add(clip, 'Footage', 'Card 2', 'PRIVATE', 'M4ROOT', 'SUB', 'C0002S03.MP4');
    const lone = await E.scanFolder(day);
    check('with no clip, or a broken one, its preview copy is used', list(lone) === 'camera:Card 2:C0002S03.MP4 | camera:Card:C0001.MP4 | camera:Close:C0011S03.MP4 | camera:Wide:C0011S03.MP4', list(lone));
    const close = lone.devices.find((d) => d.name === 'Close').clips[0];
    check('it goes by the clip\'s own camera clock', close.preview && close.clockSource === 'camera clock' && close.model === 'ILCE-7M4');
    const said = await E.sync({ name: 'Previews', devices: lone.devices, skipped: lone.skipped }, {});
    check('the report says which clips are only previews', said.report.warnings.filter((w) => /small preview copy is here for C0011\.MP4/.test(w)).length === 2 && /preview copy/.test(reportText(said.report, 'Previews')), said.report.warnings.join(' / '));
    check('no such note when every clip is there', !(await E.sync({ name: 'Previews', devices: full.devices }, {})).report.warnings.some((w) => /preview/.test(w)));
  }

  const { version } = require('../package.json');
  check('suite-app.json has the same version as the app', require('../suite-app.json').version === version, version);

  console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
