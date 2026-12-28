'use strict';
// Subtitle files that match the synced timelines: one .srt for Tight and one for Full day, to put at the start of each.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const heard = require('./heard');
const { lesserVersions } = require('./soundversions');
const { loadLevels } = require('./levels');
const { whose, loudness, onlyTheirOwn } = require('./whosaid');
const { studioDir } = require('./busy');
const { Gate, Meter, writeWhole } = require('./jobs');

const LETTERS = 84;      // two lines of 42
const GAP = 0.7;         // a silence this long ends one
const STAYS = 0.25;      // and how long it stays after its last word
const SHORTEST = 0.1;
const UNSURE = 0.6;      // a word the engine was less sure of than this is worth a look
const UMS = new Set(['um', 'uh', 'er', 'erm', 'ah', 'mm', 'hmm', 'uhm']);      // nobody wants to read these. PiPrompter's subtitles.py has the same
const WORTH = 0.5;       // a shorter piece isn't worth listening to a file for

/**
 * Whose sound is listened to when: the best track there is at each moment, so nothing is written twice. That is the
 * one that was asked for, then one with a script's words, then recorders, then cameras, the one with the most sound first.
 * Where people have a recording each, all of theirs are listened to, and the rest only while none of them runs. With a
 * guest and nothing of the host's own from the call, the host is whoever the best of the others belongs to.
 * Returns [{ clip, at, from, to, who }]: at in seconds on the timeline, from and to in the clip.
 */
function pickSound(seq, fps, first = null, scripted = () => false) {
  const sound = seq.items.filter((it) => it.clip.hasAudio !== false && (it.clip.kind !== 'video' || it.clip.audioChannels));
  const lesser = lesserVersions(sound.map((it) => it.clip.path));
  const tracks = new Map();
  for (const it of sound) {
    if (!tracks.has(it.deviceId)) tracks.set(it.deviceId, { id: it.deviceId, items: [], frames: 0, camera: false, lesser: true, scripted: false, person: whose(it.clip.path) });
    const t = tracks.get(it.deviceId);
    t.items.push(it);
    t.frames += it.durF;
    if (it.clip.kind === 'video') t.camera = true;
    if (!lesser.has(it.clip.path)) t.lesser = false;
    if (!t.scripted && scripted(it.clip.path)) t.scripted = true;
  }
  const call = (t) => !!t.person && t.person.part === 'call';
  const order = [...tracks.values()].sort((a, b) => call(a) - call(b) || (b.id === first) - (a.id === first) || b.scripted - a.scripted || a.camera - b.camera || a.lesser - b.lesser || b.frames - a.frames);
  const people = order.filter((t) => t.person && t.person.who);
  if (people.some((t) => t.person.part === 'guest') && !people.some((t) => t.person.part === 'host')) {
    const host = order.find((t) => !t.person);
    if (host) { host.person = { who: 'Host', part: 'host' }; people.push(host); }
  }
  const taken = [], pieces = [];
  for (const t of [...order.filter((x) => people.includes(x)), ...order.filter((x) => !people.includes(x))]) {
    const mine = [], who = people.includes(t) ? t.person.who : '';
    for (const it of t.items) {
      const start = it.startF / fps, end = (it.startF + it.durF) / fps;
      let free = [[start, end]];
      for (const [a, b, whom] of taken) if (!who || whom === who) free = free.flatMap(([s, e]) => (b <= s || a >= e ? [[s, e]] : [[s, a], [b, e]].filter(([x, y]) => y > x)));
      for (const [s, e] of free) if (e - s >= WORTH) pieces.push({ clip: it.clip, at: s, from: it.inSec + s - start, to: it.inSec + e - start, who });
      mine.push([start, end, who]);
    }
    taken.push(...mine);
  }
  return pieces.sort((a, b) => a.at - b.at);
}

/**
 * Subtitles for the pieces: [{ start, end, text }] in seconds on the timeline. linesOf gives what is said in a file.
 *   options.loud    loud(piece, start, end), so that nobody is given what their microphone heard of somebody else
 *   options.names   says who is speaking whenever that changes, where it is known
 */
