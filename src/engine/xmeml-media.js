'use strict';
// The parts of a Final Cut Pro 7 XML that describe the media: files and master clips.
// Shared by every timeline writer, so a file is described once and then referred to.
const { esc, fileUrl } = require('./xml');
const { rateInfo } = require('./timeline');

const rateXml = (r) => `<rate><timebase>${r.timebase}</timebase><ntsc>${r.ntsc ? 'TRUE' : 'FALSE'}</ntsc></rate>`;

function tcString(totalFrames, timebase) {
  const p = (n) => String(n).padStart(2, '0');
  const f = totalFrames % timebase;
  const s = Math.floor(totalFrames / timebase);
  return `${p(Math.floor(s / 3600) % 24)}:${p(Math.floor(s / 60) % 60)}:${p(s % 60)}:${p(f)}`;
}

/**
 * Describes media for one XML file. Ids stay unique within it.
 * fullMasters writes master clips the way the multicam file Premiere was tested with has them.
 */
function xmemlMedia(seqRate, { fullMasters = false } = {}) {
  const fileIds = new Map();   // path -> { id, defined }
  const masterIds = new Map();
  let nextClipItem = 1;
  const newId = () => `clipitem-${nextClipItem++}`;

  const clipRate = (c) => (c.kind === 'video' && c.fps ? rateInfo(c.fps) : seqRate);
  /** A clip's length in the timeline's frames, which is what its clip items count in (see below). */
  const clipFrames = (c) => Math.max(1, Math.round(c.duration * seqRate.fps));
  const fileFrames = (c) => Math.max(1, c.kind === 'video' && c.frames ? c.frames : Math.round(c.duration * clipRate(c).fps));

  function fileXml(c) {
    let f = fileIds.get(c.path);
    if (!f) { f = { id: `file-${fileIds.size + 1}`, defined: false }; fileIds.set(c.path, f); }
    if (f.defined) return `<file id="${f.id}"/>`;
    f.defined = true;
    const r = clipRate(c);
    let media = '';
    if (c.kind === 'video') media += `<video><samplecharacteristics>${rateXml(r)}<width>${c.width}</width><height>${c.height}</height><anamorphic>FALSE</anamorphic><pixelaspectratio>square</pixelaspectratio><fielddominance>none</fielddominance></samplecharacteristics></video>`;
    if (c.hasAudio) media += `<audio><samplecharacteristics><depth>${c.bitDepth || 16}</depth><samplerate>${c.sampleRate || 48000}</samplerate></samplecharacteristics><channelcount>${c.audioChannels || 1}</channelcount></audio>`;
    let tc = '';
    if (c.tcSeconds != null) {
      const frame = Math.round(c.tcSeconds * r.fps);
      tc = `<timecode>${rateXml(r)}<string>${tcString(frame, r.timebase)}</string><frame>${frame}</frame><displayformat>NDF</displayformat></timecode>`;
    }
    return `<file id="${f.id}"><name>${esc(c.name)}</name><pathurl>${esc(fileUrl(c.path, 'xmeml'))}</pathurl>${rateXml(r)}<duration>${fileFrames(c)}</duration>${tc}<media>${media}</media></file>`;
  }

  function masterId(c) {
    if (!masterIds.has(c.path)) masterIds.set(c.path, `masterclip-${masterIds.size + 1}`);
    return masterIds.get(c.path);
  }

  function masterClipXml(c) {
    const id = masterId(c);
    const whole = fullMasters ? `<start>0</start><end>${clipFrames(c)}</end><in>0</in><out>${clipFrames(c)}</out>` : '';
    const head = (n) => `<clipitem id="${n}"><masterclipid>${id}</masterclipid><name>${esc(c.name)}</name>${fullMasters ? `<duration>${clipFrames(c)}</duration>` : ''}${rateXml(seqRate)}${whole}`;
    let video = '';
    let audio = '';
    let first = true;
    const fileOnce = () => { const x = fileXml(c); first = false; return x; };
    if (c.kind === 'video') video = `<video><track>${head(newId())}${fullMasters ? '' : '<alphatype>none</alphatype>'}${fileOnce()}</clipitem></track></video>`;
    if (c.hasAudio) {
      const tracks = [];
      for (let ch = 1; ch <= Math.min(c.audioChannels || 1, 8); ch++) {
        tracks.push(`<track>${head(newId())}${first ? fileOnce() : fileXml(c)}<sourcetrack><mediatype>audio</mediatype><trackindex>${ch}</trackindex></sourcetrack></clipitem></track>`);
      }
      audio = `<audio>${tracks.join('')}</audio>`;
    }
    if (fullMasters) return `<clip id="${id}"><masterclipid>${id}</masterclipid><ismasterclip>TRUE</ismasterclip><name>${esc(c.name)}</name><duration>${clipFrames(c)}</duration>${rateXml(seqRate)}<media>${video}${audio}</media></clip>`;
    return `<clip id="${id}" explodedTracks="true"><masterclipid>${id}</masterclipid><ismasterclip>TRUE</ismasterclip><duration>${clipFrames(c)}</duration>${rateXml(seqRate)}<name>${esc(c.name)}</name><media>${video}${audio}</media></clip>`;
  }

  return { clipFrames, fileXml, masterId, masterClipXml, newId };
}

const bin = (name, inner) => `<bin><name>${esc(name)}</name><children>${inner}</children></bin>`;

/** One bin per device, holding its master clips. */
function deviceBins(media, tl, result, wantVideo) {
  return tl.tracks.filter((t) => t.hasVideo === wantVideo).map((t) => {
    const clips = result.clips.filter((c) => c.deviceId === t.deviceId).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    return clips.length ? bin(t.name, clips.map(media.masterClipXml).join('')) : '';
  }).join('');
}

module.exports = { xmemlMedia, deviceBins, bin, rateXml, tcString };
