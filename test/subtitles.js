'use strict';
// Subtitles for the synced timelines, with a stand-in for PiPrompter's listening program.
//   node test/subtitles.js
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const heard = require('../src/engine/heard');
const { makeSubtitles, pickSound, cues, srt } = require('../src/engine/subtitles');
const { whose, loudness, plain } = require('../src/engine/whosaid');

const root = path.join(__dirname, 'out', 'subtitles'), studio = path.join(root, 'studio'), shoot = path.join(root, 'shoot');
let failed = 0;
const check = (name, ok, detail) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok || detail == null ? '' : `  (${JSON.stringify(detail)})`}`); if (!ok) failed++; };
const file = (...p) => { const f = path.join(shoot, ...p); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, p.join('/')); return f; };
const failure = (p) => p.then(() => '', (e) => e.message);

// it says what it was asked, and hears one stretch of speech in anything but a broken file
const EARS = `const fs = require('fs'), file = process.argv[4], say = (o) => console.log(JSON.stringify(o));
fs.appendFileSync(process.env.ASKED, process.argv.slice(2).join(' ') + '\\n');
if (process.argv[4] === '--engines') say({ engines: [{ id: 'quick', ready: true }, { id: 'accurate', ready: fs.existsSync(process.env.ASKED + '.got'), mb: 460 }, { id: 'online', ready: true }] });
else if (process.argv[4] === '--get') { say({ part: 0.5 }); fs.writeFileSync(process.env.ASKED + '.got', ''); say({ done: true }); }
else if (process.argv[5] === 'online') { say({ seconds: 20 }); process.stdin.resume(); process.stdin.on('end', () => { fs.writeFileSync(process.env.ASKED + '.tidied', ''); process.exit(1); }); }
else if (process.argv[5] === 'accurate') { say({ words: [['Well,', 1, 1.4, 1], ["I'm", 1.4, 2, 1], ['here.', 2, 2.5, 1]] }); say({ words: [['Bye.', 14, 15, 1]] }); say({ done: true }); }
else if (file.includes('broken')) say({ error: 'it has no sound' });
else if (file.includes('slow')) { say({ seconds: 60 }); say({ at: 10 }); setTimeout(() => {}, 60000); }
else { say({ seconds: 20 }); say({ words: [['well', 1, 1.4, 1], ["i'm", 1.4, 2, 0.5], ['here', 5, 5.5, 1]] }); say({ at: 10 }); say({ words: [['bye', 15, 16, 1]] }); say({ done: true }); }`;

(async () => {
  fs.rmSync(root, { recursive: true, force: true });
  const ears = path.join(root, 'ears.js'), asked = path.join(root, 'asked.txt');
  fs.mkdirSync(path.join(studio, 'apps'), { recursive: true });
  fs.writeFileSync(ears, EARS);
  process.env.ASKED = asked;
  const install = (provides) => fs.writeFileSync(path.join(studio, 'apps', 'piprompter.json'), JSON.stringify({ id: 'piprompter', launch: [process.execPath, ears], provides }));
  const times = () => (fs.existsSync(asked) ? fs.readFileSync(asked, 'utf8').trim().split('\n') : []);

  const lav = file('Audio', 'Lav', 'l1.wav'), cam = file('Footage', 'A', 'a1.mp4'), late = file('Footage', 'A', 'a2.mp4');
  const clip = (f, kind, duration = 20) => ({ path: f, kind, duration, hasAudio: true, audioChannels: 2 });
  const item = (deviceId, c, startF, durF, inSec = 0) => ({ clip: c, deviceId, startF, durF, inSec });
  const L = clip(lav, 'audio'), A = clip(cam, 'video'), A2 = clip(late, 'video');
  const tight = { key: 'tight', items: [item('cam', A, 0, 500), item('cam', A2, 500, 250), item('lav', L, 0, 250, 0), item('lav', L, 250, 200, 14)] };

  // ---- whose sound is used
  const from = (p) => p.map((x) => `${path.basename(x.clip.path)}@${x.at} ${x.from}-${x.to}`).join(', ');
  check('a recorder first, and a camera only where no recorder ran', from(pickSound(tight, 25)) === 'l1.wav@0 0-10, l1.wav@10 14-22, a1.mp4@18 18-20, a2.mp4@20 0-10', from(pickSound(tight, 25)));
  check('the track that was asked for comes first', from(pickSound(tight, 25, 'cam')) === 'a1.mp4@0 0-20, a2.mp4@20 0-10');
  const versions = ['1 Original', '2 Cleaned'].map((v, i) => item(`v${i}`, clip(path.join(shoot, `x - Sound ${v}.wav`), 'audio'), 0, 500));
  check('the cleaned sound, not the original as well', from(pickSound({ items: versions }, 25)) === 'x - Sound 2 Cleaned.wav@0 0-20');

  // ---- the subtitles
  const list = cues(pickSound(tight, 25), () => [{ heard: true, bare: true, words: [['well', 1, 1.4], ["i'm", 1.4, 2], ['here', 5, 5.5]] }, { heard: true, bare: true, words: [['bye', 15, 16]] }]);
  check('in time with the timeline, across a cut in the recording', JSON.stringify(list.map((c) => [c.start, c.end, c.text])) === JSON.stringify([[1, 2.25, "Well I'm"], [5, 5.75, 'here'], [11, 12.25, 'Bye'], [21, 22.25, "Well I'm"], [25, 25.75, 'here']]), list);
  const long = cues([{ clip: L, at: 0, from: 0, to: 100 }], () => [{ words: Array.from({ length: 40 }, (_, i) => ['word', i * 0.4, i * 0.4 + 0.4]) }]);
  check('no subtitle is longer than two lines, or runs into the next', long.length === 3 && long.every((c, i) => c.text.length <= 84 && (!i || c.start >= long[i - 1].end)), long);
  const ums = cues([{ clip: L, at: 0, from: 0, to: 100 }], () => [{ bare: true, words: [['um', 0, 0.4], ['her', 0.5, 0.9], ['umbrella', 0.9, 1.4], ['Uh,', 1.5, 1.8], ['broke', 1.9, 2.3]] }, { words: [['Erm...', 10, 11]] }]);
  check('nobody reads an um', JSON.stringify(ums.map((c) => [c.start, c.text])) === JSON.stringify([[0.5, 'Her umbrella broke']]), ums);
  check('written as .srt', srt([{ start: 3661.5, end: 3662, text: 'Hello' }]) === '1\r\n01:01:01,500 --> 01:01:02,000\r\nHello\r\n\r\n');

  // ---- people with a recording each
  const talk = path.join(shoot, 'talk'), at = (...p) => clip(file('talk', ...p), 'video');
  fs.mkdirSync(talk, { recursive: true });
  fs.writeFileSync(path.join(talk, 'Consent.txt'), 'Sam Lee agreed on 28 December 2026 at 04:05:\n\nI agree\n');
  const G = at('Guest', 'Guest 1.mp4'), call = at('Call copy', 'Call copy 1.mp4'), H = clip(file('talk', 'Audio', 'read.wav'), 'audio');
  const both = { items: [item('call', call, 0, 500), item('guest', G, 0, 500), item('host', H, 0, 250)] };
  const mics = pickSound(both, 25);
  check('host and guest are both listened to, and the call only where neither is', mics.map((p) => `${path.basename(p.clip.path)} ${p.at} ${p.who}`).sort().join(', ') === 'Guest 1.mp4 0 Sam Lee, read.wav 0 Host', mics);
  const talkLines = (f) => [{ words: f === H.path ? [['Hello', 1, 1.4], ['Sam.', 1.4, 2], ['Yes.', 7, 7.4]] : [['Sam.', 1.5, 2.1], ['Hi,', 3, 3.4], ['thanks.', 3.4, 4], ['Really', 6.5, 7], ['great.', 7, 8]] }];
  const loud = (p, start) => ((start < 2.5) === (p.who === 'Host') ? 0 : -9);
  const spoke = cues(mics, talkLines, { loud });
  check('it says who is speaking, and nobody twice', JSON.stringify(spoke.map((c) => c.text)) === JSON.stringify(['Host: Hello Sam.', 'Sam Lee: Hi, thanks.', 'Really great.\nHost: Yes.']), spoke);
  check('without the names if they are not wanted', cues(mics, talkLines, { loud, names: false }).every((c) => !c.text.includes(':')));
  check('two people at once are a line each', srt([{ start: 0, end: 1, text: 'a\nb' }]).endsWith('\r\na\r\nb\r\n\r\n'));
  const level = loudness(Float32Array.from({ length: 1000 }, (_, i) => (i < 500 ? -20 : -50)));
  check('loudness is beside how loud that person speaks', level(1, 2) === 0 && level(7, 8) === -30);
  check('a room, and the prompter is nobody', whose('/x/Sam mic/Sam 1.wav').who === 'Sam' && whose('/x/Prompter mic/a.wav') === null && whose('/x/Lav/l1.wav') === null);

  // ---- the whole job
  const timelines = { rate: { fps: 25 }, sequences: [tight, { key: 'full', items: tight.items }, { key: 'slowmo', items: [item('cam', clip(file('slow.mp4'), 'video'), 0, 100)] }] };
  const out = path.join(root, 'XML'), files = { tight: path.join(out, 'x - Tight.srt'), full: path.join(out, 'x - Full day.srt') };
  const make = (tl = timelines, more = {}, on) => makeSubtitles(tl, { studio, files, older: path.join(root, 'older'), ...more }, on);
  check('without PiPrompter it says what is missing', /need PiPrompter/.test(await failure(make().promise)));
  install(['an older shape']);
  check('an older PiPrompter is never started: it would open its window', /too old/.test(await failure(make().promise)) && !times().length);
  install({ 'hear.file': 1 });
  const events = [];
  const done = await make(timelines, {}, (e) => events.push(e)).promise;
  check('two files, and every sound listened to once', done.files.length === 2 && times().length === 3 && times()[0] === `-m autocue.hear ${lav}`, times());
  check('it says how far it is', events.some((e) => e.type === 'progress' && e.fraction > 0 && e.fraction < 1 && e.file) && events[events.length - 1].type === 'done');
  check('the words are in the file', /00:00:11,000 --> 00:00:12,250\r\nBye/.test(fs.readFileSync(files.tight, 'utf8')) && done.count === 5 && done.heard);
  await make().promise;
  check('nothing is listened to twice, and the file before is kept', times().length === 3 && fs.existsSync(path.join(root, 'older', 'x - Tight.srt')));
  const s = fs.statSync(lav, { bigint: true });
  const name = crypto.createHash('sha256').update(`l1.wav\n${s.size}\n${s.mtimeNs}`).digest('hex').slice(0, 32) + '.json';
  check('the words are kept where Studio looks for them', JSON.parse(fs.readFileSync(path.join(studio, 'heard', name), 'utf8')).words[1][0][0] === 'bye');

  const broken = clip(file('Audio', 'broken.wav'), 'audio');
  const some = await make({ rate: { fps: 25 }, sequences: [{ key: 'tight', items: [item('lav', L, 0, 250), item('b', broken, 250, 250)] }] }).promise;
  check('one bad file does not stop the rest, and is named', some.count === 2 && some.missed.length === 1 && some.missed[0].name === 'broken.wav', some);
  check('only bad files: it says why', /broken.wav: it has no sound/.test(await failure(make({ rate: { fps: 25 }, sequences: [{ key: 'tight', items: [item('b', broken, 0, 250)] }] }).promise)));

  let job = null;
  const slow = clip(file('Audio', 'slow.wav'), 'audio', 60);
  job = make({ rate: { fps: 25 }, sequences: [{ key: 'tight', items: [item('s', slow, 0, 1500)] }] }, {}, (e) => { if (e.type === 'progress' && e.fraction > 0) job.cancel(); });
  check('it can be stopped, and half a file is not kept', await failure(job.promise) === 'cancelled' && !fs.existsSync(heard.keptAt(slow.path, studio)));

  // ---- the other engines
  check('an older PiPrompter has the quick one only', (await heard.engines(studio)).map((e) => e.id).join() === 'quick');
  check('and is not asked for another', /too old/.test(await failure(make(timelines, { engine: 'accurate' }).promise)));
  install({ 'hear.file': 2 });
  check('it says which there are', (await heard.engines(studio)).map((e) => `${e.id} ${e.ready}`).join() === 'quick true,accurate false,online true');
  const got = [], one = { rate: { fps: 25 }, sequences: [{ key: 'tight', name: 'x - Tight', items: [item('lav', L, 0, 250)] }] };
  const better = await make(one, { engine: 'accurate', name: 'x' }, (e) => got.push(e.type)).promise;
  check('the accurate one is downloaded first, and listens again to what the quick one heard', got.includes('getting') && better.engine === 'accurate' && /Well, I'm here\./.test(fs.readFileSync(files.tight, 'utf8')));
  const count = times().length;
  await make(one).promise;
  check('the quick one never replaces that', times().length === count && /Well, I'm here\./.test(fs.readFileSync(files.tight, 'utf8')));
  const told = fs.readdirSync(path.join(studio, 'subtitles')).map((n) => JSON.parse(fs.readFileSync(path.join(studio, 'subtitles', n), 'utf8')));
  const mineNow = told.find((t) => t.file === files.tight);
  check('Studio is told of the files, and of the words to look at', mineNow && mineNow.timeline === 'x - Tight' && told.some((t) => t.unsure.some((u) => u[1] === "i'm")), told);
  const online = make(one, { engine: 'online' }, (e) => { if (e.type === 'progress') setTimeout(online.cancel, 700); });
  check('the online one is stopped politely, so it can take the sound off the service', await failure(online.promise) === 'cancelled' && fs.existsSync(asked + '.tidied'));

  // ---- a shoot from the PiPrompter: the script's own words
  fs.writeFileSync(path.join(shoot, 'shoot.json'), JSON.stringify({ format: 'shoot', version: 1 }));
  const sound = file('Audio', 'x - Sound 2 Cleaned.wav');
  file('Misc', 'Session', 'sound files.json'); fs.writeFileSync(path.join(shoot, 'Misc', 'Session', 'sound files.json'), JSON.stringify({ 'run.wav': { clean: 'x - Sound 2 Cleaned.wav' } }));
  fs.writeFileSync(path.join(shoot, 'Misc', 'Session', 'lines_1.jsonl'), ['not json', JSON.stringify({ master: 'C:\\pi\\clean_run.wav', masterAt: 9 }), JSON.stringify({ master: '/pi/run.wav', masterAt: 4, audioLead: 0.5, words: [['GORILLAGEAR', 0, 800], ['Studio.', 800, 1500]] }), JSON.stringify({ master: 'other.wav', masterAt: 1, words: [['no', 0, 1]] })].join('\n'));
  const before = times().length;
  const mine = await make({ rate: { fps: 25 }, sequences: [{ key: 'tight', items: [item('lav', L, 0, 500), item('pi', clip(sound, 'audio'), 0, 250)] }] }).promise;
  const text = fs.readFileSync(files.tight, 'utf8');
  check('the script\'s words come before anything a computer made out', /00:00:04,500 --> 00:00:06,250\r\nGORILLAGEAR Studio\./.test(text) && !/Well/.test(text) && times().length === before && mine.count === 2, text);
  check('a word is known without its punctuation, in any alphabet', ['Um,', '“Café”', "I'm…", '¿Qué?', 'Приве́т!', '日本。', '24'].map(plain).join(' ') === 'um café im qué приве́т 日本 24', ['Um,', '“Café”', "I'm…", '¿Qué?', 'Приве́т!', '日本。', '24'].map(plain));
  // Node on a phone is built without the lists of letters behind \p{…}: one of these anywhere, and AnySync doesn't start there
  const code = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? code(path.join(dir, e.name)) : /\.js$/.test(e.name) ? [path.join(dir, e.name)] : []));
  const src = path.join(__dirname, '..', 'src');
  const stops = [...code(path.join(src, 'engine')), ...code(path.join(src, 'page')), path.join(src, 'cli.js')].filter((f) => /\\[pP]\{\w+.*\}.*\/[a-z]*u/.test(fs.readFileSync(f, 'utf8')));
  check('nothing in it stops a phone\'s Node from reading it', !stops.length, stops);
  console.log(failed ? `${failed} failed` : 'all checks passed');
  process.exit(failed ? 1 : 0);
})();
