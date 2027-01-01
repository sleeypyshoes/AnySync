#!/usr/bin/env node
'use strict';
// AnySync with no window:   --sync <shoot folder> [--editors premiere,resolve,finalcut] [--premiere-year 2027] [--again] [--move "Wide=+3f"] [--keep] [--review 540] [--time]
//
// Writes one line of JSON at a time to standard output:
//   {"step":"sync","progress":0.4}                     and "paused":"multicam" while that app is recording
//   {"result":"ready","notes":[]}                      the last line: ready, check or stopped
//                                                    with --time, also how long it took and the memory used
//                                                    with --keep or --review, also "files", "tracks" and "review", the video
// Leaves with 0 for ready and check, 1 for stopped, 2 for a command it doesn't understand.
//
// --auto-cut also cuts the multicam timelines, changing camera in the pauses or as the live mix did.
// --no-multicam leaves them out.
//
// --project <file.json> [--premiere-year 2027]: a whole Studio project for the editors. The file holds
//   { project, flat, dir?, editors? }: the project and its edit laid out flat, as Studio's /api/sync/projects gives them, and where to
//   save. editors is as above, and all three without it. The last line then has "files", all that was made, and "premiere", the finished
//   Premiere project, or null when it could only be a timeline to import.
//
// --keep keeps the sync in a folder that isn't a shared shoot too, in its SYNCS folder, so that a later run starts from it.
// --review 540|720|1080 also makes the review video for producers and directors, of the tight timeline or, with
// --review-of full, of the whole day. Its progress has "left", the seconds still to go.
// --stop-file <path>: stops cleanly once there is a file there. Windows has no polite stop to send.
//
// Runs on plain Node, so a Raspberry Pi needs no Electron. The installed app takes the same
// options (src/main/main.js).
const fs = require('fs');
const os = require('os');
const path = require('path');

const USAGE = 'Use: --sync <shoot folder> [--editors premiere,resolve,finalcut|none] [--premiere-year 2027] [--again] [--move "<track or file>=<seconds, or frames like 3f>"] [--keep] [--review 540|720|1080] [--review-of tight|full] [--stop-file <path>] [--time]';

