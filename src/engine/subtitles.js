'use strict';
// Subtitle files that match the synced timelines: one .srt for Tight and one for Full day, to put at the start of each.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const heard = require('./heard');
const { lesserVersions } = require('./soundversions');
const { studioDir } = require('./busy');
const { Gate, Meter, writeWhole } = require('./jobs');

const LETTERS = 84;      // two lines of 42
const GAP = 0.7;         // a silence this long ends one
const STAYS = 0.25;      // and how long it stays after its last word
const SHORTEST = 0.1;
const UNSURE = 0.6;      // a word the engine was less sure of than this is worth a look
const WORTH = 0.5;       // a shorter piece isn't worth listening to a file for

/**
 * Whose sound is listened to when: the best track there is at each moment, so nothing is written twice. That is the
 * one that was asked for, then one with a script's words, then recorders, then cameras, the one with the most sound first.
 * Returns [{ clip, at, from, to }]: at in seconds on the timeline, from and to in the clip.
 */
function pickSound(seq, fps, first = null, scripted = () => false) {
  const sound = seq.items.filter((it) => it.clip.hasAudio !== false && (it.clip.kind !== 'video' || it.clip.audioChannels));
  const lesser = lesserVersions(sound.map((it) => it.clip.path));
  const tracks = new Map();
  for (const it of sound) {
    if (!tracks.has(it.deviceId)) tracks.set(it.deviceId, { id: it.deviceId, items: [], frames: 0, camera: false, lesser: true, scripted: false });
    const t = tracks.get(it.deviceId);
    t.items.push(it);
    t.frames += it.durF;
    if (it.clip.kind === 'video') t.camera = true;
    if (!lesser.has(it.clip.path)) t.lesser = false;
    if (!t.scripted && scripted(it.clip.path)) t.scripted = true;
  }
  const order = [...tracks.values()].sort((a, b) => (b.id === first) - (a.id === first) || b.scripted - a.scripted || a.camera - b.camera || a.lesser - b.lesser || b.frames - a.frames);
  const taken = [], pieces = [];
  for (const t of order) {
    const mine = [];
    for (const it of t.items) {
      const start = it.startF / fps, end = (it.startF + it.durF) / fps;
      let free = [[start, end]];
      for (const [a, b] of taken) free = free.flatMap(([s, e]) => (b <= s || a >= e ? [[s, e]] : [[s, a], [b, e]].filter(([x, y]) => y > x)));
      for (const [s, e] of free) if (e - s >= WORTH) pieces.push({ clip: it.clip, at: s, from: it.inSec + s - start, to: it.inSec + e - start });
      mine.push([start, end]);
    }
    taken.push(...mine);
  }
  return pieces.sort((a, b) => a.at - b.at);
}

/** Subtitles for the pieces: [{ start, end, text }] in seconds on the timeline. linesOf gives what is said in a file. */
function cues(pieces, linesOf) {
  const out = [];
  for (const p of pieces) {
    for (const line of linesOf(p.clip.path) || []) {
      // a word belongs to the piece its middle is in
      const words = line.words.filter(([, a, b]) => (a + b) / 2 >= p.from && (a + b) / 2 < p.to);
      let now = null;
      words.forEach(([word, a, b, sure], i) => {
        let text = word;
        if (line.bare && /^i('|$)/.test(text)) text = 'I' + text.slice(1);              // the quick engine has no capitals
        if (line.bare && i === 0 && words[0] === line.words[0]) text = text[0].toUpperCase() + text.slice(1);
        const start = p.at + Math.max(a, p.from) - p.from, end = p.at + Math.min(b, p.to) - p.from;
        if (now && start - now.last <= GAP && now.text.length + 1 + text.length <= LETTERS) { now.text += ' ' + text; now.last = end; } else { now = { start, last: end, text, unsure: [] }; out.push(now); }
        if (sure < UNSURE) now.unsure.push(word);
      });
    }
  }
  out.sort((a, b) => a.start - b.start);
  return out.map((c, i) => ({ start: c.start, end: Math.min(c.last + STAYS, i + 1 < out.length ? out[i + 1].start : Infinity), text: c.text, unsure: c.unsure }))
    .filter((c) => c.end - c.start >= SHORTEST);
}

/** Tells GORILLAGEAR Studio of a subtitle file, so that a connected AI can be asked to check it. */
function tellStudio(dir, file, about) {
  try { writeWhole(path.join(dir, 'subtitles', `${crypto.createHash('sha256').update(file).digest('hex').slice(0, 32)}.json`), JSON.stringify({ file, made: new Date().toISOString(), ...about })); } catch (_) { /* Studio does without */ }
}

function srt(list) {
  const p = (n, w = 2) => String(n).padStart(w, '0');
  const time = (s) => { const ms = Math.round(s * 1000); return `${p(Math.floor(ms / 3600000))}:${p(Math.floor(ms / 60000) % 60)}:${p(Math.floor(ms / 1000) % 60)},${p(ms % 1000, 3)}`; };
  return list.map((c, i) => `${i + 1}\r\n${time(c.start)} --> ${time(c.end)}\r\n${c.text}\r\n\r\n`).join('');
}

/**
 * Listens to what isn't known yet and writes the subtitle files.
 *   options.files    { tight: path, full: path }: where each goes
 *   options.first    the id of the track to listen to first (default: worked out)
 *   options.engine   'quick', 'accurate' (downloaded first if it isn't here) or 'online' (uploads the sound); default quick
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
      const list = cues(s.pieces, (f) => lines.get(f));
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
