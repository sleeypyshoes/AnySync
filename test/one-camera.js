'use strict';
// A shoot with one camera, as it comes from the PiPrompter: the Premiere project has its timelines in
// it from the start, the PiPrompter's edit included.
//   node test/one-camera.js        (needs ffmpeg on PATH; makes its own tiny files)
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { createHash } = require('crypto');
const { execFileSync } = require('child_process');
const E = require('../src/engine');
const { runShoot } = require('../src/engine/shootjob');
const { fileUrl } = require('../src/engine/xml');
const { writePremiereProject, blankProject } = require('../src/engine/projectfiles');
const { findCutdown, readCutdown } = require('../src/engine/cutdown');
const { readProject } = require('./read-premiere');

const root = path.join(__dirname, 'out', 'one-camera'), name = 'Dawn';
let failed = 0;
function check(what, ok, detail) {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${detail ? '  (' + detail + ')' : ''}`);
  if (!ok) failed++;
}
const ff = (args) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args]);
const at = (...to) => { const f = path.join(root, ...to); fs.mkdirSync(path.dirname(f), { recursive: true }); return f; };
const near = (a, b) => Math.abs(a - b) < 1e-6;

/** Two reads cut together the way the PiPrompter writes them: 0-3 s from 1 s in, 3-5 s from 6 s in, a two-frame crossfade in the sound at the cut. */
function edit({ film, mic, rate = 25, off = 'TRUE' }) {
  const r = `<rate><timebase>${rate}</timebase><ntsc>FALSE</ntsc></rate>`, seen = new Set();
  const file = (id, p) => { if (seen.has(id)) return `<file id="${id}"/>`; seen.add(id); return `<file id="${id}"><name>x</name><pathurl>${fileUrl(p, 'xmeml')}</pathurl>${r}</file>`; };
  const link = (ids) => ids.map((id) => `<link><linkclipref>${id}</linkclipref></link>`).join('');
  const item = (id, ids, on, [start, end, from], src, channel) => `<clipitem id="${id}"><name>Read ${id[1]}</name><enabled>${on}</enabled>${r}<start>${start}</start><end>${end}</end><in>${from}</in><out>0</out>${src}`
    + `${channel ? `<sourcetrack><mediatype>audio</mediatype><trackindex>${channel}</trackindex></sourcetrack>` : ''}${link(ids)}</clipitem>`;
  const fade = '<transitionitem><start>74</start><end>76</end><alignment>center</alignment></transitionitem>';
  const one = ['v1', 'l1', 'r1', 'm1'], two = ['v2', 'l2', 'r2', 'm2'];
  const sound = (letter, on, id, p, channel) => `<track>${item(`${letter}1`, one, on, [0, -1, 25], file(id, p), channel)}${fade}${item(`${letter}2`, two, on, [-1, 125, 149], file(id, p), channel)}</track>`;
  return `<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE xmeml><xmeml version="4"><sequence id="s"><name>${name} - Cutdown</name>${r}<media><video><track>`
    + `${item('v1', one, off, [0, 75, 25], file('f1', film))}${item('v2', two, 'TRUE', [75, 125, 150], file('f1', film))}</track></video>`
    + `<audio>${sound('l', 'FALSE', 'f1', film, 1)}${sound('r', 'FALSE', 'f1', film, 2)}${sound('m', 'TRUE', 'f2', mic, 1)}</audio></media></sequence></xmeml>`;
}

(async () => {
  fs.rmSync(root, { recursive: true, force: true });
  const film = at('Footage', 'A7', 'C1.MP4'), mic = at('Audio', 'mic.wav'), xml = at('XML', `${name} - Cutdown.xml`), target = at('Premiere', `${name}.prproj`);
  const noise = ['-f', 'lavfi', '-i', 'anoisesrc=d=12:a=0.2:seed=7:r=48000'];
  ff(['-f', 'lavfi', '-i', 'testsrc=s=64x36:r=25:d=12', ...noise, '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-ac', '2', '-shortest', film]);
  ff([...noise, '-ac', '1', mic]);
  fs.writeFileSync(at('shoot.json'), JSON.stringify({ format: 'shoot', version: 1, name, devices: [{ id: 'camera-a', kind: 'camera', name: 'A7', folder: 'Footage/A7' }] }));
  fs.writeFileSync(xml, edit({ film, mic }));
  const open = (file = target) => readProject(zlib.gunzipSync(fs.readFileSync(file)).toString('utf8'));
  const run = (premiereYear = 2027) => runShoot(root, { editors: ['premiere'], premiereYear }).then((r) => { if (!r.files.length) throw new Error(JSON.stringify(r)); return r; });

  // ---- what After filming does
  await run();
  const project = open(), whole = project.timelines.get(`${name} - Everything in sync`), cut = project.timelines.get(`${name} - Cutdown`);
  const bins = project.panel.find((x) => x.Sequences).Sequences;
  check('the project holds the edit first, then every clip, Tight and Full day, then the whole take', JSON.stringify(bins) === JSON.stringify([`${name} - Cutdown`, `${name} - All clips`, `${name} - Tight`, `${name} - Full day`, { [name]: [`${name} - Whole take`, `${name} - Everything in sync`] }]), JSON.stringify(bins));
  check('every object is there once, and none is missing', project.twice === 0 && project.loose === 0);
  check('the whole take has the camera and the microphone', whole.video.length === 1 && whole.video[0].clips[0].file === film && whole.audio.flatMap((t) => t.clips).some((c) => c.file === mic && c.on));
  const pictures = cut.video.flatMap((t) => t.clips);
  check('the edit has a picture for each read, from its own moment', pictures.length === 2 && pictures.every((c, i) => c.file === film && c.name === `Read ${i + 1}` && near(c.start, [0, 3][i]) && near(c.end, [3, 5][i]) && near(c.in, [1, 6][i])), JSON.stringify(pictures));
  const sounds = cut.audio.flatMap((t) => t.clips), of = (f) => sounds.filter((c) => c.file === f);
  check('its sound stays with the picture across the crossfade', [film, mic].every((f) => of(f).length === 2 && of(f).every((c, i) => near(c.start, pictures[i].start) && near(c.end, pictures[i].end) && near(c.in, pictures[i].in))), JSON.stringify(sounds));
  check('the camera\'s stereo is one piece, switched off, and the microphone plays', of(film).every((c) => !c.on && c.channels.join() === '0,1') && of(mic).every((c) => c.on));
  check('each read is linked to its sounds', cut.links.length === 2 && cut.links.every((l) => l.length === 3 && l.every((c) => near(c.start, l[0].start))));

  // ---- what PiPrompter goes by when the shoot is deleted for good (its leftovers.py)
  const sum = (data) => createHash('sha256').update(data).digest('hex');
  const noted = () => JSON.parse(fs.readFileSync(at('Misc', 'AnySync', 'made.json'), 'utf8'));
  check('the sum of the filled project is noted in the shoot', noted().format === 'made' && noted().projects.length === 1 && noted().projects[0].sha256 === sum(fs.readFileSync(target)));
  const bare = (year) => sum(blankProject(target, year).replace(/(<project\.settings\.lastknown(?:goodprojectpath|parentdirectorypathaboveprojectpath)>)[^<>]*/g, '$1'));
  check('the blank projects are the ones PiPrompter knows: a changed one is added to its leftovers.py too',
    bare(2026) === '6067239cc764641ce7da7d800df130aaefc53968abff0a0081f94de8c9e7f8ba' && bare(2027) === '61ad07e39c1f9ee5242f07880377d6906945afd4cfec427dc9098f62e7889fde');

  // ---- what is already there
  const before = fs.readFileSync(target);
  await run();
  check('a project with timelines in it is left alone', fs.readFileSync(target).equals(before) && fs.readdirSync(path.dirname(target)).join() === `${name}.prproj,${name}.xml`);
  const blank = (where = target) => { fs.rmSync(target); const made = at('elsewhere', 'x.prproj'); fs.rmSync(made, { force: true }); writePremiereProject(where === target ? target : made, 2026); if (where !== target) fs.copyFileSync(made, target); };
  blank('made on another machine');
  await run();
  check('an untouched blank one from before is filled in', open().timelines.size === 6);
  blank();
  fs.writeFileSync(at('Premiere', `${name}.prlock`), '');
  const held = fs.readFileSync(target);
  await run();
  check('but not while Premiere has it open', fs.readFileSync(target).equals(held));
  fs.rmSync(at('Premiere', `${name}.prlock`));
  const edited = zlib.gzipSync(zlib.gunzipSync(held).toString('utf8').replace('</PremiereData>', '<Sequence/></PremiereData>'));
  fs.writeFileSync(target, edited);
  await run();
  check('and never once anything has been saved in it', fs.readFileSync(target).equals(edited));

  // ---- a blank one that Premiere opened and saved, still with nothing in it
  const saved = zlib.gzipSync(zlib.gunzipSync(held).toString('utf8').replace('</PremiereData>', '<!-- saved --></PremiereData>'));
  const beside = at('Premiere', `${name} 2.prproj`);
  fs.writeFileSync(target, saved);
  await run(2026);
  check('an empty one somebody saved stays the only one for an older Premiere', !fs.existsSync(beside));
  fs.writeFileSync(at('Premiere', `${name}.prlock`), '');
  await run();
  check('and while Premiere has it open', !fs.existsSync(beside));
  fs.rmSync(at('Premiere', `${name}.prlock`));
  await run();
  check('otherwise it is kept, and the finished one goes beside it', fs.readFileSync(target).equals(saved) && open(beside).timelines.size === 6);
  const first = fs.readFileSync(beside);
  await run();
  check('only once, however often it is synced', fs.readFileSync(beside).equals(first) && fs.readdirSync(path.dirname(target)).filter((f) => /\.prproj$/.test(f)).length === 2);
  fs.rmSync(beside);
  fs.rmSync(target);
  await run(2026);
  check('an older Premiere still gets a blank one', open().timelines.size === 0);

  // ---- a shoot renamed between two syncs
  const old = at('Premiere', 'Before.prproj'), theirs = at('Premiere', 'Mine.prproj');
  fs.rmSync(target);
  fs.writeFileSync(theirs, edited);
  writePremiereProject(old, 2027);
  await run(2026);
  check('an empty project under an old name stays while there is nothing better', fs.existsSync(old));
  fs.rmSync(target);
  fs.writeFileSync(at('Premiere', 'Before.prlock'), '');
  await run();
  check('and while Premiere has it open', fs.existsSync(old));
  fs.rmSync(at('Premiere', 'Before.prlock'));
  fs.rmSync(target);
  await run();
  check('it goes once there is a finished one, and nobody else\'s does', !fs.existsSync(old) && fs.readFileSync(theirs).equals(edited) && open().timelines.size === 6);
  fs.rmSync(theirs);

  // ---- the edit itself
  const { clips } = (await E.sync({ name, devices: (await E.scanFolder(root)).devices }, {})).result, rate = { timebase: 25, ntsc: false, fps: 25 };
  const read = (more) => { fs.writeFileSync(xml, edit({ film, mic, ...more })); return readCutdown(xml, clips, rate); };
  check('a shoot that has moved since: its files are known by name', read({ film: 'E:\\Old place\\C1.MP4', mic: 'E:\\Old place\\mic.wav' }).tracks.length === 4);
  check('an edit that can\'t be followed whole is left out', !read({ film: '/gone/C9.MP4' }) && !read({ rate: 30 }) && !read({ off: 'FALSE' }));
  fs.rmSync(target);
  await run();
  check('and the project still has the take', [...open().timelines.keys()].sort().join('|') === `${name} - All clips|${name} - Everything in sync|${name} - Full day|${name} - Tight|${name} - Whole take`);
  fs.writeFileSync(xml, 'not an edit');
  fs.rmSync(target);
  await run();
  check('so has one whose edit can\'t be read', open().timelines.size === 5);
  check('the edit named after the shoot is used, or else the only one', findCutdown(path.dirname(xml), 'dawn') === xml && findCutdown(path.dirname(xml), 'Other') === xml && findCutdown(path.join(root, 'none'), name) === null);

  // ---- filmed for a part of a Studio project: the same, in the project's own Premiere folder
  const project2 = path.join(root, 'Projects', 'The Last Shot'), take = path.join(project2, '5 Dawn', '2026-12-28 Dawn');
  for (const [from, ...to] of [[film, 'Footage', 'A7', 'C1.MP4'], [mic, 'Audio', 'mic.wav'], [path.join(root, 'shoot.json'), 'shoot.json']]) {
    const f = path.join(take, ...to); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.copyFileSync(from, f);
  }
  fs.writeFileSync(path.join(project2, 'project.json'), JSON.stringify({ format: 'project', version: 1, id: 's1' }));
  fs.writeFileSync(path.join(project2, '5 Dawn', 'part.json'), JSON.stringify({ format: 'part', version: 1, project: 's1', id: 'p5' }));
  fs.mkdirSync(path.join(take, 'XML'));
  fs.writeFileSync(path.join(take, 'XML', `${name} - Cutdown.xml`), edit({ film: path.join(take, 'Footage', 'A7', 'C1.MP4'), mic: path.join(take, 'Audio', 'mic.wav') }));
  const other = path.join(project2, 'Premiere', '6 Not synced yet.prproj');
  fs.mkdirSync(path.dirname(other));
  writePremiereProject(other, 2027);
  await runShoot(take, { editors: ['premiere'], premiereYear: 2027 });
  check('a part\'s project has the edit in it too, at the top of the project', open(path.join(project2, 'Premiere', '5 Dawn.prproj')).timelines.has(`${name} - Cutdown`) && !fs.existsSync(path.join(take, 'Premiere')));
  check('and another part\'s empty one beside it is left alone', fs.existsSync(other));
  const cutFile = path.join(project2, 'Premiere', '5 Dawn.prproj');
  fs.writeFileSync(cutFile, saved);
  await runShoot(take, { editors: ['premiere'], premiereYear: 2027 });
  check('a part\'s empty one that was saved gets the finished one beside it too', fs.readFileSync(cutFile).equals(saved) && open(path.join(project2, 'Premiere', '5 Dawn 2.prproj')).timelines.has(`${name} - Cutdown`));

  console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
