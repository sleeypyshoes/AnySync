'use strict';
// Multicam timelines as FCPXML, for Final Cut Pro and DaVinci Resolve. Each take is an event
// of its own, named after it (Final Cut has no folders for projects), holding a real
// multicam clip with an angle per camera and per recorder, and two projects:
//
//   Everything in sync   whole clips, cameras above the line and recorders below it
//   Auto cut             the multicam clip, cut: picture from one angle, sound from the
//   (or Multicam)        recorder angles, so sound and picture are one clip and stay together
//
// The multicam clip itself is in the event too, for cutting by hand in the angle viewer.
const { esc } = require('./xml');
const { levelFcpxml } = require('./peaklevel');
const { fcpxResources, libraryOption, clipName } = require('./fcpx-resources');

function exportMulticamFcpxml(mc, opts = {}) {
  const { T, formatId, asset, resourcesXml } = fcpxResources(mc.rate);
  const format = formatId(mc.width, mc.height, mc.rate);

  /** An asset-clip for frames startF to endF of a placed clip; null when the file is too short. */
  function assetClip(p, startF, endF, attrs, inner = levelFcpxml(p.clip)) {
    const a = asset(p.clip);
    const inF = p.inF + startF - p.startF;
    const durF = Math.min(endF - startF, a.durF - inF);
    if (durF < 1) return null;
    const kind = p.clip.kind === 'video' ? ' tcFormat="NDF"' : ' audioRole="dialogue"';
    return { durF, xml: `<asset-clip ref="${a.id}" ${attrs} name="${esc(clipName(p.clip))}" start="${T(a.startF + inF)}" duration="${T(durF)}"${kind}${inner ? `>${inner}</asset-clip>` : '/>'}` };
  }
  const gap = (atF, durF) => `<gap name="Gap" offset="${T(atF)}" start="0s" duration="${T(durF)}"/>`;

  let media = '';
  const events = mc.takes.map((take, n) => {
    let projects = '';
    // ---- the multicam clip: one angle per device, clips in order with gaps between them
    const devices = [...take.cameras, ...take.recorders];
    const angleId = (d) => `take${n + 1}-angle${devices.indexOf(d) + 1}`;
    const angles = devices.map((d) => {
      let at = 0, xml = '';
      for (const p of d.clips) {
        const piece = assetClip(p, p.startF, p.endF, `offset="${T(p.startF)}"`);
        if (!piece) continue;
        if (p.startF > at) xml += gap(at, p.startF - at);
        xml += piece.xml;
        at = p.startF + piece.durF;
      }
      return `        <mc-angle name="${esc(d.name)}" angleID="${angleId(d)}">${xml}</mc-angle>\n`;
    }).join('');
    const ref = `mc${n + 1}`;
    const name = `${take.name} multicam`;
    media += `    <media id="${ref}" name="${esc(name)}">\n      <multicam format="${format}" duration="${T(take.lengthF)}" tcStart="0s" tcFormat="NDF">\n${angles}      </multicam>\n    </media>\n`;

    /** Which angles a stretch shows and plays. Several sound angles can play together. */
    const sources = (camera, startF, endF) => {
      const heard = devices.filter((d) => d.clips.some((p) => p.sound.some((s) => s.on && s.startF < endF && s.endF > startF)));
      const seen = take.cameras[camera];
      return `<mc-source angleID="${angleId(seen)}" srcEnable="${heard.includes(seen) ? 'all' : 'video'}"/>` +
        heard.filter((d) => d !== seen).map((d) => `<mc-source angleID="${angleId(d)}" srcEnable="audio"/>`).join('');
    };
    const mcClip = (s, attrs) => `<mc-clip ref="${ref}" ${attrs} name="${esc(name)}" start="${T(s.startF)}" duration="${T(s.endF - s.startF)}">${sources(s.camera, s.startF, s.endF)}</mc-clip>`;

    const whole = mcClip({ camera: take.shots[0].camera, startF: 0, endF: take.lengthF }, '');

    // ---- Everything in sync
    const lanes = [...take.cameras.map((d, i) => [d, i + 1]), ...take.recorders.map((d, i) => [d, -(i + 1)])];
    const connected = lanes.flatMap(([d, lane]) => d.clips.flatMap((p) => {
      const on = p.sound.filter((s) => s.on);
      const split = p.sound.length > 1 && on.length > 0;   // its sound plays for part of the clip only
      // camera sound that should not play is turned right down, so it can be brought back
      const quiet = p.sound.length && !on.length ? '<adjust-volume amount="-96dB"/>' : undefined;
      return [
        assetClip(p, p.startF, p.endF, `lane="${lane}" offset="${T(p.startF)}"${split ? ' srcEnable="video"' : ''}`, quiet),
        ...(split ? on.map((s) => assetClip(p, s.startF, s.endF, `lane="${-(take.recorders.length + lane)}" offset="${T(s.startF)}" srcEnable="audio"`)) : []),
      ].filter(Boolean).map((piece) => `              ${piece.xml}\n`);
    })).join('');
    projects += project(`${take.name} - Everything in sync`, take.lengthF, `            <gap name="Gap" offset="0s" start="0s" duration="${T(take.lengthF)}">\n${connected}            </gap>\n`);

    // ---- Auto cut
    let at = 0, spine = '';
    for (const s of take.shots) {
      const offset = s.startF - take.startF;
      if (offset > at) spine += `            ${gap(at, offset - at)}\n`;
      spine += `            ${mcClip(s, `offset="${T(offset)}"`)}\n`;
      at = s.endF - take.startF;
    }
    projects += project(`${take.name} - ${mc.autoCut ? 'Auto cut' : 'Multicam'}`, at, spine);
    // the shoot's name is in the event's, as a library may hold other shoots with a Take 1
    return `    <event name="${esc(take.fullName)}">\n      ${whole}\n${projects}    </event>\n`;
  }).join('');

  function project(name, lengthF, spine) {
    return `      <project name="${esc(name)}">\n        <sequence format="${format}" duration="${T(lengthF)}" tcStart="0s" tcFormat="NDF" audioLayout="stereo" audioRate="48k">\n          <spine>\n${spine}          </spine>\n        </sequence>\n      </project>\n`;
  }

  return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE fcpxml>\n<fcpxml version="${opts.version || '1.10'}">\n` +
    libraryOption(opts.libraryPath) +
    `  <resources>\n${resourcesXml()}${media}  </resources>\n` +
    `  <library>\n${events}  </library>\n</fcpxml>\n`;
}

module.exports = { exportMulticamFcpxml };
