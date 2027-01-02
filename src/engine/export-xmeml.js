'use strict';
// Writes Final Cut Pro 7 XML (xmeml), the interchange format Premiere Pro and
// DaVinci Resolve both import. Layout: Footage / Audio / Sequences bins, every
// device on its own fixed track in every sequence.
const { esc } = require('./xml');
const { levelXmeml } = require('./peaklevel');
const { xmemlMedia, deviceBins, bin, rateXml, tcString } = require('./xmeml-media');

function exportXmeml(tl, result) {
  const seqRate = tl.rate;
  const media = xmemlMedia(seqRate);
  const { clipFrames, fileXml, masterId } = media;

  // ---- bins: Footage/<camera>, Audio/<recorder>
  const footage = deviceBins(media, tl, result, true);
  const audioBins = deviceBins(media, tl, result, false);

  // ---- track layout shared by every sequence
  const videoTracks = tl.tracks.filter((t) => t.hasVideo);
  const audioLayout = [];
  for (const t of tl.tracks) for (let ch = 1; ch <= t.channels; ch++) audioLayout.push({ deviceId: t.deviceId, ch });

  function sequenceXml(seq, index) {
    const vLists = videoTracks.map(() => []);
    const aLists = audioLayout.map(() => []);
    const markers = [];
    const sorted = [...seq.items].sort((a, b) => a.startF - b.startF);
    for (const it of sorted) {
      const c = it.clip;
      const inF = Math.round(it.inSec * seqRate.fps);
      const outF = Math.min(clipFrames(c), inF + Math.max(1, it.durF));
      const parts = [];
      const vIdx = videoTracks.findIndex((t) => t.deviceId === it.deviceId);
      if (c.kind === 'video' && vIdx >= 0 && it.only !== 'audio') parts.push({ type: 'video', track: vIdx, list: vLists[vIdx], off: it.videoOff });
      if (c.hasAudio && it.only !== 'video') {
        for (let ch = 1; ch <= Math.min(c.audioChannels || 1, 8); ch++) {
          const aIdx = audioLayout.findIndex((a) => a.deviceId === (it.soundId || it.deviceId) && a.ch === ch);
          if (aIdx >= 0) parts.push({ type: 'audio', track: aIdx, ch, list: aLists[aIdx], off: it.audioOff });
        }
      }
      for (const p of parts) { p.id = media.newId(); p.index = p.list.length + 1; }
      const links = parts.length > 1 ? parts.map((p) => `<link><linkclipref>${p.id}</linkclipref><mediatype>${p.type}</mediatype><trackindex>${p.track + 1}</trackindex><clipindex>${p.index}</clipindex>${p.type === 'audio' ? '<groupindex>1</groupindex>' : ''}</link>`).join('') : '';
      const label = it.flag === 'estimated' ? '<labels><label2>Mango</label2></labels>' : '';
      const comment = it.note ? `<comments><mastercomment1>${esc(it.note)}</mastercomment1></comments>` : '';
      for (const p of parts) {
        const src = p.type === 'audio' ? `<sourcetrack><mediatype>audio</mediatype><trackindex>${p.ch}</trackindex></sourcetrack>${levelXmeml(c)}` : '';
        p.list.push(`<clipitem id="${p.id}"><masterclipid>${masterId(c)}</masterclipid><name>${esc(c.name)}</name><enabled>${p.off ? 'FALSE' : 'TRUE'}</enabled><duration>${clipFrames(c)}</duration>${rateXml(seqRate)}<start>${it.startF}</start><end>${it.startF + it.durF}</end><in>${inF}</in><out>${outF}</out>${fileXml(c)}${src}${links}${label}${comment}</clipitem>`);
      }
      if (it.flag === 'estimated') markers.push(`<marker><comment>${esc(it.note || '')}</comment><name>${esc(`${it.mark || (it.uncertain ? 'Check sync' : 'Estimated')}: ${c.name}`)}</name><in>${it.startF}</in><out>-1</out></marker>`);
    }
    for (const m of seq.marks || []) markers.push(`<marker><comment></comment><name>${esc(m.name)}</name><in>${m.startF}</in><out>-1</out></marker>`);
    const duration = sorted.reduce((m, it) => Math.max(m, it.startF + it.durF), 0);
    const startFrame = Math.round(seq.startTod * seqRate.timebase);
    const vt = vLists.map((l, i) => `<track>${l.join('')}<enabled>TRUE</enabled><locked>FALSE</locked></track>`).join('') || '<track/>';
    const at = aLists.map((l) => `<track>${l.join('')}<enabled>TRUE</enabled><locked>FALSE</locked></track>`).join('') || '<track/>';
    return `<sequence id="sequence-${index + 1}"><duration>${duration}</duration>${rateXml(seqRate)}<name>${esc(seq.name)}</name>` +
      `<media><video><format><samplecharacteristics>${rateXml(seqRate)}<width>${tl.width}</width><height>${tl.height}</height><anamorphic>FALSE</anamorphic><pixelaspectratio>square</pixelaspectratio><fielddominance>none</fielddominance></samplecharacteristics></format>${vt}</video>` +
      `<audio><numOutputChannels>2</numOutputChannels><format><samplecharacteristics><depth>16</depth><samplerate>48000</samplerate></samplecharacteristics></format>${at}</audio></media>` +
      `<timecode>${rateXml(seqRate)}<string>${tcString(startFrame, seqRate.timebase)}</string><frame>${startFrame}</frame><displayformat>NDF</displayformat></timecode>${markers.join('')}</sequence>`;
  }

  const sequences = tl.sequences.map(sequenceXml).join('');
  const body = (footage ? bin('Footage', footage) : '') + (audioBins ? bin('Audio', audioBins) : '') + bin('Sequences', sequences);
  return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE xmeml>\n<xmeml version="4"><project><name>${esc(tl.projectName)}</name><children>${bin(tl.projectName, body)}</children></project></xmeml>\n`;
}

module.exports = { exportXmeml };
