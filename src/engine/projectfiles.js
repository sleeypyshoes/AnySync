'use strict';
// Project folders made on export, so the editor opens a ready project named after the
// shoot and imports the timeline into it (the way PiPrompter starts each session).
//
//   Premiere Pro   a real .prproj, made from a blank project, named after the shoot
//   Resolve        a folder with the timeline beside it and how to bring it in (Resolve
//                  only makes projects itself, or through Studio's scripting)
//   Final Cut      a folder the .fcpxml points Final Cut at, so opening the .fcpxml on a
//                  Mac creates a library named after the shoot there
//   Your template  any folder you keep as a starting point: copied in, its own Premiere
//                  project renamed for the shoot, timelines put in its XML folder
//
// An existing project file is never replaced: it may already hold an edit. The one exception is a
// blank one made here that nobody has saved over, which holds nothing: it is filled in, or taken away
// once the shoot has a finished one beside it.
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { createHash } = require('crypto');
const { writeWhole } = require('./jobs');
const { isShoot, folderIn } = require('./shootfolder');
const { studioDir } = require('./busy');

// Blank projects, oldest first. A newer Premiere asks to convert an older project and saves
// a copy ending _1; an older Premiere can't open a newer one at all.
const BLANK_YEARS = [2026, 2027];
const blankFor = (year) => path.join(__dirname, '..', 'assets', 'templates', `blank-premiere-${year}.prproj.xml`);

const list = (dir) => { try { return fs.readdirSync(dir); } catch (_) { return []; } };
/** Where Premiere is installed, and where it keeps a settings folder per version ("27.0"). */
function premierePlaces(env = process.env) {
  if (process.platform === 'win32') {
    return { apps: [...new Set([env.ProgramW6432, env.ProgramFiles, 'C:\\Program Files'])].filter(Boolean).map((d) => path.join(d, 'Adobe')), settings: env.APPDATA ? [path.join(env.APPDATA, 'Adobe', 'Premiere Pro')] : [] };
  }
  if (process.platform === 'darwin') return { apps: ['/Applications'], settings: [path.join(os.homedir(), 'Library', 'Application Support', 'Adobe', 'Premiere Pro')] };
  return { apps: [], settings: [] };
}
/** The year of the newest Premiere on this computer, or null when none is found. */
function installedPremiere({ apps, settings } = premierePlaces()) {
  const newest = (years) => Math.max(0, ...years) || null;
  return newest(apps.flatMap((dir) => list(dir).map((name) => {
    const m = /^Adobe Premiere\b(?! Elements).*\b(20\d\d)$/i.exec(name);
    // removing Premiere can leave its folder behind, without the app
    return m && list(path.join(dir, name)).some((f) => /premiere.*\.(exe|app)$/i.test(f)) ? Number(m[1]) : 0;
  }))) || newest(settings.flatMap(list).map((name) => { const m = /^(\d\d)\.\d+$/.exec(name); return m ? 2000 + Number(m[1]) : 0; }));
}
const isYear = (y) => Number.isInteger(y) && y >= 2020 && y <= 2099;
/** The Premiere the person edits with, from the suite's shared settings.json, or null. For machines with no Premiere, like a Raspberry Pi. */
function sharedPremiere(dir = studioDir()) {
  try {
    const { editors } = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8').replace(/^\uFEFF/, ''));
    return isYear(editors.premiere) ? editors.premiere : null;
  } catch (_) { return null; }
}
/** The blank to use for that Premiere: the newest it can open without converting. Not known: the one most versions open. */
const blankYear = (installed) => BLANK_YEARS.filter((y) => y <= installed).pop() || BLANK_YEARS[0];
const xmlEsc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** The blank to use here: for the Premiere asked for, or the one on this computer, or else the one the person said they use. */
const yearFor = (asked) => blankYear(asked || installedPremiere() || sharedPremiere());

