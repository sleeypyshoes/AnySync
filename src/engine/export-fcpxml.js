'use strict';
// Writes FCPXML 1.10 for Final Cut Pro (10.6 and later). Final Cut has no bins or
// numbered tracks, so folders become keyword collections and each device gets a
// fixed lane: cameras above the line, audio recorders below it.
const { esc } = require('./xml');
const { levelFcpxml } = require('./peaklevel');
const { fcpxResources, libraryOption } = require('./fcpx-resources');

function exportFcpxml(tl, result, opts = {}) {
  const seqRate = tl.rate;
  const { T, F, formatId, asset, resourcesXml } = fcpxResources(seqRate);
  const seqFormat = formatId(tl.width, tl.height, seqRate);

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
      if (c.status === 'short') tags.push('Very short');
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
      const marker = it.flag === 'estimated' ? `<marker start="${T(a.startF + inF)}" duration="${T(1)}" value="${esc(it.note || 'Estimated')}"/>` : '';
      const note = it.note ? `<note>${esc(it.note)}</note>` : '';
      // picture and sound are one clip, unless only one of them is used or only one is switched on
      const apart = it.only ? [it.only] : c.kind === 'video' && !!it.videoOff !== !!it.audioOff ? ['video', 'audio'] : [null];
      for (const only of apart) {
        const sound = only === 'audio', off = sound ? it.audioOff : it.videoOff;
        const extra = (c.kind === 'video' ? ' tcFormat="NDF"' : '') + (c.kind !== 'video' || sound ? ' audioRole="dialogue"' : '') + (only && c.kind === 'video' ? ` srcEnable="${only}"` : '') + (off ? ' enabled="0"' : '');
        inner += `            <asset-clip ref="${a.id}" lane="${laneOf(sound && it.soundId ? it.soundId : it.deviceId)}" offset="${T(it.startF)}" name="${esc(c.name.replace(/\.[^.]+$/, ''))}" start="${T(a.startF + inF)}" duration="${T(durF)}"${extra}>${note}${only === 'video' ? '' : levelFcpxml(c)}${marker}</asset-clip>\n`;
      }
    }
    // in a gap, its markers come after the clips that hang from it
    for (const m of seq.marks || []) inner += `            <marker start="${T(m.startF)}" duration="${T(1)}" value="${esc(m.name)}"/>\n`;
    projects += `      <project name="${esc(seq.name)}">\n        <sequence format="${seqFormat}" duration="${T(total)}" tcStart="${T(tcStart)}" tcFormat="NDF" audioLayout="stereo" audioRate="48k">\n          <spine>\n` +
      `            <gap name="Gap" offset="${T(tcStart)}" start="0s" duration="${T(total)}">\n${inner.replace(/^ {12}/gm, '              ')}            </gap>\n          </spine>\n        </sequence>\n      </project>\n`;
  }

  const kc = (names) => names.map((n) => `<keyword-collection name="${esc(n)}"/>`).join('');
  const folders =
    (cams.length ? `      <collection-folder name="Footage">${kc(cams.map((t) => t.name))}</collection-folder>\n` : '') +
    (mics.length ? `      <collection-folder name="Audio">${kc(mics.map((t) => t.name))}</collection-folder>\n` : '') +
    `      <collection-folder name="Status">${kc(['Estimated', 'Slow Motion', 'Unsynced', ...(result.clips.some((c) => c.status === 'short') ? ['Very short'] : [])])}</collection-folder>\n`;

  return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE fcpxml>\n<fcpxml version="1.10">\n` +
    libraryOption(opts.libraryPath) +
    `  <resources>\n` +
    resourcesXml() +
    `  </resources>\n  <library>\n    <event name="${esc(tl.projectName)}">\n${browser}${folders}${projects}    </event>\n  </library>\n</fcpxml>\n`;
}

module.exports = { exportFcpxml };
