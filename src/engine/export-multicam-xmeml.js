'use strict';
// The camera switching as Final Cut Pro 7 XML, for Premiere Pro. Each take has a bin of its
// own, named after it, with two timelines:
//
//   Everything in sync   whole clips, every camera and every sound on its own track
//   Auto cut             the same clips in the same places. The main camera runs whole along
//   (or Multicam)        the bottom. Every other camera lies above it on a track of its own,
//                        cut at each change, with only the chosen pieces switched on
//
// So a shot is changed by switching a piece on or off, a piece can be stretched without
// opening a gap, and a frame is only ever black when no camera was rolling. The sound is not
// cut or linked to the pictures, so nothing done to them moves it.
//
// These used to be multicam clips. Premiere showed many of those cuts black, and its own XML
// can't carry multicam clips either, so both timelines now hold nothing but camera files.
//
// plainCuts writes one picture track with only the chosen pieces, for DaVinci Resolve.
//
// What Premiere needs, found by testing:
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
  let nextSequence = 1;

  const footage = deviceBins(media, tl, result, true);
  const audio = deviceBins(media, tl, result, false);

  /** One timeline being built: tracks of items, and groups of items that belong together. */
  function timeline(groupIndex) {
    const tracks = { video: [], audio: [] };
    const groups = [];
    return {
      track(type, name) { const t = { type, name, items: [] }; tracks[type].push(t); return t; },
      /** members: [{ track, startF, endF, body }] */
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
        const trackXml = (t) => `<track MZ.TrackName="${esc(t.name)}">` +
          t.items.map((m) => `<clipitem id="${m.id}">${m.body}${links.get(m) || ''}</clipitem>`).join('') + '</track>';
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

  const cutName = mc.autoCut ? 'Auto cut' : 'Multicam';
  /** The devices with sound that plays, holding only the clips it plays from. */
  const heardIn = (take) => [...take.recorders, ...take.cameras].map((d) => ({ ...d, clips: d.clips.filter((p) => p.sound.some((s) => s.on)) })).filter((d) => d.clips.length);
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

  /** The cameras in layers: the main one whole at the bottom, the others above it in pieces, one per shot. */
  function layers(take, id) {
    const t = timeline(false);
    const shiftF = take.startF;
    const main = take.cameras[take.main];
    for (const d of [main, ...take.cameras.filter((x) => x !== main)]) {
      const track = t.track('video', d.name);
      const camera = take.cameras.indexOf(d);
      for (const p of d.clips) {
        const pieces = d === main ? [{ startF: take.startF, endF: take.endF, on: true }] : take.shots.map((s) => ({ ...s, on: s.camera === camera }));
        for (const s of pieces) {
          const a = Math.max(p.startF, s.startF), b = Math.min(p.endF, s.endF);
          if (b > a) t.add([{ track, startF: a, endF: b, body: filePiece(p, a, b, shiftF, '', s.on) }]);
        }
      }
    }
    const heard = heardIn(take), sound = soundTracks(t, heard);
    for (const d of heard) for (const p of d.clips) for (const s of p.sound.filter((x) => x.on)) {
      const a = Math.max(s.startF, take.startF), b = Math.min(s.endF, take.endF);
      if (b > a) t.add(channelsOf(p).map((ch) => ({ track: sound(d, ch), startF: a, endF: b, body: filePiece(p, a, b, shiftF, audioSource(ch), true) })));
    }
    t.number();
    return t.xml(id, `${take.name} - ${cutName}`, take.endF - take.startF);
  }

  /** The chosen pieces alone, one after another on one track, each linked to its sound. */
  function plainCuts(take, id) {
    const t = timeline(true);
    const shiftF = take.startF;
    const picture = t.track('video', 'Picture');
    const heard = heardIn(take), sound = soundTracks(t, heard);
    for (const s of take.shots) {
      const members = [{ track: picture, startF: s.startF, endF: s.endF, body: filePiece(s.clip, s.startF, s.endF, shiftF, '', true) }];
      for (const d of heard) for (const p of d.clips) for (const part of p.sound.filter((x) => x.on)) {
        const a = Math.max(part.startF, s.startF), b = Math.min(part.endF, s.endF);
        if (b > a) for (const ch of channelsOf(p)) members.push({ track: sound(d, ch), startF: a, endF: b, body: filePiece(p, a, b, shiftF, audioSource(ch), true) });
      }
      t.add(members);
    }
    t.number();
    return t.xml(id, `${take.name} - ${cutName}`, take.endF - take.startF);
  }

  const sequences = mc.takes.map((take) => {
    const syncId = `sequence-${nextSequence++}`, cutId = `sequence-${nextSequence++}`;
    return bin(take.folder, everythingInSync(take, syncId) + (opts.plainCuts ? plainCuts : layers)(take, cutId));
  }).join('');
  const body = (footage ? bin('Footage', footage) : '') + (audio ? bin('Audio', audio) : '') + bin('Sequences', sequences);
  return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE xmeml>\n<xmeml version="4"><project><name>${esc(mc.projectName)}</name><children>${body}</children></project></xmeml>\n`;
}

module.exports = { exportMulticamXmeml };