/** The XML of a blank Premiere Pro project that will be saved at target. */
function blankProject(target, year) {
  const full = path.resolve(target);
  const win = /^[A-Za-z]:[\\/]/.test(full) || full.startsWith('\\\\');
  return fs.readFileSync(blankFor(year), 'utf8').replace(/\r\n/g, '\n')   // git on Windows may change the line ends
    .replace('{{PROJECT_PATH}}', () => xmlEsc(win ? `\\\\?\\${full.replace(/\//g, '\\')}` : full))
    .replace('{{PARENT_PATH}}', () => xmlEsc(path.dirname(path.dirname(full))));
}
/** Premiere saves its projects as gzipped XML. */
const packProject = (xml) => zlib.gzipSync(Buffer.from(xml, 'utf8'));

/** True for a blank project exactly as made here, wherever it was made. False while Premiere has it open. */
function isUntouchedBlank(file) {
  if (fs.existsSync(file.replace(/\.prproj$/i, '.prlock'))) return false;
  let xml;
  try { xml = zlib.gunzipSync(fs.readFileSync(file)).toString('utf8'); } catch (_) { return false; }
  return BLANK_YEARS.some((year) => {
    const parts = fs.readFileSync(blankFor(year), 'utf8').replace(/\r\n/g, '\n').split(/\{\{\w+\}\}/);
    return new RegExp(`^${parts.map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[^<>]*')}$`).test(xml);
  });
}

/** True for a Premiere project with no clips and no timelines, though somebody may have saved it. False while Premiere has it open, and for one that can't be read. Studio goes by the same (internal/shoots/blank.go). */
function isEmpty(file) {
  if (fs.existsSync(file.replace(/\.prproj$/i, '.prlock'))) return false;
  try {
    if (fs.statSync(file).size > 64 * 1024) return false;   // an empty one is about 5 KB
    const xml = zlib.gunzipSync(fs.readFileSync(file), { maxOutputLength: 8 << 20 }).toString('utf8');
    return xml.includes('<PremiereData') && !/<(Sequence|MasterClip)[\s/>]/.test(xml);
  } catch (_) { return false; }
}

/**
 * Takes away the blank projects made here that nobody has saved over, now that finished has the timelines in it.
 * A shoot that was renamed since the last sync would keep an empty one under its old name. Returns the ones that went.
 */
function clearBlanks(finished) {
  const dir = path.dirname(finished);
  return list(dir).filter((name) => /\.prproj$/i.test(name)).map((name) => path.join(dir, name))
    .filter((file) => file !== finished && isUntouchedBlank(file))
    .filter((file) => { try { fs.unlinkSync(file); return true; } catch (_) { return false; } });
}

/**
 * Notes in the shoot (Misc/AnySync/made.json) the sum of each project just filled, beside those noted before. When the
 * shoot is deleted for good, PiPrompter takes a project away only if it is still exactly as made here: one that has
 * been saved since is somebody's work, and stays. sums: what each holds (contentsOf), for whereProjectGoes to go by.
 */
function noteProjects(ownDir, files, sums = new Map()) {
  if (!files.length) return;
  const note = path.join(ownDir, 'made.json');
  const before = (readNote(note, 'made') || {}).projects;
  const now = files.map((file) => ({ file: path.basename(file), sha256: createHash('sha256').update(fs.readFileSync(file)).digest('hex'), ...(sums.has(file) ? { of: sums.get(file) } : {}) }));
  const projects = [...(Array.isArray(before) ? before : []).filter((p) => p && !now.some((n) => n.sha256 === p.sha256)), ...now].slice(-50);
  fs.mkdirSync(ownDir, { recursive: true });
  writeWhole(note, JSON.stringify({ format: 'made', version: 1, projects }, null, 2));
}

/** What a project made here holds, as a sum: the same timelines give the same one, whenever and under whatever name they were made. */
function contentsOf(xml) {
  const ids = new Map();   // new ones are made up every time
  return createHash('sha256').update(xml.replace(/(<project\.settings\.lastknown(?:goodprojectpath|parentdirectorypathaboveprojectpath)>)[^<>]*/g, '$1')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, (id) => { if (!ids.has(id)) ids.set(id, ids.size); return `#${ids.get(id)}`; })).digest('hex');
}

