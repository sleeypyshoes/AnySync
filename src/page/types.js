'use strict';
const path = require('path');

const TYPES = { html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8', svg: 'image/svg+xml', woff2: 'font/woff2', ttf: 'font/ttf', txt: 'text/plain; charset=utf-8',
  mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/mp4', lrv: 'video/mp4', lrf: 'video/mp4', webm: 'video/webm', mkv: 'video/x-matroska', avi: 'video/x-msvideo', mxf: 'application/mxf', mts: 'video/mp2t', m2ts: 'video/mp2t',
  wav: 'audio/wav', bwf: 'audio/wav', mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', flac: 'audio/flac', ogg: 'audio/ogg', aif: 'audio/aiff', aiff: 'audio/aiff' };
/** What the viewer may ask for: clips and sound, never any other file. */
const MEDIA = new Set(['mp4', 'm4v', 'mov', 'lrv', 'lrf', 'webm', 'mkv', 'avi', 'mxf', 'mts', 'm2ts', 'wav', 'bwf', 'mp3', 'm4a', 'aac', 'flac', 'ogg', 'aif', 'aiff']);
const typeOf = (p) => TYPES[path.extname(p).slice(1).toLowerCase()] || 'application/octet-stream';

module.exports = { MEDIA, typeOf };
