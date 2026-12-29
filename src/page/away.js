'use strict';
// The page used from another of the person's devices. Studio lets that device in, by its own rules and PIN, passes on what it asks
// and marks it (internal/hub/through.go there). This is what such a page may not do: open things on this machine's screen, change
// AnySync itself, or reach files anywhere but where footage is kept.
const fs = require('fs');
const os = require('os');
const path = require('path');
const places = require('./places');
const { projects, findCloudFolders } = require('../engine');

const HEADER = 'x-studio-away';
const isAway = (req) => req.headers[HEADER] === '1';
/** These show something on the screen of this machine, or change AnySync. */
const NOT = new Set(['open-path', 'show-in-folder', 'open-log', 'studio-home', 'full-screen', 'update-check', 'update-install', 'update-download-page']);
/** Which of what is sent has to be a whole path, or nothing. */
const WHOLE = {
  'page-look': (dir) => [dir], 'page-new-folder': (dir) => [dir], 'page-chosen': (_id, p) => [p], scan: (root) => [root], 'open-saved-sync': (root) => [root], 'find-shoot': (root) => [root],
  export: (dir) => [dir], 'review-start': (o) => [o && o.dir], 'read-anchors': (file) => [file], 'probe-paths': (paths) => paths, 'default-export-dir': (root, paths) => [root, ...(paths || [])],
  'main-folder': (root, paths) => [root, ...(paths || [])], 'deliver-plan': (o) => [o && o.destination], 'deliver-start': (o) => [o && o.destination],
  'proxies-start': (clips, s) => [...clips.map((c) => c.path), s && s.folder], 'project-save': (ui) => [ui && ui.root],
};

class Refused extends Error {}
const no = (what) => { throw new Refused(what); };
const real = (p) => { try { return fs.realpathSync.native(p); } catch (_) { return null; } };
/** Where a path really is. What isn't made yet goes by the folder it would be in. */
function realOf(p) {
  let at = p, rest = '';
  for (;;) {
    const r = real(at);
    if (r) return path.join(r, rest);
    const up = path.dirname(at);
    if (up === at) return p;
    rest = path.join(path.basename(at), rest);
    at = up;
  }
}
/** The way from a folder down to a path, or null if it isn't in there. */
function down(from, p) {
  const r = path.relative(from, p);
  return r === '..' || r.startsWith(`..${path.sep}`) || path.isAbsolute(r) ? null : r.split(path.sep).filter(Boolean);
}
const PRIVATE = /^(AppData|Library|snap)$/i;
const isTop = (dir) => path.dirname(dir) === dir;

/** The folders it may use: the places the page offers, less the system's own drive, the cloud folders, and any shoot that was opened here before. */
function findRooms({ practice, projectsDir }) {
  if (practice) return [{ dir: practice, open: true }];
  const home = os.homedir(), system = path.parse(home).root.toLowerCase(), out = [];
  for (const s of places.starts()) if (!(isTop(s.path) && s.path.toLowerCase() === system)) out.push({ dir: s.path, open: s.kind === 'shoots', home: s.path === home });
  try { for (const c of findCloudFolders()) out.push({ dir: c.path, open: true }); } catch (_) { /* none */ }
  for (const p of projects.listProjects(projectsDir)) if (p.root && path.isAbsolute(p.root) && !isTop(p.root)) out.push({ dir: p.root, open: true });
  for (const r of out) if (r.open && down(r.dir, home)) r.open = false;      // the person's whole home isn't a shoot, even if it was opened as one
  return out.flatMap((r) => { const at = real(r.dir); return at && at !== r.dir ? [r, { ...r, dir: at }] : [r]; });
}

let last = null, lastAt = 0;
/** Kept for a few seconds: a clip that is watched is asked for in many small pieces. */
function rooms(info) {
  if (!last || Date.now() - lastAt > 5000) { last = findRooms(info); lastAt = Date.now(); }
  return last;
}

/** Asks whether a path may be used, for one request. */
function gate(info) {
  let list = null;
  const known = new Map();
  const fits = (p) => list.some((r) => {
    const steps = down(r.dir, p);
    return steps && (r.open || !steps.some((s) => /^[.$~]/.test(s)) && !(r.home && PRIVATE.test(steps[0] || '')));
  });
  const folder = (dir) => {
    if (!known.has(dir)) known.set(dir, fits(dir) && fits(realOf(dir)));      // never looked at unless its name fits: a name can lead to another computer
    return known.get(dir);
  };
  return (p) => {
    list = list || rooms(info);
    const at = path.resolve(p), dir = path.dirname(at);
    // a file that is a link leads elsewhere too, so only the folder is looked at once for all in it
    if (!folder(dir)) return folder(at);
    if (!fits(at)) return false;
    let link = false;
    try { link = fs.lstatSync(at).isSymbolicLink(); } catch (_) { /* not made yet */ }
    return !link || fits(realOf(at));
  };
}

/** Throws unless a page on another device may ask this. */
function check(channel, args, info) {
  if (NOT.has(channel)) no('That can only be done on the machine itself.');
  if (channel === 'page-find-dropped') no(`Sync is working on ${os.hostname()}, and what you dropped is on this device. Copy it there first, then press Scan folder.`);
  const may = gate(info);
  const elsewhere = () => no(`From another device, Sync only uses the folders it lists on ${os.hostname()}. Open that one on the machine itself.`);
  if (WHOLE[channel]) for (const p of WHOLE[channel](...args)) if (p != null && p !== '' && !(typeof p === 'string' && path.isAbsolute(p))) elsewhere();
  const walk = (v) => {
    if (typeof v === 'string') {
      if (/(^|[\\/])\.\.([\\/]|$)/.test(v) || (path.isAbsolute(v) && !may(v))) elsewhere();
    } else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { walk(x); if (path.isAbsolute(k)) walk(k); }
  };
  walk(args);
}

/** What a folder's list, or the places to start, may show there. */
function shown(channel, said, info) {
  if (channel === 'page-starts') { const may = gate(info); return said.filter((s) => may(s.path)); }
  if (channel === 'page-look') {
    const may = gate(info);
    return { ...said, up: said.up && may(said.up) ? said.up : null, dirs: said.dirs.filter((d) => may(d.path)), files: said.files.filter((f) => may(f.path)) };
  }
  return said;
}

module.exports = { isAway, check, shown, gate, Refused };
