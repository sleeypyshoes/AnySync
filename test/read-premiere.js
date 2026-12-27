'use strict';
// Reads a Premiere project the way Premiere does, for the tests: objects that refer to each
// other by number or by unique id, and times in ticks.
const { parseXml, walk } = require('../src/engine/xml');

const TICKS = 254016000000;
const kid = (n, ...names) => names.reduce((x, name) => x && x.children.find((c) => c.name === name), n);
const text = (n, ...names) => { const k = kid(n, ...names); return k ? k.text.trim() : null; };
const seconds = (n, ...names) => Number(text(n, ...names) || 0) / TICKS;

function readProject(xml) {
  const top = parseXml(xml).children.find((n) => n.name === 'PremiereData');
  const byId = new Map(), byUid = new Map();
  let twice = 0;
  for (const o of top.children) {
    for (const [map, id] of [[byId, o.attrs.ObjectID], [byUid, o.attrs.ObjectUID]]) if (id) { if (map.has(id)) twice++; map.set(id, o); }
  }
  const to = (n) => (n ? byId.get(n.attrs.ObjectRef) || byUid.get(n.attrs.ObjectURef) : undefined);
  // the project panel's own settings number their objects apart, so they are left out
  const loose = top.children.filter((o) => o.name !== 'Project' && o.attrs.ClassID).flatMap((o) => [...walk(o)].filter((n) => (n.attrs.ObjectRef || n.attrs.ObjectURef) && !to(n))).length;
  const refs = (n) => (n ? n.children.map(to) : []);

  const clipOf = (item) => {
    const sub = to(kid(item, 'ClipTrackItem', 'SubClip')), clip = to(kid(sub, 'Clip')), c = kid(clip, 'Clip'), source = to(kid(c, 'Source'));
    const seq = to(kid(source, 'SequenceSource', 'Sequence')), media = to(kid(source, 'MediaSource', 'Media'));
    return { name: text(sub, 'Name'), start: seconds(item, 'ClipTrackItem', 'TrackItem', 'Start'), end: seconds(item, 'ClipTrackItem', 'TrackItem', 'End'), on: text(item, 'ClipTrackItem', 'IsMuted') !== 'true',
      in: seconds(c, 'InPoint'), out: seconds(c, 'OutPoint'), angle: text(c, 'IsMulticam') === 'true' ? Number(text(c, 'SelectedTrackIndex')) : null,
      channels: kid(clip, 'SecondaryContents') ? refs(kid(clip, 'SecondaryContents')).map((s) => Number(text(s, 'ChannelIndex'))) : null,
      fit: text(clip, 'ScaleToFramePolicy') === '1', inside: seq ? text(seq, 'Name') : null, file: media ? text(media, 'FilePath') : null };
  };
  const timelines = new Map(top.children.filter((o) => o.name === 'Sequence').map((s) => {
    const groups = kid(s, 'TrackGroups').children.map((g) => to(kid(g, 'Second')));
    const tracks = (g) => refs(kid(g, 'TrackGroup', 'Tracks')).map((t) => ({ name: text(t, 'ClipTrack', 'Track', 'Node', 'Properties', 'MZ.TrackName'), clips: refs(kid(t, 'ClipTrack', 'ClipItems', 'TrackItems')).map(clipOf) }));
    const links = refs(kid(s, 'PersistentGroupContainer', 'LinkContainer', 'Links')).map((l) => refs(kid(l, 'TrackItemGroup', 'TrackItems')).map(clipOf));
    return [text(s, 'Name'), { video: tracks(groups[0]), audio: tracks(groups[1]), links }];
  }));
  const names = (bin) => refs(kid(bin, 'ProjectItemContainer', 'Items')).map((x) => (x.name === 'BinProjectItem' ? { [text(x, 'ProjectItem', 'Name')]: names(x) } : text(x, 'ProjectItem', 'Name')));
  return { timelines, twice, loose, panel: names(top.children.find((o) => o.name === 'RootProjectItem')), path: text(top, 'Project', 'Node', 'Properties', 'MZ.Project.Path') };
}

/** Plays the Auto cut of each take back at every frame, through the multicam to the file, and counts what is not as the cut meant. */
function playProject(project, mc) {
  const fps = mc.rate.fps, seen = { frames: 0, black: 0, wrong: 0, late: 0, silent: 0 };
  const at = (track, time) => track.clips.find((c) => c.start <= time && time < c.end);
  for (const t of mc.takes) {
    const cut = project.timelines.get(`${t.name} - Auto cut`);
    for (const s of t.shots) for (let f = s.startF; f < s.endF; f++) {
      const time = (f - t.startF + 0.5) / fps;   // the middle of the frame
      seen.frames++;
      const top = at(cut.video[0], time), sound = at(cut.audio[0], time);
      if (!sound || sound.inside !== `${t.name} - Everything in sync` || Math.abs(sound.in + time - sound.start - (f + 0.5) / fps) > 1e-3) seen.silent++;
      let film = top, into = top ? top.in + time - top.start : 0;
      if (film && film.inside) {
        film = at(project.timelines.get(film.inside).video[film.angle], into);
        if (film) into = film.in + into - film.start;
      }
      if (!film) { seen.black++; continue; }
      if (film.file !== s.clip.clip.path) { seen.wrong++; continue; }
      if (Math.abs(into - (s.clip.inF + f - s.clip.startF + 0.5) / fps) > 1e-3) seen.late++;
    }
  }
  return { ...seen, ok: seen.frames > 1000 && seen.black + seen.wrong + seen.late + seen.silent === 0, text: `${seen.frames} frames, ${seen.black} black, ${seen.wrong} wrong camera, ${seen.late} out of step, ${seen.silent} without sound` };
}

module.exports = { readProject, playProject };
