'use strict';
// A whole Studio project as one Premiere project: each part in a timeline of its own with its multicam inside, and one with all of them in order.
//   node test/whole-project.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { makePracticeShoot } = require('../src/engine/practice-shoot');
const { exportWholeProject, wholeProjectDir } = require('../src/engine/wholeproject');
const { syncedAt } = require('../src/engine/syncfile');
const { readProject } = require('./read-premiere');

let failed = 0;
const check = (name, ok, detail) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? `  (${detail})` : ''}`); if (!ok) failed++; };
const lengthOf = (t) => Math.max(...t.video[0].clips.map((c) => c.end));

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whole-project-'));
  process.env.GORILLAGEAR_STUDIO_DIR = path.join(dir, 'studio');
  try {
    const home = path.join(dir, 'Projects', 'Bike review'), made = await makePracticeShoot(path.join(dir, 'made'));
    const film = (part, name) => {
      const to = path.join(home, part, name);
      fs.cpSync(made, to, { recursive: true, preserveTimestamps: true });
      fs.writeFileSync(path.join(to, 'shoot.json'), JSON.stringify({ format: 'shoot', version: 1, name }));
      return { id: name, name, started: `2026-12-20T1${name.length % 10}:00:00Z`, dir: to, status: 'ready', pictures: true };
    };
    const intro = film('01 Intro', 'Hello'), first = film('02 The ride', 'Uphill'), second = film('02 The ride', 'Downhill');
    fs.writeFileSync(path.join(home, 'project.json'), JSON.stringify({ format: 'project', version: 1, id: 'p1', name: 'Bike review' }));
    const project = { id: 'p1', name: 'Bike review', parts: [
      { id: 'a', name: 'Intro', number: 1, recordings: [intro] },
      { id: 'b', name: 'The ride', number: 2, recordings: [second, first] },
      { id: 'c', name: 'The end', number: 3, recordings: [] },
      { id: 'd', name: 'Extra', number: 4, recordings: [{ id: 'x', name: 'Voice', started: '2026-12-20T12:00:00Z', dir: '', pictures: false }] }] };
    const options = { cacheDir: path.join(dir, 'cache'), premiereYear: 2027 }, stages = new Set();
    const out = await exportWholeProject(project, { ...options, onProgress: (p) => stages.add(p.stage) });

    check('it is saved in the project\'s own Edit folder', out.file === path.join(home, 'Edit', 'Bike review.prproj') && fs.existsSync(out.file), path.relative(dir, out.file));
    check('a recording that was never synced is synced first, and keeps it', stages.has('Lining up a recording that wasn\'t yet') && !!syncedAt(intro.dir));
    check('what isn\'t in it is said', out.notes.length === 2 && /3\. The end isn't filmed yet/.test(out.notes[0]) && /4\. Extra, Voice: not on this computer/.test(out.notes[1]), out.notes.join(' '));
    const read = readProject(zlib.gunzipSync(fs.readFileSync(out.file)).toString()), { timelines } = read;
    check('nothing in it is lost or there twice', read.twice + read.loose === 0);
    const top = timelines.get('Bike review'), names = top.video[0].clips.map((c) => c.inside);
    check('one timeline has every filmed part, in order', names.join('|') === '1. Intro|2. The ride', names.join('|'));
    check('they follow each other with no gap, each with its sound', top.video[0].clips.every((c, i, all) => Math.abs(c.start - (i ? all[i - 1].end : 0)) < 1e-6 && Math.abs(c.end - c.start - lengthOf(timelines.get(c.inside))) < 1e-6)
      && top.audio[0].clips.map((c) => `${c.inside} ${c.start} ${c.end}`).join() === top.video[0].clips.map((c) => `${c.inside} ${c.start} ${c.end}`).join() && top.links.length === 2);
    const ride = timelines.get('2. The ride'), used = [...new Set(ride.video[0].clips.map((c) => c.inside))];
    check('a part filmed in two goes has the takes of both, the first go first, from a multicam each', used.join('|') === [1, 2, 3, 4].map((n) => `2. The ride - Take ${n} - Multicam`).join('|') && used.every((n, i) => timelines.get(n).video.every((v) => v.clips.every((c) => c.file.includes(i < 2 ? 'Uphill' : 'Downhill')))), used.join('|'));
    const sequences = read.panel.find((x) => x.Sequences).Sequences;
    check('each part has a folder with its timeline and its multicam', sequences[0] === 'Bike review' && sequences.slice(1).map((x) => Object.keys(x)[0]).join('|') === '1. Intro|2. The ride' && sequences[1]['1. Intro'].join('|') === ['1. Intro', ...[1, 2].flatMap((n) => [`1. Intro - Take ${n} - Multicam`, `1. Intro - Take ${n} - Everything in sync`])].join('|'), JSON.stringify(sequences));

    // play it to the end, down through the timelines to the files: a picture and a sound at every moment
    const at = (track, t) => track.clips.find((c) => c.start <= t && t < c.end);
    let black = 0, silent = 0, wrong = 0, moments = 0;
    for (let t = 0.02; t < lengthOf(top) - 0.05; t += 0.25) {
      moments++;
      const part = at(top.video[0], t), cut = at(timelines.get(part.inside).video[0], part.in + t - part.start), into = cut && cut.in + part.in + t - part.start - cut.start;
      const shot = cut && at(timelines.get(cut.inside).video[cut.angle], into);
      if (!shot || !shot.file) black++;
      else if (!shot.file.startsWith(part.inside === '1. Intro' ? intro.dir : path.join(home, '02 The ride'))) wrong++;
      const said = at(timelines.get(part.inside).audio[0], part.in + t - part.start);
      if (!said || Math.abs(said.in + part.in + t - part.start - said.start - into) > 1e-3) silent++;
    }
    check('played to the end: never black, always its own part, sound in step', moments > 100 && !black && !silent && !wrong, `${moments} moments, ${black} black, ${wrong} from another part, ${silent} without sound`);

    fs.writeFileSync(out.file, 'somebody\'s edit');
    const again = await exportWholeProject(project, options);
    check('made again, it goes beside the one that may hold an edit', path.basename(again.file) === 'Bike review 2.prproj' && fs.readFileSync(out.file, 'utf8') === 'somebody\'s edit');
    const said = (p, o) => exportWholeProject(p, { ...options, ...o }).then(() => '', (e) => e.message);
    check('another Premiere is told what to use', /Premiere 2027.*Ready to edit in Studio/.test(await said(project, { premiereYear: 2025 })));
    check('with nothing filmed here it says so', /filming is on this computer/.test(await said({ name: 'Empty', parts: [project.parts[2], project.parts[3]] })));
    check('outside a project\'s folder it is saved beside the recordings', wholeProjectDir([path.join(dir, 'x', 'one'), path.join(dir, 'x', 'two')]) === path.join(dir, 'x', 'Whole project'));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  console.log(failed ? `${failed} failed` : 'all checks passed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
