'use strict';
// The camera switching as Final Cut Pro 7 XML, for Premiere Pro. Each take has a bin of its
// own, named after it, with two timelines:
//
//   Everything in sync   whole clips, every camera and every sound on its own track
//   Auto cut             one picture track of multicam clips, each cut showing its camera, so
//   (or Multicam)        another angle can be chosen. Each cut's sound is a piece of
//                        "Everything in sync", linked to its picture, so it follows when a
//                        cut is stretched, and a sound switched off there is off in every cut
//
// The multicam clips are written the way PiPrompter writes them (conform/xml.py there), which
// Premiere brings in well. An angle is ONE clip, with no sound, counted in the timeline's own
// frames even when the camera ran at another rate. So when a camera stops
// and starts, the cuts after it come from another multicam clip.
//
// Adobe gives four as the most angles this kind of file can bring in. With more cameras than
// that they lie in layers instead: the main one whole at the bottom, the others above it, cut
// at each change, with only the chosen pieces switched on.
//
// plainCuts writes one picture track with only the chosen pieces, made of the camera and sound files, for DaVinci Resolve.
//
// What Premiere needs, found by testing:
//   - a multicam clip is described in full once; later cuts repeat its id and angle ids
//   - an angle's place in the multicam is its <mediadelay>; in points there are not read
//   - linked clips are found by track number and position on the track, not by id, and the
//     position counts everything on the track. So links are written once tracks are complete.
//   - it counts every clip in the timeline's frames, whatever rate the clip says it is in.
//     Written in its own frames, a cut of a 50 fps camera in a 25 fps timeline showed the wrong
//     moment, and nothing at all past the middle of its film
//   - of several clips in one angle it keeps only the first, so all later cuts are black
//   - a track cannot be muted, so sounds that should not play are switched off clip by clip
const { levelXmeml } = require('./peaklevel');
const { esc } = require('./xml');
const { xmemlMedia, deviceBins, bin, rateXml, tcString } = require('./xmeml-media');

const MOST_ANGLES = 4;
const bool = (b) => (b ? 'TRUE' : 'FALSE');
const audioSource = (ch) => `<sourcetrack><mediatype>audio</mediatype><trackindex>${ch}</trackindex></sourcetrack>`;

