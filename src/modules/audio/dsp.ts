/**
 * Deterministic DSP helpers for the audio module: seeded noise, a generated reverb impulse response and the
 * DynamicsCompressor makeup-gain model (so the master chain can be trimmed back to unity gain).
 * Everything here is pure and allocation-free after construction, so offline renders are bit-reproducible.
 */

export const clamp01 = (x: number): number => (x <= 0 ? 0 : x >= 1 ? 1 : x);
/** Cubic smoothstep on 0..1. */
export const smooth01 = (x: number): number => {
  const t = clamp01(x);
  return t * t * (3 - 2 * t);
};
export const midiHz = (m: number): number => 440 * Math.pow(2, (m - 69) / 12);
export const dbToGain = (db: number): number => Math.pow(10, db / 20);
export const gainToDb = (g: number): number => 20 * Math.log10(Math.max(Math.abs(g), 1e-12));

const LN1000 = Math.log(1000);
/** setTargetAtTime time constant that decays by 60 dB in `t60` seconds. */
export const tcForT60 = (t60: number): number => t60 / LN1000;

/** Small, fast, seedable PRNG (0..1). */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * One channel of seamlessly looping noise, DC-free, normalised to RMS 0.25 (pure function → can run in idle time).
 * Pink noise (Paul Kellet's filter) is used for air: warmer than white and equal energy per octave, so
 * constant-Q filters downstream produce the same level at every pitch.
 */
export function noiseChannel(
  sampleRate: number,
  seconds: number,
  seed: number,
  channel: number,
  color: 'white' | 'pink' = 'pink',
): Float32Array<ArrayBuffer> {
  const n = Math.max(64, Math.round(seconds * sampleRate));
  const fade = Math.min(Math.round(0.04 * sampleRate), n >> 2);
  const tmp = new Float32Array(n + fade);
  const rnd = mulberry32(seed * 7919 + channel * 104729 + 17);
  let b0 = 0;
  let b1 = 0;
  let b2 = 0;
  // Warm the pink filter up so the buffer does not start with a DC ramp.
  for (let i = 0; i < 2048; i++) {
    const w = rnd() * 2 - 1;
    b0 = 0.99765 * b0 + w * 0.099046;
    b1 = 0.963 * b1 + w * 0.2965164;
    b2 = 0.57 * b2 + w * 1.0526913;
  }
  for (let i = 0; i < n + fade; i++) {
    const w = rnd() * 2 - 1;
    if (color === 'pink') {
      b0 = 0.99765 * b0 + w * 0.099046;
      b1 = 0.963 * b1 + w * 0.2965164;
      b2 = 0.57 * b2 + w * 1.0526913;
      tmp[i] = b0 + b1 + b2 + w * 0.1848;
    } else {
      tmp[i] = w;
    }
  }
  const d = new Float32Array(n);
  for (let i = 0; i < n; i++) d[i] = tmp[i];
  // Equal-power crossfade of the overhang into the head: the loop point is inaudible.
  for (let i = 0; i < fade; i++) {
    const x = ((i + 0.5) / fade) * (Math.PI / 2);
    d[i] = tmp[i] * Math.sin(x) + tmp[n + i] * Math.cos(x);
  }
  let mean = 0;
  for (let i = 0; i < n; i++) mean += d[i];
  mean /= n;
  let ss = 0;
  for (let i = 0; i < n; i++) {
    d[i] -= mean;
    ss += d[i] * d[i];
  }
  const g = 0.25 / Math.sqrt(ss / n + 1e-20);
  for (let i = 0; i < n; i++) d[i] *= g;
  return d;
}

/** Wrap channel data in a context-free AudioBuffer (usable by any context; a convolver needs a matching rate). */
export function toAudioBuffer(data: readonly Float32Array<ArrayBuffer>[], sampleRate: number): AudioBuffer {
  const buf = new AudioBuffer({ length: data[0].length, numberOfChannels: data.length, sampleRate });
  data.forEach((d, c) => buf.copyToChannel(d, c));
  return buf;
}

export interface ReverbShape {
  /** IR length (s). */
  seconds: number;
  /** Broadband decay time to −60 dB (s). */
  rt60: number;
  /** Silence before the tail (s). */
  preDelay: number;
  /** Low-pass cutoff of the tail at its start (Hz) … */
  brightHz: number;
  /** … falling towards this (Hz) with time constant `darken` (s): high frequencies die first (warm tail). */
  darkHz: number;
  darken: number;
  /** Total IR energy (sum of squares per channel). */
  energy: number;
  seed: number;
}

/**
 * One channel of a stereo "soft hall" impulse response: decorrelated noise through a time-varying 2-pole low-pass,
 * exponential envelope with a 12 ms swell (no hard onset) and a slightly denser early section, normalised to
 * `energy` so the wet level is set by the send/return gains alone (ConvolverNode.normalize must be false).
 */
export function reverbChannel(sampleRate: number, s: ReverbShape, channel: number): Float32Array<ArrayBuffer> {
  const sr = sampleRate;
  const n = Math.max(1, Math.round(s.seconds * sr));
  const pre = Math.min(n - 1, Math.round(s.preDelay * sr));
  const d = new Float32Array(n);
  const decayPerSample = Math.exp(-LN1000 / (s.rt60 * sr));
  const swell = Math.max(1, Math.round(0.012 * sr));
  const rnd = mulberry32(s.seed * 31 + channel * 977 + 5);
  let lp1 = 0;
  let lp2 = 0;
  let env = 1;
  let a = 0;
  let comp = 1;
  for (let i = pre; i < n; i++) {
    const k = i - pre;
    if ((k & 63) === 0) {
      const t = k / sr;
      const fc = s.darkHz + (s.brightHz - s.darkHz) * Math.exp(-t / s.darken);
      a = 1 - Math.exp((-2 * Math.PI * fc) / sr);
      // Compensate the energy the darkening filter removes so the low end keeps the nominal rt60.
      comp = Math.sqrt((s.brightHz + 400) / (fc + 400));
    }
    const w = rnd() * 2 - 1;
    lp1 += a * (w - lp1);
    lp2 += a * (lp1 - lp2);
    const t = k / sr;
    const early = 1 + 0.9 * Math.exp(-t / 0.045);
    const onset = k < swell ? Math.sin((0.5 * Math.PI * k) / swell) : 1;
    d[i] = lp2 * env * early * onset * comp;
    env *= decayPerSample;
  }
  // Fade the last 60 ms so truncation never clicks.
  const tail = Math.min(n - pre, Math.round(0.06 * sr));
  for (let i = 0; i < tail; i++) d[n - 1 - i] *= i / tail;
  let ss = 0;
  for (let i = 0; i < n; i++) ss += d[i] * d[i];
  const g = Math.sqrt(s.energy / (ss + 1e-20));
  for (let i = 0; i < n; i++) d[i] *= g;
  return d;
}

/**
 * Makeup gain applied internally by DynamicsCompressorNode (Blink/WebKit/Gecko share this kernel):
 * fullRangeMakeupGain = (1 / curve(1.0)) ^ 0.6. Mirrors DynamicsCompressorKernel::{KAtSlope, Saturate} so we can
 * divide it back out and keep low-level signals at exactly unity gain through the master chain.
 */
export function compressorMakeupGain(thresholdDb: number, kneeDb: number, ratio: number): number {
  const lin = (db: number): number => Math.pow(10, db / 20);
  const db = (x: number): number => 20 * Math.log10(Math.max(x, 1e-12));
  const linThreshold = lin(thresholdDb);
  const slope = 1 / ratio;
  const kneeCurve = (x: number, k: number): number =>
    x < linThreshold ? x : linThreshold + (1 - Math.exp(-k * (x - linThreshold))) / k;
  const slopeAt = (x: number, k: number): number => {
    if (x < linThreshold) return 1;
    const x2 = x * 1.001;
    return (db(kneeCurve(x2, k)) - db(kneeCurve(x, k))) / (db(x2) - db(x));
  };
  const kneeThresholdDb = thresholdDb + kneeDb;
  const kneeThreshold = lin(kneeThresholdDb);
  let minK = 0.1;
  let maxK = 10000;
  let k = 5;
  for (let i = 0; i < 15; i++) {
    if (slopeAt(kneeThreshold, k) < slope) maxK = k;
    else minK = k;
    k = Math.sqrt(minK * maxK);
  }
  const yKneeThresholdDb = db(kneeCurve(kneeThreshold, k));
  const saturate = (x: number): number =>
    x < kneeThreshold ? kneeCurve(x, k) : lin(yKneeThresholdDb + slope * (db(x) - kneeThresholdDb));
  return Math.pow(1 / saturate(1), 0.6);
}