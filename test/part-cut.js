'use strict';
// A recording filmed for a part of a Studio project: the part's cut goes in each editor's folder at the top of the
// project's folder, under the part's name (Suhail, 29 Dec 2026). Any other folder is laid out as before.
//   node test/part-cut.js        (needs ffmpeg on PATH; makes its own tiny files)
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { execFileSync } = require('child_process');
const E = require('../src/engine');
const { partCut } = require('../src/engine/projectfiles');

const root = path.join(__dirname, 'out', 'part-cut');
let failed = 0;
function check(name, ok, detail) {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? '  (' + detail + ')' : ''}`);
  if (!ok) failed++;
}
const ff = (args) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args]);
const note = (file, data) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(data)); };

(async () => {
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(root, { recursive: true });
  const clip = path.join(root, 'clip.mp4'), sound = path.join(root, 'sound.wav');
  ff(['-f', 'lavfi', '-i', 'testsrc=s=64x36:r=25:d=3', '-f', 'lavfi', '-i', 'anoisesrc=d=3:a=0.2:seed=4', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-shortest', clip]);
  ff(['-f', 'lavfi', '-i', 'anoisesrc=d=3:a=0.2:seed=4', sound]);
  const project = path.join(root, 'Projects', 'The Last Shot'), part = path.join(project, '1 Warm evening');
  note(path.join(project, 'project.json'), { format: 'project', version: 1, id: 's1', name: 'The Last Shot' });
  note(path.join(part, 'part.json'), { format: 'part', version: 1, project: 's1', id: 'p1', name: 'Warm evening' });
  const recording = (dir) => {
    for (const [from, ...to] of [[clip, 'Footage', 'Wide', 'A1.MP4'], [clip, 'Footage', 'Close', 'B1.MP4'], [sound, 'Audio', 'prompter.wav']]) {
      const f = path.join(dir, ...to); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.copyFileSync(from, f);
    }
    note(path.join(dir, 'shoot.json'), { format: 'shoot', version: 1, name: 'Last Shot 1 Warm evening' });
    return dir;
  };
  const formats = { premiere: true, finalcut: true, report: true, projects: { premiere: true, resolve: true, finalcut: true, premiereYear: 2026 } };
  const make = async (dir) => {
    const found = await E.scanFolder(dir);
    return E.exportAll(await E.sync({ name: 'Last Shot 1 Warm evening', devices: found.devices, skipped: found.skipped }, {}), dir, formats);
  };
  const xml = (file) => zlib.gunzipSync(fs.readFileSync(file)).toString('utf8');

  const first = recording(path.join(part, '2026-12-28 0311 Last Shot 1 Warm evening'));
  const out = await make(first);
  const cut = path.join(project, 'Premiere', '1 Warm evening.prproj');
  check('the part\'s cut is in the project\'s Premiere folder, under the part\'s name', out.projects.premiere === cut && fs.existsSync(cut) && /<PremiereData/.test(xml(cut)), out.projects.premiere);
  check('and none is made inside the recording', !fs.existsSync(path.join(first, 'Premiere')) && !fs.existsSync(path.join(first, 'DaVinci Resolve')) && !fs.existsSync(path.join(first, 'Final Cut Pro')));
  const resolve = path.join(project, 'DaVinci Resolve', '1 Warm evening.xml'), finalcut = path.join(project, 'Final Cut Pro', '1 Warm evening.fcpxml');
  const own = fs.readdirSync(path.join(first, 'XML'));
  check('Resolve and Final Cut each get the part\'s timeline in their own folder', fs.existsSync(resolve) && fs.existsSync(finalcut) && out.files.includes(resolve) && out.files.includes(finalcut));
  check('which are copies: the recording keeps its own', own.some((f) => f.endsWith('synced.xml')) && own.some((f) => f.endsWith('synced.fcpxml'))
    && fs.readFileSync(resolve, 'utf8') === fs.readFileSync(path.join(first, 'XML', own.find((f) => f.endsWith('synced.xml'))), 'utf8'), own.join(', '));
  check('the copy points at the clips where they are', fs.readFileSync(resolve, 'utf8').includes('A1.MP4') && /Footage/.test(fs.readFileSync(resolve, 'utf8')));
  check('reports and the sync stay in the recording', fs.existsSync(path.join(first, 'Misc', 'AnySync', 'Reports')));

  const again = await make(first);
  check('synced again, it is the same cut and no second one', again.projects.premiere === cut && fs.readdirSync(path.join(project, 'Premiere')).filter((f) => f.endsWith('.prproj')).length === 1, fs.readdirSync(path.join(project, 'Premiere')).join(', '));

  const second = recording(path.join(part, '2026-12-29 0900 Last Shot 1 Warm evening'));
  const two = await make(second);
  check('the part\'s second recording is take 2', two.projects.premiere === path.join(project, 'Premiere', '1 Warm evening take 2.prproj') && fs.existsSync(path.join(project, 'DaVinci Resolve', '1 Warm evening take 2.xml')), two.projects.premiere);
  check('and the first is untouched', (await make(first)).projects.premiere === cut && (await make(second)).projects.premiere === two.projects.premiere);

  // ---- what is laid out as before
  const older = recording(path.join(part, '2026-12-20 1000 Older'));
  fs.mkdirSync(path.join(older, 'Premiere'));
  fs.copyFileSync(cut, path.join(older, 'Premiere', 'Older.prproj'));
  check('a recording with a Premiere project inside it keeps that place', partCut(older) === null);
  const loose = recording(path.join(root, 'sessions', '2026-12-28 Loose'));
  const plain = await make(loose);
  check('a recording that is in no part has its folders inside it', partCut(loose) === null && plain.projects.premiere.startsWith(path.join(loose, 'Premiere')) && fs.existsSync(path.join(loose, 'DaVinci Resolve', 'HOW TO OPEN IN RESOLVE.txt')));
  const stray = path.join(root, 'Projects', 'Another', '1 Intro');
  note(path.join(root, 'Projects', 'Another', 'project.json'), { format: 'project', version: 1, id: 's2' });
  note(path.join(stray, 'part.json'), { format: 'part', version: 1, project: 's1', id: 'p1' });
  check('a part\'s folder in a project it doesn\'t belong to is not gone by', partCut(recording(path.join(stray, 'Rec'))) === null);
  note(path.join(first, 'Misc', 'AnySync', 'cut.json'), { format: 'cut', version: 1, name: '..\\..\\..\\elsewhere' });
  check('a name carried in from elsewhere is not used', partCut(first).name !== '..\\..\\..\\elsewhere' && path.dirname(path.join(project, 'Premiere', `${partCut(first).name}.prproj`)) === path.join(project, 'Premiere'), partCut(first).name);

  // ---- a project laid out with its parts' folders in Recordings
  const tidy = path.join(root, 'Projects', 'Tidy');
  note(path.join(tidy, 'project.json'), { format: 'project', version: 1, id: 's3' });
  note(path.join(tidy, 'Recordings', '2 Cold morning', 'part.json'), { format: 'part', version: 1, project: 's3', id: 'p2' });
  const tucked = await make(recording(path.join(tidy, 'Recordings', '2 Cold morning', 'Take 1')));
  check('a part in the project\'s Recordings folder has its cut in the project\'s Premiere folder', tucked.projects.premiere === path.join(tidy, 'Premiere', '2 Cold morning.prproj')
    && fs.existsSync(path.join(tidy, 'DaVinci Resolve', '2 Cold morning.xml')) && !fs.existsSync(path.join(tidy, 'Recordings', 'Premiere')), tucked.projects.premiere);

  console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
