'use strict';
// A whole project of GORILLAGEAR Studio's as one Premiere project: every part has a timeline of
// its own, cut from its own multicams, and one more holds the parts in order. The parts and
// their recordings come from Studio (src/main/studio.js); each recording is a shoot folder with
// its sync kept in it, and one that was never synced is synced first.
const fs = require('fs');
const path = require('path');
const engine = require('./index');
const { runShoot } = require('./shootjob');
const { readSync } = require('./syncfile');
const { rateInfo } = require('./timeline');
const { writeWhole } = require('./jobs');
const { blankProject, packProject, yearFor } = require('./projectfiles');
const { exportPremiereProject, CAN_WRITE } = require('./export-premiere-project');

/** The rate most of the filming was done in, and the biggest picture: the whole project is made in them. */
function shapeOf(syncs) {
  const seconds = new Map();
  for (const { timelines: tl, result } of syncs) {
    const filmed = result.clips.filter((c) => c.kind === 'video' && c.status === 'confirmed').reduce((s, c) => s + c.duration, 0);
    seconds.set(tl.rate.fps, (seconds.get(tl.rate.fps) || 0) + filmed);
  }
  const fps = [...seconds].sort((a, b) => b[1] - a[1])[0][0];
  const big = syncs.map((s) => s.timelines).reduce((a, b) => (b.width * b.height > a.width * a.height ? b : a));
  return { rate: rateInfo(fps), width: big.width, height: big.height };
}

/** Where it is saved: the Edit folder of Studio's own project folder, or else a folder beside the recordings. */
function wholeProjectDir(dirs) {
  for (let at = path.dirname(dirs[0]); ; at = path.dirname(at)) {
    if (fs.existsSync(path.join(at, 'project.json')) && dirs.every((d) => d.startsWith(at + path.sep))) return path.join(at, 'Edit');
    if (at === path.dirname(at)) break;
  }
  return path.join(dirs.length > 1 ? engine.commonFolder(dirs.map((d) => path.join(d, 'x'))) : path.dirname(dirs[0]), 'Whole project');
}

/** The project's recordings that can be lined up here, in the order of its parts. */
const filmed = (project) => project.parts.flatMap((p) => p.recordings.filter((r) => r.dir && r.pictures).map((r) => r.dir));

/**
 * project: { name, parts: [{ name, number, recordings: [{ name, started, dir, pictures }] }] }, as Studio gives it.
 * options:
 *   autoCut       cut each take between its cameras (default: true); without it each is one long clip
 *   premiereYear  the Premiere the person edits with (default: worked out)
 *   outDir        where to save it (default: wholeProjectDir)
 *   cacheDir, appVersion
 *   onProgress    gets { stage, detail, fraction }
 * Returns { file, dir, parts, takes, notes: [text] }: notes say what was left out, and why.
 */
async function exportWholeProject(project, { autoCut = true, premiereYear, outDir, cacheDir, appVersion, onProgress = () => {} } = {}) {
  const year = yearFor(premiereYear);
  if (!CAN_WRITE.includes(year)) throw new Error(`The whole project can only be made for Premiere ${CAN_WRITE.join(' or ')}. For another editor, use Ready to edit in Studio.`);
  const notes = [], parts = [], count = filmed(project).length;
  if (!count) throw new Error('None of this project\'s filming is on this computer.');
  let done = 0;
  for (const p of project.parts) {
    const label = `${p.number}. ${p.name}`, recordings = [];
    if (!p.recordings.length) notes.push(`${label} isn't filmed yet, so it isn't in there.`);
    for (const r of [...p.recordings].sort((a, b) => String(a.started).localeCompare(String(b.started)))) {
      const called = `${label}, ${r.name || 'a recording'}`;
      if (!r.dir) { notes.push(`${called}: not on this computer.`); continue; }
      if (!r.pictures) { notes.push(`${called}: sound only, so there is nothing to cut between.`); continue; }
      const say = (stage, part) => onProgress({ stage, detail: called, fraction: (done + part) / count });
      say('Reading the recordings', 0);
      const read = async () => readSync(r.dir, (await engine.scanFolder(r.dir)).files);
      let saved = await read();
      if (!saved) {
        const job = await runShoot(r.dir, { editors: [], cacheDir, appVersion, onStep: (s) => say('Lining up a recording that wasn\'t yet', 0.7 * (s.progress || 0)) });
        if (job.result === 'stopped') { notes.push(`${called}: couldn't be synced. ${job.notes[job.notes.length - 1]}`); done++; continue; }
        saved = await read();
      }
      if (!saved) { notes.push(`${called}: its sync couldn't be kept in its folder.`); done++; continue; }
      const synced = engine.applyEdits(saved.synced, { removed: saved.removed });
      const levels = autoCut ? await engine.multicamLevels(synced, { cacheDir, onProgress: (n, total) => say('Finding the pauses for auto cut', 0.7 + 0.3 * n / total) }) : null;
      recordings.push({ called, synced, levels });
      done++;
    }
    parts.push({ label, recordings });
  }
  const all = parts.flatMap((p) => p.recordings);
  if (!all.length) throw new Error(`There was nothing to put in it. ${notes.join(' ')}`);

  onProgress({ stage: 'Writing the Premiere project', detail: '', fraction: 1 });
  const shape = shapeOf(all.map((r) => r.synced));
  const laid = [];
  for (const p of parts) {
    const takes = [];
    for (const { called, synced, levels } of p.recordings) {
      const mc = engine.buildMulticam({ ...synced, timelines: { ...synced.timelines, ...shape } }, { autoCut, levels });
      if (!mc.takes.length) notes.push(`${called}: no camera was in step with the sound, so it was left out.`);
      takes.push(...mc.takes);
    }
    if (takes.length) laid.push({ name: p.label, takes: nameTakes(p.label, takes) });
  }
  if (!laid.length) throw new Error(`There was nothing to put in it. ${notes.join(' ')}`);
  const dir = outDir || wholeProjectDir(filmed(project));
  const file = engine.freeProject(path.join(dir, engine.safeName(project.name)));
  fs.mkdirSync(dir, { recursive: true });
  writeWhole(file, packProject(exportPremiereProject({ ...shape, autoCut, takes: laid.flatMap((p) => p.takes) }, null, null, {
    blank: blankProject(file, year), target: file,
    project: { name: project.name, parts: laid, footage: all.map((r) => ({ result: r.synced.result, tl: r.synced.timelines })) },
  })));
  return { file, dir, parts: laid.length, takes: laid.reduce((n, p) => n + p.takes.length, 0), notes };
}

/**
 * A part's only take is called what the part is. More of them get their own names too: takes with no name are
 * numbered through the whole part, and two with the same name are told apart by a number.
 */
function nameTakes(part, takes) {
  if (takes.length === 1) return [{ ...takes[0], name: part, folder: part }];
  const used = new Map();
  return takes.map((t, i) => {
    if (/^Take \d+$/.test(t.name)) return { ...t, name: `${part} - Take ${i + 1}`, folder: `${part} - Take ${i + 1}` };
    const n = (used.get(t.name.toLowerCase()) || 0) + 1;
    used.set(t.name.toLowerCase(), n);
    const name = `${part} - ${t.name}${n > 1 ? ` (${n})` : ''}`;
    return { ...t, name, folder: name };
  });
}

module.exports = { exportWholeProject, wholeProjectDir, filmed };