/** { folder, editors, multicam, autoCut, premiereYear, again, moves, keep, review, stopFile, time }, or null when --sync isn't among the arguments. Throws on a mistake. */
function readArgs(argv) {
  const at = argv.indexOf('--sync');
  if (at < 0) return null;
  const folder = argv[at + 1];
  if (!folder || folder.startsWith('--')) throw new Error(`Which folder? ${USAGE}`);
  const out = {
    folder, editors: undefined, multicam: !argv.includes('--no-multicam'), autoCut: argv.includes('--auto-cut'),
    again: argv.includes('--again'), time: argv.includes('--time'), keep: argv.includes('--keep'),
  };
  if (out.autoCut && !out.multicam && require('./engine/features').multicamOn()) throw new Error(`Auto cut is made in the multicam timelines, so it can't go with --no-multicam. ${USAGE}`);
  const ed = argv.indexOf('--editors');
  if (ed >= 0) {
    const { EDITORS } = require('./engine/shootjob');
    out.editors = argv[ed + 1] === 'none' ? [] : String(argv[ed + 1] || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (argv[ed + 1] !== 'none' && (!out.editors.length || out.editors.some((e) => !EDITORS.includes(e)))) throw new Error(`The editors are ${EDITORS.join(', ')} or none. ${USAGE}`);
  }
  const year = argv.indexOf('--premiere-year');
  if (year >= 0) {
    out.premiereYear = Number(argv[year + 1]);
    if (!require('./engine/projectfiles').isYear(out.premiereYear)) throw new Error(`Which Premiere? Give the year in its name, like 2027. ${USAGE}`);
  }
  out.moves = argv.flatMap((a, i) => (a === '--move' ? [require('./engine/moves').readMove(argv[i + 1])] : []));
  const after = (name) => { const i = argv.indexOf(name); return i < 0 ? undefined : String(argv[i + 1] || ''); };
  const size = after('--review'), of = after('--review-of');
  if (size !== undefined) {
    const { REVIEW_SIZES } = require('./engine/shootjob');
    if (!REVIEW_SIZES.includes(size)) throw new Error(`A review video is ${REVIEW_SIZES.join(', ')} high. ${USAGE}`);
    if (of !== undefined && of !== 'tight' && of !== 'full') throw new Error(`A review video is of the tight timeline or the full day. ${USAGE}`);
    out.review = { size, sequence: of || 'tight' };
  }
  out.stopFile = after('--stop-file');
  return out;
}

/** { file, premiereYear } for --project, or null when it isn't among the arguments. Throws on a mistake. */
function readProjectArgs(argv) {
  const at = argv.indexOf('--project');
  if (at < 0) return null;
  const file = argv[at + 1];
  if (!file || file.startsWith('--')) throw new Error('Which project? Use: --project <file.json> [--premiere-year 2027]');
  const rest = argv.filter((_, i) => i !== at && i !== at + 1);
  return { file, premiereYear: readArgs(['--sync', file, ...rest]).premiereYear };
}

/** Makes a whole project's files and returns the exit code. */
async function wholeProject({ file, premiereYear }, say, { cacheDir }) {
  const { exportProject } = require('./engine/wholeproject');
  let job;
  try { job = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch (_) { job = null; }
  if (!job || !job.project || !Array.isArray(job.project.parts) || !job.flat || !Array.isArray(job.flat.tracks)) { say({ result: 'stopped', notes: [`${file} isn't a project.`] }); return 2; }
  const wanted = job.editors || ['premiere', 'resolve', 'finalcut'];
  try {
    let last = '';
    const made = await exportProject(job.project, job.flat, {
      editors: Object.fromEntries(wanted.map((e) => [e, true])), dir: job.dir, premiereYear, cacheDir, appVersion: require('../package.json').version,
      onProgress: ({ stage, fraction }) => {
        const text = JSON.stringify({ step: stage, progress: Math.round((fraction || 0) * 100) / 100 });
        if (text !== last) { last = text; say(JSON.parse(text)); }
      },
    });
    say({ result: made.notes.length || made.missing.length ? 'check' : 'ready', notes: made.notes, missing: made.missing, files: made.files.map((f) => f.file), premiere: made.premiere, timeline: job.project.name });
    return 0;
  } catch (e) { say({ result: 'stopped', notes: [String((e && e.message) || e)] }); return 1; }
}

/** The folder open in AnySync's window on this machine, or null. */
function openShoot(dataDir) {
  try {
    const { pid, root } = JSON.parse(fs.readFileSync(path.join(dataDir, 'open-shoot.json'), 'utf8'));
    process.kill(pid, 0);   // throws when that AnySync is gone
    return root;
  } catch (e) { return null; }
}

/** Runs the job and returns the exit code. */
async function main(argv, { dataDir, cacheDir } = {}) {
  // whoever started this may have gone: the work is finished all the same
  const say = (o) => { try { fs.writeSync(1, JSON.stringify(o) + '\n'); } catch (_) { /* nobody is reading */ } };
  let args, whole;
  try { whole = readProjectArgs(argv); } catch (e) { say({ result: 'stopped', notes: [e.message] }); return 2; }
  if (whole) {
    try { os.setPriority(os.constants.priority.PRIORITY_BELOW_NORMAL); } catch (_) { /* somebody is waiting for this one, so not the lowest */ }
    return wholeProject(whole, say, { cacheDir });
  }
  try { args = readArgs(argv); if (!args) throw new Error(USAGE); }
  catch (e) { say({ result: 'stopped', notes: [e.message] }); return 2; }
  // the machine's other work comes first; ffmpeg inherits this
  try { os.setPriority(os.constants.priority.PRIORITY_LOW); } catch (_) { /* only slower for others */ }
  const stopper = new AbortController();
  for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => stopper.abort());
  if (args.stopFile) setInterval(() => { if (fs.existsSync(args.stopFile)) stopper.abort(); }, 500).unref();
  const began = Date.now();
  let last = '';
  const { runShoot } = require('./engine/shootjob');
  const r = await runShoot(args.folder, {
    ...args, cacheDir, signal: stopper.signal, appVersion: require('../package.json').version,
    openShoot: dataDir ? openShoot(dataDir) : null,
    onStep: ({ step, progress, paused, left }) => {
      const line = { step, progress: Math.round(progress * 100) / 100, ...(paused ? { paused } : {}) };
      const text = JSON.stringify(line);   // the time left changes all the time, and isn't news by itself
      if (text !== last) { last = text; say(left ? { ...line, left: Math.round(left) } : line); }
    },
  });
  const time = args.time ? {
    time: { seconds: Math.round((Date.now() - began) / 100) / 10, parts: r.timings || [], memoryMB: Math.round(process.resourceUsage().maxRSS / 1024) },
  } : {};
  const more = args.keep || args.review ? { files: r.files, tracks: r.tracks || [], review: r.review || null } : {};
  say({ result: r.result, notes: r.notes, ...more, ...time });
  return r.result === 'stopped' ? 1 : 0;
}

module.exports = { main, readArgs };

if (require.main === module && process.argv.includes('--no-window')) require('./main/main.js');   // the page, for Studio's window
else if (require.main === module) {
  const cache = process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache');
  main(process.argv.slice(2), { cacheDir: path.join(cache, 'anysync', 'fingerprints') }).then((code) => process.exit(code));
}