function cues(pieces, linesOf, { loud = () => null, names = true } = {}) {
  const lines = [];
  for (const p of pieces) {
    for (const line of linesOf(p.clip.path) || []) {
      const said = line.words.filter(([word]) => !UMS.has(word.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')));
      // a word belongs to the piece its middle is in
      const words = said.filter(([, a, b]) => (a + b) / 2 >= p.from && (a + b) / 2 < p.to).map(([word, a, b, sure]) => {
        let text = word;
        if (line.bare && /^i('|$)/.test(text)) text = 'I' + text.slice(1);              // the quick engine has no capitals
        if (line.bare && word === said[0][0] && a === said[0][1]) text = text[0].toUpperCase() + text.slice(1);
        return { word, text, sure, piece: p, start: p.at + Math.max(a, p.from) - p.from, end: p.at + Math.min(b, p.to) - p.from };
      });
      if (words.length) lines.push(words);
    }
  }
  const several = new Set(pieces.map((p) => p.who).filter(Boolean)).size > 1;
  const kept = several ? new Set(onlyTheirOwn(lines.flat(), loud)) : null;
  const out = [];
  for (const words of lines) {
    let now = null;
    for (const w of words) {
      if (kept && !kept.has(w)) continue;
      if (now && w.start - now.last <= GAP && now.text.length + 1 + w.text.length <= LETTERS) { now.text += ' ' + w.text; now.last = w.end; } else { now = { start: w.start, last: w.end, text: w.text, who: w.piece.who || '', unsure: [] }; out.push(now); }
      if (w.sure < UNSURE) now.unsure.push(w.word);
    }
  }
  out.sort((a, b) => a.start - b.start);
  const shown = [];
  let speaking = '';
  for (const c of out) {
    const before = shown[shown.length - 1];
    const text = several && names && c.who && c.who !== speaking ? `${c.who}: ${c.text}` : c.text;
    if (c.who) speaking = c.who;
    // two people at once share a subtitle: one after the other would cut the first short
    if (before && before.who !== c.who && c.start < before.last - SHORTEST && !before.shared) Object.assign(before, { text: `${before.text}\n${text}`, last: Math.max(before.last, c.last), unsure: [...before.unsure, ...c.unsure], shared: true });
    else shown.push({ ...c, text });
  }
  return shown.map((c, i) => ({ start: c.start, end: Math.min(c.last + STAYS, i + 1 < shown.length ? shown[i + 1].start : Infinity), text: c.text, unsure: c.unsure }))
    .filter((c) => c.end - c.start >= SHORTEST);
}

/** How loud each piece is at a moment, measured where people have a recording each. One that can't be read says null. */
async function loudOf(pieces, gate) {
  const known = new Map();
  for (const file of new Set(pieces.filter((p) => p.who).map((p) => p.clip.path))) {
    try { const levels = await loadLevels(file, null, gate); if (levels.length) known.set(file, loudness(levels)); } catch (_) { /* told apart by the words alone */ }
  }
  return (p, start, end) => { const at = known.get(p.clip.path); return at ? at(p.from + start - p.at, p.from + end - p.at) : null; };
}

/** Tells GORILLAGEAR Studio of a subtitle file, so that a connected AI can be asked to check it. */
function tellStudio(dir, file, about) {
  try { writeWhole(path.join(dir, 'subtitles', `${crypto.createHash('sha256').update(file).digest('hex').slice(0, 32)}.json`), JSON.stringify({ file, made: new Date().toISOString(), ...about })); } catch (_) { /* Studio does without */ }
}

function srt(list) {
  const p = (n, w = 2) => String(n).padStart(w, '0');
  const time = (s) => { const ms = Math.round(s * 1000); return `${p(Math.floor(ms / 3600000))}:${p(Math.floor(ms / 60000) % 60)}:${p(Math.floor(ms / 1000) % 60)},${p(ms % 1000, 3)}`; };
  return list.map((c, i) => `${i + 1}\r\n${time(c.start)} --> ${time(c.end)}\r\n${c.text.replace(/\n/g, '\r\n')}\r\n\r\n`).join('');
}

/**
 * Listens to what isn't known yet and writes the subtitle files.
 *   options.files    { tight: path, full: path }: where each goes
 *   options.first    the id of the track to listen to first (default: worked out)
 *   options.engine   'quick', 'accurate' (downloaded first if it isn't here) or 'online' (uploads the sound); default quick
 *   options.names    says who is speaking, where people have a recording each (default true)
 *   options.name     the shoot's name
 *   options.studio   the shared Studio folder (default: this computer's)
 * Events: getting { fraction }, progress { fraction, file, etaSeconds }, paused, resumed. Returns { promise, cancel, pause, resume }.
 */
function makeSubtitles(timelines, options, onEventRaw = () => {}) {
  const gate = new Gate();
  let cancelled = false, stopOnline = null;
  const onEvent = (ev) => { try { onEventRaw(ev); } catch (_) { /* a listener must never stop the job */ } };
  const stopIfAsked = () => { if (cancelled) throw new Error('cancelled'); };
  const promise = (async () => {
    const t0 = Date.now(), fps = timelines.rate.fps, dir = options.studio || studioDir(), engine = options.engine || 'quick';
    const notes = new Map();
    const scripted = (f) => { if (!notes.has(f)) notes.set(f, heard.noted(f).length > 0); return notes.get(f); };
    const sequences = timelines.sequences.filter((s) => options.files[s.key]).map((s) => ({ name: s.name, file: options.files[s.key], pieces: pickSound(s, fps, options.first, scripted) }));
    const clips = new Map(sequences.flatMap((s) => s.pieces.map((p) => [p.clip.path, p.clip])));
    const lines = new Map(), missed = [];
    for (const file of clips.keys()) { const was = heard.known(file, dir, engine); if (was) lines.set(file, was); }
    const todo = [...clips.values()].filter((c) => !lines.has(c.path));
    if (todo.length) heard.listener(dir, engine);      // says what is missing before anything is begun
    if (todo.length && engine === 'accurate' && !(await heard.engines(dir)).some((e) => e.id === engine && e.ready)) {
      onEvent({ type: 'getting', fraction: 0 });
      try { await heard.getAccurate({ dir, gate, onPart: (fraction) => onEvent({ type: 'getting', fraction }) }); }
      catch (e) { stopIfAsked(); throw new Error(`The accurate engine couldn't be downloaded: ${e.message}`); }
      stopIfAsked();
    }
    const began = gate.activeMs(t0);
    const total = todo.reduce((s, c) => s + c.duration, 0), meter = new Meter(total);
    let done = 0;
    for (const c of todo) {
      const tell = (at) => { const d = done + Math.min(at, c.duration); onEvent({ type: 'progress', fraction: total ? d / total : 1, file: path.basename(c.path), etaSeconds: meter.update(d, gate.activeMs(t0) - began).etaSeconds, paused: gate.paused }); };
      await gate.wait();
      stopIfAsked();
      tell(0);
      try { lines.set(c.path, await heard.listen(c.path, { dir, gate, engine, onAt: tell, onStop: (stop) => { stopOnline = stop; } })); }
      catch (e) { stopIfAsked(); missed.push({ name: path.basename(c.path), problem: e.message }); }
      stopOnline = null;
      done += c.duration;
    }
    stopIfAsked();
    const files = [];
    let count = 0;
    for (const s of sequences) {
      const several = new Set(s.pieces.map((p) => p.who).filter(Boolean)).size > 1;
      const list = cues(s.pieces, (f) => lines.get(f), { names: options.names !== false, loud: several ? await loudOf(s.pieces, gate) : undefined });
      stopIfAsked();
      if (!list.length) continue;
      if (fs.existsSync(s.file) && options.older) {
        try { fs.mkdirSync(options.older, { recursive: true }); fs.renameSync(s.file, path.join(options.older, path.basename(s.file))); } catch (_) { /* overwritten instead */ }
      }
      writeWhole(s.file, srt(list));
      files.push(s.file);
      tellStudio(dir, s.file, { name: options.name || '', timeline: s.name, engine, unsure: list.map((c, i) => [i + 1, ...c.unsure]).filter((u) => u.length > 1) });
      count = Math.max(count, list.length);
    }
    if (!files.length) throw new Error(missed.length ? `${missed[0].name}: ${missed[0].problem}` : 'no speech was heard');
    const guessed = [...lines.values()].some((l) => l.some((x) => x.heard));
    const summary = { files, count, missed, heard: guessed, engine, ms: Date.now() - t0 };
    onEvent({ type: 'done', summary });
    return summary;
  })();
  return {
    promise,
    cancel: () => {
      cancelled = true;
      if (!stopOnline) { gate.stop(); return; }
      gate.release();
      stopOnline();                                            // it takes the recording off the service first
      setTimeout(() => gate.stop(), 20000).unref();
    },
    pause: async () => { const ok = await gate.pause(); if (ok) onEvent({ type: 'paused' }); return ok; },
    resume: async () => { const ok = await gate.resume(); if (ok) onEvent({ type: 'resumed' }); return ok; },
  };
}

module.exports = { makeSubtitles, pickSound, cues, srt };