/**
 * Where a finished project goes, when there may be earlier ones: { file, same, replaces, beside }. An old project must never pass for
 * the new export, and nobody's work may be written over. name is the full path without .prproj.
 *   same       this file holds exactly these timelines already, saved over since or not: nothing to write
 *   replaces   file is there, as AnySync made it from an earlier sync: it is to be moved to Older exports first
 *   beside     a project with an earlier sync that somebody may have worked in, so the new one has a number
 */
function whereProjectGoes(name, ownDir, contents) {
  const noted = ((readNote(path.join(ownDir, 'made.json'), 'made') || {}).projects || []).filter(Boolean);
  const numbered = (n) => `${name}${n > 1 ? ` ${n}` : ''}.prproj`;
  const there = [];
  for (let n = 1; n === 1 || fs.existsSync(numbered(n)); n++) if (fs.existsSync(numbered(n))) there.push(numbered(n));
  const last = (file) => noted.filter((p) => p.file === path.basename(file)).pop();
  const same = [...there].reverse().find((file) => (last(file) || {}).of === contents && !isEmpty(file));
  if (same) return { file: same, same: true, replaces: false, beside: null };
  const asMade = (file) => {
    if (fs.existsSync(file.replace(/\.prproj$/i, '.prlock'))) return false;
    try { const sum = createHash('sha256').update(fs.readFileSync(file)).digest('hex'); return noted.some((p) => p.sha256 === sum); } catch (_) { return false; }
  };
  const beside = [];
  for (let n = 1; ; n++) {
    const file = numbered(n);
    if (!fs.existsSync(file) || isUntouchedBlank(file)) return { file, same: false, replaces: false, beside: beside.pop() || null };
    if (asMade(file)) return { file, same: false, replaces: true, beside: beside.pop() || null };
    if (!isEmpty(file)) beside.push(file);
  }
}

/** Writes a blank Premiere Pro project at target. */
function writePremiereProject(target, year = yearFor()) {
  if (fs.existsSync(target) && !isUntouchedBlank(target)) return { path: target, kept: true };
  writeWhole(target, packProject(blankProject(target, year)));
  return { path: target, kept: false, year };
}

/** A folder inside root whose name is one of these (any case), or null. */
function pick(root, names) {
  try {
    return fs.readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory() && names.includes(d.name.toLowerCase()))
      .map((d) => path.join(root, d.name)).sort()[0] || null;
  } catch (_) { return null; }
}

function findPrproj(dir, depth = 0) {
  if (depth > 4) return null;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return null; }
  for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (e.isFile() && /\.prproj$/i.test(e.name)) return path.join(dir, e.name);
  }
  for (const e of entries) {
    if (e.isDirectory() && !/auto-save/i.test(e.name)) { const f = findPrproj(path.join(dir, e.name), depth + 1); if (f) return f; }
  }
  return null;
}

/** Copies the user's template folder into root, skipping files already there. */
function copyTemplate(template, root) {
  const skip = (name) => /auto-save/i.test(name) || /\.prlock$/i.test(name) || name === '.DS_Store';
  (function copy(from, to) {
    fs.mkdirSync(to, { recursive: true });
    for (const e of fs.readdirSync(from, { withFileTypes: true })) {
      if (skip(e.name)) continue;
      const a = path.join(from, e.name), b = path.join(to, e.name);
      if (e.isDirectory()) copy(a, b);
      else if (e.isFile() && !fs.existsSync(b) && !/\.prproj$/i.test(e.name)) fs.copyFileSync(a, b);
    }
  })(template, root);
}

/**
 * Where the editors' project folders go: beside a SYNCS folder, in the shoot's main folder,
 * or in the export folder itself when that is any other folder.
 */
const projectHome = (outDir) => (/^SYNCS$/i.test(path.basename(outDir)) ? path.dirname(outDir) : outDir);

function readNote(file, format) {
  try {
    if (fs.statSync(file).size > 1 << 20) return null;
    const data = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    return data && data.format === format ? data : null;
  } catch (_) { return null; }
}

const cutNote = (outDir) => path.join(folderIn(outDir, 'misc') || path.join(outDir, 'Misc'), 'AnySync', 'cut.json');

