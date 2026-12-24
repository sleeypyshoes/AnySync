'use strict';
// Which proxies Final Cut Pro will take. One it refuses stops the whole .fcpxml from
// importing ("The proxy media on asset ... Inappropriate file type or format"), while a
// clip with no proxy simply plays its original. So anything doubtful is left out.
const fs = require('fs');
const path = require('path');

// Final Cut goes by the file's extension as well as its contents: a DJI .LRF or GoPro
// .LRV is an ordinary MP4 inside but is refused under its own name.
const EXTENSIONS = new Set(['.mp4', '.mov', '.m4v']);
// H.264, HEVC as QuickTime reads it (hvc1, not hev1) and the ProRes family
const VIDEO = new Set(['avc1', 'hvc1', 'apco', 'apcs', 'apcn', 'apch', 'ap4h', 'ap4x']);
const MAX_MOOV = 256 * 1024 * 1024;

/** Boxes inside buf[from, to): [{ type, start, end }], where start is after the box header. */
function boxes(buf, from, to) {
  const out = [];
  let at = from;
  while (at + 8 <= to) {
    let size = buf.readUInt32BE(at);
    let head = 8;
    if (size === 1 && at + 16 <= to) { size = Number(buf.readBigUInt64BE(at + 8)); head = 16; }
    else if (size === 0) size = to - at;
    if (size < head || at + size > to) break;
    out.push({ type: buf.toString('latin1', at + 4, at + 8), start: at + head, end: at + size });
    at += size;
  }
  return out;
}

/** The index ("moov") of an MP4 or QuickTime file, or null if it has none (not such a file, or cut short). */
function readMoov(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const total = fs.fstatSync(fd).size;
    const head = Buffer.alloc(16);
    let at = 0;
    while (at + 8 <= total) {
      const got = fs.readSync(fd, head, 0, 16, at);
      let size = head.readUInt32BE(0);
      let skip = 8;
      if (size === 1 && got === 16) { size = Number(head.readBigUInt64BE(8)); skip = 16; }
      else if (size === 0) size = total - at;
      if (size < skip || at + size > total) return null;
      if (head.toString('latin1', 4, 8) === 'moov') {
        if (size > MAX_MOOV) return null;
        const buf = Buffer.alloc(size - skip);
        return fs.readSync(fd, buf, 0, buf.length, at + skip) === buf.length ? buf : null;
      }
      at += size;
    }
    return null;
  } finally { fs.closeSync(fd); }
}

/** The four-letter codec names of a file's video tracks. */
function videoCodecs(moov) {
  const inside = (list, type) => list.filter((b) => b.type === type).flatMap((b) => boxes(moov, b.start, b.end));
  const codecs = [];
  for (const trak of boxes(moov, 0, moov.length).filter((b) => b.type === 'trak')) {
    const mdia = inside(boxes(moov, trak.start, trak.end), 'mdia');
    const hdlr = mdia.find((b) => b.type === 'hdlr');
    if (!hdlr || moov.toString('latin1', hdlr.start + 8, hdlr.start + 12) !== 'vide') continue;
    const stsd = inside(inside(mdia, 'minf'), 'stbl').find((b) => b.type === 'stsd');
    // version and flags, then the number of entries, then the entries
    if (stsd) codecs.push(...boxes(moov, stsd.start + 8, stsd.end).map((b) => b.type));
  }
  return codecs;
}

/** True when Final Cut Pro can use this file as a clip's proxy. */
function finalCutTakes(file) {
  if (!EXTENSIONS.has(path.extname(file).toLowerCase())) return false;
  try {
    const moov = readMoov(file);
    const codecs = moov ? videoCodecs(moov) : [];
    return codecs.length > 0 && codecs.every((c) => VIDEO.has(c));
  } catch (_) { return false; }     // gone, or unreadable
}

module.exports = { finalCutTakes };
