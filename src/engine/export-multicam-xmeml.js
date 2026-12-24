'use strict';
// Multicam timelines as Final Cut Pro 7 XML, for Premiere Pro. Each take has a bin of its
// own, named after it, with two timelines:
//
//   Everything in sync   whole clips, every camera and every sound on its own track
//   Auto cut             one picture track of multicam clips. Each cut's sound is a piece
//   (or Multicam)        of "Everything in sync", linked to its picture, so it follows when
//                        a cut is stretched, and a sound switched off there is off in every cut
//
// plainCuts writes the cuts as pieces of the camera and sound files instead, for editors
// that do not read these multicam clips (DaVinci Resolve).
//
// The layout follows, tag for tag, a file that was imported into Premiere Pro 2026 and cut
// with. What Premiere needs, found by testing:
//   - a multicam clip is described in full once; later cuts repeat its id and angle ids
//   - an angle holds the camera's picture and its sound channels, and no angle is live for
//     sound. Its place in the multicam is its <mediadelay>; in points there are not read
//   - linked clips are found by track number and position on the track, not by id, and the
//     position counts everything on the track. So links are written once tracks are complete.
//   - a track cannot be muted, so sounds that should not play are switched off clip by clip
const { esc } = require('./xml');
const { xmemlMedia, deviceBins, bin, rateXml, tcString } = require('./xmeml-media');

const bool = (b) => (b ? 'TRUE' : 'FALSE');
const audioSource = (ch) => `<sourcetrack><mediatype>audio</mediatype><trackindex>${ch}</trackindex></sourcetrack>`;

