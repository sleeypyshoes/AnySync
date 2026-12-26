'use strict';
// H.264 from FFmpeg's own x264. A phone's FFmpeg has none (its licence doesn't fit), so there it is the phone's own encoder.

/** How the names of a phone's own encoders end; '' on a computer. */
const PHONE = { android: '_mediacodec', ios: '_videotoolbox' }[process.platform] || '';

/** FFmpeg's arguments for a quick H.264 picture: x264's preset and quality, or about as many megabits a second. */
function h264(preset, crf, mbps, phone = PHONE) {
  return phone ? ['-c:v', `h264${phone}`, '-b:v', `${mbps}M`] : ['-c:v', 'libx264', '-preset', preset, '-crf', String(crf)];
}

module.exports = { h264, PHONE };
