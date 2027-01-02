'use strict';
// A 32-bit float recording can be louder than full scale without being damaged, but an editor clips it on the way
// out. Its clips are turned down in every export, so the loudest moment is just under.
const ROOM_DB = 1;

/** How far to turn this clip down, in dB (0 or less). peakDb is its loudest moment, measured by the sync; null when it isn't float. */
const levelDb = (c) => (Number.isFinite(c.peakDb) && c.peakDb > 0 ? -Math.round((c.peakDb + ROOM_DB) * 10) / 10 : 0);

/** The same as the filter of a Final Cut Pro 7 XML clip, or ''. */
function levelXmeml(c) {
  const db = levelDb(c);
  return db ? `<filter><effect><name>Audio Levels</name><effectid>audiolevels</effectid><effectcategory>audiolevels</effectcategory><effecttype>audiolevels</effecttype><mediatype>audio</mediatype>`
    + `<parameter><parameterid>level</parameterid><name>Level</name><valuemin>0</valuemin><valuemax>3.98109</valuemax><value>${(10 ** (db / 20)).toFixed(5)}</value></parameter></effect></filter>` : '';
}
/** And as an FCPXML clip has it, or ''. */
const levelFcpxml = (c) => { const db = levelDb(c); return db && c.hasAudio ? `<adjust-volume amount="${db}dB"/>` : ''; };

module.exports = { levelDb, levelXmeml, levelFcpxml };
