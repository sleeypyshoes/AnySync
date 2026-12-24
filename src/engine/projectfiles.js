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
// An existing project file is never replaced: it may already hold an edit.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { writeWhole } = require('./jobs');
const { isShoot, folderIn } = require('./shootfolder');

const BLANK_PREMIERE = path.join(__dirname, '..', 'assets', 'templates', 'blank-premiere.prproj.xml');
const xmlEsc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Writes a blank Premiere Pro project at target (gzip XML, as Premiere saves them). */
function writePremiereProject(target) {
  if (fs.existsSync(target)) return { path: target, kept: true };
  const full = path.resolve(target);
  const win = /^[A-Za-z]:[\\/]/.test(full) || full.startsWith('\\\\');
  const xml = fs.readFileSync(BLANK_PREMIERE, 'utf8')
    .replace('{{PROJECT_PATH}}', xmlEsc(win ? `\\\\?\\${full.replace(/\//g, '\\')}` : full))
    .replace('{{PARENT_PATH}}', xmlEsc(path.dirname(path.dirname(full))));
  writeWhole(target, zlib.gzipSync(Buffer.from(xml, 'utf8')));
  return { path: target, kept: false };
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
 * Lays out the project folders in outDir for the shoot called name.
 *   opts.premiere / opts.resolve / opts.finalcut   which editors to make for
 *   opts.timeline                                  the timeline files' name, when it isn't the shoot's
 *   opts.template                                  a folder to start from, or null
 * Returns { xmlDir, premiere, resolveDir, finalcutDir, made: [paths], kept: [paths] }.
 * xmlDir is where the timelines go. In a shared shoot folder that is always its XML folder.
 */
function makeProjectFolders(outDir, name, opts = {}) {
  const out = { xmlDir: outDir, premiere: null, resolveDir: null, finalcutDir: null, made: [], kept: [] };
  const any = opts.premiere || opts.resolve || opts.finalcut || opts.template;
  const shared = isShoot(outDir);
  if (shared) out.xmlDir = folderIn(outDir, 'xml') || path.join(outDir, 'XML');
  if (!any) return out;
  fs.mkdirSync(outDir, { recursive: true });
  let premiereDir = null;
  if (opts.template) {
    if (!fs.existsSync(opts.template) || !fs.statSync(opts.template).isDirectory()) throw new Error(`The project template folder is missing: ${opts.template}`);
    copyTemplate(opts.template, outDir);
    out.xmlDir = pick(outDir, ['xml', 'edit', 'timelines']) || path.join(outDir, 'XML');
    const blank = findPrproj(opts.template);
    if (blank) {
      // the template's own Premiere project, renamed for the shoot
      const target = path.join(outDir, path.relative(opts.template, path.dirname(blank)), `${name}.prproj`);
      if (fs.existsSync(target)) out.kept.push(target);
      else { fs.mkdirSync(path.dirname(target), { recursive: true }); fs.copyFileSync(blank, target); out.made.push(target); }
      out.premiere = target;
    }
    premiereDir = pick(outDir, ['premiere', 'premiere pro', 'adobe premiere', 'ap']);
  } else if (!shared) {
    out.xmlDir = path.join(outDir, 'XML');
  }
  fs.mkdirSync(out.xmlDir, { recursive: true });
  if (opts.premiere && !out.premiere) {
    const r = writePremiereProject(path.join(premiereDir || path.join(outDir, 'Premiere'), `${name}.prproj`));
    (r.kept ? out.kept : out.made).push(r.path);
    out.premiere = r.path;
  }
  const rel = (p) => path.relative(outDir, p) || '.';
  if (opts.resolve) {
    out.resolveDir = pick(outDir, ['resolve', 'davinci', 'davinci resolve']) || path.join(outDir, 'DaVinci Resolve');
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
    out.finalcutDir = pick(outDir, ['final cut', 'final cut pro', 'fcp', 'fcpx']) || path.join(outDir, 'Final Cut Pro');
    fs.mkdirSync(out.finalcutDir, { recursive: true });
  }
  return out;
}

module.exports = { makeProjectFolders, writePremiereProject, findPrproj };
