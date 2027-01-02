'use strict';
// The "All clips" timeline: every camera file, in the order it was filmed, in every export. And a new export
// never leaves an old Premiere project standing in for it.
//   node test/all-clips.js        (needs ffmpeg on PATH; makes its own tiny files)
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { execFileSync } = require('child_process');
const E = require('../src/engine');
const { parseXml, walk, child, children, text } = require('../src/engine/xml');
const { readProject } = require('./read-premiere');
const { runShoot } = require('../src/engine/shootjob');

const root = path.join(__dirname, 'out', 'all-clips');
let failed = 0;
function check(what, ok, detail) {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${detail && !ok ? '  (' + detail + ')' : ''}`);
  if (!ok) failed++;
}
const ff = (args) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args]);
const at = (...to) => { const f = path.join(root, ...to); fs.mkdirSync(path.dirname(f), { recursive: true }); return f; };

// ---------- the order and the places, with clips made by hand
const T0 = Date.UTC(2026, 10, 20, 9) / 1000;
let n = 0;
const film = (deviceId, name, start, duration, more = {}) => ({ path: `/s/${deviceId}/${name}`, name, kind: 'video', deviceId, deviceName: deviceId, fps: 25, width: 1920, height: 1080, duration, frames: duration * 25,
  hasAudio: true, audioChannels: 1, sampleRate: 48000, clockStart: T0 + start, deviceTime: T0 + start, start: T0 + start, status: 'confirmed', method: 'audio', usableAudio: true, id: n++, ...more });
const mic = (deviceId, name, start, duration, more = {}) => ({ ...film(deviceId, name, start, duration), kind: 'audio', fps: null, frames: null, ...more });
const lost = (o = {}) => ({ start: null, status: 'unsynced', method: null, ...o });
const device = (id, type, more = {}) => ({ id, name: id, type, offset: 0, clockDifference: 0, ...more });
function laid(clips, devices) {
  const tl = E.buildTimelines({ clips, devices }, 'Shoot');
  const seq = tl.sequences.find((s) => s.key === 'all');
  return { tl, seq, of: (name) => seq.items.filter((i) => i.clip.name === name), films: seq.items.filter((i) => i.clip.kind === 'video').sort((a, b) => a.startF - b.startF) };
}

{
  const cams = [device('A', 'camera'), device('B', 'camera', { clockDifference: 30, offset: 30 }), device('boom', 'audio')];
  const clips = [
    film('A', 'a1.mp4', 0, 10), film('A', 'a2.mp4', 100, 10, lost()), film('A', 'a3.mp4', 200, 10),
    film('A', 'short.mp4', 150, 1, lost({ status: 'short', reason: 'only 1.0 s long' })),
    film('A', 'slow.mp4', 205, 4, lost({ status: 'slowmo' })), film('A', 'old.mp4', -86400, 5, lost()),
    film('B', 'b1.mp4', 2, 6), film('B', 'b2.mp4', 172, 5, lost()),         // B's clock is 30 s behind: really at 202
    film('A', 'silent.mp4', 300, 6, { hasAudio: false, audioChannels: 0, usableAudio: false, status: 'estimated', method: 'device clock', reason: 'no audio track' }),
    mic('boom', 'boom.wav', -5, 400),
  ];
  const { seq, of, films } = laid(clips, cams);
  check('every camera file is there, once and whole', films.length === 9 && films.every((i) => i.inSec === 0 && i.durF === i.clip.duration * 25));
  check('in the order they were filmed', films.map((i) => i.clip.name).join() === 'old.mp4,a1.mp4,b1.mp4,a2.mp4,short.mp4,a3.mp4,b2.mp4,slow.mp4,silent.mp4', films.map((i) => i.clip.name).join());
  check('a second camera is in step above the first', of('b1.mp4')[0].startF - of('a1.mp4')[0].startF === 50 && of('b2.mp4')[0].startF - of('a3.mp4')[0].startF === 50);
  check('with a second between one stretch and the next', of('a1.mp4')[0].startF === 5 * 25 + 25 && of('a2.mp4')[0].startF === of('a1.mp4')[0].startF + 11 * 25);
  check('only the clips not matched by sound are marked', films.filter((i) => i.mark).map((i) => `${i.clip.name} ${i.mark}`).join('|') === 'old.mp4 Placed by time|a2.mp4 Placed by time|short.mp4 Placed by time|b2.mp4 Placed by time|slow.mp4 Slow motion|silent.mp4 Placed by time', films.filter((i) => i.mark).map((i) => `${i.clip.name} ${i.mark}`).join('|'));
  const boom = of('boom.wav').sort((a, b) => a.startF - b.startF);
  check('the recorder is underneath, at its own moment, but not under slow motion or another day', boom.length === 5 && boom[0].inSec === 5 && boom[0].startF === of('a1.mp4')[0].startF && boom[0].durF === 250 && !boom.some((i) => i.startF === of('slow.mp4')[0].startF));
  check('the camera\'s own sound is off where the recorder has it, and on where its place is a guess', of('a1.mp4')[0].audioOff === true && of('b1.mp4')[0].audioOff === true && !of('a2.mp4')[0].audioOff && !of('old.mp4')[0].audioOff);
  check('the everyday timelines are as they were', E.buildTimelines({ clips, devices: cams }, 'Shoot').sequences.map((s) => s.key).join() === 'tight,full,all,slowmo,unsynced');

  // a recorder that dropped out: 2 s missing 4 s in, and another second 50 s in
  const gone = [film('A', 'a.mp4', 0, 20), film('A', 'b.mp4', 60, 20), mic('boom', 'boom.wav', 0, 100, { gaps: [{ at: 4, by: 2 }, { at: 50, by: 1 }] })];
  const dev = [device('A', 'camera'), device('boom', 'audio')];
  const g = E.buildTimelines({ clips: gone, devices: dev }, 'Shoot');
  const parts = (key) => g.sequences.find((s) => s.key === key).items.filter((i) => i.clip.kind === 'audio').map((i) => [i.startF / 25, i.durF / 25, i.inSec].join(' ')).join('|');
  check('a recording with sound missing is laid down in pieces: Full day', parts('full') === '0 4 0|6 46 4|53 50 50', parts('full'));
  check('and Tight', parts('tight') === '0 4 0|6 14 4|20 20 57', parts('tight'));
  check('and All clips', parts('all') === '0 4 0|6 14 4|21 20 57', parts('all'));
  const mc = E.buildMulticam({ result: { clips: gone, devices: dev }, timelines: g });
  const laidMic = mc.takes[0].recorders[0].clips.map((p) => [p.startF / 25, (p.endF - p.startF) / 25, p.inF / 25].join(' ')).join('|');
  check('and the multicam takes', laidMic.startsWith('0 4 0|6 24 4'), laidMic);
  const back = E.buildTimelines({ clips: [gone[0], mic('boom', 'b.wav', 0, 20, { gaps: [{ at: 10, by: -1 }] })], devices: dev }, 'Shoot').sequences.find((s) => s.key === 'full').items.filter((i) => i.clip.kind === 'audio');
  check('a piece that overlaps the one before cuts that one short', back.map((i) => [i.startF, i.durF, i.inSec].join(' ')).join('|') === '0 225 0|225 250 10');

  // one camera can't film two things at once
  const two = laid([film('A', '1.mp4', 0, 10), film('A', '2.mp4', 9, 10, lost()), film('A', '3.mp4', 3, 5, lost())], [cams[0]]);
  check('a clock that is a second out is put right, and a clip that can\'t be there gets a place of its own', two.of('2.mp4')[0].startF === 250 && two.of('3.mp4')[0].startF === 21 * 25 && two.films.every((i) => i.durF === i.clip.duration * 25), JSON.stringify(two.films.map((i) => [i.clip.name, i.startF, i.durF])));
  const none = laid([film('A', 'b.mp4', 0, 5, lost({ clockStart: null, deviceTime: null })), film('A', 'a.mp4', 0, 5, lost({ clockStart: null, deviceTime: null })), film('A', 'c.mp4', 0, 5)], [cams[0]]);
  check('clips with no time at all come last, by name', none.films.map((i) => i.clip.name).join() === 'c.mp4,a.mp4,b.mp4');
  check('a shoot with sound only has no such timeline', !E.buildTimelines({ clips: [mic('boom', 'x.wav', 0, 9)], devices: [cams[2]] }, 'Shoot').sequences.some((s) => s.key === 'all'));
}

// ---------- which files are one device
{
  const sound = (p, start, duration = 60) => ({ ...mic('x', path.basename(p), start, duration), path: p });
  const tracks = (clips) => E.groupIntoDevices(clips, '/s').map((d) => `${d.name}:${d.clips.length}`).join();
  check('recorders in folders of their own inside one folder get a track each', tracks([sound('/s/sound2/MIC1/1.wav', 0), sound('/s/sound2/MIC2/1.wav', 1), sound('/s/sound2/MIC2/2.wav', 90), sound('/s/sound2/MIC3_BOOM/1.wav', 2)]) === 'MIC1:1,MIC2:2,MIC3_BOOM:1');
  check('one recorder that makes a folder for each recording stays one track', tracks([sound('/s/Zoom/ZOOM0001/1.wav', 0), sound('/s/Zoom/ZOOM0002/1.wav', 59), sound('/s/Zoom/ZOOM0003/1.wav', 200)]) === 'Zoom:3');
}

// ---------- a folder of real files, all the way to the exports
(async () => {
  fs.rmSync(root, { recursive: true, force: true });
  const stamp = (s) => new Date((T0 + s) * 1000).toISOString();
  const noise = (seed, d) => ['-f', 'lavfi', '-i', `anoisesrc=d=${d}:a=0.2:seed=${seed}:r=48000`];
  const clip = (file, s, d, sound) => ff(['-f', 'lavfi', '-i', `testsrc=s=64x36:r=25:d=${d}`, ...(sound || []), '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', ...(sound ? ['-ac', '1', '-shortest'] : []), '-metadata', `creation_time=${stamp(s)}`, file]);
  const [c1, c2, c3, c4] = ['C1', 'C2', 'C3', 'C4'].map((x) => at('Footage', 'A7', `${x}.MP4`));
  clip(c1, 0, 12, noise(7, 12)); clip(c2, 60, 4); clip(c3, 90, 1, noise(3, 1)); clip(c4, 120, 12, noise(9, 12));
  const wav = at('Audio', 'boom.wav');
  // one recording of both, 32-bit float and 6 dB over full scale
  ff([...noise(7, 12), ...noise(9, 12), '-filter_complex', '[1:a]adelay=120000[b];[0:a][b]amix=inputs=2:normalize=0,volume=20dB', '-c:a', 'pcm_f32le', '-ac', '1', wav]);
  fs.utimesSync(wav, T0 + 132, T0 + 132);
  fs.copyFileSync(wav, at('Audio', 'pluraleyes_drift_corrected', 'boom_dc.wav'));
  const scan = await E.scanFolder(root);
  check('PluralEyes\' corrected copies are not scanned as new sound', scan.devices.map((d) => d.clips.length).join() === '3,1', JSON.stringify(scan.devices.map((d) => [d.name, d.clips.length])));
  const synced = await E.sync({ name: 'Day 1', devices: scan.devices, skipped: scan.skipped }, {});
  const names = (key) => synced.timelines.sequences.find((s) => s.key === key).items.filter((i) => i.clip.kind === 'video').map((i) => i.clip.name).join();
  check('a silent clip and a one-second clip are there too', names('all') === 'C1.MP4,C2.MP4,C3.MP4,C4.MP4', names('all'));
  check('the one-second clip is counted as its own kind, not as left out', synced.report.counts.short === 1 && !synced.report.skipped.length && synced.report.clips.find((c) => c.name === 'C3.MP4').status === 'short' && synced.result.devices.length === 2);

  const out = path.join(root, 'SYNCS'), formats = { premiere: true, finalcut: true, report: true, projects: { premiere: true, premiereYear: 2027 } };
  for (const c of synced.result.clips) c.peakDb = c.name === 'boom.wav' ? 6.2 : null;    // what the sync measures
  const run = (s = synced) => E.exportAll(s, out, formats);
  const first = run(), target = path.join(root, 'Premiere', 'Day 1.prproj');
  const open = (file) => readProject(zlib.gunzipSync(fs.readFileSync(file)).toString('utf8'));
  const raw = fs.readFileSync(path.join(out, 'XML', 'Day 1.xml'), 'utf8');
  const seqs = [...walk(parseXml(raw))].filter((x) => x.name === 'sequence' && child(x, 'name'));
  const all = seqs.find((s) => text(s, 'name') === 'Day 1 - All clips');
  const pictures = [...walk(child(child(all, 'media'), 'video'))].filter((x) => x.name === 'clipitem').map((x) => text(x, 'name'));
  check('the XML has it, with the clips to check marked', pictures.join() === 'C1.MP4,C2.MP4,C3.MP4,C4.MP4' && children(all, 'marker').map((m) => text(m, 'name')).join() === 'Placed by time: C2.MP4,Placed by time: C3.MP4', children(all, 'marker').map((m) => text(m, 'name')).join());
  check('a recording over full scale is turned down to just under it, and nothing else is', (raw.match(/<value>0\.43652<\/value>/g) || []).length === (raw.match(/<effectid>audiolevels/g) || []).length && /audiolevels/.test(raw));
  const fcp = fs.readFileSync(path.join(out, 'XML', 'Day 1.fcpxml'), 'utf8');
  check('so has the Final Cut file', fcp.includes('<project name="Day 1 - All clips">') && fcp.includes('value="Not matched by sound: placed by time') && fcp.includes('<adjust-volume amount="-7.2dB"/>'));

  const project = open(target), seq = project.timelines.get('Day 1 - All clips');
  check('and the Premiere project, with Tight and Full day', ['All clips', 'Tight', 'Full day'].every((x) => project.timelines.has(`Day 1 - ${x}`)) && project.twice === 0 && project.loose === 0, [...project.timelines.keys()].join());
  check('where a clip to check says so in its name', seq.video[0].clips.map((c) => c.name).join() === 'C1.MP4,PLACED BY TIME - C2.MP4,PLACED BY TIME - C3.MP4,C4.MP4', seq.video[0].clips.map((c) => c.name).join());
  check('the level is turned down there too', zlib.gunzipSync(fs.readFileSync(target)).toString('utf8').includes(`-91445760000000000,${(0.17782799899578094 * 10 ** (-7.2 / 20)).toFixed(12)},`));
  check('the camera is off under the boom', seq.audio.flatMap((t) => t.clips).filter((c) => /C1|C4/.test(c.name)).every((c) => !c.on) && seq.audio.flatMap((t) => t.clips).filter((c) => c.name === 'boom.wav').every((c) => c.on));

  // ---------- exporting again
  const read = (f) => fs.readFileSync(f), list = () => fs.readdirSync(path.dirname(target)).filter((f) => /prproj$/.test(f)).sort().join();
  const before = read(target);
  let r = run();
  check('the same sync exported again leaves its project alone', read(target).equals(before) && r.projects.unchanged[0] === target && first.files.includes(target) && !r.files.includes(target));
  const moved = { ...synced, result: { ...synced.result, clips: synced.result.clips.map((c) => (c.name === 'C4.MP4' ? { ...c, start: c.start + 1 } : c)) } };
  moved.timelines = E.buildTimelines(moved.result, 'Day 1');
  r = run(moved);
  const older = [...fs.readdirSync(path.join(out, 'Older exports'), { recursive: true })].filter((f) => /Day 1\.prproj$/.test(f));
  check('a new sync replaces a project nobody has touched, which goes to Older exports', r.projects.premiere === target && r.projects.replaced[0] === target && !read(target).equals(before) && older.length === 1 && read(path.join(out, 'Older exports', older[0])).equals(before) && list() === 'Day 1.prproj', list());
  const theirs = zlib.gzipSync(zlib.gunzipSync(read(target)).toString('utf8').replace('</PremiereData>', '<!-- saved --></PremiereData>'));
  fs.writeFileSync(target, theirs);
  r = run(moved);
  check('one saved by somebody is left alone while the sync is the same', read(target).equals(theirs) && list() === 'Day 1.prproj' && r.projects.premiere === target);
  r = run();
  const second = path.join(path.dirname(target), 'Day 1 2.prproj');
  check('and a new sync then goes beside it with a number, and says which is which', read(target).equals(theirs) && r.projects.premiere === second && r.projects.earlierSync[0] === target && open(second).timelines.has('Day 1 - All clips'), JSON.stringify(r.projects));
  r = run();
  check('once', list() === 'Day 1 2.prproj,Day 1.prproj' && r.projects.premiere === second && r.projects.unchanged[0] === second);
  fs.rmSync(path.join(out, 'AnySync'), { recursive: true });
  fs.writeFileSync(path.join(path.dirname(target), 'Day 1 2.prlock'), '');
  r = run();
  check('a project nothing is known of, or that is open in Premiere, is never touched', read(target).equals(theirs) && r.projects.premiere.endsWith('Day 1 3.prproj'));

  // ---------- the same with no window, as Studio and Claude use it
  const quiet = () => runShoot(root, { editors: ['premiere'], premiereYear: 2027, keep: true });
  let job = await quiet();
  check('without a window, the very short clip is said to be on that timeline alone', job.notes.some((x) => /C3\.MP4 .*All clips/.test(x)) && !job.notes.some((x) => /^Open /.test(x)), JSON.stringify(job.notes));
  const own = path.join(root, 'Premiere', 'all-clips.prproj');
  fs.writeFileSync(own, theirs);
  fs.rmSync(c2);
  job = await quiet();
  check('and it says which project to open once there are two', job.notes.some((x) => /^Open all-clips 2\.prproj in Premiere\. all-clips\.prproj has an earlier sync/.test(x)) && fs.readFileSync(own).equals(theirs), JSON.stringify(job.notes));

  console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
