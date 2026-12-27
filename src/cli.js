#!/usr/bin/env node
'use strict';
// AnySync with no window:   --sync <shoot folder> [--editors premiere,resolve,finalcut] [--premiere-year 2027] [--again] [--move "Wide=+3f"] [--time]
//
// Writes one line of JSON at a time to standard output:
//   {"step":"sync","progress":0.4}                     and "paused":"multicam" while that app is recording
//   {"result":"ready","notes":[]}                      the last line: ready, check or stopped
//                                                    with --time, also how long it took and the memory used
// Leaves with 0 for ready and check, 1 for stopped, 2 for a command it doesn't understand.
//
// --auto-cut also cuts the multicam timelines, changing camera in the pauses or as the live mix did.
// --no-multicam leaves them out.
//
// Runs on plain Node, so a Raspberry Pi needs no Electron. The installed app takes the same
// options (src/main/main.js).
const fs = require('fs');
const os = require('os');
const path = require('path');

const USAGE = 'Use: --sync <shoot folder> [--editors premiere,resolve,finalcut|none] [--premiere-year 2027] [--again] [--move "<track or file>=<seconds, or frames like 3f>"] [--time]';

/** { folder, editors, multicam, autoCut, premiereYear, again, moves, time }, or null when --sync isn't among the arguments. Throws on a mistake. */
function readArgs(argv) {
  const at = argv.indexOf('--sync');
  if (at < 0) return null;
  const folder = argv[at + 1];
  if (!folder || folder.startsWith('--')) throw new Error(`Which folder? ${USAGE}`);
  const out = {
    folder, editors: undefined, multicam: !argv.includes('--no-multicam'), autoCut: argv.includes('--auto-cut'),
    again: argv.includes('--again'), time: argv.includes('--time'),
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
  return out;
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
  const say = (o) => fs.writeSync(1, JSON.stringify(o) + '\n');
  let args;
  try { args = readArgs(argv); if (!args) throw new Error(USAGE); }
  catch (e) { say({ result: 'stopped', notes: [e.message] }); return 2; }
  // the machine's other work comes first; ffmpeg inherits this
  try { os.setPriority(os.constants.priority.PRIORITY_LOW); } catch (_) { /* only slower for others */ }
  const stopper = new AbortController();
  for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => stopper.abort());
  const began = Date.now();
  let last = '';
  const { runShoot } = require('./engine/shootjob');
  const r = await runShoot(args.folder, {
    ...args, cacheDir, signal: stopper.signal, appVersion: require('../package.json').version,
    openShoot: dataDir ? openShoot(dataDir) : null,
    onStep: ({ step, progress, paused }) => {
      const line = { step, progress: Math.round(progress * 100) / 100, ...(paused ? { paused } : {}) };
      const text = JSON.stringify(line);
      if (text !== last) { last = text; say(line); }
    },
  });
  const time = args.time ? {
    time: { seconds: Math.round((Date.now() - began) / 100) / 10, parts: r.timings || [], memoryMB: Math.round(process.resourceUsage().maxRSS / 1024) },
  } : {};
  say({ result: r.result, notes: r.notes, ...time });
  return r.result === 'stopped' ? 1 : 0;
}

module.exports = { main, readArgs };

if (require.main === module && process.argv.includes('--no-window')) require('./main/main.js');   // the page, for Studio's window
else if (require.main === module) {
  const cache = process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache');
  main(process.argv.slice(2), { cacheDir: path.join(cache, 'anysync', 'fingerprints') }).then((code) => process.exit(code));
}
