'use strict';
// Choosing files and folders from AnySync's page: a browser never says where a file is, so the page lists the folders itself.
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const { studioDir } = require('../engine/busy');

const exists = (p) => { try { return fs.statSync(p).isDirectory(); } catch (_) { return false; } };
const inside = (dir) => { try { return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && !hidden(e.name)).map((e) => path.join(dir, e.name)); } catch (_) { return []; } };
const hidden = (name) => /^[.$~]|^(System Volume Information|lost\+found|Recovery|PerfLogs)$/i.test(name);

/** The folders the suite's shoots are kept in (shoots.json in the shared folder). */
function shootFolders() {
  try {
    const { folders } = JSON.parse(fs.readFileSync(path.join(studioDir(), 'shoots.json'), 'utf8'));
    return (Array.isArray(folders) ? folders : []).map((f) => (typeof f === 'string' ? f : f && f.path)).filter((f) => typeof f === 'string');
  } catch (_) { return []; }
}

/** Where to start looking: { name, path, kind } for the shoots, cards and drives, and the person's own folders. */
function starts() {
  const home = os.homedir(), out = [];
  const add = (dir, kind, name) => { if (exists(dir) && !out.some((o) => o.path === dir)) out.push({ name: name || path.basename(dir) || dir, path: dir, kind }); };
  for (const f of shootFolders()) add(f, 'shoots');
  if (process.platform === 'win32') for (const c of 'DEFGHIJKLMNOPQRSTUVWXYZABC') add(`${c}:\\`, 'drive', `Drive ${c}:`);
  else if (process.platform === 'darwin') for (const v of inside('/Volumes')) { let own = false; try { own = fs.realpathSync(v) === '/'; } catch (_) { /* gone */ } if (!own) add(v, 'drive'); }
  else for (const top of [path.join('/media', os.userInfo().username), path.join('/run/media', os.userInfo().username), '/mnt', '/storage']) for (const v of inside(top)) add(v, 'drive');
  for (const n of ['Videos', 'Movies', 'Desktop', 'Documents', 'Downloads', path.join('OneDrive', 'Desktop'), path.join('OneDrive', 'Documents')]) add(path.join(home, n), 'folder');
  add(home, 'folder', 'Home');
  return out;
}

/** One folder: what is in it, folders first. types: the endings of the files to show too. */
async function look(dir, types = []) {
  const at = path.resolve(String(dir));
  const wanted = new Set(types.map((t) => String(t).toLowerCase()));
  let entries;
  try { entries = await fsp.readdir(at, { withFileTypes: true }); } catch (e) { throw new Error(e.code === 'EPERM' || e.code === 'EACCES' ? 'This computer won\'t let AnySync look in there.' : 'That folder isn\'t there any more.'); }
  const by = (a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
  const isDir = (e) => e.isDirectory() || (e.isSymbolicLink() && exists(path.join(at, e.name)));
  const dirs = entries.filter((e) => !hidden(e.name) && isDir(e)).map((e) => e.name).sort(by);
  const files = entries.filter((e) => !hidden(e.name) && e.isFile() && wanted.has(path.extname(e.name).slice(1).toLowerCase())).map((e) => e.name).sort(by);
  const up = path.dirname(at);
  const each = (name) => ({ name, path: path.join(at, name) });
  return { path: at, name: path.basename(at) || at, up: up === at ? null : up, dirs: dirs.map(each), files: files.map(each) };
}

async function newFolder(dir, name) {
  const clean = String(name).trim();
  if (!clean || /[\\/:*?"<>|]/.test(clean) || /^\.+$/.test(clean)) throw new Error('A folder can\'t have that name.');
  const at = path.join(path.resolve(String(dir)), clean);
  await fsp.mkdir(at);
  return at;
}

const LONGEST = 5000, DEEPEST = 4;
const sizeOf = async (p) => { try { const s = await fsp.stat(p); return s.isFile() ? s.size : -1; } catch (_) { return -1; } };

/**
 * Where dropped things are. The browser gives a folder's name and some of what is in it, or a file's name and size, never the
 * place: so the likely places are looked through for one that matches. Found only when exactly one place matches.
 * things: [{ name, folder, files: [{ at, size }] }]   Returns { dirs, files, lost }.
 */
async function findDropped(things) {
  const until = Date.now() + LONGEST;
  const out = { dirs: [], files: [], lost: 0 };
  const wanted = things.map((t) => ({ ...t, found: [] }));
  const fits = async (t, p) => {
    if (!t.folder) return (await sizeOf(p)) === t.files[0].size;
    if (!t.files.length) return false;
    for (const f of t.files) if ((await sizeOf(path.join(p, ...String(f.at).split('/')))) !== f.size) return false;
    return true;
  };
  let level = starts().map((s) => s.path);
  const seen = new Set();
  for (let deep = 0; deep <= DEEPEST && level.length && Date.now() < until; deep++) {
    const next = [];
    for (const dir of level) {
      if (Date.now() > until) break;
      let real;
      try { real = await fsp.realpath(dir); } catch (_) { continue; }
      if (seen.has(real)) continue;
      seen.add(real);
      let entries;
      try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch (_) { continue; }
      for (const e of entries) {
        const p = path.join(dir, e.name);
        for (const t of wanted) if (t.name === e.name && !!t.folder === e.isDirectory() && !t.found.includes(p) && await fits(t, p)) t.found.push(p);
        if (e.isDirectory() && !hidden(e.name) && !/^(node_modules|Windows|Program Files.*|ProgramData|AppData|Library|Applications)$/i.test(e.name)) next.push(p);
      }
    }
    level = next;
  }
  for (const t of wanted) if (t.found.length === 1) (t.folder ? out.dirs : out.files).push(t.found[0]); else out.lost++;
  return out;
}

module.exports = { starts, look, newFolder, findDropped, shootFolders };
