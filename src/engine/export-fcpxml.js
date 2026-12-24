'use strict';
// Writes FCPXML 1.10 for Final Cut Pro (10.6 and later). Final Cut has no bins or
// numbered tracks, so folders become keyword collections and each device gets a
// fixed lane: cameras above the line, audio recorders below it.
const { esc, fileUrl } = require('./xml');
const { rateInfo } = require('./timeline');

function exportFcpxml(tl, result, opts = {}) {
  const seqRate = tl.rate;
  // every time is a whole number of sequence frames, written as a fraction of a second
  const unit = seqRate.ntsc ? { num: 1001, den: seqRate.timebase * 1000 } : { num: 1, den: seqRate.timebase };
  const T = (frames) => (frames === 0 ? '0s' : `${frames * unit.num}/${unit.den}s`);
  const F = (sec) => Math.round(sec * seqRate.fps);

  const formats = new Map();
  function formatId(w, h, r) {
    const k = `${w}x${h}@${r.timebase}${r.ntsc}`;
    if (!formats.has(k)) {
      const fd = r.ntsc ? `1001/${r.timebase * 1000}s` : `1/${r.timebase}s`;
      formats.set(k, { id: `r${formats.size + 1}`, xml: `<format id="r${formats.size + 1}" frameDuration="${fd}" width="${w}" height="${h}"/>` });
    }
    return formats.get(k).id;
  }
  const seqFormat = formatId(tl.width, tl.height, seqRate);

  const assets = new Map();
  let assetXml = '';
  function asset(c) {
    if (assets.has(c.path)) return assets.get(c.path);
    const id = `a${assets.size + 1}`;
    const startF = c.tcSeconds != null ? F(c.tcSeconds) : 0;
    const a = { id, startF, durF: Math.max(1, F(c.duration)) };
    assets.set(c.path, a);
    const attrs = [`id="${id}"`, `name="${esc(c.name.replace(/\.[^.]+$/, ''))}"`, `start="${T(startF)}"`, `duration="${T(a.durF)}"`];
    if (c.kind === 'video') attrs.push('hasVideo="1"', `format="${formatId(c.width, c.height, rateInfo(c.fps || seqRate.fps))}"`);
    if (c.hasAudio) attrs.push('hasAudio="1"', 'audioSources="1"', `audioChannels="${c.audioChannels || 1}"`, `audioRate="${c.sampleRate || 48000}"`);
    const proxyRep = c.proxyPath ? `<media-rep kind="proxy-media" src="${esc(fileUrl(c.proxyPath, 'fcpx'))}"/>` : '';
    assetXml += `    <asset ${attrs.join(' ')}><media-rep kind="original-media" src="${esc(fileUrl(c.path, 'fcpx'))}"/>${proxyRep}</asset>\n`;
    return a;
  }

  const cams = tl.tracks.filter((t) => t.hasVideo);
  const mics = tl.tracks.filter((t) => !t.hasVideo);
  const laneOf = (deviceId) => {
    const ci = cams.findIndex((t) => t.deviceId === deviceId);
    if (ci >= 0) return ci + 1;
    return -(mics.findIndex((t) => t.deviceId === deviceId) + 1);
  };
  const nameOf = (deviceId) => (tl.tracks.find((t) => t.deviceId === deviceId) || {}).name || 'Device';

  // browser clips, tagged with their device so the keyword collections fill up
  let browser = '';
  for (const t of tl.tracks) {
    for (const c of result.clips.filter((x) => x.deviceId === t.deviceId).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))) {
      const a = asset(c);
      const tags = [t.name];
      if (c.status === 'slowmo') tags.push('Slow Motion');
      if (c.status === 'unsynced') tags.push('Unsynced');
      if (c.status === 'estimated') tags.push('Estimated', ...(c.uncertain ? ['Check sync'] : []));
      browser += `      <asset-clip ref="${a.id}" name="${esc(c.name.replace(/\.[^.]+$/, ''))}" start="${T(a.startF)}" duration="${T(a.durF)}"${c.kind === 'video' ? ' tcFormat="NDF"' : ' audioRole="dialogue"'}>` +
        tags.map((k) => `<keyword start="${T(a.startF)}" duration="${T(a.durF)}" value="${esc(k)}"/>`).join('') + '</asset-clip>\n';
    }
  }

  let projects = '';
  for (const seq of tl.sequences) {
    const total = Math.max(1, seq.items.reduce((m, it) => Math.max(m, it.startF + it.durF), 0));
    const tcStart = Math.round(seq.startTod * seqRate.timebase);
    let inner = '';
    for (const it of [...seq.items].sort((a, b) => a.startF - b.startF)) {
      const c = it.clip;
      const a = asset(c);
      const inF = Math.min(a.durF - 1, F(it.inSec));
      const durF = Math.max(1, Math.min(it.durF, a.durF - inF));
      const extra = c.kind === 'video' ? ' tcFormat="NDF"' : ' audioRole="dialogue"';
      const marker = it.flag === 'estimated' ? `<marker start="${T(a.startF + inF)}" duration="${T(1)}" value="${esc(it.note || 'Estimated')}"/>` : '';
      const note = it.note ? `<note>${esc(it.note)}</note>` : '';
      inner += `            <asset-clip ref="${a.id}" lane="${laneOf(it.deviceId)}" offset="${T(it.startF)}" name="${esc(c.name.replace(/\.[^.]+$/, ''))}" start="${T(a.startF + inF)}" duration="${T(durF)}"${extra}>${note}${marker}</asset-clip>\n`;
    }
    projects += `      <project name="${esc(seq.name)}">\n        <sequence format="${seqFormat}" duration="${T(total)}" tcStart="${T(tcStart)}" tcFormat="NDF" audioLayout="stereo" audioRate="48k">\n          <spine>\n` +
      `            <gap name="Gap" offset="${T(tcStart)}" start="0s" duration="${T(total)}">\n${inner.replace(/^ {12}/gm, '              ')}            </gap>\n          </spine>\n        </sequence>\n      </project>\n`;
  }

  const kc = (names) => names.map((n) => `<keyword-collection name="${esc(n)}"/>`).join('');
  const folders =
    (cams.length ? `      <collection-folder name="Footage">${kc(cams.map((t) => t.name))}</collection-folder>\n` : '') +
    (mics.length ? `      <collection-folder name="Audio">${kc(mics.map((t) => t.name))}</collection-folder>\n` : '') +
    `      <collection-folder name="Status">${kc(['Estimated', 'Slow Motion', 'Unsynced'])}</collection-folder>\n`;

  return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE fcpxml>\n<fcpxml version="1.10">\n` +
    // Final Cut creates (or opens) this library and adds the event to it
    (opts.libraryPath ? `  <import-options>\n    <option key="library location" value="${esc(require('url').pathToFileURL(opts.libraryPath).href)}"/>\n  </import-options>\n` : '') +
    `  <resources>\n` +
    [...formats.values()].map((f) => '    ' + f.xml + '\n').join('') + assetXml +
    `  </resources>\n  <library>\n    <event name="${esc(tl.projectName)}">\n${browser}${folders}${projects}    </event>\n  </library>\n</fcpxml>\n`;
}

module.exports = { exportFcpxml };
