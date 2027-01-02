'use strict';
// A whole Studio project as one Premiere project: each part in a timeline of its own with its multicam inside, and one with all of them in order.
//   node test/whole-project.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { spawnSync } = require('child_process');
const { makePracticeShoot } = require('../src/engine/practice-shoot');
const { exportWholeProject } = require('../src/engine/wholeproject');
const { syncedAt, readSync } = require('../src/engine/syncfile');
const { scanFolder } = require('../src/engine/scan');
const { buildMulticam } = require('../src/engine/multicam');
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
    check('what isn\'t in it is said', out.notes.length === 5 && /3\. The end isn't filmed yet, so there is a gap/.test(out.notes[0]) && /4\. Extra, Voice: not on this computer/.test(out.notes[1]) && out.notes.slice(2).every((n) => /no edit of its own/.test(n)), out.notes.join(' '));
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

    // ---- the takes that were kept, as Studio lays them out: they are the part, and each is still a piece of the multicam
    const { synced } = readSync(first.dir, (await scanFolder(first.dir)).files), clips = synced.result.clips.filter((c) => c.status === 'confirmed');
    const mc = buildMulticam(synced), take = mc.takes[mc.takes.length - 1], [wide, close] = take.cameras.map((d) => d.clips[0]), mic = take.recorders[0].clips[0], fps = mc.rate.fps;
    const from = Math.max(wide.startF, close.startF, mic.startF);
    const plays = (p, at, moment, lengthF, on = true) => ({ path: p.clip.path, name: p.clip.name, start: 40 + at / fps, length: lengthF / fps, in: (p.inF + moment - p.startF) / fps, on });
    // three takes, out of order; the camera changes in the middle of the second, and the picture is written a frame off, as another program's sync can be
    const kept = [[0, 150, 40, wide], [40, 20, 30, wide], [70, 50, 35, close], [105, 100, 25, close]].map(([at, m, n, cam]) => ({ at, m: from + m, n, cam }));
    const voice = path.join(home, '05 Voice', 'Read');
    fs.mkdirSync(path.join(voice, 'Audio'), { recursive: true });
    fs.copyFileSync(mic.clip.path, path.join(voice, 'Audio', 'read.wav'));
    const flat = { name: 'Bike review', fps, parts: [], tracks: [
      { name: 'Wide', kind: 'video', clips: kept.map((k) => plays(wide, k.at, k.m + 1, k.n, k.cam === wide)) },
      { name: 'Close', kind: 'video', clips: kept.map((k) => plays(close, k.at, k.m, k.n, k.cam === close)) },
      { name: 'Mic', kind: 'audio', clips: [[0, 150, 40], [40, 20, 65], [105, 100, 25]].map(([at, m, n]) => plays(mic, at, from + m, n))
        .concat({ path: path.join(voice, 'Audio', 'read.wav'), name: 'read.wav', start: 100, length: 2, in: 1, on: true }) }] };
    const edited = { ...project, parts: [project.parts[0], { ...project.parts[1], recordings: [first] }, project.parts[2], { id: 'e', name: 'Part 4 Voice', kind: 'freestyle', number: 4, recordings: [{ id: 'v', name: 'Read', started: 5, dir: voice, pictures: false }] }] };
    const cut = await exportWholeProject(edited, { ...options, flat, outDir: path.join(dir, 'kept') });
    const r2 = readProject(zlib.gunzipSync(fs.readFileSync(cut.file)).toString()), shown = r2.timelines.get('2. The ride');
    check('kept takes: nothing is lost or there twice', r2.twice + r2.loose === 0 && cut.takes === 2 + mc.takes.length, `${cut.takes} takes, ${cut.notes.join(' ')}`);
    const f = (sec) => Math.round(sec * fps);
    check('the part is only the takes that were kept, each a piece of the multicam with the camera that was live', shown.video[0].clips.length === kept.length && shown.video[0].clips.every((c, i) => f(c.start) === kept[i].at && f(c.end) === kept[i].at + kept[i].n && f(c.in) === kept[i].m
      && c.angle === (kept[i].cam === wide ? 0 : 1) && / - Multicam$/.test(c.inside)), shown.video[0].clips.map((c) => `${f(c.start)}-${f(c.end)} from ${f(c.in)} angle ${c.angle}`).join(', '));
    check('and the same moments of the sound', shown.audio[0].clips.every((c, i) => f(c.start) === kept[i].at && f(c.in) === kept[i].m && / - Everything in sync$/.test(c.inside)));
    const all2 = r2.timelines.get('Bike review'), one = lengthOf(r2.timelines.get('1. Intro'));
    check('a part that isn\'t filmed yet has ten seconds left for it, and a voiceover is in its place', all2.video[0].clips.map((c) => c.inside).join() === '1. Intro,2. The ride' && all2.audio[0].clips.map((c) => c.inside).join() === '1. Intro,2. The ride,Part 4 Voice (freestyle)'
      && Math.abs(all2.audio[0].clips[2].start - (one + 130 / fps + 10)) < 1e-6, all2.audio[0].clips.map((c) => `${c.inside} ${c.start}`).join(', '));
    const said1 = r2.timelines.get('Part 4 Voice (freestyle)').audio[0].clips;
    check('a freestyle part says so; a voiceover plays its file from the right place', said1.length === 1 && said1[0].file.endsWith('read.wav') && said1[0].in === 1 && said1[0].end === 2);
    const { keptCuts } = require('../src/engine/keptcuts');
    const whole = { tracks: [wide, close].map((p) => ({ kind: 'video', clips: [plays(p, 0, from, 100)] })) };
    const beyond = structuredClone(flat);
    for (const t of beyond.tracks) for (const c of t.clips) if (Math.abs(c.start - (40 + 105 / fps)) < 1e-6) c.in = 99999;
    const short = keptCuts(beyond, first.dir, mc.takes, clips, fps);
    check('an edit with too much that isn\'t in the sync isn\'t followed', short === null);
    for (const t of beyond.tracks) for (const c of t.clips) if (c.in === 99999) c.length = 3 / fps;
    // a recording whose cameras only rolled for its second take: what is kept of the first is sound alone
    const lone = film('06 Late', 'Late');
    for (const p of mc.takes[0].cameras.flatMap((d) => d.clips)) { const gone = path.relative(first.dir, p.clip.path); if (!mc.takes[1].cameras.some((d) => d.clips.some((q) => q.clip.path === p.clip.path))) fs.rmSync(path.join(lone.dir, gone)); }
    const moved = (c) => ({ ...c, path: path.join(lone.dir, path.relative(first.dir, c.path)) });
    const late = { name: 'Late', fps, parts: [], tracks: [
      { name: 'Wide', kind: 'video', clips: [moved(plays(wide, 0, from + 40, 100))] },
      { name: 'Mic', kind: 'audio', clips: [moved(plays(mic, 0, from + 40, 100)), { ...moved(plays(mic, 100, from, 50)), in: 10 }] }] };
    const heardAlone = await exportWholeProject({ name: 'Late', parts: [{ id: 'l', name: 'Late', number: 1, recordings: [lone] }] }, { ...options, flat: late, outDir: path.join(dir, 'alone') });
    const r3 = readProject(zlib.gunzipSync(fs.readFileSync(heardAlone.file)).toString()), part = r3.timelines.get('1. Late'), voiceAlone = part.audio[0].clips[1];
    check('what was said while no camera was rolling is heard, with no picture', r3.twice + r3.loose === 0 && voiceAlone && f(voiceAlone.start) === 100 && f(voiceAlone.end) === 150 && voiceAlone.in === 10 && /TAKE001/.test(voiceAlone.file) && part.video[0].clips.length === 1 && heardAlone.notes.some((n) => /no camera has a picture/.test(n)), JSON.stringify([part.audio[0].clips, heardAlone.notes]));
    const bit = keptCuts(beyond, first.dir, mc.takes, clips, fps);
    check('a little that isn\'t there is a gap, and it says where', !!bit && bit.lost === 3 && bit.lostAt[0].at === 105 && bit.lostAt[0].files.length === 2, bit && JSON.stringify(bit.lostAt));
    check('a layout with every camera whole is no edit', keptCuts(whole, first.dir, mc.takes, clips, fps) === null && keptCuts(null, first.dir, mc.takes, clips, fps) === null);

    // ---- as Studio asks for it, with no window
    const job = path.join(dir, 'job.json'), out3 = path.join(dir, 'asked');
    fs.writeFileSync(job, JSON.stringify({ project: edited, flat, dir: out3, editors: ['premiere'] }));
    const cli = (...args) => spawnSync(process.execPath, [path.join(__dirname, '../src/cli.js'), ...args], { encoding: 'utf8' });
    const ran = cli('--project', job, '--premiere-year', '2027'), told = JSON.parse(ran.stdout.trim().split('\n').pop());
    check('--project makes the finished project, with the plain timeline beside it', ran.status === 0 && told.premiere === path.join(out3, 'Bike review.prproj') && told.files.length === 2 && /<xmeml/.test(fs.readFileSync(told.files[1], 'utf8')) && !/<multiclip/.test(fs.readFileSync(told.files[1], 'utf8')) && told.timeline === 'Bike review', ran.stdout.slice(-400) + ran.stderr);
    const old = cli('--project', job, '--premiere-year', '2025'), plain = JSON.parse(old.stdout.trim().split('\n').pop());
    check('for an older Premiere there is only the plain timeline', old.status === 0 && plain.premiere === null && plain.files.length === 1 && plain.files[0].endsWith('.xml'), old.stdout.slice(-300));
    fs.writeFileSync(job, '{}');
    check('a file that is no project is refused', cli('--project', job).status === 2 && cli('--project').status === 2);

    const unchanged = fs.readFileSync(out.file), twice = await exportWholeProject(project, options);
    check('made again with nothing new, the same one is used', twice.file === out.file && fs.readFileSync(out.file).equals(unchanged));
    const renamed = { ...project, parts: [{ ...project.parts[0], name: 'Opening' }, ...project.parts.slice(1)] }, newer = await exportWholeProject(renamed, options);
    const aside = fs.readdirSync(path.join(home, 'Edit', 'Older exports'), { recursive: true }).map(String).filter((f) => f.endsWith('.prproj'));
    check('made again after a change, the new one takes its place and the one nobody saved is kept aside', newer.file === out.file && !fs.readFileSync(out.file).equals(unchanged) && aside.length === 1, aside.join());
    fs.writeFileSync(out.file, 'somebody\'s edit');
    const again = await exportWholeProject(project, options);
    check('made again, it goes beside the one that may hold an edit', path.basename(again.file) === 'Bike review 2.prproj' && fs.readFileSync(out.file, 'utf8') === 'somebody\'s edit');
    const said = (p, o) => exportWholeProject(p, { ...options, ...o }).then(() => '', (e) => e.message);
    check('another Premiere is told what to use', /Premiere 2027.*import the \.xml/.test(await said(project, { premiereYear: 2025 })));
    check('with nothing filmed here it says so', /filming is on this computer/.test(await said({ name: 'Empty', parts: [project.parts[2], project.parts[3]] })));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  console.log(failed ? `${failed} failed` : 'all checks passed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
