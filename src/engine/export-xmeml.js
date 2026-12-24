'use strict';
// Writes Final Cut Pro 7 XML (xmeml), the interchange format Premiere Pro and
// DaVinci Resolve both import. Layout: Footage / Audio / Sequences bins, every
// device on its own fixed track in every sequence.
const { esc, fileUrl } = require('./xml');
const { rateInfo } = require('./timeline');

const rateXml = (r) => `<rate><timebase>${r.timebase}</timebase><ntsc>${r.ntsc ? 'TRUE' : 'FALSE'}</ntsc></rate>`;

function tcString(totalFrames, timebase) {
  const p = (n) => String(n).padStart(2, '0');
  const f = totalFrames % timebase;
  const s = Math.floor(totalFrames / timebase);
  return `${p(Math.floor(s / 3600) % 24)}:${p(Math.floor(s / 60) % 60)}:${p(s % 60)}:${p(f)}`;
}

function exportXmeml(tl, result) {
  const seqRate = tl.rate;
  const fileIds = new Map();   // path -> { id, defined }
  const masterIds = new Map();
  let nextClipItem = 1;

  const clipRate = (c) => (c.kind === 'video' && c.fps ? rateInfo(c.fps) : seqRate);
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
    const r = clipRate(c);
    const head = (n) => `<clipitem id="clipitem-${n}"><masterclipid>${id}</masterclipid><name>${esc(c.name)}</name>${rateXml(r)}`;
    let video = '';
    let audio = '';
    let first = true;
    const fileOnce = () => { const x = fileXml(c); first = false; return x; };
    if (c.kind === 'video') video = `<video><track>${head(nextClipItem++)}<alphatype>none</alphatype>${fileOnce()}</clipitem></track></video>`;
    if (c.hasAudio) {
      const tracks = [];
      for (let ch = 1; ch <= Math.min(c.audioChannels || 1, 8); ch++) {
        tracks.push(`<track>${head(nextClipItem++)}${first ? fileOnce() : fileXml(c)}<sourcetrack><mediatype>audio</mediatype><trackindex>${ch}</trackindex></sourcetrack></clipitem></track>`);
      }
      audio = `<audio>${tracks.join('')}</audio>`;
    }
    return `<clip id="${id}" explodedTracks="true"><masterclipid>${id}</masterclipid><ismasterclip>TRUE</ismasterclip><duration>${fileFrames(c)}</duration>${rateXml(r)}<name>${esc(c.name)}</name><media>${video}${audio}</media></clip>`;
  }

  const bin = (name, inner) => `<bin><name>${esc(name)}</name><children>${inner}</children></bin>`;

  // ---- bins: Footage/<camera>, Audio/<recorder>
  const deviceBins = (wantVideo) => tl.tracks.filter((t) => t.hasVideo === wantVideo).map((t) => {
    const clips = result.clips.filter((c) => c.deviceId === t.deviceId).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    return clips.length ? bin(t.name, clips.map(masterClipXml).join('')) : '';
  }).join('');
  const footage = deviceBins(true);
  const audioBins = deviceBins(false);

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
      const r = clipRate(c);
      const inF = Math.round(it.inSec * r.fps);
      const outF = Math.min(fileFrames(c), inF + Math.max(1, Math.round((it.durF / seqRate.fps) * r.fps)));
      const parts = [];
      const vIdx = videoTracks.findIndex((t) => t.deviceId === it.deviceId);
      if (c.kind === 'video' && vIdx >= 0) parts.push({ type: 'video', track: vIdx, list: vLists[vIdx] });
      if (c.hasAudio) {
        for (let ch = 1; ch <= Math.min(c.audioChannels || 1, 8); ch++) {
          const aIdx = audioLayout.findIndex((a) => a.deviceId === it.deviceId && a.ch === ch);
          if (aIdx >= 0) parts.push({ type: 'audio', track: aIdx, ch, list: aLists[aIdx] });
        }
      }
      for (const p of parts) { p.id = `clipitem-${nextClipItem++}`; p.index = p.list.length + 1; }
      const links = parts.length > 1 ? parts.map((p) => `<link><linkclipref>${p.id}</linkclipref><mediatype>${p.type}</mediatype><trackindex>${p.track + 1}</trackindex><clipindex>${p.index}</clipindex>${p.type === 'audio' ? '<groupindex>1</groupindex>' : ''}</link>`).join('') : '';
      const label = it.flag === 'estimated' ? '<labels><label2>Mango</label2></labels>' : '';
      const comment = it.note ? `<comments><mastercomment1>${esc(it.note)}</mastercomment1></comments>` : '';
      for (const p of parts) {
        const src = p.type === 'audio' ? `<sourcetrack><mediatype>audio</mediatype><trackindex>${p.ch}</trackindex></sourcetrack>` : '';
        p.list.push(`<clipitem id="${p.id}"><masterclipid>${masterId(c)}</masterclipid><name>${esc(c.name)}</name><enabled>TRUE</enabled><duration>${fileFrames(c)}</duration>${rateXml(r)}<start>${it.startF}</start><end>${it.startF + it.durF}</end><in>${inF}</in><out>${outF}</out>${fileXml(c)}${src}${links}${label}${comment}</clipitem>`);
      }
      if (it.flag === 'estimated') markers.push(`<marker><comment>${esc(it.note || '')}</comment><name>${esc((it.uncertain ? 'Check sync: ' : 'Estimated: ') + c.name)}</name><in>${it.startF}</in><out>-1</out></marker>`);
    }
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
