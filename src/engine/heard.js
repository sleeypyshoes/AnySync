'use strict';
// What is said in a file, in seconds from its start. From the notes PiPrompter leaves in its shoots, whose words are
// the script's, or else made out by PiPrompter's speech recogniser on this computer. Nothing is sent anywhere.
//
// What the recogniser hears is kept in the shared Studio folder, so AnySync and GORILLAGEAR Studio never listen to a
// file twice between them. Studio reads and writes the same files (internal/shoots/hear.go there).
//
// A line is { words: [[word, from, to]], heard }.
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
  .map((w) => [w[0].trim(), w[1], Math.max(w[1], w[2])]);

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
    const words = goodWords(t.words).map(([w, from, to]) => [w, began + from / 1000, began + to / 1000]);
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

/** What is known of a file's words without listening to it, or null. */
function known(media, dir) {
  const lines = noted(media);
  if (lines.length) return lines;
  let kept = null;
  try { kept = readJson(keptAt(media, dir)); } catch (_) { /* the file isn't there */ }
  return kept && Array.isArray(kept.words) ? kept.words.map((w) => ({ words: goodWords(w), heard: true })).filter((l) => l.words.length) : null;
}

/** How to start PiPrompter's program for listening to a file. One from before it had it would open its window. */
function listener(dir = studioDir()) {
  const app = readJson(path.join(dir, 'apps', 'piprompter.json'));
  const launch = app && Array.isArray(app.launch) ? app.launch.filter((a) => typeof a === 'string') : [];
  if (!launch.length || !fs.existsSync(launch[0])) throw new Error('Subtitles need PiPrompter on this computer, to listen to the sound. It comes with GORILLAGEAR Studio.');
  if (!app.provides || !app.provides['hear.file']) throw new Error('The PiPrompter on this computer is too old to listen to sound files. Update it and try again.');
  return [...launch, '-m', 'autocue.hear'];
}

/** Listens to a file and keeps its words. onAt gets the seconds done so far. */
async function listen(media, { dir, gate, onAt = () => {} } = {}) {
  const [program, ...args] = listener(dir), keep = keptAt(media, dir);
  const proc = spawn(program, [...args, media], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  if (gate) gate.track(proc);
  const over = new Promise((resolve) => { proc.on('error', resolve); proc.on('close', resolve); });
  const words = [];
  let done = false, wrong = '';
  for await (const row of readline.createInterface({ input: proc.stdout })) {
    let said;
    try { said = JSON.parse(row); } catch (_) { continue; }
    if (!said) continue;
    if (said.error) wrong = String(said.error);
    if (said.done) done = true;
    if (Array.isArray(said.words)) words.push(said.words);
    if (Number.isFinite(said.at)) onAt(said.at);
  }
  await over;
  if (!done) throw new Error(wrong || 'PiPrompter stopped before the end');
  writeWhole(keep, JSON.stringify({ media, words }));
  return known(media, dir) || [];
}

module.exports = { noted, known, listen, listener, keptAt };
