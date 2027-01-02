'use strict';
// A whole project of GORILLAGEAR Studio's as one Premiere project: every part has a timeline of
// its own, cut from its own multicams, and one more holds the parts in order. A part holds the takes
// that were kept, as its own edit does, and all of every take where nothing was chosen. The parts and
// their recordings come from Studio (src/main/studio.js, or src/cli.js); each recording is a shoot folder with
// its sync kept in it, and one that was never synced is synced first.
const fs = require('fs');
const path = require('path');
const engine = require('./index');
const { runShoot } = require('./shootjob');
const { readSync } = require('./syncfile');
const { rateInfo } = require('./timeline');
const { writeWhole } = require('./jobs');
const { editFolder, exportJoined } = require('./joined');
const { multicamOn } = require('./features');
const { blankProject, packProject, yearFor, contentsOf, whereProjectGoes, noteProjects } = require('./projectfiles');
const { exportPremiereProject, CAN_WRITE } = require('./export-premiere-project');
const { keptCuts, keptSound, keyOf } = require('./keptcuts');
const { probePaths } = require('./scan');

const GAP_SECONDS = 10;   // left for a part that isn't filmed yet, as in Studio's own edit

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

/** The folders of the project's recordings that are here, in the order of its parts. */
const foldersOf = (project) => project.parts.flatMap((p) => p.recordings.map((r) => r.dir)).filter(Boolean);
/** Whether the multicam project can be made for the Premiere used here. */
const canMake = (premiereYear) => CAN_WRITE.includes(yearFor(premiereYear));

/**
 * project: { name, parts: [{ name, number, kind, recordings: [{ name, started, dir, pictures }] }] }, as Studio gives it.
 * options:
 *   flat          the project's edit as Studio lays it out (src/main/studio.js), for the takes that were kept
 *   autoCut       cut a recording with no edit of its own between its cameras (default: true); without it each take is one long clip
 *   premiereYear  the Premiere the person edits with (default: worked out)
 *   outDir        where to save it (default: editFolder)
 *   cacheDir, appVersion
 *   onProgress    gets { stage, detail, fraction }
 * Returns { file, dir, parts, takes, notes: [text] }: notes say what was left out, and why.
 */