function exportMulticamXmeml(mc, result, tl, opts = {}) {
  const rate = mc.rate;
  const media = xmemlMedia(rate, { fullMasters: true });
  const { clipFrames, fileXml, masterId } = media;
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
    const c = p.clip;
    const inF = Math.min(clipFrames(c) - 1, p.inF + startF - p.startF);
    const outF = Math.min(clipFrames(c), Math.max(inF + 1, p.inF + endF - p.startF));
    return `<masterclipid>${masterId(c)}</masterclipid><name>${esc(c.name)}</name><enabled>${bool(enabled)}</enabled><duration>${clipFrames(c)}</duration>${rateXml(rate)}` +
      `<start>${startF - shiftF}</start><end>${endF - shiftF}</end><in>${inF}</in><out>${outF}</out>${fileXml(c)}${extra}${extra ? levelXmeml(c) : ''}`;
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

  /** The clips a shot can choose from, one per camera: the one that covers most of it, or else the nearest. */
  function anglesFor(take, s) {
    const cover = (p) => Math.min(p.endF, s.endF) - Math.max(p.startF, s.startF);   // below zero: how far away it is
    return take.cameras.map((d, i) => (i === s.camera ? s.clip : d.clips.reduce((a, b) => (cover(b) > cover(a) ? b : a))));
  }

  /**
   * The shots, cut once more where another camera starts a new recording under one of them. An angle is one
   * clip, so without that cut the new recording could not be chosen there. The picture just runs on.
   */
  function shotsForAngles(take) {
    const least = Math.round(rate.fps);   // no piece shorter than a second for this
    return take.shots.flatMap((s) => {
      const out = [{ ...s }];
      const starts = take.cameras.flatMap((d, i) => (i === s.camera ? [] : d.clips.filter((p, k) => k > 0 && d.clips[k - 1].endF > s.startF).map((p) => p.startF)));
      for (const f of starts.sort((a, b) => a - b)) {
        const last = out[out.length - 1];
        if (f - last.startF < least || last.endF - f < least) continue;
        out.push({ ...last, startF: f });
        last.endF = f;
      }
      return out;
    });
  }

  /** The multicam clip for each of these shots, as few as will do: one is used again while it has every camera rolling in the shot. */
  function multicamsFor(take, shots) {
    const made = [];
    return shots.map((s) => {
      const angles = anglesFor(take, s);
      const fits = (m) => angles.every((p, i) => m.angles[i] === p || (i !== s.camera && Math.min(p.endF, s.endF) <= Math.max(p.startF, s.startF)));
      let m = made.find(fits);
      if (!m) {
        const began = angles.map((p) => p.startF - p.inF);
        const zero = Math.min(...began);
        const long = angles.map((p) => clipFrames(p.clip));
        m = { id: `multiclip-${nextMulticlip++}`, name: `${take.name} multicam${made.length ? ` ${made.length + 1}` : ''} (used by ${cutName})`, angles, long, zero, delays: began.map((f) => f - zero),
          lengthF: Math.max(...began.map((f, i) => f + long[i])) - zero, written: false };
        made.push(m);
      }
      return m;
    });
  }

  function multicamPiece(m, s, shiftF, name) {
    const angle = (p, i) => {
      const id = `${m.id}-angle-${i + 1}`;
      const flags = `<activevideoangle>${bool(i === s.camera)}</activevideoangle><activeaudioangle>FALSE</activeaudioangle>`;
      if (m.written) return `<angle>${flags}<clip id="${id}"/></angle>`;
      const c = p.clip, n = m.long[i];
      return `<angle>${flags}<clip id="${id}"><name>${esc(c.name)}</name><duration>${m.lengthF}</duration>${rateXml(rate)}<media><video><track>` +
        `<clipitem id="${media.newId()}"><masterclipid>${masterId(c)}</masterclipid><name>${esc(c.name)}</name><enabled>TRUE</enabled><duration>${n}</duration>${rateXml(rate)}` +
        `<start>0</start><end>${n}</end><in>0</in><out>${n}</out><mediadelay>${m.delays[i]}</mediadelay>${fileXml(c)}</clipitem></track></video></media></clip></angle>`;
    };
    const body = `<name>${esc(name)}</name><enabled>TRUE</enabled><duration>${m.lengthF}</duration>${rateXml(rate)}<start>${s.startF - shiftF}</start><end>${s.endF - shiftF}</end>` +
      `<in>${s.startF - m.zero}</in><out>${s.endF - m.zero}</out><multiclip id="${m.id}"><name>${esc(m.name)}</name><collapsed>FALSE</collapsed><synctype>1</synctype>${m.angles.map(angle).join('')}</multiclip>`;
    m.written = true;
    return body;
  }

  /** The cuts as multicam clips, each linked to its piece of the sound in "Everything in sync". */
  function multicamCuts(take, id, syncId) {
    const t = timeline(true);
    const shiftF = take.startF;
    const several = take.cameras.length > 1;
    const picture = t.track('video', several ? 'Multicam' : 'Picture');
    const stereo = heardIn(take).length
      ? [0, 1].map((i) => t.track('audio', 'Sound from Everything in sync', ` currentExplodedTrackIndex="${i}" totalExplodedTrackCount="2" premiereTrackType="Stereo"`)) : [];
    const shots = several ? shotsForAngles(take) : take.shots;
    const multicams = several ? multicamsFor(take, shots) : [];
    shots.forEach((s, n) => {
      const body = several ? multicamPiece(multicams[n], s, shiftF, `Cut ${n + 1}`) : filePiece(s.clip, s.startF, s.endF, shiftF, '', true);
      t.add([{ track: picture, startF: s.startF, endF: s.endF, body }, ...stereo.map((track, i) => ({ track, startF: s.startF, endF: s.endF, attrs: ' premiereChannelType="stereo"',
        body: `<name>Sound - Cut ${n + 1}</name><enabled>TRUE</enabled><duration>${take.lengthF}</duration>${rateXml(rate)}<start>${s.startF - shiftF}</start><end>${s.endF - shiftF}</end>` +
          `<in>${s.startF}</in><out>${s.endF}</out><sequence id="${syncId}"/>${audioSource(i + 1)}` }))]);
    });
    t.number();
    return t.xml(id, `${take.name} - ${cutName}`, take.endF - take.startF);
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
    return bin(take.folder, everythingInSync(take, syncId) + (opts.plainCuts ? plainCuts : take.cameras.length > MOST_ANGLES ? layers : multicamCuts)(take, cutId, syncId));
  }).join('');
  const body = (footage ? bin('Footage', footage) : '') + (audio ? bin('Audio', audio) : '') + bin('Sequences', sequences);
  return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE xmeml>\n<xmeml version="4"><project><name>${esc(mc.projectName)}</name><children>${body}</children></project></xmeml>\n`;
}

module.exports = { exportMulticamXmeml };