/**
 * Where the cut of a recording goes when it was filmed for a part of a Studio project (Suhail, 29 Dec 2026): each editor
 * has a folder at the top of the project's folder, and the part's cut is in it under the part's name, as
 * "Premiere/1 Warm evening.prproj", in place of four folders down inside the recording. Returns { project, name }, or
 * null for any other folder, which is laid out as before.
 *
 * It goes by the folders themselves, never by a path written in a file: the recording must be in a part's folder
 * (part.json) in a project's folder (project.json) that say they belong together. So a shoot.json carried from another
 * machine can't have anything written elsewhere, and a project that is moved takes this with it. A recording that
 * already has a Premiere project of its own inside it keeps that one. A part's second recording is "… take 2": the
 * name is noted in the recording (Misc/AnySync/cut.json), so syncing again gives the same one.
 */
function partCut(outDir) {
  if (!isShoot(outDir)) return null;
  const part = path.dirname(path.resolve(outDir));
  // The parts' folders are at the top of the project's folder, or in its Recordings folder (as Studio and PiPrompter read it)
  const above = path.dirname(part);
  const tucked = path.basename(above) === 'Recordings' && !fs.existsSync(path.join(above, 'project.json')) && !fs.existsSync(path.join(above, 'part.json'));
  const project = tucked ? path.dirname(above) : above;
  const whose = readNote(path.join(project, 'project.json'), 'project'), which = readNote(path.join(part, 'part.json'), 'part');
  if (!whose || !which || typeof whose.id !== 'string' || !whose.id || which.project !== whose.id) return null;
  const own = pick(outDir, ['premiere']);
  if (own && findPrproj(own)) return null;
  const base = path.basename(part);
  const noted = readNote(cutNote(outDir), 'cut');
  if (noted && typeof noted.name === 'string' && (noted.name === base || (noted.name.startsWith(`${base} take `) && /^\d{1,3}$/.test(noted.name.slice(base.length + 6))))) {
    return { project, name: noted.name };
  }
  const taken = (name) => [['Premiere', '.prproj'], ['DaVinci Resolve', '.xml'], ['Final Cut Pro', '.fcpxml']].some(([dir, ext]) => fs.existsSync(path.join(project, dir, name + ext)));
  for (let n = 1; n < 1000; n++) {
    const name = n > 1 ? `${base} take ${n}` : base;
    if (!taken(name)) return { project, name };
  }
  return null;
}

/**
 * Lays out the project folders for an export to outDir, in projectHome(outDir), for the shoot called name.
 *   opts.premiere / opts.resolve / opts.finalcut   which editors to make for
 *   opts.timeline                                  the timeline files' name, when it isn't the shoot's
 *   opts.template                                  a folder to start from, or null
 *   opts.premiereYear                              the Premiere to make the project for (default: worked out)
 * Returns { home, xmlDir, premiere, premiereYear, earlierPremiere, resolveDir, finalcutDir, made: [paths], kept: [paths] }.
 * premiereYear is the version a new blank project was made for.
 * earlierPremiere is a project an older AnySync left inside SYNCS; it is never moved or changed.
 * xmlDir is where the timelines go. In a shared shoot folder that is always its XML folder.
 */