async function exportWholeProject(project, { flat = null, autoCut = true, premiereYear, outDir, cacheDir, appVersion, onProgress = () => {} } = {}) {
  const year = yearFor(premiereYear);
  if (!CAN_WRITE.includes(year)) throw new Error(`The whole project can only be made with multicams for Premiere ${CAN_WRITE.join(' or ')}. For another one, import the .xml.`);
  const notes = [], parts = [], count = foldersOf(project).length;
  if (!count) throw new Error('None of this project\'s filming is on this computer.');
  let done = 0;
  for (const p of project.parts) {
    const label = `${numbered(p) ? '' : `${p.number}. `}${p.name}${p.kind === 'freestyle' && !/freestyle/i.test(p.name) ? ' (freestyle)' : ''}`, recordings = [];
    if (!p.recordings.length) notes.push(`${label} isn't filmed yet, so there is a gap for it.`);
    for (const r of [...p.recordings].sort((a, b) => (typeof a.started === 'number' ? a.started - b.started : String(a.started).localeCompare(String(b.started))))) {
      const called = `${label}, ${r.name || 'a recording'}`;
      if (!r.dir) { notes.push(`${called}: not on this computer.`); continue; }
      if (!r.pictures) { recordings.push({ called, dir: r.dir }); done++; continue; }
      const say = (stage, part) => onProgress({ stage, detail: called, fraction: (done + part) / count });
      say('Reading the recordings', 0);
      const read = async () => readSync(r.dir, (await engine.scanFolder(r.dir)).files);
      let saved = await read();
      if (!saved) {
        const job = await runShoot(r.dir, { editors: [], cacheDir, appVersion, onStep: (s) => say('Lining up a recording that wasn\'t yet', s.progress || 0) });
        if (job.result === 'stopped') { notes.push(`${called}: couldn't be synced. ${job.notes[job.notes.length - 1]}`); done++; continue; }
        saved = await read();
      }
      done++;
      if (!saved) { notes.push(`${called}: its sync couldn't be kept in its folder.`); continue; }
      recordings.push({ called, dir: r.dir, synced: engine.applyEdits(saved.synced, { removed: saved.removed }) });
    }
    parts.push({ label, recordings });
  }
  const filmed = parts.flatMap((p) => p.recordings).filter((r) => r.synced);
  if (!filmed.length) throw new Error(`There was nothing to put in it. ${notes.join(' ')}`);

  const shape = shapeOf(filmed.map((r) => r.synced)), { fps } = shape.rate;
  const laid = [], footage = filmed.map((r) => ({ result: r.synced.result, tl: r.synced.timelines }));
  for (const p of parts) {
    const takes = [], pieces = [];
    let lengthF = 0;
    const add = (made) => { pieces.push(...made.pieces.map((x) => ({ ...x, at: x.at + lengthF, ...(x.take == null ? {} : { take: x.take + takes.length }) }))); lengthF += made.lengthF; };
    for (const { called, dir, synced } of p.recordings) {
      if (!synced) {
        const sound = await soundAlone(flat, dir, fps);
        if (!sound) { notes.push(`${called}: sound only, and not edited yet, so it isn't in there.`); continue; }
        footage.push(sound.footage);
        add(sound);
        continue;
      }
      const build = (options) => engine.buildMulticam({ ...synced, timelines: { ...synced.timelines, ...shape } }, options);
      let mc = build({});
      if (!mc.takes.length) { notes.push(`${called}: no camera was in step with the sound, so it was left out.`); continue; }
      const kept = keptCuts(flat, dir, mc.takes, synced.result.clips, fps);
      if (kept) {
        if (kept.black) notes.push(`${called}: no camera has a picture for ${seconds(kept.black / fps)} of its edit.`);
        if (kept.lost) notes.push(`${called}: ${seconds(kept.lost / fps)} of its edit couldn't be found in its sync, so there is a gap: ${kept.lostAt.slice(0, 3).map((x) => `${clock((x.at + lengthF) / fps)} into the part, where ${x.files.join(' and ')} plays`).join('; ')}.`);
        add(kept);
      } else {
        const levels = autoCut ? await engine.multicamLevels(synced, { cacheDir, onProgress: (n, total) => onProgress({ stage: 'Finding the pauses for auto cut', detail: called, fraction: n / total }) }) : null;
        mc = build({ autoCut, levels });
        notes.push(`${called}: it has no edit of its own, so every take is there in full.`);
        let at = 0;
        const whole = [];
        mc.takes.forEach((t, take) => { whole.push(...t.shots.map((s) => ({ take, at: at + s.startF - t.startF, startF: s.startF, endF: s.endF, camera: s.camera, clip: s.clip }))); at += t.endF - t.startF; });
        add({ pieces: whole, lengthF: at });
      }
      takes.push(...mc.takes);
    }
    laid.push(pieces.length ? { name: p.label, takes: nameTakes(p.label, takes), pieces, lengthF } : { gap: Math.round(GAP_SECONDS * fps) });
  }
  const full = laid.filter((p) => !p.gap);
  if (!full.length) throw new Error(`There was nothing to put in it. ${notes.join(' ')}`);
  onProgress({ stage: 'Writing the Premiere project', detail: '', fraction: 1 });
  const dir = outDir || editFolder(foldersOf(project));
  const name = path.join(dir, engine.safeName(project.name)), noteDir = path.join(dir, 'AnySync');
  const make = (target) => exportPremiereProject({ ...shape, autoCut, takes: full.flatMap((p) => p.takes) }, null, null, {
    blank: blankProject(target, year), target, project: { name: project.name, parts: laid, footage },
  });
  // as for a single shoot (index.js): one AnySync made that nobody saved is set aside, and one that may hold an edit stays
  const xml = make(`${name}.prproj`), contents = contentsOf(xml), { file, same, replaces } = whereProjectGoes(name, noteDir, contents);
  if (!same) {
    const packed = packProject(file === `${name}.prproj` ? xml : make(file));
    fs.mkdirSync(dir, { recursive: true });
    if (replaces) {
      const older = path.join(dir, 'Older exports', engine.stamp());
      fs.mkdirSync(older, { recursive: true });
      fs.renameSync(file, path.join(older, path.basename(file)));
    }
    writeWhole(file, packed);
    noteProjects(noteDir, [file], new Map([[file, contents]]));
  }
  return { file, dir, parts: full.length, takes: full.reduce((n, p) => n + p.takes.length, 0), notes };
}

