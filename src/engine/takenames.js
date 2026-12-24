'use strict';
// Finds what a take was called on the PiPrompter. Neither the sound files nor the camera
// clips carry the name: it is in a session_<date>.json kept near the sound, and in the name
// of the folder the PiPrompter delivers ("2026-01-01 1000 Intro").
//
// That JSON also holds the whole script. Only the take's name and the names of its sound
// files are taken out of it; nothing else may be kept, logged or shown.
const fs = require('fs');
const path = require('path');

const SESSION_FILE = /^session_.*\.json$/i;
const DELIVERED = /^\d{4}-\d{2}-\d{2}[ _]\d{2}[.-]?\d{2}\s+(.+)$/;
const NOT_A_NAME = /^((freestyle|recording)[\s\d.:_-]*|untitled[\s\d]*)$/i;   // what the PiPrompter fills in by itself
const MAX_LEVELS = 6;   // a card's own folders can bury a clip this deep in its take
const MAX_BYTES = 20 * 1024 * 1024;

/** A name worth using, tidied; null for an empty one or one the PiPrompter made up. */
function realName(text) {
  if (typeof text !== 'string') return null;
  const name = text.replace(/[\s\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 120).trim();
  return name && !NOT_A_NAME.test(name) ? name : null;
}

function readSession(file) {
  try {
    if (fs.statSync(file).size > MAX_BYTES) return null;
    const { name, masters } = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    const sounds = (Array.isArray(masters) ? masters : []).map((m) => m && m.file).filter((f) => typeof f === 'string');
    return { name: realName(name), sounds: sounds.map((f) => f.split(/[\\/]/).filter(Boolean).map((s) => s.toLowerCase())) };
  } catch (_) {
    return null;   // the error itself can quote the script, so it goes no further
  }
}

/** Returns a Map of file path -> take name, for the files that have one. */
function takeNames(files) {
  const entries = new Map(), levels = new Map();
  const list = (dir) => {
    if (!entries.has(dir)) {
      try { entries.set(dir, fs.readdirSync(dir, { withFileTypes: true })); } catch (_) { entries.set(dir, []); }
    }
    return entries.get(dir);
  };
  const folder = (dir, name) => list(dir).filter((e) => e.isDirectory() && e.name.toLowerCase() === name).map((e) => path.join(dir, e.name));
  const sessionsIn = (dir) => list(dir).filter((e) => e.isFile() && SESSION_FILE.test(e.name)).map((e) => readSession(path.join(dir, e.name))).filter(Boolean);
  /** The sessions kept beside a folder's contents, and those in its Session folder. */
  const level = (dir) => {
    if (!levels.has(dir)) {
      const own = [dir, ...folder(dir, 'misc')].flatMap((d) => folder(d, 'session'));
      levels.set(dir, { beside: sessionsIn(dir), delivered: own.flatMap(sessionsIn) });
    }
    return levels.get(dir);
  };

  const names = new Map();
  for (const file of files) {
    const name = nameOf(file);
    if (name) names.set(file, name);
  }
  return names;

  function nameOf(file) {
    const tail = file.split(/[\\/]/).map((s) => s.toLowerCase());
    const sameFile = (sound) => sound[sound.length - 1] === tail[tail.length - 1];
    const sameFolder = (sound) => sound.length < 2 || sound[sound.length - 2] === tail[tail.length - 2];
    let dir = path.dirname(file);
    for (let i = 0; i < MAX_LEVELS; i++) {
      const { beside, delivered } = level(dir);
      const all = [...beside, ...delivered];
      const listed = all.filter((s) => s.sounds.some(sameFile));
      const session = listed.find((s) => s.sounds.some((f) => sameFile(f) && sameFolder(f))) || (listed.length === 1 ? listed[0] : null)
        // delivered sound is renamed and camera clips are never listed: the folder's one session is theirs
        || (delivered.length === 1 ? delivered[0] : null);
      if (session) return session.name;
      const dated = DELIVERED.exec(path.basename(dir));
      if (dated) return realName(dated[1]);
      const up = path.dirname(dir);
      if (up === dir) break;
      dir = up;
    }
    return null;
  }
}

module.exports = { takeNames };