function exportMulticamXmeml(mc, result, tl, opts = {}) {
  const rate = mc.rate;
  const media = xmemlMedia(rate, { fullMasters: true });
  const { clipRate, fileFrames, fileXml, masterId } = media;
  let nextSequence = 1, nextMulticlip = 1;

  const footage = deviceBins(media, tl, result, true);
  const audio = deviceBins(media, tl, result, false);

  /** One timeline being built: tracks of items, and groups of items that belong together. */
  function timeline(groupIndex) {
    const tracks = { video: [], audio: [] };
    const groups = [];
    return {
      track(type, name, attrs = '') { const t = { type, name, attrs, items: [] }; tracks[type].push(t); return t; },
      /** members: [{ track, startF, endF, body, attrs }] */
      add(members) {
        for (const m of members) { m.id = media.newId(); m.track.items.push(m); }
        groups.push(members);
      },
      xml(id, name, lengthF) {
        const links = new Map();
        for (const members of groups) {
          if (members.length < 2) continue;
          const xml = members.map((m) => `<link><linkclipref>${m.id}</linkclipref><mediatype>${m.track.type}</mediatype><trackindex>${tracks[m.track.type].indexOf(m.track) + 1}</trackindex>` +
            `<clipindex>${m.position}</clipindex>${groupIndex ? '<groupindex>1</groupindex>' : ''}</link>`);
          for (const m of members) links.set(m, xml.join(''));
        }
        const trackXml = (t) => `<track MZ.TrackName="${esc(t.name)}"${t.attrs}>` +
          t.items.map((m) => `<clipitem id="${m.id}"${m.attrs || ''}>${m.body}${links.get(m) || ''}</clipitem>`).join('') + '</track>';
        const all = (type) => tracks[type].map(trackXml).join('') || '<track/>';
        return `<sequence id="${id}"><name>${esc(name)}</name><duration>${lengthF}</duration>${rateXml(rate)}` +
          `<timecode>${rateXml(rate)}<string>${tcString(0, rate.timebase)}</string><frame>0</frame><displayformat>NDF</displayformat></timecode>` +
          `<media><video><format><samplecharacteristics>${rateXml(rate)}<width>${mc.width}</width><height>${mc.height}</height><pixelaspectratio>square</pixelaspectratio></samplecharacteristics></format>${all('video')}</video>` +
          `<audio><numOutputChannels>2</numOutputChannels><format><samplecharacteristics><depth>16</depth><samplerate>48000</samplerate></samplecharacteristics></format>${all('audio')}</audio></media></sequence>`;
      },
      /** Numbers every item by its place on its track. Call once, when all items are in. */
      number() { for (const t of [...tracks.video, ...tracks.audio]) t.items.sort((a, b) => a.startF - b.startF).forEach((m, i) => { m.position = i + 1; }); },
    };
  }

  /** A piece of a media file: frames startF to endF of the timeline, inF into the clip. */
  function filePiece(p, startF, endF, shiftF, extra, enabled) {
    const c = p.clip, r = clipRate(c);
    const native = (f) => Math.round((f / rate.fps) * r.fps);
    const inF = Math.min(fileFrames(c) - 1, native(p.inF + startF - p.startF));
    const outF = Math.min(fileFrames(c), Math.max(inF + 1, native(p.inF + endF - p.startF)));
    return `<masterclipid>${masterId(c)}</masterclipid><name>${esc(c.name)}</name><enabled>${bool(enabled)}</enabled><duration>${fileFrames(c)}</duration>${rateXml(r)}` +
      `<start>${startF - shiftF}</start><end>${endF - shiftF}</end><in>${inF}</in><out>${outF}</out>${fileXml(c)}${extra}`;
  }

  const channelsOf = (p) => (p.clip.hasAudio ? Array.from({ length: Math.min(p.clip.audioChannels || 1, 8) }, (_, i) => i + 1) : []);
  const soundTracks = (t, devices) => {
    const map = new Map();
    for (const d of devices) for (let ch = 1; ch <= d.channels; ch++) map.set(`${d.deviceId}|${ch}`, t.track('audio', d.channels > 1 ? `${d.name} ${ch}` : d.name));
    return (d, ch) => map.get(`${d.deviceId}|${ch}`);
  };

  function everythingInSync(take, id) {
    const t = timeline(false);
    const pictures = take.cameras.map((d) => t.track('video', d.name));
    const sound = soundTracks(t, [...take.recorders, ...take.cameras]);
    const add = (d, picture) => {
      for (const p of d.clips) {
        const members = picture ? [{ track: picture, startF: p.startF, endF: p.endF, body: filePiece(p, p.startF, p.endF, 0, '', true) }] : [];
        for (const s of p.sound) for (const ch of channelsOf(p)) members.push({ track: sound(d, ch), startF: s.startF, endF: s.endF, body: filePiece(p, s.startF, s.endF, 0, audioSource(ch), s.on) });
        t.add(members);
      }
    };
    take.recorders.forEach((d) => add(d, null));
    take.cameras.forEach((d, i) => add(d, pictures[i]));
    t.number();
    return t.xml(id, `${take.name} - Everything in sync`, take.lengthF);
  }

  /** The multicam clip a shot is cut from: one clip per camera, those nearest to the shot. */
  function multicamFor(take, made) {
    const distance = (p, s) => Math.max(0, p.startF - s.endF, s.startF - p.endF);
    const overlap = (p, s) => Math.min(p.endF, s.endF) - Math.max(p.startF, s.startF);
    return (s) => {
      const angles = take.cameras.map((d, i) => (i === s.camera ? s.clip : d.clips.reduce((a, b) => (distance(b, s) < distance(a, s) || (distance(b, s) === distance(a, s) && overlap(b, s) > overlap(a, s)) ? b : a))));
      const key = angles.map((p) => p.clip.path).join('|');
      if (!made.has(key)) {
        const zero = Math.min(...angles.map((p) => p.startF));
        made.set(key, { id: `multiclip-${nextMulticlip++}`, name: `${take.name} multicam${made.size ? ' ' + (made.size + 1) : ''}`, angles, zero, lengthF: Math.max(...angles.map((p) => p.endF)) - zero, written: false });
      }
      return made.get(key);
    };
  }

  function multicamPiece(take, m, s, shiftF, name) {
    const angle = (p, i) => {
      const id = `${m.id}-angle-${i + 1}`;
      const flags = `<activevideoangle>${bool(i === s.camera)}</activevideoangle><activeaudioangle>FALSE</activeaudioangle>`;
      if (m.written) return `<angle>${flags}<clip id="${id}"/></angle>`;
      const c = p.clip, n = fileFrames(c);
      const track = (source) => `<track><clipitem id="${media.newId()}"><masterclipid>${masterId(c)}</masterclipid><name>${esc(c.name)}</name><enabled>TRUE</enabled><duration>${n}</duration>${rateXml(clipRate(c))}` +
        `<start>0</start><end>${n}</end><in>0</in><out>${n}</out><mediadelay>${p.startF - m.zero}</mediadelay>${fileXml(c)}${source}</clipitem></track>`;
      const sound = channelsOf(p).map((ch) => track(audioSource(ch))).join('');
      return `<angle>${flags}<clip id="${id}"><name>${esc(`${take.cameras[i].name} - ${c.name}`)}</name><duration>${m.lengthF}</duration>${rateXml(rate)}` +
        `<media><video>${track('')}</video>${sound ? `<audio>${sound}</audio>` : ''}</media></clip></angle>`;
    };
    const body = `<name>${esc(name)}</name><enabled>TRUE</enabled><duration>${m.lengthF}</duration>${rateXml(rate)}<start>${s.startF - shiftF}</start><end>${s.endF - shiftF}</end>` +
      `<in>${s.startF - m.zero}</in><out>${s.endF - m.zero}</out><multiclip id="${m.id}"><name>${esc(m.name)}</name><collapsed>FALSE</collapsed><synctype>1</synctype>${m.angles.map(angle).join('')}</multiclip>`;
    m.written = true;
    return body;
  }

  function cuts(take, id, syncId) {
    const t = timeline(true);
    const shiftF = take.startF;
    const picture = t.track('video', take.cameras.length > 1 && !opts.plainCuts ? 'Multicam' : 'Picture');
    const heard = [...take.recorders, ...take.cameras].map((d) => ({ ...d, clips: d.clips.filter((p) => p.sound.some((s) => s.on)) })).filter((d) => d.clips.length);
    const multicam = multicamFor(take, new Map());
    const plainSound = opts.plainCuts ? soundTracks(t, heard) : null;
    const stereo = !opts.plainCuts && heard.length
      ? [0, 1].map((i) => t.track('audio', 'Sound from Everything in sync', ` currentExplodedTrackIndex="${i}" totalExplodedTrackCount="2" premiereTrackType="Stereo"`)) : [];
    take.shots.forEach((s, n) => {
      const body = opts.plainCuts || take.cameras.length < 2 ? filePiece(s.clip, s.startF, s.endF, shiftF, '', true) : multicamPiece(take, multicam(s), s, shiftF, `Cut ${n + 1}`);
      const members = [{ track: picture, startF: s.startF, endF: s.endF, body }];
      stereo.forEach((track, i) => members.push({ track, startF: s.startF, endF: s.endF, attrs: ' premiereChannelType="stereo"',
        body: `<name>Sound - Cut ${n + 1}</name><enabled>TRUE</enabled><duration>${take.lengthF}</duration>${rateXml(rate)}<start>${s.startF - shiftF}</start><end>${s.endF - shiftF}</end>` +
          `<in>${s.startF}</in><out>${s.endF}</out><sequence id="${syncId}"/>${audioSource(i + 1)}` }));
      if (plainSound) for (const d of heard) for (const p of d.clips) for (const part of p.sound.filter((x) => x.on)) {
        const a = Math.max(part.startF, s.startF), b = Math.min(part.endF, s.endF);
        if (b > a) for (const ch of channelsOf(p)) members.push({ track: plainSound(d, ch), startF: a, endF: b, body: filePiece(p, a, b, shiftF, audioSource(ch), true) });
      }
      t.add(members);
    });
    t.number();
    return t.xml(id, `${take.name} - ${mc.autoCut ? 'Auto cut' : 'Multicam'}`, take.endF - take.startF);
  }

  const sequences = mc.takes.map((take) => {
    const syncId = `sequence-${nextSequence++}`, cutId = `sequence-${nextSequence++}`;
    return bin(take.folder, everythingInSync(take, syncId) + cuts(take, cutId, syncId));
  }).join('');
  const body = (footage ? bin('Footage', footage) : '') + (audio ? bin('Audio', audio) : '') + bin('Sequences', sequences);
  return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE xmeml>\n<xmeml version="4"><project><name>${esc(mc.projectName)}</name><children>${body}</children></project></xmeml>\n`;
}

module.exports = { exportMulticamXmeml };
