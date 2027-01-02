'use strict';
// AnySync's own shoots, the ones on its Shoots page, for work with no window: seen, made from any folders, and kept after a
// change or a sync just as the window keeps them.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const engine = require('./index');
const { scanFolder } = require('./scan');
const { freeName } = require('./arrange');

const { projects } = engine;
const pathsOf = (ui) => ((ui && ui.devices) || []).flatMap((d) => (d.clips || []).map((c) => c.path));
/** The folder its Premiere, SYNCS and other folders are in. */
const homeOf = (ui) => { const out = ui.exportDir || engine.defaultExportDir(ui.root, pathsOf(ui)); return out && /^SYNCS$/i.test(path.basename(out)) ? path.dirname(out) : out; };

/** Every shoot, the newest work first: [{ id, name, folder, tracks, clips, synced, stale, counts, updated }]. */
function listShoots(dir) {
  return projects.listProjects(dir).map((p) => {
    let ui = {};
    try { ui = projects.loadProject(dir, p.id).ui || {}; } catch (_) { /* shown with what the list has */ }
    return { id: p.id, name: p.name, folder: homeOf(ui), root: p.root, tracks: (ui.devices || []).map((d) => d.name), clips: p.clips, synced: p.synced, stale: p.stale, counts: p.counts, updated: p.updatedAt };
  });
}

/** One shoot, open: { project, state, home, outDir }. Throws when there is none. */
function openShoot(dir, id) {
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(String(id)) || !fs.existsSync(path.join(dir, `${id}.json`))) throw new Error('AnySync has no shoot with that id. It may have been deleted.');
  const project = projects.loadProject(dir, id), ui = project.ui || {};
  const state = { devices: (ui.devices || []).map((d) => ({ id: d.id, name: d.name, type: d.type, clips: d.clips || [], offset: d.manualText || '' })), leftOut: ui.leftOut || [], positions: ui.anchors || null };
  return { project, state, home: homeOf(ui), outDir: ui.exportDir || engine.defaultExportDir(ui.root, pathsOf(ui)) };
}

/** Keeps its tracks. The sync it has is then out of date. */
function keepTracks(dir, project, state) {
  const ui = { ...project.ui, devices: state.devices.map((d) => ({ id: d.id, name: d.name, type: d.type, clips: d.clips, manualText: d.offset || '' })), leftOut: state.leftOut, anchors: state.positions };
  return projects.saveProject(dir, { ...project, ui, stale: !!project.synced });
}

/** The sync it has, unless its tracks were changed since. */
function syncOf(project) {
  if (!project.synced || !project.synced.result || project.stale) return null;
  const { result, report, projectName } = project.synced;
  return { synced: { result, report, timelines: engine.buildTimelines(result, projectName || (project.ui && project.ui.name) || 'Untitled shoot') }, removed: (project.edits && project.edits.removed) || [] };
}

function keepSync(dir, project, synced, removed) {
  const here = new Set(synced.result.clips.map((c) => c.path));
  return projects.saveProject(dir, { ...project, stale: false, synced: { result: synced.result, report: synced.report, projectName: synced.timelines.projectName }, edits: { removed: (removed || []).filter((p) => here.has(p)) } });
}

/** Adds the cameras and recorders found in some folders to a list of tracks. */
async function tracksIn(folders, devices, onProgress) {
  const known = new Set(devices.flatMap((d) => d.clips.map((c) => c.path))), out = devices.slice(), skipped = [];
  let found = 0;
  for (const [i, folder] of folders.entries()) {
    const scan = await scanFolder(folder, (done, total) => onProgress && onProgress((i + (total ? done / total : 0)) / folders.length));
    skipped.push(...scan.skipped);
    for (const d of scan.devices) {
      const clips = d.clips.filter((c) => !known.has(c.path));
      for (const c of clips) known.add(c.path);
      if (clips.length) { found += clips.length; out.push({ ...d, id: `t${crypto.randomBytes(6).toString('hex')}`, clips, name: freeName(out, d.name), offset: '' }); }
    }
  }
  return { devices: out, skipped, found };
}

/** Makes a shoot of the footage in some folders. Returns it as openShoot does. */
async function makeShoot(dir, name, folders, onProgress) {
  const { devices, skipped, found } = await tracksIn(folders, [], onProgress);
  if (!found) throw new Error('No video or audio files were found in there.');
  const root = folders.length === 1 ? folders[0] : engine.commonFolder(folders.map((f) => path.join(f, 'x')));
  const far = !root || root === path.parse(root).root;   // two drives, say
  const ui = { name, nameAuto: false, filmedFor: null, root: far ? folders[0] : root, exportDir: null, anchors: null, skipped,
    devices: devices.map((d) => ({ id: d.id, name: d.name, type: d.type, clips: d.clips, manualText: '' })) };
  return openShoot(dir, projects.saveProject(dir, { ui, stale: false, folder: null, synced: null, edits: { removed: [] }, proxies: {} }).id);
}

module.exports = { listShoots, openShoot, keepTracks, syncOf, keepSync, tracksIn, makeShoot };
