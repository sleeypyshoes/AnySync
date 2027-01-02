'use strict';
// The camera switching as a finished Premiere Pro project, to open instead of an XML to
// import. Each take has a bin of its own, named after it, with three timelines:
//
//   Everything in sync   whole clips, every camera and every sound on its own track
//   Multicam             the pictures alone, a track per camera holding every recording it made
//   Auto cut             the cuts, each a piece of "Multicam" showing one camera, so another
//   (or Whole take)      angle can be chosen. The sound of each cut is a piece of "Everything in
//                        sync", linked to its picture, so a sound switched off there is off here
//
// Why not XML: Premiere keeps only the first recording of each camera in a multicam clip it
// imports, so a camera that stops and starts goes black. A project holds them all.
//
// A project is gzipped XML of objects that refer to each other: by ObjectID, a number, or by
// ObjectUID, for things other objects may outlive. The objects here are the ones Premiere 2027
// saved for the same timelines, with the same class ids and versions. An older Premiere has older
// versions of them and refuses these, so CAN_WRITE lists the years this was made from.
// Left out is what Premiere works out from the media file itself, such as its waveforms.
//
// Times are in ticks, 254016000000 to the second, which every usual frame and sample rate
// divides exactly. They pass what a double can hold on long timelines, so they are BigInts.
const path = require('path');
const { randomUUID } = require('crypto');
const { rateInfo } = require('./timeline');
const { levelDb } = require('./peaklevel');

const CAN_WRITE = [2027];
const TICKS = 254016000000n;
const VIDEO = '228cda18-3625-4d2d-951e-348879e4ed93', AUDIO = '80b8e3d5-6dca-4195-aefb-cb5f407ab009', DATA = 'd8143ffe-eec4-4d2a-a909-d5f7bf094dc5';
const AUDIO_RATE = 48000;

// class id and version of every kind of object
const CLASSES = {
  AdaptiveToAdaptivePanProcessor: ['4bff4329-ba93-4072-950a-1f9c4aa7ab0b', 1],
  AudioClip: ['b8830d03-de02-41ee-84ec-fe566dc70cd9', 8],
  AudioClipTrack: ['097f6203-99ae-11d5-84f2-8cf14bde7040', 7],
  AudioClipTrackItem: ['064ec682-9ba6-11d5-af2d-9ca32c7d6164', 11],
  AudioComponentChain: ['3cb131d1-d3c0-47ae-a19a-bdf75ea11674', 4],
  AudioFader: ['1a38c583-ed5c-11d5-abc4-c1cbf61ec590', 3],
  AudioFilterComponent: ['d77a90a0-6c9e-44bf-9b20-de8c21168fe1', 4],
  AudioMediaSource: ['f588da05-fc2a-4fbc-9383-74d653b379e3', 2],
  AudioMeter: ['72ea4700-f615-11d5-abc4-c186585e63e0', 2],
  AudioMixTrack: ['4b1d8400-e89e-11d5-abc4-a1a13b1e80a0', 4],
  AudioSequenceSource: ['e8d4cc83-38cb-491f-9d94-e5f7e3b205ee', 7],
  AudioStream: ['0b5cf52f-2b85-4863-890b-8844b64ecfe9', 8],
  AudioTrackGroup: ['9b9238b9-53a8-4cc3-b03f-b36246d052e6', 6],
  AudioTrackInlet: ['be3af080-e8c6-11d5-abc4-a1c6d5dee670', 4],
  BinProjectItem: ['dbfd6653-24da-480e-a35e-ba45e9504e4b', 1],
  ClipChannelGroupVectorSerializer: ['a3127a8c-95d4-456e-a7f5-171b3f922426', 1],
  ClipChannelSerializer: ['5c89aa7a-89a6-4483-becd-f2b1def42316', 1],
  ClipChannelVectorSerializer: ['333d203b-3a53-4195-8894-fc7523ff3dc7', 1],
  ClipLoggingInfo: ['77ab7fdd-dcdf-465d-9906-7a330ca1e738', 10],
  ClipProjectItem: ['cb4e0ed7-aca1-4171-8525-e3658dec06dd', 1],
  DataTrackGroup: ['b714b71d-6838-48dd-9b77-db19088ced7e', 1],
  DefaultPanProcessor: ['33a94282-ee2c-11d5-abc4-c1cd7f9e3c10', 2],
  Link: ['149d4ea5-a7d4-4b34-9bb7-16d783904bf2', 1],
  Markers: ['bee50706-b524-416c-9f03-b596ce5f6866', 4],
  MasterClip: ['fb11c33a-b0a9-4465-aa94-b6d5db2628cf', 12],
  Media: ['7a5c103e-f3ac-4391-b6b4-7cc3d2f9a7ff', 31],
  SecondaryContent: ['f9d004b5-cb04-4e2f-af6f-64fadc2c4be9', 1],
  Sequence: ['6a15d903-8739-11d5-af2d-9b7855ad8974', 12],
  StereoToStereoPanProcessor: ['7bf86a01-efbe-11d5-abc4-c1ce2b1e9090', 1],
  SubClip: ['e0c58dc9-dbdd-4166-aef7-5db7e3f22e84', 6],
  VideoClip: ['9308dbef-2440-4acb-9ab2-953b9a4e82ec', 11],
  VideoClipTrack: ['f68dcd81-8805-11d5-af2d-9bfa89d4ddd4', 1],
  VideoClipTrackItem: ['368b0406-29e3-4923-9fcd-094fbf9a1089', 8],
  VideoComponentChain: ['0970e08a-f58f-4108-b29a-1a717b8e12e2', 3],
  VideoMediaSource: ['e64ddf74-8fac-4682-8aa8-0e0ca2248949', 2],
  VideoSequenceSource: ['4752dfa9-7a7e-4a3b-a25b-cafde1a8d036', 3],
  VideoStream: ['a36e4719-3ec6-4a0c-ab11-8b4aab377aa5', 24],
  VideoTrackGroup: ['9e9abf7a-0918-49c2-91ae-991b5dde77bb', 13],
};
const LEVEL_PARAM = 'a714635e-a628-4b27-9d59-77eba47dbc1a', SWITCH_PARAM = '32657501-3aa4-445f-a49b-d09ecb9fa1ae';

