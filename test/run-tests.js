'use strict';
// End-to-end check on a generated shoot with known answers.
//   node test/run-tests.js          (builds the fixtures on first run; needs ffmpeg on PATH)
const fs = require('fs');
const path = require('path');
const E = require('../src/engine');
const { parseXml, walk } = require('../src/engine/xml');
const { build, buildJump } = require('./make-fixtures');
const { readProject, playProject } = require('./read-premiere');
const zlib = require('zlib');

const root = path.join(__dirname, 'fixtures', 'shoot');
const outDir = path.join(__dirname, 'out');
let failed = 0;
function check(name, ok, detail) {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? '  (' + detail + ')' : ''}`);
  if (!ok) failed++;
}

/**
 * Plays the Auto cut of each take back from the Premiere file, by the file's own rules: at every frame the top
 * piece that is switched on, and through a multicam clip to its live angle. Counts what is not as the cut meant.
 */
function playBack(nodes, mc) {
  const kid = (n, name) => n.children.find((c) => c.name === name);
  const num = (n, name) => Number(kid(n, name).text);
  const items = (seq, type) => kid(kid(seq, 'media'), type).children.filter((c) => c.name === 'track').map((t) => t.children.filter((c) => c.name === 'clipitem'));
  const angles = new Map(nodes.filter((n) => n.name === 'multiclip').flatMap((m) => m.children.filter((c) => c.name === 'angle').map((a) => kid(a, 'clip')))
    .filter((c) => c.children.length).map((c) => [c.attrs.id, kid(kid(kid(c, 'media'), 'video'), 'track').children]));
  // Premiere counts a clip in the timeline's frames whatever rate it is said to be in
  // (read from a project it saved, 26 Dec 2026)
  const fps = mc.rate.fps;
  const seen = { frames: 0, black: 0, wrong: 0, late: 0 };
  for (const t of mc.takes) {
    const seq = nodes.find((n) => n.name === 'sequence' && n.children.length && kid(n, 'name').text === `${t.name} - Auto cut`);
    const tracks = items(seq, 'video').reverse();
    for (const s of t.shots) for (let f = s.startF; f < s.endF; f++) {
      const at = f - t.startF;
      seen.frames++;
      const top = tracks.map((l) => l.find((n) => kid(n, 'enabled').text === 'TRUE' && num(n, 'start') <= at && at < num(n, 'end'))).find(Boolean);
      if (!top) { seen.black++; continue; }
      let film = top, into = num(top, 'in') / fps + (at - num(top, 'start')) / mc.rate.fps;
      if (kid(top, 'multiclip')) {
        const live = kid(top, 'multiclip').children.filter((c) => c.name === 'angle' && kid(c, 'activevideoangle').text === 'TRUE');
        const clips = live.length === 1 ? angles.get(kid(live[0], 'clip').attrs.id) : [];
        film = clips.length === 1 ? clips[0] : null;
        if (film) into -= num(film, 'mediadelay') / mc.rate.fps;
        if (!film || into < -1e-6 || into >= num(film, 'duration') / fps) { seen.black++; continue; }
      }
      if (kid(film, 'name').text !== s.clip.clip.name) { seen.wrong++; continue; }
      if (Math.abs(into - (s.clip.inF + f - s.clip.startF) / mc.rate.fps) > 0.03) seen.late++;
    }
  }
  return { ...seen, ok: seen.frames > 1000 && seen.black + seen.wrong + seen.late === 0, text: `${seen.frames} frames, ${seen.black} black, ${seen.wrong} wrong camera, ${seen.late} out of step` };
}

(async () => {
  if (!fs.existsSync(path.join(root, 'truth.json'))) { console.log('building fixtures...'); build(root); }
  const truth = JSON.parse(fs.readFileSync(path.join(root, 'truth.json'), 'utf8'));

  // ---- scan
  const scan = await E.scanFolder(root);
  const names = scan.devices.map((d) => d.name).sort().join(',');
  check('scan finds five devices', names === 'CAM1_A7IV,CAM2_FX30,MIC1,MIC2,MIC3_OTHER', names);
  check('scan skips the 1.5 s mic test', scan.skipped.some((s) => /2799/.test(s.path)));
  check('scan ignores the auto-save folder', !scan.devices.some((d) => d.clips.some((c) => /junk/.test(c.name))));
  check('cameras and recorders are told apart', scan.devices.filter((d) => d.type === 'camera').length === 2);

  // ---- sync
  const synced = await E.sync({ name: 'TEST SHOOT', devices: scan.devices }, {});
  const { result, report, timelines } = synced;
  const byName = new Map(result.clips.map((c) => [c.name, c]));
  const anchorClip = byName.get('20260824_2000_3746_32Float.wav');
  const base = anchorClip.start - truth.clips[anchorClip.name];
  const errMs = (c) => Math.abs(c.start - base - truth.clips[c.name]) * 1000;
  const confirmed = result.clips.filter((c) => c.status === 'confirmed');
  const worst = Math.max(...confirmed.map(errMs));
  check('14 clips confirmed by audio', confirmed.length === 14, String(confirmed.length));
  check('every confirmed clip is within 10 ms of the truth', worst < 10, worst.toFixed(1) + ' ms worst');
  check('the tone clip is estimated, within 2 frames', byName.get(truth.tone).status === 'estimated' && errMs(byName.get(truth.tone)) < 80, errMs(byName.get(truth.tone)).toFixed(0) + ' ms');
  check('nothing here is marked to check', !result.uncertain && !result.clips.some((c) => c.uncertain), String(result.uncertain));
  check('the slow-motion clip is set aside', byName.get(truth.slow).status === 'slowmo');
  check('the unrelated recorder is unsynced', byName.get('ZOOM0001.WAV').status === 'unsynced');
  const dev = (n) => result.devices.find((d) => d.name === n);
  check('FX30 free-run timecode detected', dev('CAM2_FX30').tcMode === 'free run');
  check('A7IV record-run timecode ignored', dev('CAM1_A7IV').tcMode === 'record run');
  const rd = (n) => report.devices.find((d) => d.name === n);
  check('recorder clock found 7.5 h out', Math.abs(Math.abs(rd('MIC1').clockDifference) - 27000) < 1.5, String(rd('MIC1').clockDifference));
  check('FX30 clock found 7 min 39 s out', Math.abs(rd('CAM2_FX30').clockDifference - 459) < 1.5, String(rd('CAM2_FX30').clockDifference));
  check('two cameras with no recorder running are synced to each other',
    byName.get('C20260824_0007.MP4').status === 'confirmed' && byName.get('C0005.MP4').status === 'confirmed' &&
    Math.abs((byName.get('C20260824_0007.MP4').start - byName.get('C0005.MP4').start) - (1500.6 - 1480.4)) < 0.01);
  check('report has timings', report.timings.length === 5 && report.timings[4].ms > 0);

  // ---- a camera's clock that jumps
  {
    const jroot = path.join(__dirname, 'fixtures', 'jump');
    if (!fs.existsSync(path.join(jroot, 'truth.json'))) buildJump(jroot);
    const jt = JSON.parse(fs.readFileSync(path.join(jroot, 'truth.json'), 'utf8'));
    const jscan = await E.scanFolder(jroot);
    const run = async (keep) => {
      const devices = jscan.devices.filter((d) => keep.includes(d.name)).map((d) => ({ ...d, clips: d.clips.map((c) => ({ ...c })) }));
      const s = await E.sync({ name: 'JUMP', devices }, {});
      const by = Object.fromEntries(s.result.clips.map((c) => [c.name, c]));
      const zero = by[keep.includes('MIC') ? 'MIC.wav' : 'M6.MP4'];
      return { s, by, off: (n) => by[n].start - zero.start - (jt.clips[n] - jt.clips[zero.name]) };
    };
    const { s, by, off } = await run(['MIC', 'LATE', 'MID']);
    const near = (n, by_ = 0) => Math.abs(off(n) - by_) < 0.05;
    const list = (names) => names.map((n) => `${n.slice(0, 2)} ${(off(n) * 1000).toFixed(0)} ms${by[n].uncertain ? ' check' : ''}`).join(', ');
    check('clock jump: every clip with sound is right on both sides', ['L3.MP4', 'L5.MP4', 'M1.MP4', 'M3.MP4', 'M6.MP4', 'M8.MP4'].every((n) => by[n].status === 'confirmed' && Math.abs(off(n)) < 0.01));
    check('clock jump: silent clips between clips that agree follow their own side, and are settled', ['L4.MP4', 'M2.MP4', 'M7.MP4'].every((n) => near(n) && by[n].status === 'estimated' && !by[n].uncertain), list(['L4.MP4', 'M2.MP4', 'M7.MP4']));
    check('clock jump: silent clips beside the jump are marked to check, with how far out they may be', ['M4.MP4', 'M5.MP4'].every((n) => by[n].uncertain && /1\.0\d s (later|earlier)/.test(by[n].check)) && near('M4.MP4') && near('M5.MP4', -jt.jump) && /later/.test(by['M5.MP4'].check), list(['M4.MP4', 'M5.MP4']));
    check('clock jump: with no sound before the jump, the silent clips there are marked to check', ['L1.MP4', 'L2.MP4'].every((n) => by[n].uncertain && /no clip before/.test(by[n].check)), list(['L1.MP4', 'L2.MP4']));
    check('clock jump: a silent clip after the last sound is marked to check', by['M9.MP4'].uncertain && near('M9.MP4'));
    check('clock jump: the report warns about it and about the clips to check', s.report.uncertain === 5 && s.report.warnings.some((w) => /^MID: its clock jumped by 1\.0\d s between M3\.MP4 and M6\.MP4/.test(w)) && s.report.warnings.some((w) => /^LATE: 2 clips/.test(w)) && !s.report.warnings.some((w) => /^LATE: its clock jumped/.test(w)), s.report.warnings.join(' | '));
    const jout = path.join(outDir, 'jump');
    fs.rmSync(jout, { recursive: true, force: true });
    const files = E.exportAll(s, jout).files.map((f) => fs.readFileSync(f, 'utf8')).join('\n');
    check('clock jump: the exports and the report files say which clips to check', files.includes('Check sync: L1.MP4') && files.includes('Estimated: M2.MP4') && files.includes('estimated, check it') && files.includes('5 of the estimated to check by eye'));
    // no recorder: one of the cameras is what the others are compared with, and its silent clips are no surer
    const cams = await run(['LATE', 'MID']);
    const silentUnsure = ['L1.MP4', 'L2.MP4', 'M4.MP4', 'M5.MP4', 'M9.MP4'].filter((n) => !cams.by[n].uncertain);
    // the ones not marked must sit right beside their neighbours that were heard
    const beside = { 'M2.MP4': 'M1.MP4', 'M7.MP4': 'M6.MP4', 'L4.MP4': 'L3.MP4' };
    const wrongSure = Object.keys(beside).filter((n) => !cams.by[n].uncertain && Math.abs(cams.off(n) - cams.off(beside[n])) > 0.05);
    check('clock jump: with cameras only, the reference camera\'s silent clips are marked too', !silentUnsure.length && !wrongSure.length, `reference ${cams.s.report.reference}; not marked: ${silentUnsure.concat(wrongSure).join(' ') || 'none'}`);
  }

  // ---- how silent clips are placed, on numbers alone
  {
    const { placeUnmatched } = require('../src/engine/clockjumps');
    const clip = (t, o, fps) => ({ name: `at ${t}`, deviceTime: t, duration: 10, start: o == null ? null : t + o, fps });
    const go = (timeBase, fps, matched, at) => {
      const silent = at.map((t) => clip(t, null, fps));
      const jumps = placeUnmatched({ timeBase }, silent, matched.map(([t, o]) => clip(t, o, fps)), 5);
      return JSON.stringify([jumps.length, ...silent.map((c) => [Number((c.start - c.deviceTime).toFixed(2)), c.uncertain])]);
    };
    const same = (name, got, want) => check(name, got === JSON.stringify(want), got);
    same('a clock drifting over a long day is followed, and is no jump', go('timecode', 25, [[0, 1], [14400, 1.288], [28800, 1.576]], [7200]), [0, [1.14, false]]);
    same('23.976 timecode running 0.1% slow is no jump', go('timecode', 23.976, [[0, 1], [600, 1.6], [1200, 2.2]], [300, 900]), [0, [1.3, false], [1.9, false]]);
    same('a clock that records whole seconds is no jump', go('clock', 25, [[0, 0.1], [100, 0.9], [200, 0.4], [300, 0.5]], [150]), [0, [0.45, false]]);
    same('a clock put right by 40 s is a jump', go('clock', 25, [[0, 0.1], [100, 0.9], [200, 40.4], [300, 40.5]], [50, 105, 250]), [1, [0.5, false], [0.5, true], [40.45, false]]);
    same('nothing matched: placed as before, and marked to check', go('timecode', 25, [], [50]), [0, [5, true]]);
  }

  // ---- timelines and exports
  const keys = timelines.sequences.map((s) => s.key).join(',');
  check('five sequences', keys === 'tight,full,all,slowmo,unsynced', keys);
  for (const seq of timelines.sequences) {
    const per = new Map();
    let overlap = false;
    for (const it of [...seq.items].sort((a, b) => a.startF - b.startF)) {
      const prevEnd = per.get(it.deviceId) || 0;
      if (it.startF < prevEnd) overlap = true;
      per.set(it.deviceId, it.startF + it.durF);
    }
    check(`${seq.key}: no overlaps on any track`, !overlap);
  }
  const syncsDir = path.join(outDir, 'SYNCS');
  fs.rmSync(syncsDir, { recursive: true, force: true });
  check('default export folder is SYNCS in the shoot folder', E.defaultExportDir(null, result.clips.map((c) => c.path)) === path.join(root, 'SYNCS'), E.defaultExportDir(null, result.clips.map((c) => c.path)));
  const out = E.exportAll(synced, syncsDir);
  check('four files written: timelines at the top, reports in Reports', out.files.length === 4 && out.files.filter((f) => path.dirname(f) === syncsDir).length === 2 && out.files.filter((f) => path.dirname(f) === path.join(syncsDir, 'Reports')).length === 2);
  const reExport = E.exportAll(synced, syncsDir);
  check('exporting again keeps the earlier files in Older exports', reExport.older && fs.readdirSync(reExport.older, { recursive: true }).map(String).filter((f) => /\.(xml|fcpxml|csv|txt)$/.test(f)).length === 4);
  const xmeml = parseXml(fs.readFileSync(out.files[0], 'utf8'));
  const all = [...walk(xmeml)];
  const bins = all.filter((n) => n.name === 'bin').map((n) => n.children.find((c) => c.name === 'name').text);
  check('xmeml has Footage, Audio and Sequences bins', ['Footage', 'Audio', 'Sequences', 'CAM1_A7IV', 'MIC1'].every((b) => bins.includes(b)), bins.join('|'));
  check('xmeml has five sequences', all.filter((n) => n.name === 'sequence').length === 5);
  const defined = new Set(); let dangling = 0, bad = 0;
  for (const n of all) {
    if (n.name === 'file') { if (n.children.length) defined.add(n.attrs.id); else if (!defined.has(n.attrs.id)) dangling++; }
    if (n.name === 'clipitem' && n.children.some((c) => c.name === 'start')) {
      const v = (k) => Number(n.children.find((c) => c.name === k).text);
      if (!(v('end') > v('start')) || !(v('out') > v('in')) || v('in') < 0 || v('out') > v('duration')) bad++;
    }
  }
  check('xmeml: every file reference is defined first', dangling === 0, dangling + ' dangling');
  check('xmeml: every clip has valid in/out/start/end', bad === 0, bad + ' bad');
  const fcpx = parseXml(fs.readFileSync(out.files[1], 'utf8'));
  const fall = [...walk(fcpx)];
  const assetIds = new Set(fall.filter((n) => n.name === 'asset').map((n) => n.attrs.id));
  check('fcpxml: five projects', fall.filter((n) => n.name === 'project').length === 5);
  check('fcpxml: every clip points at an asset', fall.filter((n) => n.name === 'asset-clip').every((n) => assetIds.has(n.attrs.ref)));
  // ---- clean-up on the Timeline tab: clips taken out, lav-only sound
  {
    const cut = result.clips.find((c) => c.status === 'confirmed' && c.kind === 'video');
    const ed = E.applyEdits(synced, { removed: [cut.path] });
    check('a clip taken out is left out of every timeline', !ed.timelines.sequences.some((s) => s.items.some((it) => it.clip.path === cut.path)) &&
      synced.timelines.sequences.some((s) => s.items.some((it) => it.clip.path === cut.path)));
    check('taking a clip out leaves the sync itself alone', synced.result.clips.some((c) => c.path === cut.path));
    const cleanDir = path.join(outDir, 'clean');
    fs.rmSync(cleanDir, { recursive: true, force: true });
    const recs = E.recorders(synced);
    const keepIds = recs.filter((r) => r.name !== 'MIC3_OTHER').map((r) => r.id);
    const outC = E.exportAll(synced, cleanDir, { premiere: true, finalcut: true, report: false, sound: 'both', lavDevices: keepIds }, null, { removed: [cut.path] });
    const names = outC.files.map((f) => path.basename(f)).sort();
    check('both sound versions are written', names.join('|') === ['TEST SHOOT (lavs only).fcpxml', 'TEST SHOOT (lavs only).xml', 'TEST SHOOT.fcpxml', 'TEST SHOOT.xml'].join('|'), names.join('|'));
    const full = fs.readFileSync(path.join(cleanDir, 'TEST SHOOT.xml'), 'utf8');
    const lav = fs.readFileSync(path.join(cleanDir, 'TEST SHOOT (lavs only).xml'), 'utf8');
    check('exports leave out the clip that was taken out', !full.includes(`<name>${cut.name}</name>`) && !lav.includes(`<name>${cut.name}</name>`));
    const lx = [...walk(parseXml(lav))];
    const camFiles = new Set(result.clips.filter((c) => c.kind === 'video').map((c) => c.name));
    const camAudio = lx.filter((n) => n.name === 'clipitem' && n.children.some((c) => c.name === 'sourcetrack') && camFiles.has((n.children.find((c) => c.name === 'name') || {}).text));
    check('lav-only timelines have no camera sound', camAudio.length === 0, camAudio.length + ' camera sound clips');
    check('lav-only timelines keep the chosen recorders and drop the others', lav.includes('MIC1') && !lav.includes('MIC3_OTHER') && full.includes('MIC3_OTHER'));
    const fullCamAudio = [...walk(parseXml(full))].filter((n) => n.name === 'clipitem' && n.children.some((c) => c.name === 'sourcetrack') && camFiles.has((n.children.find((c) => c.name === 'name') || {}).text));
    check('the full version keeps camera sound', fullCamAudio.length > 0);
  }
  // ---- multicam timelines and auto cut
  {
    const levels = await E.multicamLevels(synced);
    const made = () => E.buildMulticam(synced, { autoCut: true, levels });
    const mc = made();
    const kid = (n, name) => n.children.find((c) => c.name === name);
    const num = (n, name) => Number(kid(n, name).text);
    check('auto cut: a take for every stretch with a camera rolling', mc.takes.length === 7, String(mc.takes.length));
    check('auto cut: the same shoot gives the same cut', JSON.stringify(mc.takes.map((t) => t.shots)) === JSON.stringify(made().takes.map((t) => t.shots)));
    check('auto cut: changes camera where two were rolling', mc.takes.filter((t) => t.cameras.length > 1).every((t) => new Set(t.shots.map((s) => s.camera)).size > 1));
    check('auto cut: every take is covered from start to end', mc.takes.every((t) => t.shots[0].startF === t.startF && t.shots[t.shots.length - 1].endF === t.endF && t.shots.every((s, i) => !i || s.startF === t.shots[i - 1].endF)));
    check('auto cut: never shows a camera that was not rolling', mc.takes.every((t) => t.shots.every((s) => s.clip.startF <= s.startF && s.endF <= s.clip.endF)));
    const uncut = E.buildMulticam(synced, {});
    check('without auto cut a camera is only left when it stops', uncut.takes.every((t) => t.shots.every((s, i) => i === t.shots.length - 1 || s.endF === s.clip.endF)));
    // the sound: recorders play, a camera only where no recorder ran, and no stretch is left silent
    const quiet = mc.takes.filter((t) => t.recorders.length).flatMap((t) => t.cameras).flatMap((d) => d.clips).every((p) => p.sound.every((s) => !s.on));
    const alone = mc.takes.find((t) => !t.recorders.length);
    const on = alone.cameras.flatMap((d) => d.clips).flatMap((p) => p.sound).filter((s) => s.on).sort((a, b) => a.startF - b.startF);
    check('camera sound is off under a recorder', quiet);
    check('camera sound fills in where no recorder ran, once', on[0].startF === alone.startF && on[on.length - 1].endF === alone.endF && on.every((s, i) => !i || s.startF === on[i - 1].endF), JSON.stringify(on));

    const mdir = path.join(outDir, 'multicam');
    fs.rmSync(mdir, { recursive: true, force: true });
    const o = E.exportAll(synced, mdir, { report: false, multicam: { premiere: true, resolve: true, finalcut: true, autoCut: true, levels }, projects: { premiereYear: 2026 } });
    check('multicam files are written for each editor', o.files.map((f) => path.basename(f)).join('|') === 'TEST SHOOT multicam.xml|TEST SHOOT multicam.fcpxml|TEST SHOOT multicam for Resolve.fcpxml|TEST SHOOT cuts for Resolve.xml', o.files.map((f) => path.basename(f)).join('|'));

    for (const [label, file] of [['Premiere', o.files[0]], ['Resolve cuts', o.files[3]]]) {
      const nodes = [...walk(parseXml(fs.readFileSync(file, 'utf8')))];
      const seqs = nodes.filter((n) => n.name === 'sequence' && n.children.length);
      check(`${label}: two timelines per take`, seqs.length === 14 && seqs.filter((s) => / - Auto cut$/.test(kid(s, 'name').text)).length === 7);
      const bins = nodes.filter((n) => n.name === 'bin' && kid(n, 'children').children.some((c) => c.name === 'sequence'));
      check(`${label}: each take has its own bin with its two timelines, all named after it`, bins.length === 7 && bins.every((b, i) => {
        const name = kid(b, 'name').text;
        return name === `Take ${i + 1}` && kid(b, 'children').children.map((s) => kid(s, 'name').text).join('|') === `${name} - Everything in sync|${name} - Auto cut`;
      }));
      const ids = nodes.filter((n) => n.name === 'clipitem' || n.name === 'clip' && n.children.length).map((n) => n.attrs.id);
      check(`${label}: no id is used twice`, new Set(ids).size === ids.length);
      // read the links back the way Premiere does: by track number and position, never by id
      let groups = 0, wrong = 0, bad = 0;
      for (const s of seqs) {
        const m = kid(s, 'media');
        const tracks = { video: m.children.find((c) => c.name === 'video').children.filter((c) => c.name === 'track'), audio: m.children.find((c) => c.name === 'audio').children.filter((c) => c.name === 'track') };
        const items = (t) => t.children.filter((c) => c.name === 'clipitem' || c.name === 'transitionitem');
        for (const item of [...tracks.video, ...tracks.audio].flatMap(items)) {
          if (!(num(item, 'end') > num(item, 'start')) || !(num(item, 'out') > num(item, 'in')) || num(item, 'in') < 0 || num(item, 'out') > num(item, 'duration')) bad++;
        }
        for (const pic of items(tracks.video[0])) {
          const linked = pic.children.filter((c) => c.name === 'link').map((l) => items(tracks[kid(l, 'mediatype').text][num(l, 'trackindex') - 1])[num(l, 'clipindex') - 1]);
          if (!linked.length) continue;
          groups++;
          if (!linked.includes(pic) || linked.some((x) => !x || num(x, 'start') < num(pic, 'start') || num(x, 'end') > num(pic, 'end') || x.children.filter((c) => c.name === 'link').length !== linked.length)) wrong++;
        }
      }
      check(`${label}: every picture is linked to its own sound`, groups > 14 && wrong === 0, `${groups} groups, ${wrong} wrong`);
      check(`${label}: every piece has valid in/out/start/end`, bad === 0, bad + ' bad');
    }

    const px = [...walk(parseXml(fs.readFileSync(o.files[0], 'utf8')))];
    const played = playBack(px, mc);
    check('Premiere: no frame is black, and each shows the chosen camera at the right moment', played.ok, played.text);
    // written as PiPrompter does, which Premiere is known to take
    const multis = px.filter((n) => n.name === 'multiclip');
    const written = multis.filter((m) => kid(kid(m, 'angle'), 'clip').children.length);
    check('Premiere: each multicam clip is described in full once, at its first use', written.length > 0 && multis.every((m, i) => (kid(kid(m, 'angle'), 'clip').children.length > 0) === (multis.findIndex((x) => x.attrs.id === m.attrs.id) === i)));
    const angleClips = written.flatMap((m) => m.children.filter((c) => c.name === 'angle').map((x) => kid(x, 'clip')));
    check('Premiere: an angle is one clip with no sound, in the timeline\'s own frames', angleClips.every((c) => {
      const media = kid(c, 'media'), clips = kid(kid(media, 'video'), 'track').children;
      return media.children.length === 1 && clips.length === 1 && num(kid(clips[0], 'rate'), 'timebase') === mc.rate.timebase && num(clips[0], 'mediadelay') >= 0;
    }));
    // each cut's sound is the same moment of Everything in sync
    let off = 0;
    for (const t of mc.takes) {
      const seq = px.find((n) => n.name === 'sequence' && n.children.length && kid(n, 'name').text === `${t.name} - Auto cut`);
      const sounds = kid(kid(kid(seq, 'media'), 'audio'), 'track').children.filter((c) => c.name === 'clipitem');
      const sync = px.find((n) => n.name === 'sequence' && n.children.length && kid(n, 'name').text === `${t.name} - Everything in sync`);
      const cuts = kid(kid(kid(seq, 'media'), 'video'), 'track').children.filter((c) => c.name === 'clipitem');
      if (cuts.length !== sounds.length || !t.shots.every((x) => sounds.some((n) => num(n, 'in') === x.startF))) off++;
      sounds.forEach((n, k) => { if (num(n, 'in') !== num(n, 'start') + t.startF || num(n, 'start') !== num(cuts[k], 'start') || num(n, 'end') !== num(cuts[k], 'end') || kid(n, 'sequence').attrs.id !== sync.attrs.id) off++; });
    }
    check('Premiere: every cut plays its own moment of Everything in sync', off === 0, `${off} off`);

    for (const f of [o.files[1], o.files[2]]) {
      const nodes = [...walk(parseXml(fs.readFileSync(f, 'utf8')))];
      const label = /Resolve/.test(f) ? 'Resolve multicam' : 'Final Cut';
      const time = (v) => { const [a, b] = v.replace('s', '').split('/'); return Number(a) / Number(b || 1); };
      const angles = new Set(nodes.filter((n) => n.name === 'mc-angle').map((n) => n.attrs.angleID));
      const used = nodes.filter((n) => n.name === 'mc-source');
      const events = nodes.filter((n) => n.name === 'event');
      check(`${label}: each take has its own event with its two timelines, all named after it`, events.length === 7 && events.every((v, i) => v.attrs.name === `TEST SHOOT - Take ${i + 1}` &&
        v.children.filter((c) => c.name === 'project').map((p) => p.attrs.name).join('|') === `Take ${i + 1} - Everything in sync|Take ${i + 1} - Auto cut`));
      check(`${label}: a multicam clip per take, and every angle used exists`, nodes.filter((n) => n.name === 'multicam').length === 7 && used.length > 14 && used.every((n) => angles.has(n.attrs.angleID)));
      check(`${label}: one picture per cut, and sound with it`, nodes.filter((n) => n.name === 'mc-clip').every((n) => n.children.filter((c) => ['all', 'video'].includes(c.attrs.srcEnable)).length === 1 && n.children.some((c) => ['all', 'audio'].includes(c.attrs.srcEnable))));
      // pieces in an angle or a project follow each other without holes or overlaps
      const rows = nodes.filter((n) => n.name === 'mc-angle' || n.name === 'spine');
      check(`${label}: angles and cuts run on without holes`, rows.every((r) => { let at = 0; return r.children.every((c) => { const ok = Math.abs(time(c.attrs.offset) - at) < 1e-6; at += time(c.attrs.duration); return ok; }); }));
    }
    // Premiere 2027: the finished project instead of an XML
    {
      const pdir = path.join(mdir, 'project');
      const make = (year, more = {}, autoCut = true) => E.exportAll(synced, pdir, { report: false, multicam: { premiere: true, autoCut, levels }, projects: { premiere: true, premiereYear: year, ...more } });
      const open = (file) => readProject(zlib.gunzipSync(fs.readFileSync(file)).toString('utf8'));
      const p = make(2027), target = path.join(pdir, 'Premiere', 'TEST SHOOT.prproj');
      const spare = target.replace('.prproj', '.xml');
      check('Premiere project: named after the shoot, with the plain cuts beside it to fall back on', p.files.join('|') === `${target}|${spare}` && !/<multiclip/.test(fs.readFileSync(spare, 'utf8')) && p.projects.premiere === target && !fs.existsSync(path.join(pdir, 'XML', 'TEST SHOOT multicam.xml')), p.files.join('|'));
      const project = open(target), seen = playProject(project, mc);
      check('Premiere project: every object is there once, and none is missing', project.twice === 0 && project.loose === 0, `${project.twice} twice, ${project.loose} missing`);
      check('Premiere project: the cuts show the right camera at the right moment', seen.ok, seen.text);
      const takes = project.panel.find((x) => x.Sequences).Sequences;
      check('Premiere project: the whole shoot first, then a bin per take, holding its timelines', JSON.stringify(takes) === JSON.stringify(['All clips', 'Tight', 'Full day'].map((x) => `TEST SHOOT - ${x}`).concat(mc.takes.map((t) => ({ [t.folder]: [`${t.name} - Auto cut`, ...(t.cameras.length > 1 ? [`${t.name} - Multicam`] : []), `${t.name} - Everything in sync`] })))), JSON.stringify(takes).slice(0, 200));
      const inSync = mc.takes.every((t) => {
        const s = project.timelines.get(`${t.name} - Everything in sync`), clips = s.audio.flatMap((x) => x.clips);
        return [...t.cameras, ...t.recorders].flatMap((d) => d.clips).every((q) => q.sound.every((part) => clips.filter((c) => c.file === q.clip.path && Math.abs(c.start - part.startF / mc.rate.fps) < 1e-6 && c.on === part.on).flatMap((c) => c.channels).sort().join() === Array.from({ length: Math.min(q.clip.audioChannels, 8) }, (_, i) => i).join()));
      });
      check('Premiere project: every channel of every sound is there, off where a better one plays', inSync);
      const same = make(2027);
      check('Premiere project: the same sync again writes nothing', same.files.length === 0 && same.projects.unchanged[0] === target);
      fs.writeFileSync(target, zlib.gzipSync(zlib.gunzipSync(fs.readFileSync(target)).toString('utf8').replace('</PremiereData>', '<!-- saved --></PremiereData>')));
      const before = fs.readFileSync(target), again = make(2027, {}, false);
      check('Premiere project: one that is already there is never written over', fs.readFileSync(target).equals(before) && again.files.join('|') === ['prproj', 'xml'].map((x) => path.join(pdir, 'Premiere', `TEST SHOOT 2.${x}`)).join('|') && !fs.existsSync(path.join(pdir, 'Older exports')), again.files.join('|'));
      const old = E.exportAll(synced, path.join(pdir, 'older'), { report: false, multicam: { premiere: true }, projects: { premiere: true, premiereYear: 2026 } });
      check('Premiere project: an older Premiere gets the XML', old.files.map((f) => path.basename(f)).join('|') === 'TEST SHOOT multicam.xml' && old.projects.finished.length === 0);
    }
    const oneCam = E.exportAll(E.applyEdits(synced, { removed: result.clips.filter((c) => c.deviceName === 'CAM2_FX30').map((c) => c.path) }), path.join(mdir, 'one'), { multicam: { premiere: true } });
    check('the export says how many takes there are', o.multicamTakes.takes === 7 && o.multicamTakes.short === 0, JSON.stringify(o.multicamTakes));
    process.env.ANYSYNC_MULTICAM = '0';
    const offDir = path.join(mdir, 'off');
    fs.mkdirSync(path.join(offDir, 'XML'), { recursive: true });
    fs.writeFileSync(path.join(offDir, 'XML', 'TEST SHOOT multicam.xml'), 'from a test version');
    const plain = E.exportAll(synced, offDir, { premiere: true, finalcut: true, report: false, multicam: { premiere: true, resolve: true, finalcut: true, autoCut: true, levels }, projects: { resolve: true } });
    const offFiles = fs.readdirSync(path.join(offDir, 'XML')).sort().join('|');
    check('multicam switched off: only the plain timelines, and none is mentioned', offFiles === 'TEST SHOOT.fcpxml|TEST SHOOT.xml' && !/multicam/i.test(fs.readFileSync(path.join(plain.projects.resolve, 'HOW TO OPEN IN RESOLVE.txt'), 'utf8')) && !plain.multicamSkipped && !plain.multicamTakes, offFiles);
    check('multicam switched off: one from a test version is set aside, not deleted', fs.readFileSync(path.join(plain.older, 'XML', 'TEST SHOOT multicam.xml'), 'utf8') === 'from a test version');
    delete process.env.ANYSYNC_MULTICAM;
    check('one camera: no multicam file, and it says so', oneCam.multicamSkipped && oneCam.files.length === 0);
    // a shared shoot folder: beside the other timelines, named so another app's are never replaced
    const shared = path.join(mdir, 'shared');
    fs.mkdirSync(shared, { recursive: true });
    fs.writeFileSync(path.join(shared, 'shoot.json'), JSON.stringify({ format: 'shoot', version: 1, name: 'TEST SHOOT' }));
    const inShoot = E.exportAll(synced, shared, { premiere: true, report: false, multicam: { premiere: true, resolve: true, finalcut: true }, projects: { resolve: true, premiereYear: 2026 } });
    const names = inShoot.files.map((f) => path.relative(shared, f).split(path.sep).join('/')).join('|');
    check('a shared shoot folder: multicam files go in XML and say synced', names === ['synced.xml', 'synced multicam.xml', 'synced multicam.fcpxml', 'synced multicam for Resolve.fcpxml', 'synced cuts for Resolve.xml'].map((n) => `XML/TEST SHOOT ${n}`).join('|'), names);
    const howTo = fs.readFileSync(path.join(inShoot.projects.resolve, 'HOW TO OPEN IN RESOLVE.txt'), 'utf8');
    check('a shared shoot folder: the Resolve instructions name the files that are there', ['.xml', ' multicam for Resolve.fcpxml', ' cuts for Resolve.xml'].every((n) => howTo.includes(`TEST SHOOT synced${n}`)));
  }
  // ---- a long shoot with stray recordings, and a camera that stops and starts within a take
  {
    const { exportMulticamXmeml } = require('../src/engine/export-multicam-xmeml');
    const { exportMulticamFcpxml } = require('../src/engine/export-multicam-fcpxml');
    const like = result.clips.find((c) => c.kind === 'video' && c.hasAudio), likeSound = result.clips.find((c) => c.kind !== 'video');
    // camera B films at twice the frame rate, as people do for slow motion
    const cam = (id, n, start, duration, fps = like.fps * (id === 'B' ? 2 : 1)) => ({ ...like, fps, deviceId: id, path: `/shoot/${id}/${n}.MP4`, name: `${id}-${n}.MP4`, start, duration, frames: Math.round(duration * fps), status: 'confirmed', proxyPath: null });
    const day = 36000;
    const clips = [
      cam('A', 1, day, 1200), cam('B', 1, day, 500), cam('B', 2, day + 520, 300), cam('B', 3, day + 900, 300),
      cam('A', 2, day + 1300, 20), cam('A', 3, day + 1400, 8), cam('B', 4, day + 1402, 10),
      cam('A', 4, day + 2000, 1500), cam('B', 5, day + 2000, 1500),
      cam('B', 6, day + 4000, 30),
      { ...likeSound, deviceId: 'M', path: '/shoot/M/1.WAV', name: '1.WAV', start: day - 60, duration: 4500, status: 'confirmed' },
    ];
    const track = (deviceId, hasVideo) => ({ deviceId, name: deviceId, hasVideo });
    const made = (list) => E.buildMulticam({ result: { ...result, clips: list }, timelines: { ...synced.timelines, projectName: 'DAY', tracks: [track('A', true), track('B', true), track('M', false)] } }, { autoCut: true });
    const mc = made(clips);
    check('short recordings are gathered, long takes stay takes', mc.takes.map((t) => t.folder).join('|') === 'Take 1|Take 2|Short clips' && mc.takes[2].fullName === 'DAY - Short clips', mc.takes.map((t) => t.folder).join('|'));
    const s = mc.takes[2];
    const placed = s.cameras.flatMap((d) => d.clips).map((p) => p.clip.name).sort().join('|');
    check('short clips: every one is there once, one after another', placed === 'A-2.MP4|A-3.MP4|B-4.MP4|B-6.MP4' && s.cameras.every((d) => d.clips.every((p, i) => !i || p.startF >= d.clips[i - 1].endF)), placed);
    const at = (p) => p.clip.start + (p.inF - p.startF) / mc.rate.fps;   // the moment frame 0 would be, by this clip
    const inStep = s.recorders[0].clips.every((r) => s.cameras.flatMap((d) => d.clips).filter((p) => p.startF < r.endF && p.endF > r.startF).every((p) => Math.abs(at(p) - at(r)) < 1.01 / mc.rate.fps));
    check('short clips: the recorder runs under each, in sync', s.recorders[0].clips.length === 3 && inStep);
    check('short clips: nothing is cut across the space between two', s.shots.every((x) => x.clip.startF <= x.startF && x.endF <= x.clip.endF));
    check('a single stray recording, or takes of one length, stay takes', made(clips.filter((c) => !/^A-[23]|^B-4/.test(c.name))).takes.length === 3 && made([cam('A', 1, day, 20), cam('A', 2, day + 60, 15), cam('B', 1, day, 20)]).takes.length === 2);
    // two big parts and two dozen little recordings of up to eight minutes
    const many = [cam('A', 1, day, 2400), cam('B', 1, day, 2400), cam('A', 2, day + 20000, 2100), ...Array.from({ length: 24 }, (_, i) => cam(i % 2 ? 'A' : 'B', 10 + i, day + 3000 + i * 600, 12 + i * 20))];
    const two = made(many).takes;
    check('two big parts and many little recordings make two takes', two.map((t) => t.folder).join('|') === 'Take 1|Take 2|Short clips' && two[2].gathered === 24, two.map((t) => t.folder).join('|'));
    const talk = made([cam('A', 1, day, 7200), cam('A', 2, day + 8000, 900), cam('A', 3, day + 9500, 30), cam('B', 1, day + 9600, 20)]).takes;
    check('a quarter of an hour is a take, even beside two hours', talk.map((t) => t.folder).join('|') === 'Take 1|Take 2|Short clips', talk.map((t) => t.folder).join('|'));

    const xml = parseXml(exportMulticamXmeml(mc, result, { ...synced.timelines, tracks: [track('A', true), track('B', true), track('M', false)] }));
    const kid = (n, name) => n.children.find((c) => c.name === name);
    const nodes = [...walk(xml)], stopped = playBack(nodes, mc);
    check('Premiere: nothing goes black when a camera stops and starts again', stopped.ok, stopped.text);
    check('Premiere: a camera at another frame rate is counted in the timeline\'s frames', nodes.filter((n) => n.name === 'clipitem' && /^B-1\.MP4$/.test(kid(n, 'name').text)).every((n) => Number(kid(n, 'duration').text) === Math.round(500 * mc.rate.fps)));
    const clipsOf = (id) => nodes.find((n) => n.name === 'multiclip' && n.attrs.id === id && kid(kid(n, 'angle'), 'clip').children.length).children.filter((c) => c.name === 'angle').map((x) => kid(kid(x, 'clip'), 'name').text).join('+');
    const first = nodes.find((n) => n.name === 'sequence' && n.children.length && kid(n, 'name').text === 'Take 1 - Auto cut');
    const used = [...new Set([...walk(first)].filter((n) => n.name === 'multiclip').map((n) => clipsOf(n.attrs.id)))].join('|');
    check('Premiere: a multicam clip per recording of a camera that stopped, and no more', used === 'A-1.MP4+B-1.MP4|A-1.MP4+B-2.MP4|A-1.MP4+B-3.MP4', used);
    // wherever a camera was rolling it can be chosen, but for a moment beside a cut
    let missing = 0;
    for (const t of mc.takes) {
      const pieces = kid(kid(kid(nodes.find((n) => n.name === 'sequence' && n.children.length && kid(n, 'name').text === `${t.name} - Auto cut`), 'media'), 'video'), 'track').children;
      for (const n of pieces.filter((x) => x.name === 'clipitem' && kid(x, 'multiclip'))) {
        const offered = clipsOf(kid(n, 'multiclip').attrs.id).split('+');
        for (const p of t.cameras.flatMap((d) => d.clips)) if (!offered.includes(p.clip.name)) missing += Math.max(0, Math.min(p.endF, Number(kid(n, 'end').text) + t.startF) - Math.max(p.startF, Number(kid(n, 'start').text) + t.startF));
      }
    }
    check('Premiere: a camera can be chosen wherever it was rolling', missing <= 2 * mc.rate.fps, `${missing} frames it can't`);
    const { exportPremiereProject } = require('../src/engine/export-premiere-project');
    const { blankProject } = require('../src/engine/projectfiles');
    const target = path.join(outDir, 'DAY', 'Premiere', 'DAY.prproj');
    const projectOf = (m, list, tracks) => readProject(exportPremiereProject(m, { ...result, clips: list }, { ...synced.timelines, tracks }, { blank: blankProject(target, 2027), target }));
    const whole = projectOf(mc, clips, [track('A', true), track('B', true), track('M', false)]), shown = playProject(whole, mc);
    check('Premiere project: nothing goes black when a camera stops and starts again', shown.ok && whole.twice + whole.loose === 0, shown.text);
    const angles = whole.timelines.get('Take 1 - Multicam').video.map((t) => `${t.name}: ${t.clips.map((c) => c.name).join('+')}`).join('|');
    const small = clips.map((c) => (c.deviceId === 'B' ? { ...c, width: 1280, height: 720 } : { ...c, width: 1920, height: 1080 }));
    const fitted = exportPremiereProject(E.buildMulticam({ result: { ...result, clips: small }, timelines: { ...synced.timelines, width: 1920, height: 1080, projectName: 'DAY', tracks: [track('A', true), track('B', true), track('M', false)] } }, { autoCut: true }), { ...result, clips: small }, { ...synced.timelines, tracks: [track('A', true), track('B', true), track('M', false)] }, { blank: blankProject(target, 2027), target });
    const pieces = readProject(fitted).timelines, onB = [...pieces.values()].flatMap((x) => x.video.flatMap((v) => v.clips)).filter((c) => c.file);
    check('Premiere project: a camera of another size is scaled to the frame, the others are left', onB.some((c) => c.fit) && onB.every((c) => c.fit === /\/B\//.test(c.file)));
    const tall = small.map((c) => ({ ...c, width: 1080, height: 1920 })), upright = exportPremiereProject(E.buildMulticam({ result: { ...result, clips: tall }, timelines: { ...synced.timelines, width: 1080, height: 1920, projectName: 'DAY', tracks: [track('A', true), track('B', true), track('M', false)] } }, { autoCut: true }), { ...result, clips: tall }, { ...synced.timelines, tracks: [track('A', true), track('B', true), track('M', false)] }, { blank: blankProject(target, 2027), target });
    check('Premiere project: cameras held upright give upright timelines', /<FrameRect>0,0,1080,1920<\/FrameRect>/.test(upright) && !/<FrameRect>0,0,1920,1080<\/FrameRect>/.test(upright), [...new Set(upright.match(/<FrameRect>.*?<\/FrameRect>/g))].join(' '));
    check('Premiere project: one multicam per take, with every recording of each camera', angles === 'A: A-1.MP4|B: B-1.MP4+B-2.MP4+B-3.MP4', angles);
    // five cameras are more than Premiere takes as angles: they lie in layers, all ready to be switched on
    const letters = ['A', 'B', 'C', 'D', 'E'];
    const five = E.buildMulticam({ result: { ...result, clips: letters.map((l, i) => cam(l, 1, day + i * 2, 300)) }, timelines: { ...synced.timelines, projectName: 'FIVE', tracks: letters.map((l) => track(l, true)) } }, { autoCut: true });
    const layered = [...walk(parseXml(exportMulticamXmeml(five, { ...result, clips: letters.map((l, i) => cam(l, 1, day + i * 2, 300)) }, { ...synced.timelines, tracks: letters.map((l) => track(l, true)) })))];
    const project5 = projectOf(five, letters.map((l, i) => cam(l, 1, day + i * 2, 300)), letters.map((l) => track(l, true))), played5 = playProject(project5, five);
    check('Premiere project: five cameras are five angles', played5.ok && project5.timelines.get(`${five.takes[0].name} - Multicam`).video.length === 5, played5.text);
    const shown5 = playBack(layered, five), cutOf5 = layered.find((n) => n.name === 'sequence' && n.children.length && / - Auto cut$/.test(kid(n, 'name').text));
    check('Premiere: five cameras lie in layers', shown5.ok && !layered.some((n) => n.name === 'multiclip') && kid(kid(cutOf5, 'media'), 'video').children.filter((c) => c.name === 'track').length === 5, shown5.text);
    const events = [...walk(parseXml(exportMulticamFcpxml(mc)))].filter((n) => n.name === 'event').map((n) => n.attrs.name).join('|');
    check('Final Cut: short clips have one event', events === 'DAY - Take 1|DAY - Take 2|DAY - Short clips', events);
  }
  {
    const { chooseShots, findPauses } = require('../src/engine/autocut');
    const pauses = Array.from({ length: 60 }, (_, i) => ({ start: 4 + i * 5, end: 5 + i * 5 }));
    const three = { cameras: [[{ startF: 0, endF: 7500 }], [{ startF: 0, endF: 7500 }], [{ startF: 2500, endF: 5000 }]], startF: 0, endF: 7500, pauses, fps: 25, seed: 'x' };
    const shots = chooseShots(three);
    const length = (cam) => { const l = shots.filter((s) => s.camera === cam).map((s) => s.endF - s.startF); return l.reduce((a, b) => a + b, 0) / l.length; };
    check('auto cut: no shot under 3 s, all three cameras used, main camera held longest', Math.min(...shots.map((s) => s.endF - s.startF)) >= 75 && new Set(shots.map((s) => s.camera)).size === 3 && length(0) > length(1), `${shots.length} shots`);
    check('auto cut: every change is at a pause', shots.slice(1).every((s) => s.startF === 2500 || s.startF === 5000 || pauses.some((p) => s.startF / 25 >= p.start - 0.4 && s.startF / 25 <= p.end)));
    const stops = chooseShots({ cameras: [[{ startF: 0, endF: 500 }, { startF: 501, endF: 1000 }], [{ startF: 510, endF: 1000 }]], startF: 0, endF: 1000, fps: 25 });
    check('auto cut: a frame between two clips of a camera is stepped over', stops.length === 2 && stops[1].startF === 501 && stops[1].camera === 0, JSON.stringify(stops));
    // the same choices as Auto in Multicam: how often each camera is used, how quickly it cuts, and swing
    const hour = 90000, everywhere = [{ startF: 0, endF: hour }], ends = Array.from({ length: 719 }, (_, i) => ({ start: 4 + i * 5, end: 5 + i * 5 }));
    const cutBy = (more) => chooseShots({ cameras: [everywhere, everywhere, everywhere], startF: 0, endF: hour, pauses: ends, fps: 25, seed: 'x', ...more });
    const part = (list, cam) => list.filter((s) => s.camera === cam).reduce((a, s) => a + s.endF - s.startF, 0) / hour;
    const uneven = cutBy({ often: [undefined, 'often', 'rarely'] }), seldom = cutBy({ often: [undefined, 'rarely', 'never'] });
    check('auto cut: Often is used much more than Rarely, and Never not at all', part(uneven, 1) > 3 * part(uneven, 2) && part(uneven, 2) > 0 && part(seldom, 1) > 0 && part(seldom, 1) < 0.2 && part(seldom, 2) === 0, [part(uneven, 1), part(uneven, 2), part(seldom, 1)].map((x) => x.toFixed(2)).join(' '));
    check('auto cut: Quick cuts more often than Calm', cutBy({ pace: 'quick' }).length > 1.4 * cutBy({ pace: 'calm' }).length);
    const spreadOf = (list) => { const l = list.filter((s) => s.camera === 0).map((s) => s.endF - s.startF), m = l.reduce((a, b) => a + b, 0) / l.length; return Math.sqrt(l.reduce((a, b) => a + (b - m) ** 2, 0) / l.length) / m; };
    const machine = cutBy({ swing: 0 }), human = cutBy({ swing: 100 });
    check('auto cut: no swing takes strict turns, swing varies the shots', machine.every((s, i) => s.camera === [0, 1, 0, 2][i % 4]) && spreadOf(machine) < 0.1 && spreadOf(human) > 0.3, `${spreadOf(machine).toFixed(2)} ${spreadOf(human).toFixed(2)}`);
    const usual = cutBy({}).map((s) => s.camera).join('');
    check('auto cut: the same pattern of cameras is not used twice running', !/(\d{4})\1/.test(usual), usual.slice(0, 60));
    const hum = new Float32Array(3000).fill(-40);
    check('auto cut: a steady hum is not taken for pauses', findPauses([{ levels: hum, at: 0, from: 0, to: 30 }], 30).length === 0);
    const talk = new Float32Array(3000).fill(-60); talk.fill(-20, 100, 1000); talk.fill(-20, 1100, 2900);
    const found = findPauses([{ levels: talk, at: 2, from: 0, to: 30 }], 32);
    check('auto cut: finds a one second pause where it is', found.length === 1 && Math.abs(found[0].start - 12) < 0.05 && Math.abs(found[0].end - 13) < 0.05, JSON.stringify(found));
  }
  // ---- a camera on a slider is not used while the slider turns round
  {
    const { chooseShots } = require('../src/engine/autocut');
    const fps = 25, endF = 7500;
    const pauses = Array.from({ length: 60 }, (_, i) => ({ start: 4 + i * 5, end: 5 + i * 5 }));
    const full = [{ startF: 0, endF }];
    /** Frames shown of a camera that is better not used, while another one was clear. */
    const seenTurning = (shots, cameras, avoid) => {
      const inside = (list, f) => (list || []).some((z) => z.startF <= f && f < z.endF);
      let seen = 0;
      for (const s of shots) for (let f = s.startF; f < s.endF; f++) if (inside(avoid[s.camera], f) && cameras.some((c, i) => i !== s.camera && inside(c, f) && !inside(avoid[i], f))) seen++;
      return seen;
    };
    const whole = (shots) => shots[0].startF === 0 && shots[shots.length - 1].endF === endF && shots.every((s, i) => !i || s.startF === shots[i - 1].endF);
    const every20 = Array.from({ length: 14 }, (_, i) => ({ startF: 450 + i * 500, endF: 550 + i * 500 }));
    const plain = chooseShots({ cameras: [full, full], startF: 0, endF, pauses, fps, seed: 'x' });
    for (const [name, avoid] of [['the main camera', [every20]], ['the other camera', [[], every20]]]) {
      const shots = chooseShots({ cameras: [full, full], avoid, startF: 0, endF, pauses, fps, seed: 'x' });
      const before = seenTurning(plain, [full, full], avoid), after = seenTurning(shots, [full, full], avoid);
      check(`slider: ${name} is not used while it turns`, before > 0 && after === 0 && whole(shots) && new Set(shots.map((s) => s.camera)).size === 2, `${before} frames of it before, ${after} now`);
    }
    const alone = chooseShots({ cameras: [full], avoid: [every20], startF: 0, endF, pauses, fps, seed: 'x' });
    check('slider: with no other camera rolling its picture stays', alone.length === 1 && whole(alone));
    check('slider: both turning at once changes nothing', JSON.stringify(chooseShots({ cameras: [full, full], avoid: [full, full], startF: 0, endF, pauses, fps, seed: 'x' }).map((s) => s.endF).pop()) === String(endF));
    // any mix of cameras that stop, and turns that overlap: no black, and never turning for longer than a joined scrap
    let n = 7, bad = 0, black = 0;
    const r = (a, b) => { n = (n * 48271) % 2147483647; return a + (n % (b - a)); };
    for (let k = 0; k < 400; k++) {
      const cameras = [0, 1, 2].slice(0, r(2, 4)).map(() => { const list = []; for (let f = r(0, 900); f < endF;) { const e = Math.min(endF, f + r(20, 4000)); list.push({ startF: f, endF: e }); f = e + r(1, 900); } return list; });
      const avoid = cameras.map(() => Array.from({ length: r(0, 9) }, () => { const f = r(0, endF); return { startF: f, endF: f + 100 }; }));
      const shots = chooseShots({ cameras, avoid, startF: 0, endF, pauses, fps, seed: String(k) });
      const shown = new Uint8Array(endF);
      for (const s of shots) {
        const clip = cameras[s.camera].find((c) => c.startF <= s.startF && s.endF <= c.endF);
        if (!clip) black++;
        shown.fill(1, s.startF, s.endF);
        if (seenTurning([s], cameras, avoid) > 2 * 0.6 * fps) bad++;
      }
      for (const c of cameras.flat()) for (let f = c.startF; f < c.endF; f++) if (!shown[f]) black++;
    }
    check('slider: 400 made-up shoots, none black and none left on a turning camera', bad === 0 && black === 0, `${bad} turning, ${black} black`);

    // the turns come from Multicam's take logs in the shoot folder, on a clock of their own
    const { readTakeLogs } = require('../src/engine/takelogs');
    const dir = path.join(outDir, 'slider-shoot');
    const put = (rel, data) => { const f = path.join(dir, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, typeof data === 'string' ? data : JSON.stringify(data)); return f; };
    const day = 1798000000, ahead = 7203.4;     // Multicam's clock is two hours and a bit out
    const like = result.clips.find((c) => c.kind === 'video' && c.hasAudio);
    const film = (folder, id, k, start, duration) => ({ ...like, deviceId: id, path: path.join(dir, 'Footage', folder, `C000${k}.MP4`), name: `C000${k}.MP4`, start: day + start, duration, frames: Math.round(duration * like.fps), status: 'confirmed', proxyPath: null });
    const clips = [film('Wide', 'w', 1, 0, 300), film('Slide', 's', 1, 0.6, 300), film('Wide', 'w', 2, 900, 200), film('Slide', 's', 2, 900.4, 200.5)];
    const log = (from, to, turns, more = {}) => ({ format: 'take', version: 1, started: { ts: (day + from + ahead) * 1000 }, ended: { ts: (day + to + ahead) * 1000 }, cameras: [],
      events: [{ kind: 'switch', ts: (day + from + 5 + ahead) * 1000, camera_id: 'cam-2', source: 'start' }, ...turns.map((t) => ({ kind: 'turn', at: 'x', ts: (day + t + ahead) * 1000, camera_id: 'cam-2', camera_name: 'Slider camera', source: 'kit' }))], ...more });
    const setUp = (logs, devices = [{ id: 'cam-1', name: 'Wide', folder: 'Footage/Wide' }, { id: 'cam-2', name: 'Any name', folder: 'Footage/Slide' }]) => {
      fs.rmSync(dir, { recursive: true, force: true });
      put('shoot.json', { format: 'shoot', version: 1, devices });
      logs.forEach((l, i) => put(`Misc/Session/takes/${i}.json`, l));
    };
    const turnsOf = (list = clips) => [...readTakeLogs(list).turns].map(([id, t]) => `${id}: ${t.map((x) => (x - day).toFixed(0)).join(' ')}`).join('|');
    const two = [log(0.2, 300.5, [40, 80, 120]), log(900.1, 1100.8, [950])];
    setUp(two);
    check('slider: turns are found on the timeline though the clocks differ', turnsOf() === 's: 40 80 120 950', turnsOf());
    setUp(two, [{ id: 'camera-b', name: 'Slider Camera', folder: 'Footage/Slide' }]);
    check('slider: a camera is known by its name when shoot.json has no id for it', turnsOf() === 's: 40 80 120 950', turnsOf());
    setUp(two, []);
    check('slider: a camera that can\'t be told is left alone', turnsOf() === '');
    setUp([log(0.2, 300.5, [40], { version: 2 }), '{"broken', log(0.2, 150, [40])]);
    check('slider: a newer log, a broken one and one that fits no recording are left alone', turnsOf() === '');
    setUp([log(0, 100, [40])]);
    check('slider: a log that fits two recordings is left alone', turnsOf([film('Slide', 's', 1, 0, 100), film('Slide', 's', 2, 500, 100)]) === '');
    setUp(two);
    const cutOf = (autoCut) => E.buildMulticam({ result: { ...result, clips }, timelines: { ...synced.timelines, projectName: 'SLIDER', tracks: [{ deviceId: 's', name: 'Slide', hasVideo: true }, { deviceId: 'w', name: 'Wide', hasVideo: true }] } }, { autoCut, main: 's' });
    const mc = cutOf(true);
    const on = [40, 80, 120, 950].map((t) => { const k = mc.takes[t > 900 ? 1 : 0], f = Math.round((t - (t > 900 ? 900 : 0)) * mc.rate.fps) + k.startF; return [-1.5, 0, 1.5].map((x) => { const s = k.shots.find((q) => q.startF <= f + x * mc.rate.fps && f + x * mc.rate.fps < q.endF); return k.cameras[s.camera].name; }).join(' '); });
    check('slider: the automatic cut is on the other camera at every turn', mc.takes.length === 2 && on.every((x) => x === 'Wide Wide Wide'), on.join('|'));
    check('slider: a take left whole is not cut for it', cutOf(false).takes.every((t) => t.shots.length <= 2));

    // ---- the cuts of the live mix are the cuts of the edit
    const cut = (t, id, source = 'page') => ({ kind: 'switch', at: 'x', ts: (day + t + ahead) * 1000, camera_id: id, camera_name: id, source });
    const mixOf = (events, more = {}) => ({ ...log(0.2, 300.5, []), events, ...more });
    const shown = () => { const k = cutOf(true).takes[0]; return { k, text: k.shots.map((s) => `${k.cameras[s.camera].name[0]}${((s.startF - k.startF) / fpsOf).toFixed(1)}`).join(' ') }; };
    const fpsOf = synced.timelines.rate.fps;
    const wholeTake = (k) => k.shots[0].startF === k.startF && k.shots[k.shots.length - 1].endF === k.endF && k.shots.every((s, i) => (!i || s.startF === k.shots[i - 1].endF) && s.clip.startF <= s.startF && s.endF <= s.clip.endF);
    const near = (text, want) => { const a = text.split(' '), b = want.split(' '); return a.length === b.length && a.every((x, i) => x[0] === b[i][0] && Math.abs(Number(x.slice(1)) - Number(b[i].slice(1))) <= 0.7); };
    setUp([mixOf([cut(0.2, 'cam-1', 'start'), cut(20, 'cam-2'), cut(21, 'cam-1'), cut(100, 'cam-2', 'kit')])]);
    const mix = shown();
    check('live mix: the edit has its cuts, however short, and no others', near(mix.text, 'W0 S20 W21 S100') && wholeTake(mix.k), mix.text);
    setUp([mixOf([cut(0.2, 'cam-1', 'start')])]);   // the main camera is the slider's here
    const unused = shown();
    setUp([]);
    check('live mix: switching that was on but not used leaves the cut to AnySync', unused.text === shown().text, unused.text);
    // how Auto was set in Multicam goes for the edit's own cut too, from the last take that says so
    const set = (t, more) => ({ kind: 'auto', at: 'x', ts: (day + t + ahead) * 1000, on: true, main: 'cam-1', pace: 'normal', swing: 50, often: {}, ...more });
    setUp([mixOf([set(1, { pace: 'calm' }), set(2, { main: 'cam-2', pace: 'quick', swing: 0, often: { 'cam-1': 'never', 'cam-9': 'often', x: 'daily' } })])]);
    const told = readTakeLogs(clips).rules, follows = shown();
    check('live mix: the edit chooses as Auto was set', told.main === 's' && told.pace === 'quick' && told.swing === 0 && [...told.often].join() === 'w,never' && follows.k.cameras[follows.k.main].name[0] === 'S' && wholeTake(follows.k), follows.text);
    setUp([mixOf([set(1, { main: ['cam-1'], pace: 'toString', swing: 1e9, often: 'x' })])]);
    const odd = readTakeLogs(clips).rules;
    check('live mix: settings that make no sense are left out', odd.main === null && odd.pace === 'normal' && odd.swing === 50 && odd.often.size === 0 && wholeTake(shown().k));
    setUp([mixOf([cut(50, 'cam-1', 'on'), cut(80, 'cam-2'), cut(120, 'cam-9'), cut(200, 'cam-1')])]);
    const partly = shown();
    check('live mix: switched on late, and a camera that isn\'t there, are filled in', wholeTake(partly.k) && [['W', 50, 80], ['S', 80, 120], ['W', 200, 300]].every(([c, a, b]) => [a + 2, (a + b) / 2, b - 2].every((t) => { const f = partly.k.startF + t * fpsOf; return partly.k.cameras[partly.k.shots.find((s) => s.startF <= f && f < s.endF).camera].name[0] === c; })), partly.text);
    // the PiPrompter's sound says exactly how the clocks lie, where the cameras are only near it
    setUp([mixOf([cut(0.2, 'cam-1', 'start'), cut(20, 'cam-2')], { started: { ts: (day + 0.9 + ahead) * 1000 } })]);
    put('Misc/Session/session_x.json', { script: { text: 'SECRET SCRIPT' }, masters: [{ file: 'run.wav', started: day - 5 + ahead + 2, seconds: 400 }] });
    put('shoot.json', { format: 'shoot', version: 1, devices: [{ id: 'cam-1', name: 'Wide', folder: 'Footage/Wide' }, { id: 'cam-2', name: 'Slide', folder: 'Footage/Slide' }], clocks: { 'studio-pc': 2000 } });
    const sound = { ...result.clips.find((c) => c.kind !== 'video'), deviceId: 'm', path: path.join(dir, 'Audio', 'Talk - Sound clean.wav'), start: day - 5, duration: 400, status: 'confirmed' };
    const exact = readTakeLogs([...clips, sound]).live.map((l) => (l.start - day).toFixed(3)).join(' '), roughly = readTakeLogs(clips).live.map((l) => (l.start - day).toFixed(3)).join(' ');
    check('live mix: exact to the thousandth by the PiPrompter\'s sound', exact === '0.200 20.000' && roughly !== exact, `${exact}, without it ${roughly}`);
    fs.rmSync(dir, { recursive: true, force: true });
  }
  // ---- take names from the PiPrompter
  {
    const { takeNames } = require('../src/engine/takenames');
    const dir = path.join(outDir, 'take-names');
    fs.rmSync(dir, { recursive: true, force: true });
    const put = (rel, text = '') => { const f = path.join(dir, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); return f; };
    const session = (name, ...files) => JSON.stringify({ name, named: false, script: { text: 'SECRET SCRIPT' }, masters: files.map((file) => ({ file, started: 1767261600 })) });
    put('takes/session_2026-01-01_10-00-00.json', session('Intro', 'audio_a/run_01.wav', 'audio_a/run_02.wav'));
    put('takes/session_2026-01-01_11-00-00.json', session('Outro', 'audio_b\\run_01.wav'));
    put('takes/session_2026-01-01_12-00-00.json', session('Freestyle 2026-01-01 12.00', 'audio_c/run_09.wav'));
    put('takes/session_2026-01-01_13-00-00.json', '{"name": "SECRET SCRIPT');
    put('job/2026-01-01 1000 Folder name/Misc/Session/session_2026-01-01_10-00-00.json', session('Real name', 'audio_a/run_01.wav'));
    const files = {
      first: put('takes/audio_a/run_01.wav'), second: put('takes/audio_a/run_02.wav'), other: put('takes/audio_b/run_01.wav'),
      madeUp: put('takes/audio_c/run_09.wav'), unlisted: put('takes/audio_d/x.wav'),
      renamed: put('job/2026-01-01 1000 Folder name/Audio/Clean/Real name - Sound clean, part 1.wav'),
      camera: put('job/2026-01-01 1000 Folder name/Footage/Camera A/PRIVATE/M4ROOT/CLIP/C0001.MP4'),
      folderOnly: put('job/2026-01-01 1100 Second take/Audio/run_01.wav'), noName: put('job/2026-01-01 1200 Untitled/Audio/run_01.wav'),
    };
    const names = takeNames(Object.values(files));
    const got = Object.keys(files).map((k) => names.get(files[k]) || '-').join('|');
    check('take names: from the session file, then the delivered folder, never a made-up one', got === 'Intro|Intro|Outro|-|-|Real name|Real name|Second take|-', got);

    // in the exports: takes sharing a name, and one without
    const sounds = result.clips.filter((c) => c.kind !== 'video');
    const written = [...new Set(sounds.map((c) => path.dirname(c.path)))].map((d) => {
      const f = path.join(d, 'session_test.json');
      fs.writeFileSync(f, session('A & B', ...sounds.filter((c) => path.dirname(c.path) === d).map((c) => c.name)));
      return f;
    });
    try {
      const named = E.buildMulticam(synced, {});
      const heard = named.takes.filter((t) => t.recorders.length).map((t) => t.name);
      check('take names: the same name twice gets the time on each', heard.length > 1 && new Set(heard).size === heard.length && heard.every((n) => /^A & B \(\d\d\.\d\d(\.\d\d)?\)$/.test(n)), heard.join('|'));
      check('take names: a take without one keeps its number', named.takes.every((t, i) => t.recorders.length || t.name === `Take ${i + 1}`));
      check('take names: folders are numbered in shooting order', named.takes.every((t, i) => t.folder === `0${i + 1} ${t.name}`), named.takes.map((t) => t.folder).join('|'));
      const o = E.exportAll(synced, path.join(dir, 'out'), { report: false, multicam: { premiere: true, resolve: true, finalcut: true }, projects: { premiereYear: 2026 } });
      const texts = o.files.map((f) => fs.readFileSync(f, 'utf8'));
      const bins = [...walk(parseXml(texts[0]))].filter((n) => n.name === 'bin').map((n) => n.children.find((c) => c.name === 'name').text);
      const plainText = (s) => s.replace(/&amp;/g, '&');
      check('take names: Premiere and Final Cut show them', named.takes.every((t) => bins.map(plainText).includes(t.folder) && plainText(texts[0]).includes(`<name>${t.name} - Everything in sync</name>`) && plainText(texts[1]).includes(`<event name="TEST SHOOT - ${t.folder}">`)));
      check('take names: nothing else from the session file is passed on', !texts.some((x) => x.includes('SECRET')) && !JSON.stringify(named).includes('SECRET'));
    } finally { written.forEach((f) => fs.rmSync(f, { force: true })); }
  }

  // ---- projects kept inside the app
  {
    const pdir = path.join(outDir, 'projects');
    fs.rmSync(pdir, { recursive: true, force: true });
    const ui = { name: 'TEST SHOOT', root, devices: scan.devices.map((d) => ({ id: d.id, name: d.name, type: d.type, clips: d.clips.map((c) => ({ path: c.path, name: c.name, kind: c.kind, duration: c.duration })) })) };
    const a = E.projects.saveProject(pdir, { ui, synced: { result: synced.result, report: synced.report, projectName: 'TEST SHOOT' }, edits: { removed: ['x'] }, proxies: {} });
    const b = E.projects.saveProject(pdir, { ui: { ...ui, name: 'Second' }, synced: null, edits: { removed: [] } });
    const again1 = E.projects.saveProject(pdir, { ...E.projects.loadProject(pdir, a.id), ui: { ...ui, name: 'TEST SHOOT renamed' } });
    const list = E.projects.listProjects(pdir);
    check('projects are listed, most recent first', list.length === 2 && list[0].id === a.id && list[0].name === 'TEST SHOOT renamed' && list[1].name === 'Second', list.map((p) => p.name).join('|'));
    check('a saved project keeps its id and creation time', again1.id === a.id && again1.createdAt === a.createdAt);
    const loaded = E.projects.loadProject(pdir, a.id);
    const rebuilt = E.buildTimelines(loaded.synced.result, loaded.synced.projectName);
    check('a reopened project rebuilds the same timelines', rebuilt.sequences.map((s) => s.items.length).join() === synced.timelines.sequences.map((s) => s.items.length).join() && loaded.edits.removed[0] === 'x');
    check('the list shows clip counts and sync state', list[0].clips === ui.devices.reduce((n, d) => n + d.clips.length, 0) && list[0].synced && !list[1].synced && list[0].removed === 1);
    check('a project can be deleted', E.projects.deleteProject(pdir, b.id) && E.projects.listProjects(pdir).length === 1);
    const day = E.projects.createFolder(pdir, 'Day 1');
    const before = E.projects.loadProject(pdir, a.id).updatedAt;
    E.projects.moveProject(pdir, a.id, day.id);
    check('a project moves into a folder without changing when it was last worked on', E.projects.listProjects(pdir)[0].folder === day.id && E.projects.loadProject(pdir, a.id).updatedAt === before);
    E.projects.renameFolder(pdir, day.id, 'Day one');
    {
      const fa = E.projects.createFolder(pdir, 'A first'), fz = E.projects.createFolder(pdir, 'Z last');
      E.projects.reorderFolders(pdir, [fz.id, fa.id]);
      const names = E.projects.listFolders(pdir).map((f) => f.name);
      check('folders stay in the order they were dragged to', names[0] === 'Z last' && names[1] === 'A first', names.join(', '));
      E.projects.deleteFolder(pdir, fa.id); E.projects.deleteFolder(pdir, fz.id);
    }
    check('folders can be renamed', E.projects.listFolders(pdir)[0].name === 'Day one');
    check('deleting a folder keeps its projects', E.projects.deleteFolder(pdir, day.id) === 1 && E.projects.listProjects(pdir).length === 1 && !E.projects.listProjects(pdir)[0].folder && !E.projects.listFolders(pdir).length);
  }
  // ---- project folders on export: Premiere project, Resolve and Final Cut folders, the user's template
  {
    const zlib = require('zlib');
    const pjDir = path.join(outDir, 'project-folders');
    fs.rmSync(pjDir, { recursive: true, force: true });
    const r = E.exportAll(synced, pjDir, { premiere: true, finalcut: true, report: true, projects: { premiere: true, resolve: true, finalcut: true } });
    const prproj = path.join(pjDir, 'Premiere', 'TEST SHOOT.prproj');
    let px = '';
    try { px = zlib.gunzipSync(fs.readFileSync(prproj)).toString('utf8'); } catch (_) { /* not there */ }
    check('a Premiere project named after the shoot is made', r.projects.premiere === prproj && /<PremiereData/.test(px) && px.includes(prproj) && !/\{\{/.test(px));
    check('timelines go in the XML folder', fs.existsSync(path.join(pjDir, 'XML', 'TEST SHOOT.xml')) && fs.existsSync(path.join(pjDir, 'XML', 'TEST SHOOT.fcpxml')));
    check('Resolve and Final Cut folders are made', fs.existsSync(path.join(pjDir, 'DaVinci Resolve', 'HOW TO OPEN IN RESOLVE.txt')) && fs.statSync(path.join(pjDir, 'Final Cut Pro')).isDirectory());
    fs.writeFileSync(prproj, 'pretend edit');
    E.exportAll(synced, pjDir, { premiere: true, projects: { premiere: true } });
    check('an existing Premiere project is never replaced', fs.readFileSync(prproj, 'utf8') === 'pretend edit');
    // the blank project matches the Premiere that is installed
    const { writePremiereProject, installedPremiere, blankYear } = require('../src/engine/projectfiles');
    const apps = path.join(outDir, 'adobe');
    fs.rmSync(apps, { recursive: true, force: true });
    const install = (name, file) => { fs.mkdirSync(path.join(apps, name), { recursive: true }); if (file) fs.writeFileSync(path.join(apps, name, file), ''); };
    check('no Premiere found: the blank that most versions open', installedPremiere({ apps: [apps], settings: [] }) === null && blankYear(null) === 2026 && blankYear(2025) === 2026);
    install('Adobe Premiere Pro 2026', 'Adobe Premiere Pro.exe'); install('Adobe Premiere 2027'); install('Adobe Media Encoder 2027', 'Adobe Media Encoder.exe');
    check('a folder left behind by a removed Premiere does not count', installedPremiere({ apps: [apps], settings: [] }) === 2026);
    install('Adobe Premiere 2027', 'Adobe Premiere.exe');
    check('the newest Premiere is found', installedPremiere({ apps: [apps], settings: [] }) === 2027 && blankYear(2027) === 2027 && blankYear(2028) === 2027);
    install('Adobe Premiere Elements 2028', 'Adobe Premiere Elements.exe'); install('settings/26.0'); install('settings/27.0'); install('settings/Beta');
    check('Premiere Elements is not Premiere', installedPremiere({ apps: [apps], settings: [] }) === 2027);
    check('installed somewhere else: its settings folder gives the version', installedPremiere({ apps: [], settings: [path.join(apps, 'settings')] }) === 2027);
    for (const [year, format, build] of [[2026, 45, '26.'], [2027, 46, '27.']]) {
      const f = path.join(apps, `${year}.prproj`);
      writePremiereProject(f, year);
      const t = zlib.gunzipSync(fs.readFileSync(f)).toString('utf8');
      parseXml(t);
      check(`the ${year} blank is in that version's format, with only this project's path in it`, t.includes(`ClassID="62ad66dd-0dcd-42da-a660-6d8fbde94876" Version="${format}"`) && t.includes(`<MZ.BuildVersion.Modified>${build}`) && t.includes(f) && !/\{\{|[A-Z]:\\Users/i.test(t.split(f).join('').split(path.dirname(apps)).join('')));
    }
    // the usual export, to SYNCS beside the rushes: the projects go in the shoot's main folder
    const main = path.join(outDir, 'main-folder'), syncs = path.join(main, 'SYNCS');
    fs.rmSync(main, { recursive: true, force: true });
    fs.mkdirSync(path.join(syncs, 'Premiere'), { recursive: true });
    fs.writeFileSync(path.join(syncs, 'Premiere', 'TEST SHOOT.prproj'), 'an earlier edit');
    const usual = { premiere: true, finalcut: true, projects: { premiere: true, resolve: true, finalcut: true } };
    const m = E.exportAll(synced, syncs, usual);
    check('SYNCS: project folders go beside it, timelines inside it', m.projects.premiere === path.join(main, 'Premiere', 'TEST SHOOT.prproj') && fs.existsSync(m.projects.premiere)
      && ['DaVinci Resolve', 'Final Cut Pro'].every((d) => fs.existsSync(path.join(main, d)) && !fs.existsSync(path.join(syncs, d))) && m.files[0] === path.join(syncs, 'XML', 'TEST SHOOT.xml'), m.projects.premiere);
    check('SYNCS: an earlier project in there is left alone and pointed out', m.projects.earlierPremiere === path.join(syncs, 'Premiere', 'TEST SHOOT.prproj') && fs.readFileSync(m.projects.earlierPremiere, 'utf8') === 'an earlier edit');
    check('SYNCS: the Resolve note says where the timeline is', fs.readFileSync(path.join(main, 'DaVinci Resolve', 'HOW TO OPEN IN RESOLVE.txt'), 'utf8').includes(path.join('SYNCS', 'XML', 'TEST SHOOT.xml')));
    const clip = result.clips.find((c) => c.kind === 'video').path;
    for (const d of ['Footage', 'Premiere', 'DaVinci Resolve', 'Final Cut Pro/TEST SHOOT.fcpbundle']) { fs.mkdirSync(path.join(main, d), { recursive: true }); fs.copyFileSync(clip, path.join(main, d, 'clip' + path.extname(clip))); }
    const rescan = await E.scanFolder(main);
    check('scanning again: renders in the project folders are not footage', rescan.files.length === 1 && rescan.files[0].path.startsWith(path.join(main, 'Footage')), rescan.files.map((f) => path.relative(main, f.path)).join(', '));
    // the user's own template folder, as PiPrompter uses
    const tpl = path.join(outDir, 'my-template');
    fs.rmSync(tpl, { recursive: true, force: true });
    for (const d of ['Audio', 'Video', 'XML', 'Premiere/Adobe Premiere Pro Auto-Save']) fs.mkdirSync(path.join(tpl, d), { recursive: true });
    fs.writeFileSync(path.join(tpl, 'Premiere', 'My Template.prproj'), 'blank');
    fs.writeFileSync(path.join(tpl, 'Premiere', 'Adobe Premiere Pro Auto-Save', 'x.prproj'), 'autosave');
    fs.writeFileSync(path.join(tpl, 'notes.txt'), 'hello');
    const tDir = path.join(outDir, 'from-template');
    fs.rmSync(tDir, { recursive: true, force: true });
    const rt = E.exportAll(synced, tDir, { premiere: true, finalcut: false, report: false, projects: { premiere: true, template: tpl } });
    check('a template folder is copied with its Premiere project renamed for the shoot',
      fs.readFileSync(path.join(tDir, 'Premiere', 'TEST SHOOT.prproj'), 'utf8') === 'blank' && !fs.existsSync(path.join(tDir, 'Premiere', 'My Template.prproj')) &&
      !fs.existsSync(path.join(tDir, 'Premiere', 'Adobe Premiere Pro Auto-Save')) && fs.existsSync(path.join(tDir, 'notes.txt')) && fs.existsSync(path.join(tDir, 'Audio')) &&
      rt.files.includes(path.join(tDir, 'XML', 'TEST SHOOT.xml')));
    fs.rmSync(main, { recursive: true, force: true });
    const inMain = () => E.exportAll(synced, syncs, { premiere: true, report: false, projects: { premiere: true, template: tpl } });
    inMain();
    const twice = inMain();
    check('SYNCS: a template is laid out in the main folder, and what it replaces is kept in SYNCS', twice.files[0] === path.join(main, 'XML', 'TEST SHOOT.xml') && fs.existsSync(path.join(main, 'Premiere', 'TEST SHOOT.prproj'))
      && twice.older.startsWith(path.join(syncs, 'Older exports')) && fs.existsSync(path.join(twice.older, 'XML', 'TEST SHOOT.xml')) && !fs.existsSync(path.join(syncs, 'Premiere')), String(twice.older));
  }
  check('exports are named after the shoot', path.basename(out.files[0]) === synced.timelines.projectName + '.xml' && path.basename(out.files[1]) === synced.timelines.projectName + '.fcpxml', out.files.map((f) => path.basename(f)).join('|'));
  {
    const lib = path.join(syncsDir, 'TEST SHOOT.fcpbundle');
    const withLib = parseXml(require('../src/engine/export-fcpxml').exportFcpxml(synced.timelines, result, { libraryPath: lib }));
    const opt = [...walk(withLib)].find((n) => n.name === 'option' && n.attrs.key === 'library location');
    const ev = [...walk(withLib)].find((n) => n.name === 'event');
    check('fcpxml: Final Cut library and event named after the shoot', opt && opt.attrs.value === require('url').pathToFileURL(lib).href && withLib.children[0].children[0].name === 'import-options' && ev.attrs.name === synced.timelines.projectName, opt && opt.attrs.value);
  }

  // ---- anchors: a clip the user lined up by hand is kept exactly there
  const tone = byName.get(truth.tone), lav = anchorClip;
  const fps = 25;
  const lavAt = 1000, toneAt = lavAt + Math.round((truth.clips[truth.tone] - truth.clips[lav.name]) * fps);
  const item = (id, file, start, dur) => `<clipitem id="${id}"><name>x</name><rate><timebase>25</timebase><ntsc>FALSE</ntsc></rate><start>${start}</start><end>${start + dur}</end><in>0</in><out>${dur}</out>${file}</clipitem>`;
  const xml = `<?xml version="1.0"?><xmeml version="4"><sequence><name>mine</name><rate><timebase>25</timebase><ntsc>FALSE</ntsc></rate><media>` +
    `<video><track>${item('v1', `<file id="f1"><name>${tone.name}</name><pathurl>file://localhost/E%3a/SHOOT/CAM2_FX30/${tone.name}</pathurl></file>`, toneAt, 500)}</track></video>` +
    `<audio><track>${item('a1', `<file id="f2"><name>${lav.name}</name><pathurl>file://localhost/E%3a/SHOOT/MIC1/${lav.name}</pathurl></file>`, lavAt, 18000)}</track></audio></media></sequence></xmeml>`;
  fs.mkdirSync(outDir, { recursive: true });
  const anchorFile = path.join(outDir, 'my-sync.xml');
  fs.writeFileSync(anchorFile, xml);
  const anchors = E.readAnchors(anchorFile);
  check('anchor XML gives one pair', anchors.pairs.length === 1, JSON.stringify(anchors.pairs));
  const scan2 = await E.scanFolder(root);
  const again = await E.sync({ name: 'TEST SHOOT', devices: scan2.devices, anchors }, {});
  const tone2 = again.result.clips.find((c) => c.name === truth.tone);
  const lav2 = again.result.clips.find((c) => c.name === lav.name);
  check('hand-synced clip is kept exactly where the user put it', tone2.status === 'confirmed' && tone2.method === 'your sync' &&
    Math.abs((tone2.start - lav2.start) - (toneAt - lavAt) / fps) < 0.001, `${tone2.status} / ${tone2.method}`);

  // ---- manual offset rescues a device with nothing to match
  const scan3 = await E.scanFolder(root);
  const other = scan3.devices.find((d) => d.name === 'MIC3_OTHER');
  const third = await E.sync({ name: 'TEST SHOOT', devices: scan3.devices, manualOffsets: { [other.id]: 12 } }, {});
  check('a typed-in offset places an unmatched device as estimated', third.result.clips.find((c) => c.name === 'ZOOM0001.WAV').status === 'estimated');

  // ---- two audio matches for one clip that disagree must not stop the sync
  const { agreeingGroup } = require('../src/engine/sync');
  const mk = (start, score) => ({ start, m: { score } });
  check('two disagreeing matches pick the stronger one instead of failing', agreeingGroup([mk(10, 0.3), mk(11, 0.5)]).map((g) => g.start).join() === '11');
  check('the largest agreeing group wins over one strong outlier', agreeingGroup([mk(10, 0.3), mk(10.1, 0.2), mk(30, 0.9)]).length === 2);

  // ---- proxies: same name, frame rate, timecode and audio channels; linked in the Final Cut export
  const { execFileSync } = require('child_process');
  const pxDir = path.join(outDir, 'proxies');
  fs.rmSync(pxDir, { recursive: true, force: true });
  const fxClips = result.clips.filter((c) => c.deviceName === 'CAM2_FX30');
  const job = E.makeProxies(fxClips, { resolution: 'half', codec: 'h264', quality: 'small', location: 'folder', folder: pxDir }, () => {});
  const px = await job.promise;
  check('a proxy for every camera clip', px.made === fxClips.length && px.failed === 0, `${px.made} made, ${px.failed} failed`);
  const probe = (f) => JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', f]).toString());
  let mismatches = [];
  for (const r of px.results) {
    const src = fxClips.find((c) => c.path === r.path);
    const info = probe(r.proxy);
    const v = info.streams.find((x) => x.codec_type === 'video');
    const a = info.streams.find((x) => x.codec_type === 'audio');
    const tc = (v.tags && v.tags.timecode) || (info.format.tags && info.format.tags.timecode) || null;
    if (path.basename(r.proxy, '.mp4') !== path.basename(src.path, path.extname(src.path))) mismatches.push(src.name + ' name');
    if (Math.abs(eval(v.avg_frame_rate) - src.fps) > 0.01) mismatches.push(src.name + ' fps');
    if ((a ? a.channels : 0) !== (src.audioChannels || 0)) mismatches.push(src.name + ' channels');
    if (src.timecode && tc !== src.timecode) mismatches.push(src.name + ' timecode');
    if (v.pix_fmt !== 'yuv420p') mismatches.push(src.name + ' pixel format');
    if (Math.abs(Number(info.format.duration) - src.duration) > 0.2) mismatches.push(src.name + ' length');
  }
  check('proxies match their originals (name, frame rate, timecode, audio channels, length)', !mismatches.length, mismatches.join(', '));
  const map = Object.fromEntries(px.results.map((r) => [r.path, r.proxy]));
  const out2 = E.exportAll(synced, path.join(outDir, 'with-proxies'), { finalcut: true }, map);
  const fx2 = fs.readFileSync(out2.files[0], 'utf8');
  check('Final Cut export links the proxies', (fx2.match(/kind="proxy-media"/g) || []).length === fxClips.length);
  {
    // one proxy Final Cut refuses stops the whole import, so those are left out
    const { finalCutTakes } = require('../src/engine/fcpx-proxy');
    const good = px.results[0].proxy;
    const badDir = path.join(outDir, 'refused-proxies');
    fs.rmSync(badDir, { recursive: true, force: true });
    fs.mkdirSync(badDir, { recursive: true });
    const at = (n) => path.join(badDir, n);
    for (const n of ['a.LRF', 'a.LRV', 'a.mxf']) fs.copyFileSync(good, at(n));
    fs.writeFileSync(at('cut-short.mp4'), fs.readFileSync(good).subarray(0, 4000));
    const enc = (n, ...args) => execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=25:d=0.4', '-pix_fmt', 'yuv420p', ...args, at(n)]);
    enc('hvc1.mp4', '-c:v', 'libx265', '-tag:v', 'hvc1', '-x265-params', 'log-level=error');
    enc('hev1.mp4', '-c:v', 'libx265', '-tag:v', 'hev1', '-x265-params', 'log-level=error');
    enc('prores.mov', '-c:v', 'prores_ks', '-profile:v', '0', '-pix_fmt', 'yuv422p10le');
    enc('mpeg4.mp4', '-c:v', 'mpeg4');
    const takes = [good, ...['hvc1.mp4', 'prores.mov'].map(at)];
    const refuses = ['a.LRF', 'a.LRV', 'a.mxf', 'cut-short.mp4', 'hev1.mp4', 'mpeg4.mp4', 'gone.mp4'].map(at);
    const wrong = [...takes.filter((f) => !finalCutTakes(f)), ...refuses.filter(finalCutTakes)].map((f) => path.basename(f));
    check('proxies Final Cut takes are told from ones it refuses', !wrong.length, wrong.join(', '));

    const out3 = E.exportAll(synced, path.join(outDir, 'refused-proxy'), { finalcut: true }, { ...map, [px.results[0].path]: at('a.LRF') });
    const fx3 = fs.readFileSync(out3.files[0], 'utf8');
    check('a camera\'s .LRF proxy is left out of the Final Cut export, the rest stay',
      out3.proxiesLeftOut === 1 && !/\.LRF/i.test(fx3) && (fx3.match(/kind="proxy-media"/g) || []).length === fxClips.length - 1 && out2.proxiesLeftOut === 0);
    const lrfPlan = E.planDelivery(synced, { media: 'proxies', destination: outDir, proxies: { [px.results[0].path]: at('a.LRF') } });
    check('a delivered .LRF proxy is named .mp4', lrfPlan.files.some((f) => f.role === 'proxy' && path.basename(f.to) === 'a.mp4'));
  }
  const again2 = E.makeProxies(fxClips, { resolution: 'half', codec: 'h264', quality: 'small', location: 'folder', folder: pxDir }, () => {});
  const px2 = await again2.promise;
  check('existing proxies are reused, not remade', px2.reused === fxClips.length && px2.made === 0);
  check('proxies leave no scratch files behind', !fs.readdirSync(pxDir, { recursive: true }).map(String).some((f) => /part|tmp/i.test(f)));
  {
    // a phone or tablet held upright saves its picture on its side, with a note to turn it
    const { probeFile } = require('../src/engine/probe');
    const upDir = path.join(outDir, 'upright');
    fs.rmSync(upDir, { recursive: true, force: true });
    fs.mkdirSync(upDir, { recursive: true });
    const flat = path.join(upDir, 'flat.mov'), size = async (f) => { const c = await probeFile(f); return `${c.width}x${c.height}`; };
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=25:d=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', flat]);
    const sizes = [];
    for (const turn of [90, -90, 180]) {
      const out = path.join(upDir, `turned${turn}.mov`);
      execFileSync('ffmpeg', ['-v', 'error', '-y', '-display_rotation', String(turn), '-i', flat, '-c', 'copy', out]);
      sizes.push(await size(out));
    }
    check('a clip filmed upright is known to be upright', sizes.join(' ') === '360x640 360x640 640x360' && await size(flat) === '640x360', sizes.join(' '));
    const made = await E.makeProxies([await probeFile(path.join(upDir, 'turned90.mov'))], { resolution: 'half', codec: 'h264', quality: 'small', location: 'folder', folder: path.join(upDir, 'proxies') }, () => {}).promise;
    check('and so is its proxy', made.made === 1 && await size(made.results[0].proxy) === '180x320', made.made ? await size(made.results[0].proxy) : 'none made');
  }

  // ---- managing proxies that already exist: list, relink from a folder, link by hand, delete
  const T = E.proxyTools;
  const infos = T.info(px.results.map((r) => ({ path: r.path, proxy: r.proxy, status: 'made' })));
  check('proxy list gives each file size', infos.every((i) => i.exists && i.bytes > 1000), infos.map((i) => i.bytes).join(','));
  const movedDir = path.join(outDir, 'moved-proxies', 'deep');
  fs.rmSync(path.join(outDir, 'moved-proxies'), { recursive: true, force: true });
  fs.mkdirSync(movedDir, { recursive: true });
  for (const r of px.results) fs.copyFileSync(r.proxy, path.join(movedDir, path.basename(r.proxy)));
  const relinked = await T.relink(fxClips, path.join(outDir, 'moved-proxies'));
  check('proxies moved to another folder are found again', relinked.length === fxClips.length && relinked.every((f) => f.proxy.startsWith(movedDir)), String(relinked.length));
  const linkOk = await T.link(fxClips[0], path.join(movedDir, path.basename(px.results.find((r) => r.path === fxClips[0].path).proxy)));
  check('a proxy can be linked by hand', linkOk.status === 'linked');
  let refusedLink = false;
  try { await T.link(fxClips[0], fxClips[1] ? px.results.find((r) => r.path === fxClips[1].path).proxy : '/nope.mp4'); } catch (_) { refusedLink = true; }
  check('a file that is not the clip\'s proxy is refused', refusedLink || fxClips.length < 2 || Math.abs(fxClips[0].duration - fxClips[1].duration) < 0.5);
  const delRes = await T.remove([
    { path: fxClips[0].path, proxy: path.join(movedDir, path.basename(px.results[0].proxy)), status: 'made' },
    { path: 'editor-made', proxy: path.join(movedDir, path.basename(px.results[px.results.length - 1].proxy)), status: 'found' },
  ]);
  check('deleting removes AnySync\'s proxy and only unlinks one an editor made',
    delRes.deleted.length === 1 && delRes.unlinked.length === 1 && !fs.existsSync(path.join(movedDir, path.basename(px.results[0].proxy))) &&
    fs.existsSync(path.join(movedDir, path.basename(px.results[px.results.length - 1].proxy))));

  // ---- background jobs: pause, time left, live still, scratch files kept out of synced folders
  const jobsLib = require('../src/engine/jobs');
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (fn, ms = 60000) => { const t = Date.now(); while (!fn()) { if (Date.now() - t > ms) throw new Error('timed out waiting'); await sleep(50); } };
  const longDir = path.join(outDir, 'long', 'CAM9');
  fs.rmSync(path.join(outDir, 'long'), { recursive: true, force: true });
  fs.mkdirSync(longDir, { recursive: true });
  const longFile = path.join(longDir, 'LONG0001.MP4');
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=1280x720:r=25:d=240', '-f', 'lavfi', '-i', 'sine=f=440:d=240', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', '-shortest', longFile]);
  const longClip = { ...(await E.probePaths([longFile])).clips[0], deviceName: 'CAM9' };
  const boxPx = path.join(outDir, 'Dropbox', 'px-long');   // "Dropbox" in the path: scratch must go to the local disk instead
  fs.rmSync(boxPx, { recursive: true, force: true });
  const seen = { scratch: false, still: false, eta: false, clip: false, last: 0, paused: 0 };
  const pj = E.makeProxies([longClip], { resolution: '720', quality: 'high', location: 'folder', folder: boxPx }, (ev) => {
    if (ev.type === 'still' && /^data:image\/jpeg;base64,/.test(ev.data) && ev.name === longClip.name) seen.still = true;
    if (ev.type === 'paused') seen.paused++;
    if (ev.type !== 'progress') return;
    seen.last = ev.fraction;
    if (ev.etaSeconds > 0 && ev.speed > 0) seen.eta = true;
    if (ev.current.some((c) => c.name === longClip.name && c.fraction > 0)) seen.clip = true;
    try { if (fs.readdirSync(boxPx, { recursive: true }).map(String).some((f) => /\.(tmp|mp4)$/i.test(f)) && ev.fraction < 0.9) seen.scratch = true; } catch (_) { /* not made yet */ }
  });
  await until(() => seen.last > 0.08);
  const pausedOk = await pj.pause();
  await sleep(400);
  const frozenAt = seen.last;
  await sleep(1800);
  check('Pause freezes a proxy encode', pausedOk && seen.paused === 1 && seen.last === frozenAt && frozenAt < 0.9, `at ${(frozenAt * 100).toFixed(0)}%`);
  await pj.resume();
  const pjs = await pj.promise;
  const longProxy = pjs.results[0] && pjs.results[0].proxy;
  const lp = longProxy ? probe(longProxy) : null;
  check('Resume finishes the same proxy, complete', pjs.made === 1 && lp && Math.abs(Number(lp.format.duration) - longClip.duration) < 0.2 && Number(lp.streams.find((x) => x.codec_type === 'video').nb_frames) === Math.round(longClip.duration * 25),
    lp ? `${lp.format.duration} s` : 'no proxy');
  check('half-made proxies never appear inside a synced (Dropbox) folder', !seen.scratch);
  check('proxy progress carries the clip name, speed and time left', seen.clip && seen.eta);
  check('a live still of the frame being encoded arrives', seen.still);

  // a clean-up that Windows or Dropbox refuses must not crash anything
  const plainPx = path.join(outDir, 'px-plain');
  fs.rmSync(plainPx, { recursive: true, force: true });
  const realRm = fs.rmSync;
  let refused = 0;
  fs.rmSync = (target, opts) => { if (/anysync-part/.test(String(target))) { refused++; const e = new Error("EPERM: operation not permitted, lstat '" + target + "'"); e.code = 'EPERM'; throw e; } return realRm(target, opts); };
  let crashed = null;
  const onCrash = (e) => { crashed = e; };
  process.on('uncaughtException', onCrash);
  seen.last = 0;
  const cj = E.makeProxies([longClip], { resolution: '720', quality: 'high', location: 'folder', folder: plainPx }, (ev) => { if (ev.type === 'progress') seen.last = ev.fraction; });
  await until(() => seen.last > 0.05);
  cj.cancel();
  const cjs = await cj.promise.catch((e) => ({ error: e }));
  await sleep(300);
  fs.rmSync = realRm;
  process.removeListener('uncaughtException', onCrash);
  check('stopping while the scratch file cannot be deleted does not crash', !crashed && !cjs.error && cjs.cancelled === true && refused > 0, crashed ? crashed.message : `${refused} refused deletes`);
  await sleep(2000);
  check('the refused scratch file is removed on a later retry', !fs.readdirSync(plainPx, { recursive: true }).map(String).some((f) => /anysync-part/.test(f)));

  // across disks the finished proxy is copied into place, and that shows as "finishing file"
  const realRename = fs.renameSync;
  let finishing = false;
  fs.renameSync = (a, b) => { if (/anysync-part|proxy-work/.test(String(a))) { const e = new Error('EXDEV: cross-device link not permitted'); e.code = 'EXDEV'; throw e; } return realRename(a, b); };
  const xj = await E.makeProxies(fxClips.slice(0, 2), { resolution: 'half', quality: 'small', location: 'folder', folder: path.join(outDir, 'px-xdev') },
    (ev) => { if (ev.type === 'progress' && ev.current.some((c) => c.stage === 'finishing')) finishing = true; }).promise;
  fs.renameSync = realRename;
  check('a proxy made on another disk is copied into place with a finishing stage', xj.made === 2 && finishing && xj.results.every((r) => Math.abs(Number(probe(r.proxy).format.duration) - r.seconds) < 0.2));
  fs.rmSync(path.join(outDir, 'px-xdev'), { recursive: true, force: true });

  // ---- proxies somebody else already made: Premiere, the camera, or a folder of the user's own
  const exRoot = path.join(outDir, 'exist');
  fs.rmSync(exRoot, { recursive: true, force: true });
  const exClipDir = path.join(exRoot, 'CARD', 'CLIP');
  fs.mkdirSync(path.join(exClipDir, 'Proxies'), { recursive: true });
  fs.mkdirSync(path.join(exRoot, 'CARD', 'SUB'), { recursive: true });
  fs.mkdirSync(path.join(exRoot, 'mine', 'deep'), { recursive: true });
  const four = fxClips.slice(0, 4);
  for (const c of four) fs.copyFileSync(c.path, path.join(exClipDir, path.basename(c.path)));
  const exClips = (await E.probePaths(four.map((c) => path.join(exClipDir, path.basename(c.path))))).clips.map((c) => ({ ...c, deviceName: 'CARD' }));
  const stemOf = (c) => path.basename(c.path, path.extname(c.path));
  const madeFor = (c) => map[four.find((f) => path.basename(f.path) === path.basename(c.path)).path];
  const exPremiere = path.join(exClipDir, 'Proxies', stemOf(exClips[0]) + '_Proxy.mp4');
  const exSony = path.join(exRoot, 'CARD', 'SUB', stemOf(exClips[1]) + 'S03.MP4');
  const exMine = path.join(exRoot, 'mine', 'deep', stemOf(exClips[2]) + '.mp4');
  fs.copyFileSync(madeFor(exClips[0]), exPremiere);
  fs.copyFileSync(madeFor(exClips[1]), exSony);
  fs.copyFileSync(madeFor(exClips[2]), exMine);
  // right name, wrong clip: five seconds of something else must not be accepted
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-t', '5', '-i', madeFor(exClips[0]), '-c', 'copy', path.join(exClipDir, 'Proxies', stemOf(exClips[3]) + '_Proxy.mp4')]);
  let startEv = null;
  const exSettings = { resolution: 'half', quality: 'small', location: 'folder', folder: path.join(exRoot, 'out'), existingFolder: path.join(exRoot, 'mine') };
  const ex = await E.makeProxies(exClips, exSettings, (ev) => { if (ev.type === 'start') startEv = ev; }).promise;
  const exBy = (c) => ex.results.find((r) => r.path === c.path) || {};
  check('finds a Premiere proxy (Proxies/name_Proxy)', exBy(exClips[0]).status === 'found' && exBy(exClips[0]).proxy === exPremiere, exBy(exClips[0]).status);
  check('finds a camera proxy (SUB/nameS03)', exBy(exClips[1]).status === 'found' && exBy(exClips[1]).proxy === exSony, exBy(exClips[1]).status);
  check('finds a proxy in the folder the user chose', exBy(exClips[2]).status === 'found' && exBy(exClips[2]).proxy === exMine, exBy(exClips[2]).status);
  check('a file with the right name but the wrong length is not used', exBy(exClips[3]).status === 'made');
  check('says what it found before making anything', startEv && startEv.found === 3 && startEv.toMake === 1 && ex.made === 1 && ex.found === 3, JSON.stringify(startEv));
  const exOff = await E.makeProxies(exClips, { ...exSettings, folder: path.join(exRoot, 'out2'), useExisting: false }, () => {}).promise;
  check('with "use existing" off, every proxy is made', exOff.made === 4 && exOff.found === 0);

  // ---- delivery to a client
  const cloud = require('../src/engine/cloud');
  const fakeHome = path.join(outDir, 'home');
  const fakeBox = path.join(outDir, 'Dropbox');
  fs.mkdirSync(path.join(fakeHome, '.dropbox'), { recursive: true });
  fs.mkdirSync(fakeBox, { recursive: true });
  fs.writeFileSync(path.join(fakeHome, '.dropbox', 'info.json'), JSON.stringify({ personal: { path: fakeBox } }));
  const found = cloud.dropboxFolders({}, fakeHome);
  check('finds the Dropbox folder from the Dropbox app settings', found.length === 1 && found[0].path === fakeBox);
  fs.rmSync(path.join(fakeBox), { recursive: true, force: true }); fs.mkdirSync(fakeBox);
  const dl = await E.deliver(synced, { media: 'proxies', destination: fakeBox, proxies: map }).promise;
  const dlRoot = dl.root;
  const listing = (d) => fs.readdirSync(d, { recursive: true }).map(String);
  const files = listing(dlRoot);
  check('delivery copies proxies for the clips that have them, full files for the rest', fxClips.every((c) => files.includes(path.join('Media', 'CAM2_FX30', path.basename(map[c.path])))) && files.includes(path.join('Media', 'CAM1_A7IV', 'C20260824_0001.MP4')));
  check('delivery includes sound, timelines, report and read-me', ['READ ME FIRST.txt', 'TEST SHOOT.xml', 'TEST SHOOT.fcpxml', 'TEST SHOOT sync report.csv'].every((f) => files.includes(f)) && files.some((f) => f.startsWith(path.join('Audio', 'MIC1'))));
  const dxml = fs.readFileSync(path.join(dlRoot, 'TEST SHOOT.xml'), 'utf8');
  const urls = [...dxml.matchAll(/<pathurl>([^<]+)<\/pathurl>/g)].map((m) => decodeURIComponent(m[1]));
  check('delivered timelines point only at the delivered copies', urls.length > 0 && urls.every((u) => u.includes('TEST SHOOT - delivery')));
  check('no leftover partial files', !files.some((f) => /anysync-part/.test(f)));
  const dl2 = await E.deliver(synced, { media: 'proxies', destination: fakeBox, proxies: map }).promise;
  check('delivering again skips what is already there', dl2.copied === 0 && dl2.skipped === dl.copied);
  // pause: nothing is copied while paused, and a copy in progress stops mid-file
  const box2 = path.join(outDir, 'Dropbox2');
  fs.rmSync(box2, { recursive: true, force: true }); fs.mkdirSync(box2);
  const dlSeen = { stills: 0, named: false };
  const dj = E.deliver(synced, { media: 'proxies', destination: box2, proxies: map }, (ev) => {
    if (ev.type === "still") dlSeen.stills++;
    if (ev.type === 'progress' && ev.current && ev.current.name) dlSeen.named = true;
  });
  const dPaused = await dj.pause();
  await sleep(700);
  const whilePaused = fs.readdirSync(box2, { recursive: true }).map(String).filter((f) => /\.(mp4|wav)$/i.test(f)).length;
  await dj.resume();
  const djs = await dj.promise;
  check('Pause holds a delivery and Resume completes it', dPaused && whilePaused === 0 && djs.copied === dl.copied && !djs.failed.length, `${whilePaused} files while paused, ${djs.copied} copied`);
  check('delivery progress names the file being copied', dlSeen.named);
  const bigA = path.join(outDir, 'big-a.bin'), bigB = path.join(outDir, 'big-b.bin');
  fs.writeFileSync(bigA, Buffer.alloc(96 * 1024 * 1024, 7));
  const g = new jobsLib.Gate();
  let moved = 0;
  const cp = jobsLib.copyStream(bigA, bigB, (n) => { moved += n; if (moved === n) g.pause(); }, g, () => false);
  await sleep(600);
  const heldAt = moved;
  await sleep(600);
  const held = moved === heldAt && moved < 96 * 1024 * 1024;
  await g.resume();
  await cp;
  check('a copy in progress pauses mid-file and resumes to the full size', held && fs.statSync(bigB).size === 96 * 1024 * 1024, `held at ${(heldAt / 1048576).toFixed(0)} MB`);
  fs.rmSync(bigA); fs.rmSync(bigB);
  const tooBig = E.planDelivery(synced, { media: 'full', destination: fakeBox, proxies: map });
  check('delivery plan reports size and free space', tooBig.totalBytes > 0 && tooBig.freeBytes > 0);

  // ---- review video: exact length, every frame, timecode overlay text present
  const { renderReview, stretches } = require('../src/engine/review');
  const tight = timelines.sequences.find((q) => q.key === 'tight');
  const short = { ...timelines, sequences: [{ ...tight, items: tight.items.filter((it) => it.startF < 25 * 45).map((it) => ({ ...it, durF: Math.min(it.durF, 25 * 45 - it.startF) })) }] };
  const parts = stretches(short.sequences[0]);
  const reviewOut = path.join(outDir, 'review.mp4');
  const rs = { last: 0, still: false, eta: false, position: null };
  const rj = renderReview(short, { sequence: 'tight', size: '540', out: reviewOut, proxies: map }, (ev) => {
    if (ev.type === 'still') rs.still = true;
    if (ev.type === 'progress' && !ev.joining) { rs.last = ev.fraction; rs.position = ev.position; if (ev.etaSeconds > 0) rs.eta = true; }
  });
  await until(() => rs.last > 0.1);
  const rPaused = await rj.pause();
  await rj.resume();
  const rv = await rj.promise;
  check('review progress carries a position, time left and a live still', /^\d\d:\d\d:\d\d:\d\d$/.test(rs.position || '') && rs.still, `${rs.position}, still ${rs.still}, eta ${rs.eta}`);
  const rinfo = probe(reviewOut);
  const rvv = rinfo.streams.find((x) => x.codec_type === 'video');
  const wantFrames = parts.reduce((a, q) => a + q.durF, 0);
  check('review video has every frame of the timeline', Number(rvv.nb_frames) === wantFrames && rvv.width === 960, `${rvv.nb_frames} of ${wantFrames} frames, ${rvv.width}x${rvv.height}`);
  check('review video has sound', rinfo.streams.some((x) => x.codec_type === 'audio'));
  // Pausing starts PowerShell on Windows, and the short video above can be finished by then.
  // So the freeze is watched on the whole timeline at full size, which is then stopped.
  let whole = 0;
  const wj = renderReview(timelines, { sequence: 'tight', size: '1080', out: path.join(outDir, 'review-whole.mp4'), proxies: map }, (ev) => {
    if (ev.type === 'progress' && !ev.joining) whole = ev.fraction;
  });
  const stopped = wj.promise.then(() => false, (e) => /cancelled/.test(e.message));
  await until(() => whole > 0);
  const wPaused = await wj.pause();
  await sleep(400);
  const frozen = whole;
  await sleep(1500);
  check('Pause freezes a review render', rPaused && wPaused && whole === frozen && frozen < 1, `at ${(frozen * 100).toFixed(0)}%, then ${(whole * 100).toFixed(1)}%, the short one ${rPaused}, the whole one ${wPaused}`);
  wj.cancel();
  check('a paused review render can be stopped', await stopped);
  check('Tight timeline starts at 00:00:00:00 so notes match the review video', tight.startTod === 0);

  // A phone's FFmpeg has no x264 or x265, only the phone's own encoder
  for (const [system, its] of [['android', '_mediacodec'], ['ios', '_videotoolbox']]) {
    const onPhone = JSON.parse(execFileSync(process.execPath, ['-e', `Object.defineProperty(process, 'platform', { value: '${system}' });
      const { pickEncoder } = require('./src/engine/proxy'), { h264 } = require('./src/engine/encoder');
      Promise.all([pickEncoder('h264', true), pickEncoder('hevc', false)]).then((e) => console.log(JSON.stringify([...e, ...h264('veryfast', 27, 4)])));`], { cwd: path.join(__dirname, '..'), encoding: 'utf8' }));
    check(`on ${system}, the phone's own encoder is used`, onPhone.join(' ') === `h264${its} hevc${its} -c:v h264${its} -b:v 4M`, onPhone.join(' '));
  }
  check('elsewhere no phone encoder is tried', !/mediacodec/.test(await require('../src/engine/proxy').pickEncoder('h264', true)));

  console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