function makeProjectFolders(outDir, name, opts = {}) {
  const home = projectHome(outDir);
  const out = { home, xmlDir: outDir, premiere: null, premiereYear: null, earlierPremiere: null, resolveDir: null, finalcutDir: null, cut: null, made: [], kept: [] };
  const any = opts.premiere || opts.resolve || opts.finalcut || opts.template;
  const cut = any && !opts.template ? partCut(outDir) : null;
  const shared = isShoot(outDir);
  if (shared) out.xmlDir = folderIn(outDir, 'xml') || path.join(outDir, 'XML');
  if (!any) return out;
  fs.mkdirSync(outDir, { recursive: true });
  let premiereDir = null;
  if (opts.template) {
    if (!fs.existsSync(opts.template) || !fs.statSync(opts.template).isDirectory()) throw new Error(`The project template folder is missing: ${opts.template}`);
    copyTemplate(opts.template, home);
    out.xmlDir = pick(home, ['xml', 'edit', 'timelines']) || path.join(outDir, 'XML');
    const blank = findPrproj(opts.template);
    if (blank) {
      // the template's own Premiere project, renamed for the shoot
      const target = path.join(home, path.relative(opts.template, path.dirname(blank)), `${name}.prproj`);
      if (fs.existsSync(target)) out.kept.push(target);
      else { fs.mkdirSync(path.dirname(target), { recursive: true }); fs.copyFileSync(blank, target); out.made.push(target); }
      out.premiere = target;
    }
    premiereDir = pick(home, ['premiere', 'premiere pro', 'adobe premiere', 'ap']);
  } else if (!shared) {
    out.xmlDir = path.join(outDir, 'XML');
  }
  fs.mkdirSync(out.xmlDir, { recursive: true });
  if (opts.premiere && !out.premiere) {
    const r = writePremiereProject(cut ? path.join(cut.project, 'Premiere', `${cut.name}.prproj`) : path.join(premiereDir || path.join(home, 'Premiere'), `${name}.prproj`), yearFor(opts.premiereYear));
    (r.kept ? out.kept : out.made).push(r.path);
    out.premiere = r.path;
    out.premiereYear = r.year || null;
  }
  if (opts.premiere && home !== outDir) {
    const old = path.join(outDir, 'Premiere', `${name}.prproj`);
    if (fs.existsSync(old)) out.earlierPremiere = old;
  }
  if (cut) {
    // The part's cut for each editor is in that editor's folder at the top of the project: exportAll puts the copies there
    out.cut = cut;
    if (opts.resolve) out.resolveDir = path.join(cut.project, 'DaVinci Resolve');
    if (opts.finalcut) out.finalcutDir = path.join(cut.project, 'Final Cut Pro');
    for (const dir of [out.resolveDir, out.finalcutDir]) if (dir) fs.mkdirSync(dir, { recursive: true });
    const note = cutNote(outDir);
    fs.mkdirSync(path.dirname(note), { recursive: true });
    writeWhole(note, JSON.stringify({ format: 'cut', version: 1, name: cut.name }, null, 2));
    return out;
  }
  const rel = (p) => path.relative(home, p) || '.';
  if (opts.resolve) {
    out.resolveDir = pick(home, ['resolve', 'davinci', 'davinci resolve']) || path.join(home, 'DaVinci Resolve');
    fs.mkdirSync(out.resolveDir, { recursive: true });
    const readme = path.join(out.resolveDir, 'HOW TO OPEN IN RESOLVE.txt');
    fs.writeFileSync(readme, [
      `Opening ${name} in DaVinci Resolve`,
      '',
      `1. In the Project Manager, make a new project called ${name}.`,
      `2. Choose File > Import > Timeline and pick ${path.join(rel(out.xmlDir), `${opts.timeline || name}.xml`)} (in this folder's parent).`,
      '3. Untick "Automatically set project settings" only if you want to keep your own frame rate.',
      '',
      ...(opts.resolveMulticam ? [
        `For the multicam timelines, import ${opts.timeline || name} multicam for Resolve.fcpxml the same way.`,
        `If the multicam clips do not come in well, import ${opts.timeline || name} cuts for Resolve.xml instead: the same cuts, made of the camera files.`,
        '',
      ] : []),
      'Resolve keeps projects in its own database, so it cannot be handed a ready-made project file.',
      'Use File > Export Project to save a .drp backup in this folder when you are done.',
      '',
    ].join('\r\n'));
    out.made.push(readme);
  }
  if (opts.finalcut) {
    out.finalcutDir = pick(home, ['final cut', 'final cut pro', 'fcp', 'fcpx']) || path.join(home, 'Final Cut Pro');
    fs.mkdirSync(out.finalcutDir, { recursive: true });
  }
  return out;
}

module.exports = { makeProjectFolders, clearBlanks, noteProjects, contentsOf, whereProjectGoes, partCut, blankProject, packProject, yearFor, writePremiereProject, installedPremiere, sharedPremiere, isYear, blankYear, findPrproj };