// What Premiere calls the ways of counting time
const TIME_DISPLAY = { '23.976': 110, 24: 100, 25: 101, '29.97': 103, 30: 104, 48: 113, 50: 105, '59.94': 107, 60: 108 };

// How the channels of a sound are arranged, and what Premiere calls that
const MONO = { type: 0, labels: [0], name: 'Mono' };
const STEREO = { type: 1, labels: [100, 101], name: 'Stereo' };
const MULTI = { type: 3, labels: Array(32).fill(0), name: 'Multichannel' };   // a multicam's sound
const layoutText = (l) => JSON.stringify(l.labels.map((channellabel) => ({ channellabel })));

/** The sounds Premiere makes of a file: two channels together are stereo, any other number are single sounds. */
function soundsOf(c) {
  const n = c.hasAudio ? Math.min(c.audioChannels || 1, 8) : 0;
  if (n === 2 && (c.audioStreams || 1) === 1) return [{ layout: STEREO, channels: [0, 1] }];
  return Array.from({ length: n }, (_, i) => ({ layout: MONO, channels: [i] }));
}

// ---- writing XML the way Premiere lays it out ----
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
/** An element. tag may carry attributes. A value is a text or number, or elements; null ones are left out. */
const el = (tag, ...inner) => ({ tag, inner: inner.flat().filter((x) => x != null) });
function write(e, depth) {
  const pad = '\t'.repeat(depth), end = e.tag.split(' ')[0];
  if (e.ref) return `${pad}<${e.tag}/>\n`;
  if (e.inner.length === 1 && typeof e.inner[0] !== 'object') return `${pad}<${e.tag}>${esc(e.inner[0])}</${end}>\n`;
  return `${pad}<${e.tag}>\n${e.inner.map((x) => write(x, depth + 1)).join('')}${pad}</${end}>\n`;
}
const v = (tag, version) => `${tag} Version="${version}"`;
const properties = (entries) => el(v('Node', 1), el(v('Properties', 1), Object.entries(entries).map(([k, x]) => el(k, x))));

/**
 * The take data from buildMulticam(), put into a blank project.
 *   tl       the timelines, for the devices and the order they come in
 *   result   the sync, for every clip
 *   blank    the blank project's XML, as writePremiereProject fills it in
 *   target   where the project will be saved
 *   cutdown  the PiPrompter's edit, from readCutdown(), to be a timeline of its own beside the takes
 *   project  { name, parts: [{ name, takes, pieces, lengthF } or { gap: frames }], footage: [{ result, tl }] }: several recordings
 *            as one project, each part cut in a timeline of its own and one more with the parts in order. result and tl aren't used then, and mc
 *            is { rate, width, height, autoCut, takes }, the same shape for all of them (wholeproject.js)
 * Returns the project's XML.
 */
