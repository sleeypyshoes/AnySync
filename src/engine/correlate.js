'use strict';
// Finds where a short fingerprint (the probe) best fits inside a longer one (the reference).
const { fft, nextPow2 } = require('./fft');
const { BANDS, FRAME_RATE } = require('./audio');

const MAX_BLOCK = 1 << 19; // FFT size cap; long references are searched block by block

/**
 * @param probe  features object; the slice [pStart, pStart+pLen) is used
 * @param ref    features object; lags are searched so the probe starts in [lagMin, lagMax] (ref frames)
 * @returns {lag, score, z, ratio, lags} or null. lag is fractional, in ref frames, of probe slice start.
 */
function correlate(probe, pStart, pLen, ref, lagMin, lagMax) {
  const m = Math.min(pLen, probe.frames - pStart);
  const n = ref.frames;
  if (m < 100 || n < 100) return null;
  const minOverlap = Math.min(m, Math.max(300, Math.floor(0.4 * m)));
  lagMin = Math.max(Math.ceil(lagMin), minOverlap - m);
  lagMax = Math.min(Math.floor(lagMax), n - minOverlap);
  if (lagMax < lagMin) return null;

  const probeEnergy = (a, b) => probe.energy[pStart + b] - probe.energy[pStart + a];
  const count = lagMax - lagMin + 1;
  const scores = new Float32Array(count);

  // Each block covers ref[s, s+span) and owns the lags whose probe fits inside it.
  const size = Math.min(MAX_BLOCK, nextPow2(Math.min(count + 2 * m, n + m) + m));
  const span = size - m;            // ref frames per block
  const step = Math.max(1, span - m); // lags owned per block
  const re = new Float64Array(size);
  const im = new Float64Array(size);
  const pr = [];
  const pi = [];
  // Two bands go through each transform, one as the real part and one as the imaginary: the real
  // part of what comes back is then both bands' matches added up, which is all that is wanted here.
  for (let b = 0; b < BANDS; b += 2) {
    const r = new Float64Array(size);
    const i = new Float64Array(size);
    const src = probe.bands[b], src2 = probe.bands[b + 1];
    for (let t = 0; t < m; t++) r[t] = src[pStart + t];
    if (src2) for (let t = 0; t < m; t++) i[t] = src2[pStart + t];
    fft(r, i, false);
    pr.push(r); pi.push(i);
  }
  const accR = new Float64Array(size);
  const accI = new Float64Array(size);

  for (let first = lagMin; first <= lagMax; first += step) {
    const last = Math.min(lagMax, first + step - 1);
    const s = first; // block origin in ref frames (may be negative)
    accR.fill(0); accI.fill(0);
    for (let b = 0; b < BANDS; b += 2) {
      re.fill(0); im.fill(0);
      const src = ref.bands[b], src2 = ref.bands[b + 1];
      const from = Math.max(0, s);
      const to = Math.min(n, s + span);
      for (let t = from; t < to; t++) re[t - s] = src[t];
      if (src2) for (let t = from; t < to; t++) im[t - s] = src2[t];
      fft(re, im, false);
      const qr = pr[b / 2], qi = pi[b / 2];
      for (let k = 0; k < size; k++) {
        // conj(P) * R
        accR[k] += qr[k] * re[k] + qi[k] * im[k];
        accI[k] += qr[k] * im[k] - qi[k] * re[k];
      }
    }
    fft(accR, accI, true);
    for (let lag = first; lag <= last; lag++) {
      const a = Math.max(0, -lag);            // probe frames outside the ref are ignored
      const bEnd = Math.min(m, n - lag);
      const ov = bEnd - a;
      const pe = probeEnergy(a, bEnd);
      const reE = ref.energy[lag + bEnd] - ref.energy[lag + a];
      const denom = Math.sqrt(pe * reE);
      const raw = accR[lag - s] / size;
      scores[lag - lagMin] = denom > 1e-9 ? (raw / denom) * Math.pow(ov / m, 0.25) : 0;
    }
  }

  let best = 0;
  let sum = 0;
  let sumSq = 0;
  for (let i = 0; i < count; i++) {
    const v = scores[i];
    sum += v; sumSq += v * v;
    if (v > scores[best]) best = i;
  }
  const mean = sum / count;
  const sd = Math.sqrt(Math.max(1e-12, sumSq / count - mean * mean));
  const guard = Math.round(0.5 * FRAME_RATE);
  let second = -Infinity;
  for (let i = 0; i < count; i++) if (Math.abs(i - best) > guard && scores[i] > second) second = scores[i];
  let frac = 0;
  if (best > 0 && best < count - 1) {
    const y0 = scores[best - 1], y1 = scores[best], y2 = scores[best + 1];
    const d = y0 - 2 * y1 + y2;
    if (d < 0) frac = Math.max(-0.5, Math.min(0.5, (0.5 * (y0 - y2)) / d));
  }
  return {
    lag: lagMin + best + frac,
    score: scores[best],
    z: count > 50 ? (scores[best] - mean) / sd : 0,
    ratio: second > 1e-6 ? scores[best] / second : (count > 2 * guard ? 99 : 0),
    lags: count,
  };
}

module.exports = { correlate };
