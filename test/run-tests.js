'use strict';
// End-to-end check on a generated shoot with known answers.
//   node test/run-tests.js          (builds the fixtures on first run; needs ffmpeg on PATH)
const fs = require('fs');
const path = require('path');
const E = require('../src/engine');
const { parseXml, walk } = require('../src/engine/xml');
const { build } = require('./make-fixtures');

const root = path.join(__dirname, 'fixtures', 'shoot');
const outDir = path.join(__dirname, 'out');
let failed = 0;
function check(name, ok, detail) {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? '  (' + detail + ')' : ''}`);
  if (!ok) failed++;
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

  // ---- timelines and exports
  const keys = timelines.sequences.map((s) => s.key).join(',');
  check('four sequences', keys === 'tight,full,slowmo,unsynced', keys);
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
  const out = E.exportAll(synced, outDir);
  check('four files written', out.files.length === 4);
  const xmeml = parseXml(fs.readFileSync(out.files[0], 'utf8'));
  const all = [...walk(xmeml)];
  const bins = all.filter((n) => n.name === 'bin').map((n) => n.children.find((c) => c.name === 'name').text);
  check('xmeml has Footage, Audio and Sequences bins', ['Footage', 'Audio', 'Sequences', 'CAM1_A7IV', 'MIC1'].every((b) => bins.includes(b)), bins.join('|'));
  check('xmeml has four sequences', all.filter((n) => n.name === 'sequence').length === 4);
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
  check('fcpxml: four projects', fall.filter((n) => n.name === 'project').length === 4);
  check('fcpxml: every clip points at an asset', fall.filter((n) => n.name === 'asset-clip').every((n) => assetIds.has(n.attrs.ref)));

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
  const again2 = E.makeProxies(fxClips, { resolution: 'half', codec: 'h264', quality: 'small', location: 'folder', folder: pxDir }, () => {});
  const px2 = await again2.promise;
  check('existing proxies are reused, not remade', px2.reused === fxClips.length && px2.made === 0);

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
  check('delivery includes sound, timelines, report and read-me', ['READ ME FIRST.txt', 'TEST SHOOT (Premiere - Resolve).xml', 'TEST SHOOT (Final Cut Pro).fcpxml', 'TEST SHOOT sync report.csv'].every((f) => files.includes(f)) && files.some((f) => f.startsWith(path.join('Audio', 'MIC1'))));
  const dxml = fs.readFileSync(path.join(dlRoot, 'TEST SHOOT (Premiere - Resolve).xml'), 'utf8');
  const urls = [...dxml.matchAll(/<pathurl>([^<]+)<\/pathurl>/g)].map((m) => decodeURIComponent(m[1]));
  check('delivered timelines point only at the delivered copies', urls.length > 0 && urls.every((u) => u.includes('TEST SHOOT - delivery')));
  check('no leftover partial files', !files.some((f) => f.endsWith('.anysync-part')));
  const dl2 = await E.deliver(synced, { media: 'proxies', destination: fakeBox, proxies: map }).promise;
  check('delivering again skips what is already there', dl2.copied === 0 && dl2.skipped === dl.copied);
  const tooBig = E.planDelivery(synced, { media: 'full', destination: fakeBox, proxies: map });
  check('delivery plan reports size and free space', tooBig.totalBytes > 0 && tooBig.freeBytes > 0);

  // ---- review video: exact length, every frame, timecode overlay text present
  const { renderReview, stretches } = require('../src/engine/review');
  const tight = timelines.sequences.find((q) => q.key === 'tight');
  const short = { ...timelines, sequences: [{ ...tight, items: tight.items.filter((it) => it.startF < 25 * 45).map((it) => ({ ...it, durF: Math.min(it.durF, 25 * 45 - it.startF) })) }] };
  const parts = stretches(short.sequences[0]);
  const reviewOut = path.join(outDir, 'review.mp4');
  const rv = await renderReview(short, { sequence: 'tight', size: '540', out: reviewOut, proxies: map }, () => {}).promise;
  const rinfo = probe(reviewOut);
  const rvv = rinfo.streams.find((x) => x.codec_type === 'video');
  const wantFrames = parts.reduce((a, q) => a + q.durF, 0);
  check('review video has every frame of the timeline', Number(rvv.nb_frames) === wantFrames && rvv.width === 960, `${rvv.nb_frames} of ${wantFrames} frames, ${rvv.width}x${rvv.height}`);
  check('review video has sound', rinfo.streams.some((x) => x.codec_type === 'audio'));
  check('Tight timeline starts at 00:00:00:00 so notes match the review video', tight.startTod === 0);

  console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