function exportPremiereProject(mc, result, tl, { blank, target, cutdown = null, project = null }) {
  const objects = [];
  // numbers already used in the blank
  let nextObject = Math.max(...[...blank.matchAll(/ObjectID="(\d+)"/g)].map((m) => Number(m[1]))) + 1;
  let nextNode = Number(/<NextID>(\d+)<\/NextID>/.exec(blank)[1]);
  let nextSequence = 1;
  const nodeId = () => nextNode++;

  /** Adds an object and returns how to refer to it: ref('Clip') is the element <Clip ObjectRef="12"/>. */
  function add(kind, body, { uid = null, classId, version } = {}) {
    const [cls, ver] = CLASSES[kind] || [classId, version];
    const id = uid || nextObject++;
    objects.push(el(`${kind} ${uid ? 'ObjectUID' : 'ObjectID'}="${id}" ClassID="${cls}" Version="${ver}"`, ...body));
    return (tag) => ({ tag: `${tag} ${uid ? 'ObjectURef' : 'ObjectRef'}="${id}"`, ref: true });
  }
  /** The same for things that are referred to before they are written, or from more than one place. */
  const shared = (kind, body) => add(kind, body, { uid: randomUUID() });
  const list = (tag, item, refs) => (refs.length ? el(v(tag, 1), refs.map((r, i) => r(`${item} Index="${i}"`))) : null);

  // ---- time ----
  /** Ticks in a frame at this rate. */
  const frameStep = (r) => (r.ntsc ? TICKS * 1001n / BigInt(r.timebase * 1000) : TICKS / BigInt(r.timebase));
  const ticksPerFrame = frameStep(mc.rate);
  const T = (frames) => BigInt(frames) * ticksPerFrame;
  /** A length in seconds, in whole steps of this many ticks. */
  const whole = (seconds, step) => BigInt(Math.max(1, Math.round(seconds * Number(TICKS) / Number(step)))) * step;
  const soundRate = (hz) => TICKS / BigInt(hz);
  const SOUND = soundRate(AUDIO_RATE);
  const display = TIME_DISPLAY[mc.rate.ntsc && mc.rate.timebase !== 24 ? mc.rate.fps.toFixed(2) : Math.round(mc.rate.fps * 1000) / 1000] || 109;

  // ---- sound settings: volume, mute and pan, which every clip and track carries ----
  const level = (name, more = []) => add('AudioComponentParam', [...more.filter((e) => e.tag === 'StartKeyframe' || e.tag === 'CurrentValue'), el('Name', name), el('Timestamp', 0),
    ...more.filter((e) => e.tag === 'UpperBound'), el('RangeLocked', 'false'), ...more.filter((e) => e.tag === 'UnitsString')], { classId: LEVEL_PARAM, version: 10 });
  const mute = () => add('AudioComponentParam', [el('Name', 'Mute'), el('Timestamp', 0), el('RangeLocked', 'false')], { classId: SWITCH_PARAM, version: 10 });
  const middle = (name) => level(name, [el('StartKeyframe', '-91445760000000000,0.5,0,0,0,0,0,0'), el('CurrentValue', 0.5)]);
  const layoutOf = (l) => [el('AudioChannelLayout', layoutText(l)), el('ChannelType', l.type)];
  const component = (l, kind, id, params, { intrinsic, output, plain } = {}) => el(v('AudioComponent', 3),
    el(v('Component', 7), list('Params', 'Param', params), el('ID', id), intrinsic ? el('Intrinsic', 'true') : null),
    el('FrameRate', SOUND), plain ? [el('AudioChannelLayout', layoutText(MONO)), el('ChannelType', l.type)] : layoutOf(l), el('AudioComponentType', kind),
    output ? el('OutputAudioChannelLayout', `{"SerializerWrappedObject": [${l.labels.map((n) => `{"channellabel": ${n}}`).join(', ')}]}`) : null);
  const ACTIVE = { 'MZ.ComponentChain.ActiveComponentID': 1, 'MZ.ComponentChain.ActiveComponentParamIndex': 4294967295 };
  const chainOf = (l, components, active) => add('AudioComponentChain', [
    el(v('ComponentChain', 3), active ? properties(ACTIVE) : null, list('Components', 'Component', components)),
    ...(l === MONO ? [] : layoutOf(l))]);

  /** A clip's own sound settings, turned down by this much. 0 dB is a level of 0.1778. */
  const clipSound = (l, db = 0) => {
    const volume = db ? 0.17782799899578094 * 10 ** (db / 20) : null;
    const config = (way) => ({ layout: l.labels, name: `${l.name} ${way}`, type: 0 });
    return chainOf(l, [add('AudioFilterComponent', [
      component(l, 0, 1, [mute(), level('Level', [el('StartKeyframe', `-91445760000000000,${volume ? volume.toFixed(12) : '0.177827998996'},0,0,0,0,0,0`), el('CurrentValue', volume ? String(volume) : '0.17782799899578094'), el('UnitsString', 'dB')])], { intrinsic: true }),
      el('FilterPreset', 0), el('FilterMatchName', `Internal Volume ${l.name}`), el('FilterIndex', -1),
      el('ChannelConfigData', JSON.stringify({ in: [config('In')], out: [config('Out')] }))])], true);
  };
  const trackSound = (l) => chainOf(l, [
    add('AudioFader', [component(l, 1, 1, [level('Volume', [el('UpperBound', '5.6234130859375'), el('UnitsString', 'dB')]), mute()])]),
    add('AudioMeter', [component(l, 2, 2, [])])], false);
  const PAN_ID = 4294967280;
  const panner = (l) => (l === MULTI
    ? add('AdaptiveToAdaptivePanProcessor', [el(v('PanProcessor', 3), component(l, 0, PAN_ID, [middle('Pan')]))])
    : add('StereoToStereoPanProcessor', [el(v('PanProcessor', 3), component(l, 0, PAN_ID, [middle('Balance')], { output: true }),
      el('InputAudioChannelLayout', layoutText(l)), el('OutputAudioChannelLayout', layoutText(l)))]));

  // ---- media files ----
  const LABEL = { film: [1, 6769408], sound: [2, 480554], timeline: [5, 19005], bin: [7] };
  const labelled = (key) => properties({ 'asl.clip.label.color': LABEL[key][1], 'asl.clip.label.name': `BE.Prefs.LabelColors.${LABEL[key][0]}` });
  const content = () => el(v('Content', 10), el('ProxyEnabled', 'false'));
  const contents = (source, channels) => el(v('SecondaryContents', 1), channels.map((ch, i) => add('SecondaryContent', [source('Content'), el('ChannelIndex', ch)])(`SecondaryContentItem Index="${i}"`)));
  const inOut = (a, b) => (a == null ? [] : [el('InPoint', a), el('OutPoint', b)]);
  const windows = /^[A-Za-z]:[\\/]|^\\\\/.test(target) ? path.win32 : path.posix;
  /** From the project's folder to a file, or null on another drive. Premiere finds moved shoots by it. */
  const relative = (file) => {
    const r = windows.relative(windows.dirname(target), file);
    return windows.isAbsolute(r) ? null : r;
  };

  /** A clip of a file or a timeline: the whole of it in the project panel, or a piece on a track. */
  const clip = (kind, source, step, { node, markers, a, b, angle, sound, layout, fit }) => add(kind, [
    el(v('Clip', 19), node, markers ? el(v('MarkerOwner', 1), markers('Markers')) : null, source('Source'), el('FrameRate', step), ...inOut(a, b), el('ClipID', randomUUID()),
      ...(angle == null ? [] : [el('IsMulticam', 'true'), el('SelectedTrackIndex', angle)])),
    ...(kind === 'VideoClip' ? [el('PosterFrame', 0), fit ? el('ScaleToFramePolicy', 1) : null] : [contents(source, sound), el('AudioChannelLayout', layoutText(layout))])]);

  /** A project panel item: a master clip with the picture and sounds of something. */
  function master(name, { node, logging, chain, clips, sounds }) {
    const groups = add('ClipChannelGroupVectorSerializer', [el(v('ClipChannelVectors', 1), sounds.map((s, i) => add('ClipChannelVectorSerializer', [
      el(v('ClipChannels', 1), s.channels.map((ch, k) => add('ClipChannelSerializer', [el('SourceClipIndex', 0), el('mSourceChannelIndex', ch)])(`ClipChannelItem Index="${k}"`))),
      el('ChannelType', s.layout.type)])(`ClipChannelVectorItem Index="${i}"`)))]);
    return shared('MasterClip', [node, add('ClipLoggingInfo', logging)('LoggingInfo'),
      el(v('AudioComponentChains', 1), chain.map((r, i) => r(`AudioComponentChain Index="${i}"`))),
      el(v('Clips', 1), clips.map((r, i) => r(`Clip Index="${i}"`))), groups('AudioClipChannelGroups'), el('Name', name), el('MasterClipChangeVersion', 1)]);
  }
  const masterChain = (l, step) => add('AudioComponentChain', [el('DefaultVol', 'true'), el('DefaultVolumeComponentID', 1),
    l === STEREO ? el('DefaultChannelVolumeComponentID', 2) : null, el(v('ComponentChain', 3)), ...(l === STEREO ? layoutOf(l) : []), step === SOUND ? null : el('FrameRate', step)]);
  const item = (name, label, masterRef) => shared('ClipProjectItem', [el(v('ProjectItem', 1),
    el(v('Node', 1), el(v('Properties', 1), el('Column.PropertyText.Label', `BE.Prefs.LabelColors.${LABEL[label][0]}`)), el('ID', nodeId())), el('Name', name)), masterRef('MasterClip')]);
  const bin = (name, items) => shared('BinProjectItem', [el(v('ProjectItem', 1),
    el(v('Node', 1), el(v('Properties', 1), el('Column.PropertyText.Label', `BE.Prefs.LabelColors.${LABEL.bin[0]}`)), el('ID', nodeId())), el('Name', name)),
  el(v('ProjectItemContainer', 1), list('Items', 'Item', items))]);

  const files = new Map();
  /** Everything about one media file, described once. */
  function file(c) {
    let f = files.get(c.path);
    if (f) return f;
    const film = c.kind === 'video', sounds = soundsOf(c);
    // the clip itself counts in the timeline's frames, as Premiere has it after an import; the file keeps its own rate
    const step = film ? frameStep(c.fps ? rateInfo(c.fps) : mc.rate) : null;
    const hz = c.sampleRate || AUDIO_RATE, soundStep = soundRate(hz);
    const filmTicks = film ? whole(c.duration, step) : null;
    const soundTicks = sounds.length ? whole(c.duration, soundStep) : null;
    const length = filmTicks || soundTicks;
    const channels = sounds.flatMap((s) => s.layout.labels);
    const relPath = relative(c.path);
    const media = shared('Media', [
      sounds.length ? add('AudioStream', [el('FrameRate', soundStep), el('AudioChannelLayout', layoutText({ labels: channels })), el('Duration', soundTicks)])('AudioStream') : null,
      film ? add('VideoStream', [el('FrameRate', step), el('Duration', filmTicks), el('FrameRect', `0,0,${c.width},${c.height}`)])('VideoStream') : null,
      relPath ? el('RelativePath', relPath) : null, el('FilePath', c.path), el('ImplementationID', '1fa18bfa-255c-44b1-ad73-56bcd99fceaf'), el('Title', c.name), el('FileKey', randomUUID()),
      sounds.length ? el('ConformedAudioRate', soundStep) : null, el('ActualMediaFilePath', c.path)]);
    const mediaSource = (kind, ticks) => add(kind, [el(v('MediaSource', 4), content(), media('Media')), el('OriginalDuration', ticks)]);
    const picture = film ? mediaSource('VideoMediaSource', filmTicks) : null;
    const sound = sounds.length ? mediaSource('AudioMediaSource', soundTicks) : null;
    const markers = add('Markers', [el('ByGUID', 'byGUID')]);
    const node = labelled(film ? 'film' : 'sound');
    const clips = [
      ...(film ? [clip('VideoClip', picture, ticksPerFrame, { node, markers })] : []),
      ...sounds.map((s) => clip('AudioClip', sound, soundStep, { node, markers, sound: s.channels, layout: s.layout }))];
    const masterRef = master(c.name, {
      node: el(v('Node', 1), el('ID', nodeId())), sounds, clips,
      logging: [el('ClipName', c.name), el('TimecodeFormat', display), el('MediaInPoint', 0), el('MediaOutPoint', length), el('MediaFrameRate', ticksPerFrame)],
      chain: (sounds.length ? sounds : [{ layout: MONO }]).map((s) => masterChain(s.layout, sounds.length ? soundStep : SOUND)),
    });
    f = { name: c.name, picture, sound, sounds, markers, master: masterRef, item: item(c.name, film ? 'film' : 'sound', masterRef), size: [c.width, c.height], filmTicks, soundTicks };
    files.set(c.path, f);
    return f;
  }

  // ---- timelines ----
  /** One timeline being built. Tracks are filled first; done() writes it and returns its project item and sources. */
  function timeline(name, { sound = STEREO } = {}) {
    const number = nextSequence++;
    const tracks = { video: [], audio: [] };
    const links = [];
    const track = (type, label) => { const t = { label, items: [], index: tracks[type].length }; tracks[type].push(t); return t; };
    const trackItem = (t, type, a, b, sub, chain, { linked, off } = {}) => el(v('ClipTrackItem', 8),
      el(v('ComponentOwner', 1), chain('Components')),
      el(v('TrackItem', 4), el('TrackIndex', t.index), el('TrackRefCount', 1), el('MediaType', type), el('Type', 1), a ? el('Start', T(a)) : null, el('End', T(b))),
      sub('SubClip'), el('GroupRefCount', 0), el('LinkRefCount', linked ? 1 : 0), off ? el('IsMuted', 'true') : null);
    const subClip = (clipRef, masterRef, label, group = 0) => add('SubClip', [clipRef('Clip'), masterRef('MasterClip'), el('Name', label), el('OrigChGrp', group)]);
    /** Puts a picture on a track, frames a to b. */
    const picture = (t, a, b, clipRef, masterRef, label, size, linked) => {
      const chain = add('VideoComponentChain', [el('DefaultMotion', 'true'), el('DefaultOpacity', 'true'), el('DefaultMotionComponentID', 2), el('DefaultOpacityComponentID', 1),
        el(v('ComponentChain', 3), properties(ACTIVE)), el('SeqID', number)]);
      const ref = add('VideoClipTrackItem', [trackItem(t, VIDEO, a, b, subClip(clipRef, masterRef, label), chain, { linked }),
        el('PixelAspectRatio', '1,1'), el('ToneMapSettings', '{"peak":-1,"version":2}'), el('FrameRect', `0,0,${size[0]},${size[1]}`)]);
      t.items.push({ a, ref });
      return ref;
    };
    const heard = (t, a, b, clipRef, masterRef, label, layout, { linked, off, group, db } = {}) => {
      const ref = add('AudioClipTrackItem', [trackItem(t, AUDIO, a, b, subClip(clipRef, masterRef, label, group), clipSound(layout, db), { linked, off }), el('ID', randomUUID())]);
      t.items.push({ a, ref });
      return ref;
    };
    const link = (refs) => { if (refs.length > 1) links.push(add('Link', [el(v('TrackItemGroup', 1), list('TrackItems', 'TrackItem', refs))])); };

    /** multicam: a timeline to choose angles in. */
    function done(lengthF, { size = [mc.width, mc.height], multicam = false } = {}) {
      const clipTrack = (t, type, id) => el(v('ClipTrack', 2),
        el(v('Track', 4), properties({ 'MZ.TrackTargeted': 1, ...(t.label ? { 'MZ.TrackName': t.label } : {}) }), el('ID', id), el('MediaType', type), el('Index', t.index)),
        el(v('ClipItems', 3), list('TrackItems', 'TrackItem', t.items.sort((x, y) => x.a - y.a).map((x) => x.ref)), el('MediaType', type), el('Index', t.index)),
        el(v('TransitionItems', 3), el('MediaType', type), el('Index', t.index)));
      const pictures = tracks.video.map((t) => shared('VideoClipTrack', [clipTrack(t, VIDEO, t.index + 1)]));
      const soundTrack = (l, id, more) => el(v('AudioTrack', 12), el(v('ComponentOwner', 1), trackSound(l)('Components')), id('Panner'), el('ID', randomUUID()),
        l.type === 1 ? null : el('ChannelType', l.type), ...more, el('NextPannerID', 4294967279));
      const sounds = tracks.audio.map((t) => shared('AudioClipTrack', [clipTrack(t, AUDIO, t.index + 2), soundTrack(sound, panner(sound), [])]));
      const out = add('DefaultPanProcessor', [el(v('PanProcessor', 3), component(sound, 0, PAN_ID, [], { plain: sound === MULTI }),
        ...(sound === MULTI ? [el('InputAudioChannelLayout', layoutText(sound)), el('OutputAudioChannelLayout', layoutText(sound))] : [])),
      el('DefaultPannerInputChannelType', sound.type), el('DefaultPannerOutputChannelType', sound.type)]);
      const inlet = add('AudioTrackInlet', [list('Sources', 'Source', sounds), el('AudioChannelLayout', layoutText(MONO)), el('ChannelType', sound === MULTI ? 3 : 0)]);
      const mix = add('AudioMixTrack', [soundTrack(sound, out, [el('SubType', 3), el('Assign', 0)]),
        el(v('Track', 4), el('ID', 1), el('MediaType', AUDIO), el('Index', 0)), inlet('Inlet')]);
      const group = (refs, step, next) => el(v('TrackGroup', 1), list('Tracks', 'Track', refs), el('FrameRate', step), el('NextTrackID', next));
      const groups = [
        [VIDEO, add('VideoTrackGroup', [group(pictures, ticksPerFrame, pictures.length + 1), el('ColorManagementSettings', '{"enableLogColorManagement":2}'),
          el('FrameRect', `0,0,${size[0]},${size[1]}`), el('EnablePT', 'true'), el('OutputColorSpace', '{"baseColorProfile":{"colorProfileName":"BT.709,8-bit,Display-Referred"},"baseProfileType":1}'),
          el(v('ComponentOwner', 1), add('VideoComponentChain', [el(v('ComponentChain', 3))])('Components'))])],
        [AUDIO, add('AudioTrackGroup', [group(sounds, SOUND, sounds.length + 2), mix('MasterTrack'), el('ID', randomUUID()), el('AutomationSafeFlags', 0), el('NumAdaptiveChannels', 2)])],
        [DATA, add('DataTrackGroup', [group([], ticksPerFrame, 1)])],
      ];
      const preview = '9678af98-a7b7-4bdb-b477-7ac9c8df4a4e';   // "Custom", which goes with any size and rate
      const sequence = shared('Sequence', [
        properties({ 'MZ.Sequence.AudioTimeDisplayFormat': 200, 'MZ.Sequence.VideoTimeDisplayFormat': display, 'MZ.Sequence.EditingModeGUID': preview, 'MZ.Sequence.PreviewUseMaxBitDepth': 'false',
          'MZ.Sequence.PreviewRenderingPresetPath': `EncoderPresets\\SequencePreview\\${preview}\\QuickTime.epr`, 'MZ.Sequence.PreviewRenderingPresetCodec': 1919706400,
          'MZ.Sequence.PreviewRenderingClassID': 1061109567, 'MZ.Sequence.PreviewFrameSizeWidth': size[0], 'MZ.Sequence.PreviewFrameSizeHeight': size[1] }),
        el(v('PersistentGroupContainer', 1), el(v('LinkContainer', 1), list('Links', 'Link', links))),
        el(v('TrackGroups', 1), groups.map(([type, ref], i) => el(`TrackGroup Version="1" Index="${i}"`, el('First', type), ref('Second')))),
        el('Name', name), el('ID', number)]);
      const source = (kind) => add(kind, [el(v('SequenceSource', 4), content(), sequence('Sequence')), el('OriginalDuration', T(lengthF))]);
      const videoSource = source('VideoSequenceSource'), audioSource = source('AudioSequenceSource');
      const node = labelled('timeline'), all = sound.labels.map((_, i) => i);
      const masterRef = master(name, {
        node: multicam ? properties({ 'Source.Monitor.Multicam.SwitchCameraAudio': 'true', 'Source.Monitor.Multicam.Enabled': 'true' }) : null,
        logging: [el('TimecodeFormat', display), ...(multicam ? [] : [el('MediaInPoint', 0), el('MediaOutPoint', T(lengthF)), el('MediaFrameRate', ticksPerFrame)])],
        chain: [masterChain(sound === MULTI ? MONO : sound, SOUND)],
        clips: [clip('VideoClip', videoSource, ticksPerFrame, { node }), clip('AudioClip', audioSource, SOUND, { node, sound: all, layout: sound })],
        sounds: [sound === MULTI ? { layout: MONO, channels: [0] } : { layout: sound, channels: all }],
      });
      return { name, video: videoSource, audio: audioSource, master: masterRef, size, item: item(name, 'timeline', masterRef) };
    }
    return { track, picture, heard, link, done };
  }

  /**
   * Where a piece of a recording ends when it should run from frame a to b of a take: never more than part
   * of a frame past the end of its file, which is where rounding to frames can put it.
   */
  const lastFrame = (p, a, b, length) => {
    const left = length - T(p.inF + a - p.startF);
    return Math.min(b, a + Math.max(1, Number((left + ticksPerFrame - 1n) / ticksPerFrame)));
  };
  /** Frames a to b of a take, as ticks into a recording's file. */
  const within = (p, a, b) => ({ a: T(p.inF + a - p.startF), b: T(p.inF + b - p.startF) });
  const filmPiece = (t, track, p, a, b, linked, shiftF = 0, label = p.clip.name) => {
    const f = file(p.clip), end = lastFrame(p, a, b, f.filmTicks);
    const fit = f.size[0] !== mc.width || f.size[1] !== mc.height;   // "Scale to Frame Size", as a camera's picture stays its own size without
    return t.picture(track, a - shiftF, end - shiftF, clip('VideoClip', f.picture, ticksPerFrame, { markers: f.markers, fit, ...within(p, a, end) }), f.master, label, f.size, linked);
  };

  /** A track for each sound a device can have at once: one, unless it records separate channels. */
  function soundTracks(t, devices) {
    const map = new Map();
    for (const d of devices) {
      const most = Math.max(0, ...d.clips.map((p) => soundsOf(p.clip).length));
      map.set(d, Array.from({ length: most }, (_, i) => t.track('audio', most > 1 ? `${d.name} ${i + 1}` : d.name)));
    }
    return map;
  }

  function everythingInSync(take) {
    const t = timeline(`${take.name} - Everything in sync`);
    const films = take.cameras.map((d) => t.track('video', d.name));
    const sound = soundTracks(t, [...take.recorders, ...take.cameras]);
    const put = (d, film) => {
      for (const p of d.clips) {
        const f = file(p.clip);
        const linked = !!film && p.sound.length > 0 || p.sound.length * f.sounds.length > 1;
        const refs = film ? [filmPiece(t, film, p, p.startF, p.endF, linked)] : [];
        for (const s of p.sound) f.sounds.forEach((one, i) => {
          const end = lastFrame(p, s.startF, s.endF, f.soundTicks);
          refs.push(t.heard(sound.get(d)[i], s.startF, end,
            clip('AudioClip', f.sound, SOUND, { markers: f.markers, sound: one.channels, layout: one.layout, ...within(p, s.startF, end) }),
            f.master, f.name, one.layout, { linked, off: !s.on, group: i, db: levelDb(p.clip) }));
        });
        t.link(refs);
      }
    };
    take.recorders.forEach((d) => put(d, null));
    take.cameras.forEach((d, i) => put(d, films[i]));
    return t.done(take.lengthF);
  }

  /** One of the timelines every export has (timeline.js): each device on a track of its own. */
  function everyday(seq) {
    const t = timeline(seq.name), fps = mc.rate.fps;
    const devices = tl.tracks.map((d) => ({ name: d.name, hasVideo: d.hasVideo, clips: seq.items.filter((i) => i.deviceId === d.deviceId)
      .map((i) => ({ ...i, endF: i.startF + i.durF, inF: Math.round(i.inSec * fps) })) })).filter((d) => d.clips.length);
    const cameras = devices.filter((d) => d.hasVideo), recorders = devices.filter((d) => !d.hasVideo);
    const films = new Map(cameras.map((d) => [d, t.track('video', d.name)]));
    const sound = soundTracks(t, [...recorders, ...cameras]);
    for (const d of devices) for (const p of d.clips) {
      const f = file(p.clip), film = p.clip.kind === 'video', linked = (film ? 1 : 0) + f.sounds.length > 1;
      // Premiere shows a clip's name on the timeline, so that is where the ones to check say so
      const label = p.mark ? `${p.mark.toUpperCase()} - ${f.name}` : f.name;
      const refs = film ? [filmPiece(t, films.get(d), p, p.startF, p.endF, linked, 0, label)] : [];
      f.sounds.forEach((one, i) => {
        const end = lastFrame(p, p.startF, p.endF, f.soundTicks);
        refs.push(t.heard(sound.get(d)[i], p.startF, end, clip('AudioClip', f.sound, SOUND, { markers: f.markers, sound: one.channels, layout: one.layout, ...within(p, p.startF, end) }),
          f.master, label, one.layout, { linked, off: p.audioOff, group: i, db: levelDb(p.clip) }));
      });
      t.link(refs);
    }
    return t.done(Math.max(1, ...seq.items.map((i) => i.startF + i.durF)));
  }

  function multicam(take) {
    const t = timeline(`${take.name} - Multicam`, { sound: MULTI });
    for (const d of take.cameras) {
      const track = t.track('video', d.name);
      for (const p of d.clips) filmPiece(t, track, p, p.startF, p.endF, false);
      t.track('audio', null);   // Premiere's own have one per camera; ours stay empty
    }
    return t.done(take.lengthF, { multicam: true });
  }

  /** A take from its first shot to its last, as pieces for cuts(). */
  const wholeTake = (take) => take.shots.map((s) => ({ take: 0, at: s.startF - take.startF, startF: s.startF, endF: s.endF, camera: s.camera, clip: s.clip }));

  /**
   * One track of pictures and one of sound, each cut a piece of a take's multicam and of its "Everything in sync".
   *   laid     [{ synced, angles }], the takes' timelines
   *   pieces   [{ take, at, startF, endF, camera, clip }] as in keptcuts.js. In a recording with no pictures they are pieces of
   *            files: { at, lengthF, inF, sound: clip }
   */
  function cuts(name, laid, pieces, lengthF) {
    const t = timeline(name);
    const film = t.track('video', pieces.some((p) => p.camera != null && laid[p.take].angles) ? 'Multicam' : 'Picture');
    const sound = t.track('audio', laid.length ? 'Sound from Everything in sync' : 'Sound');
    pieces.forEach((s, i) => {
      const n = i + 1, a = s.at;
      if (s.sound) {
        const p = { startF: a, endF: a + s.lengthF, inF: s.inF }, f = file(s.sound), end = lastFrame(p, p.startF, p.endF, f.soundTicks), one = f.sounds[0];
        t.heard(sound, a, end, clip('AudioClip', f.sound, SOUND, { markers: f.markers, sound: one.channels, layout: one.layout, ...within(p, a, end) }), f.master, f.name, one.layout, { group: 0, db: levelDb(s.sound) });
        return;
      }
      const { synced, angles } = laid[s.take], b = a + s.endF - s.startF, piece = { a: T(s.startF), b: T(s.endF) }, seen = !!s.clip;
      const picture = !seen ? [] : [angles && s.camera != null ? t.picture(film, a, b, clip('VideoClip', angles.video, ticksPerFrame, { ...piece, angle: s.camera }), angles.master, `Cut ${n}`, angles.size, true)
        : filmPiece(t, film, s.clip, Math.max(s.startF, s.clip.startF), Math.min(s.endF, s.clip.endF), true, s.startF - a)];
      t.link([...picture, t.heard(sound, a, b, clip('AudioClip', synced.audio, SOUND, { ...piece, sound: [0, 1], layout: STEREO }), synced.master, `Sound - Cut ${n}`, STEREO, { linked: seen })]);
    });
    return { ...t.done(lengthF), lengthF, seen: pieces.some((p) => p.clip) };
  }

  /** Whole timelines one after another, each as a single clip to open. One that is { gap: frames } is left empty. */
  function inOrder(name, timelines) {
    const t = timeline(name), film = t.track('video', 'Parts'), sound = t.track('audio', 'Sound');
    let at = 0;
    for (const x of timelines) {
      if (x.gap) { at += x.gap; continue; }
      const end = at + x.lengthF, piece = { a: 0n, b: T(x.lengthF) };
      t.link([
        ...(x.seen ? [t.picture(film, at, end, clip('VideoClip', x.video, ticksPerFrame, piece), x.master, x.name, x.size, true)] : []),
        t.heard(sound, at, end, clip('AudioClip', x.audio, SOUND, { ...piece, sound: [0, 1], layout: STEREO }), x.master, x.name, STEREO, { linked: x.seen }),
      ]);
      at = end;
    }
    return t.done(at);
  }

  /** The PiPrompter's edit, made of the files themselves. */
  function edit(cut) {
    const t = timeline(cut.name), groups = new Map();
    // the channels of a stereo sound are one piece here, and one each in the XML
    const heardAs = (i) => soundsOf(i.clip).findIndex((s) => s.channels[0] === i.channel);
    const tracks = cut.tracks.map(({ kind, items }) => ({ kind, items: kind === 'video' ? items : items.filter((i) => heardAs(i) >= 0) })).filter((x) => x.items.length);
    for (const i of tracks.flatMap((x) => x.items)) groups.set(i.group, { size: (groups.get(i.group) || { size: 0 }).size + 1, refs: [] });
    for (const { kind, items } of tracks) {
      const track = t.track(kind, (tl.tracks.find((d) => d.deviceId === items[0].clip.deviceId) || {}).name);
      for (const i of items) {
        const group = groups.get(i.group), linked = group.size > 1;
        if (kind === 'video') { group.refs.push(filmPiece(t, track, i, i.startF, i.endF, linked, 0, i.label)); continue; }
        const f = file(i.clip), n = heardAs(i), one = f.sounds[n], end = lastFrame(i, i.startF, i.endF, f.soundTicks);
        group.refs.push(t.heard(track, i.startF, end, clip('AudioClip', f.sound, SOUND, { markers: f.markers, sound: one.channels, layout: one.layout, ...within(i, i.startF, end) }),
          f.master, i.label, one.layout, { linked, off: !i.on, group: n, db: levelDb(i.clip) }));
      }
    }
    for (const { refs } of groups.values()) t.link(refs);
    return t.done(cut.lengthF);
  }

  // ---- the project ----
  /** A bin for each camera or recorder. The same one filming several recordings of a project has one bin. */
  const devices = (wantVideo) => {
    const byName = new Map(), seen = new Set();
    for (const { result: r, tl: { tracks } } of project ? project.footage : [{ result, tl }]) for (const t of tracks.filter((x) => !!x.hasVideo === wantVideo)) {
      const key = project ? t.name : t.deviceId;
      if (!byName.has(key)) byName.set(key, { name: t.name, clips: [] });
      for (const c of r.clips) if (c.deviceId === t.deviceId && !seen.has(c.path)) { seen.add(c.path); byName.get(key).clips.push(c); }
    }
    return [...byName.values()].filter((d) => d.clips.length).map((d) => bin(d.name, d.clips.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true })).map((c) => file(c).item)));
  };
  const top = [];
  const footage = devices(true), audio = devices(false);
  if (footage.length) top.push(bin('Footage', footage));
  if (audio.length) top.push(bin('Audio', audio));
  const layOut = (take) => ({ take, synced: everythingInSync(take), angles: take.cameras.length > 1 ? multicam(take) : null });
  const itemsOf = (laid) => laid.flatMap(({ synced, angles }) => [...(angles ? [angles.item] : []), synced.item]);
  if (project) {
    const parts = project.parts.map((p) => { if (p.gap) return { cut: p }; const laid = p.takes.map(layOut); return { laid, cut: cuts(p.name, laid, p.pieces, p.lengthF) }; });
    top.push(bin('Sequences', [inOrder(project.name, parts.map((p) => p.cut)).item, ...parts.filter((p) => p.laid).map((p) => bin(p.cut.name, [p.cut.item, ...itemsOf(p.laid)]))]));
  } else {
    const everydays = ['all', 'tight', 'full'].map((key) => tl.sequences.find((s) => s.key === key)).filter(Boolean).map((s) => everyday(s).item);
    top.push(bin('Sequences', [...(cutdown ? [edit(cutdown).item] : []), ...everydays, ...mc.takes.map((take) => {
      const laid = [layOut(take)];
      return bin(take.folder, [cuts(`${take.name} - ${mc.autoCut ? 'Auto cut' : 'Whole take'}`, laid, wholeTake(take), take.endF - take.startF).item, ...itemsOf(laid)]);
    })]));
  }

  const items = write(el(v('ProjectItemContainer', 1), list('Items', 'Item', top)), 2);
  const fill = (xml, find, put) => { if (xml.split(find).length !== 2) throw new Error('The blank Premiere project is not as expected.'); return xml.split(find).join(put); };
  let xml = fill(blank, '\t\t<ProjectItemContainer Version="1">\n\t\t</ProjectItemContainer>\n', items);
  xml = fill(xml, /<NextID>\d+<\/NextID>/.exec(xml)[0], `<NextID>${nextNode}</NextID>`);
  return fill(xml, '</PremiereData>', `${objects.map((o) => write(o, 1)).join('')}</PremiereData>`);
}

module.exports = { exportPremiereProject, CAN_WRITE };