/**
 * All the files of a whole project: for Premiere a finished project, where one can be made, and always the joined timeline to
 * import (joined.js), so there is one to fall back on.
 *   editors   { premiere, resolve, finalcut }
 *   dir       where to save them (default: editFolder); proxies, for Final Cut; and the options of exportWholeProject
 * Returns { dir, premiere: the finished project or null, files: [{ file, editors }], missing: [paths], notes }.
 */
async function exportProject(project, flat, { editors, dir, proxies, onProgress = () => {}, ...options }) {
  const folders = foldersOf(project);
  if (!folders.length) throw new Error('None of this project\'s recordings are on this computer.');
  const to = dir || editFolder(folders);
  const joined = await exportJoined(flat, to, { editors, proxies, onProgress: (n, total) => onProgress({ stage: 'Reading the footage', detail: `${n} of ${total}`, fraction: n / total }) });
  const notes = [];
  let premiere = null;
  if (editors.premiere && multicamOn() && canMake(options.premiereYear) && project.parts.some((p) => p.recordings.some((r) => r.dir && r.pictures))) {
    try {
      const made = await exportWholeProject(project, { ...options, flat, outDir: to, onProgress });
      premiere = made.file;
      notes.push(...made.notes);
    } catch (e) { notes.push(`The Premiere project couldn't be made, so there is only the .xml. ${(e && e.message) || e}`); }
  }
  return { ...joined, premiere, files: [...(premiere ? [{ file: premiere, editors: ['premiere'] }] : []), ...joined.files], notes };
}

/** Whether a part's own name has its number in it already, as "Part 1 BATS" and "1. Intro" do. */
const numbered = (p) => new RegExp(`^(part\\s*)?0*${p.number}(?!\\d)`, 'i').test(p.name.trim());
const clock = (n) => `${Math.floor(n / 60)}:${String(Math.floor(n % 60)).padStart(2, '0')}`;
const seconds = (n) => (n < 1 ? 'less than a second' : `${Math.round(n)} second${Math.round(n) === 1 ? '' : 's'}`);

/** A voiceover's edit, made of its files: { pieces, lengthF, footage }, or null when it has none. */
async function soundAlone(flat, dir, fps) {
  const kept = keptSound(flat, dir, fps);
  if (!kept) return null;
  const { clips } = await probePaths([...new Set(kept.pieces.map((p) => p.path))]);
  const files = new Map(clips.filter((c) => c.hasAudio).map((c) => [keyOf(c.path), { ...c, deviceId: 'voice' }]));
  const pieces = kept.pieces.filter((p) => files.has(keyOf(p.path))).map((p) => ({ at: p.at, inF: p.inF, lengthF: p.lengthF, sound: files.get(keyOf(p.path)) }));
  return pieces.length ? { pieces, lengthF: kept.lengthF, footage: { result: { clips: [...files.values()] }, tl: { tracks: [{ deviceId: 'voice', name: 'Voiceover', hasVideo: false }] } } } : null;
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

module.exports = { exportProject, exportWholeProject };
