'use strict';
// What is said in a file, in seconds from its start. From the notes PiPrompter leaves in its shoots, whose words are
// the script's, or else made out by one of PiPrompter's speech engines: quick and accurate work on this computer, and
// online (AssemblyAI) uploads the sound and costs money, so it is only used when the person chose it.
//
// What the recogniser hears is kept in the shared Studio folder, so AnySync and GORILLAGEAR Studio never listen to a
// file twice between them. Studio reads and writes the same files (internal/shoots/hear.go there).
//
// A line is { words: [[word, from, to, how sure]], heard, bare }: bare words have no capitals or full stops.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const readline = require('readline');
const { studioDir } = require('./busy');
const { isShoot, folderIn } = require('./shootfolder');
const { writeWhole } = require('./jobs');

const readText = (f) => { try { return fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, ''); } catch (_) { return ''; } };
const readJson = (f) => { try { return JSON.parse(readText(f)); } catch (_) { return null; } };
const same = (a, b) => a.toLowerCase() === b.toLowerCase();
const goodWords = (list) => (Array.isArray(list) ? list : [])
  .filter((w) => Array.isArray(w) && typeof w[0] === 'string' && w[0].trim() && Number.isFinite(w[1]) && Number.isFinite(w[2]))
  .map((w) => [w[0].trim(), w[1], Math.max(w[1], w[2]), Number.isFinite(w[3]) ? w[3] : 1]);

/** The lines PiPrompter noted for one of its own long recordings, whichever version of the sound this is. */
function noted(media) {
  let root = path.dirname(media);
  for (let up = 0; up < 6 && !isShoot(root); up++) root = path.dirname(root);
  if (!isShoot(root)) return [];
  const session = path.join(folderIn(root, 'misc') || root, 'Session');
  let own = path.basename(media);
  for (const [name, versions] of Object.entries(readJson(path.join(session, 'sound files.json')) || {})) {
    if (versions && Object.values(versions).some((v) => typeof v === 'string' && same(v, path.basename(media)))) own = name;
  }
  own = own.replace(/^clean_/, '').replace(/^enhanced_/, '');
  let files = [];
  try { files = fs.readdirSync(session).filter((n) => /^lines_.*\.jsonl$/.test(n)).sort(); } catch (_) { return []; }
  const lines = [];
  for (const row of files.flatMap((n) => readText(path.join(session, n)).split('\n'))) {
    let t;
    try { t = JSON.parse(row); } catch (_) { continue; }
    if (!t || typeof t.master !== 'string' || !Number.isFinite(t.masterAt) || !same(t.master.split(/[\\/]/).pop(), own)) continue;
    const began = t.masterAt + (Number(t.audioLead) || 0);
    const words = goodWords(t.words).map(([w, from, to]) => [w, began + from / 1000, began + to / 1000, 1]);
    if (words.length) lines.push({ words, heard: false });
  }
  return lines.sort((a, b) => a.words[0][1] - b.words[0][1]);
}

/** Where a file's words are kept. Its name, size and time say which file it is, so it may be moved. */
function keptAt(media, dir = studioDir()) {
  const s = fs.statSync(media, { bigint: true });
  const sum = crypto.createHash('sha256').update(`${path.basename(media)}\n${s.size}\n${s.mtimeNs}`).digest('hex');
  return path.join(dir, 'heard', `${sum.slice(0, 32)}.json`);
}

/** What is known of a file's words without listening to it, or null. The quick engine never replaces what a better one heard. */
function known(media, dir, engine = 'quick') {
  const lines = noted(media);
  if (lines.length) return lines;
  let kept = null;
  try { kept = readJson(keptAt(media, dir)); } catch (_) { /* the file isn't there */ }
  return kept && Array.isArray(kept.words) && (engine === 'quick' || engine === (kept.engine || 'quick')) ? kept.words.map((w) => ({ words: goodWords(w), heard: true, bare: (kept.engine || 'quick') === 'quick' })).filter((l) => l.words.length) : null;
}

/** How to start PiPrompter's program for listening to a file. One from before it had it would open its window. */
function listener(dir = studioDir(), engine = 'quick') {
  const app = readJson(path.join(dir, 'apps', 'piprompter.json'));
  const launch = app && Array.isArray(app.launch) ? app.launch.filter((a) => typeof a === 'string') : [];
  if (!launch.length || !fs.existsSync(launch[0])) throw new Error('Subtitles need PiPrompter on this computer, to listen to the sound. It comes with GORILLAGEAR Studio.');
  if (!app.provides || !app.provides['hear.file'] || (engine !== 'quick' && !(app.provides['hear.file'] >= 2))) throw new Error('The PiPrompter on this computer is too old to listen to sound files. Update it and try again.');
  return [...launch, '-m', 'autocue.hear'];
}

/** Runs that program, with onSaid getting each thing it says. Resolves when it says it is done, and throws what it says went wrong. */
async function run(what, onSaid, { dir, gate, engine, onStop } = {}) {
  const [program, ...args] = listener(dir, engine);
  const proc = spawn(program, [...args, ...what], { stdio: [onStop ? 'pipe' : 'ignore', 'pipe', 'ignore'], windowsHide: true });
  if (gate) gate.track(proc);
  if (onStop) { proc.stdin.on('error', () => {}); onStop(() => proc.stdin.end()); }
  const over = new Promise((resolve) => { proc.on('error', resolve); proc.on('close', resolve); });
  let done = false, wrong = '';
  for await (const row of readline.createInterface({ input: proc.stdout })) {
    let said;
    try { said = JSON.parse(row); } catch (_) { continue; }
    if (!said) continue;
    if (said.error) wrong = String(said.error);
    if (said.done) done = true;
    onSaid(said);
  }
  await over;
  if (!done) throw new Error(wrong || 'PiPrompter stopped before the end');
}

/**
 * Listens to a file with one of the engines and keeps its words. onAt gets the seconds done so far. onStop gets a way to
 * stop the online engine politely, so that it takes the recording off the service before it ends.
 */
async function listen(media, { dir, gate, engine = 'quick', onAt = () => {}, onStop } = {}) {
  const keep = keptAt(media, dir), words = [];
  await run(engine === 'quick' ? [media] : [media, engine], (said) => {
    if (Array.isArray(said.words)) words.push(said.words);
    if (Number.isFinite(said.at)) onAt(said.at);
  }, { dir, gate, engine, onStop: engine === 'online' ? onStop : null });
  writeWhole(keep, JSON.stringify({ media, engine, words }));
  return known(media, dir, engine) || [];
}

/** The engines this computer has: [{ id, ready, mb }], or none without a PiPrompter that can listen. */
async function engines(dir) {
  try { listener(dir); } catch (_) { return []; }
  try { listener(dir, 'accurate'); } catch (_) { return [{ id: 'quick', ready: true }]; }
  let list = [];
  try { await run(['--engines'], (said) => { if (Array.isArray(said.engines)) list = said.engines; }, { dir }); } catch (_) { /* it says no more than the list */ }
  return list.filter((e) => e && typeof e.id === 'string');
}

/** Downloads the accurate engine. onPart gets 0 to 1. */
const getAccurate = ({ dir, gate, onPart = () => {} } = {}) => run(['--get', 'accurate'], (said) => { if (Number.isFinite(said.part)) onPart(said.part); }, { dir, gate, engine: 'accurate' });

module.exports = { noted, known, listen, engines, getAccurate, listener, keptAt };
