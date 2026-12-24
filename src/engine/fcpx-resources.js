'use strict';
// The parts of an FCPXML that describe the media (formats and assets), and its way of
// writing time. Shared by every Final Cut writer.
const { esc, fileUrl } = require('./xml');
const { rateInfo } = require('./timeline');

function fcpxResources(seqRate) {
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

  /** The formats and assets used so far, as XML. */
  const resourcesXml = () => [...formats.values()].map((f) => '    ' + f.xml + '\n').join('') + assetXml;
  return { T, F, formatId, asset, resourcesXml };
}

/** Tells Final Cut which library to make (or open) and add the event to. */
const libraryOption = (libraryPath) => (libraryPath
  ? `  <import-options>\n    <option key="library location" value="${esc(require('url').pathToFileURL(libraryPath).href)}"/>\n  </import-options>\n` : '');

const clipName = (c) => c.name.replace(/\.[^.]+$/, '');

module.exports = { fcpxResources, libraryOption, clipName };
