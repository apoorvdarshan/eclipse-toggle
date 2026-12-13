import { clamp01, midiHz, tcForT60 } from './dsp';

/**
 * Voice recipes. Every sound is synthesised (sine partials, soft periodic waves, filtered noise) and routed into
 * the engine's bus: `dry` (through the knob-following stereo panner) plus a per-voice reverb send into `wet`.
 * Times are audio-clock seconds, so the same code renders live (AudioContext) and offline (OfflineAudioContext).
 */

export interface Bus {
  readonly ac: BaseAudioContext;
  /** Dry input (stereo, explicit) → knob-following panner → master. */
  readonly dry: AudioNode;
  /** Reverb input (stereo, explicit) → convolver → master. */
  readonly wet: AudioNode;
}

export type VoiceKind = 'tick' | 'chime' | 'ping' | 'pad';

export interface Voice {
  readonly kind: VoiceKind;
  readonly start: number;
  /** Audio time at which the voice is silent and its sources have stopped. */
  end: number;
  /** Fade out from `t` (voice stealing / mute) and stop the sources shortly after. */
  release(t: number, fade?: number): void;
}

interface Note {
  /** MIDI note. */
  m: number;
  /** Relative amplitude. */
  a: number;
  pan: number;
  /** Onset offset (s): a few ms of strum so the chord opens from the bass upward. */
  dt: number;
}

interface Partial {
  /** Frequency ratio to the note (slightly stretched → gentle inharmonicity). */
  r: number;
  a: number;
  /** Attack (s). */
  att: number;
  /** Decay as a fraction of the note's T60. */
  t: number;
}

// ── Musical material: D♭ major ⇄ B♭ minor (relative keys sharing D♭ F A♭ C, so overlapping sounds never clash).

/**
 * To light — D♭maj9, open voicing (root, 5th, 3rd, maj7, 9th, 5th): warm low body, crystal top. No two voices a
 * second apart, so pure-sine partials never beat in the rough 20–70 Hz range.
 */
const CHIME: readonly Note[] = [
  { m: 49, a: 0.62, pan: 0.0, dt: 0.0 }, // D♭3
  { m: 56, a: 0.55, pan: -0.16, dt: 0.012 }, // A♭3
  { m: 65, a: 0.48, pan: 0.18, dt: 0.025 }, // F4
  { m: 72, a: 0.4, pan: -0.22, dt: 0.039 }, // C5
  { m: 75, a: 0.32, pan: 0.24, dt: 0.054 }, // E♭5
  { m: 80, a: 0.2, pan: -0.1, dt: 0.07 }, // A♭5
];
/** Reduced motion: a plain triad, quick and soft. */
const CHIME_SIMPLE: readonly Note[] = [
  { m: 61, a: 0.7, pan: 0.0, dt: 0.0 }, // D♭4
  { m: 68, a: 0.5, pan: -0.15, dt: 0.014 }, // A♭4
  { m: 77, a: 0.3, pan: 0.15, dt: 0.028 }, // F5
];
/** Bell partials: near-harmonic, slightly stretched; higher partials start sooner and die much faster. */
const BELL: readonly Partial[] = [
  { r: 1, a: 1, att: 0.007, t: 1 },
  { r: 2.0019, a: 0.3, att: 0.003, t: 0.42 },
  { r: 3.0071, a: 0.11, att: 0.002, t: 0.25 },
  { r: 4.162, a: 0.055, att: 0.0015, t: 0.15 },
  { r: 5.434, a: 0.03, att: 0.0015, t: 0.09 },
];
/**
 * Bloom: octave-up chord tones (D♭6 F6 A♭6, plus a quiet C7 shimmer) whose level follows the diamond-ring flash itself
 * (`ch.flare`), mostly into the reverb — the chord's air brightens exactly as the bead flares and lingers as it fades.
 */
const HALO: readonly { m: number; a: number }[] = [
  { m: 85, a: 0.5 },
  { m: 89, a: 0.4 },
  { m: 92, a: 0.3 },
  { m: 96, a: 0.12 },
];
/** Glass (free-bar mode ratios) for the totality ping. */
const GLASS: readonly Partial[] = [
  { r: 1, a: 1, att: 0.004, t: 1 },
  { r: 2.756, a: 0.2, att: 0.002, t: 0.34 },
  { r: 5.404, a: 0.05, att: 0.0015, t: 0.12 },
];
/** To dark — soft low B♭m(add9) pad, wide voicing (no close semitone rubs). */
const PAD: readonly Note[] = [
  { m: 46, a: 0.72, pan: 0.0, dt: 0.0 }, // B♭2
  { m: 53, a: 0.55, pan: -0.24, dt: 0.03 }, // F3
  { m: 61, a: 0.4, pan: 0.24, dt: 0.06 }, // D♭4
  { m: 72, a: 0.12, pan: 0.08, dt: 0.1 }, // C5
];
/** Resonant "singing air" tones: D♭maj9 colour for the rising shimmer, B♭ minor for the falling sigh. */
const UP_TONES: readonly number[] = [68, 72, 75, 80, 84, 87, 92];
const DOWN_TONES: readonly number[] = [46, 53, 58, 61, 65, 70, 73];

// ── Node helpers

const biquad = (ac: BaseAudioContext, type: BiquadFilterType, f: number, q: number, gainDb = 0): BiquadFilterNode => {
  const b = ac.createBiquadFilter();
  b.type = type;
  b.frequency.value = f;
  b.Q.value = q;
  b.gain.value = gainDb;
  return b;
};
const gainNode = (ac: BaseAudioContext, v: number): GainNode => {
  const g = ac.createGain();
  g.gain.value = v;
  return g;
};
const panNode = (ac: BaseAudioContext, pan: number): StereoPannerNode => {
  const p = ac.createStereoPanner();
  p.pan.value = pan;
  return p;
};

/** Glide a param toward `v`. With `hold` > 0 a dead-man fade to `rest` follows unless refreshed (stall-safe). */
export function glide(param: AudioParam, v: number, now: number, tc: number, hold = 0, rest = 0): void {
  param.cancelScheduledValues(now);
  param.setTargetAtTime(v, now, tc);
  if (hold > 0) param.setTargetAtTime(rest, now + hold, 0.07);
}

/**
 * A continuously driven gain: refreshed every frame, falls silent by itself if the frame loop stalls
 * (hidden tab, blocked main thread, disabled module) — continuous voices can never hang.
 */
class Driven {
  private last = -1;
  private lastAt = -1e9;
  constructor(
    private readonly param: AudioParam,
    private readonly tc: number,
    private readonly hold = 0.3,
  ) {}
  set(v: number, now: number): void {
    if (v < 1e-5 && this.last >= 0 && this.last < 1e-5) return;
    if (Math.abs(v - this.last) < 1e-4 && now - this.lastAt < this.hold * 0.4) return;
    glide(this.param, v, now, this.tc, this.hold);
    this.last = v;
    this.lastAt = now;
  }
}

/** Output stage of a voice: gain → dry bus, plus a post-fader send → reverb. Disconnects itself when done. */
class VoiceOut {
  readonly out: GainNode;
  private readonly send: GainNode;
  private readonly bus: Bus;
  private wetOnly: GainNode | null = null;
  private readonly sources: AudioScheduledSourceNode[] = [];
  constructor(bus: Bus, level: number, send: number) {
    const ac = bus.ac;
    this.bus = bus;
    this.out = gainNode(ac, level);
    this.send = gainNode(ac, send);
    this.out.connect(bus.dry);
    this.out.connect(this.send);
    this.send.connect(bus.wet);
  }
  /** An input that feeds the reverb only (no dry signal). */
  wet(level: number): GainNode {
    if (!this.wetOnly) {
      this.wetOnly = gainNode(this.bus.ac, level);
      this.wetOnly.connect(this.bus.wet);
    }
    return this.wetOnly;
  }
  track(src: AudioScheduledSourceNode): void {
    this.sources.push(src);
  }
  /** Call once every source is tracked: frees the subgraph after the last source ended. */
  finish(): void {
    let pending = this.sources.length;
    const done = (): void => {
      if (--pending > 0) return;
      this.out.disconnect();
      this.send.disconnect();
      this.wetOnly?.disconnect();
    };
    for (const s of this.sources) s.addEventListener('ended', done, { once: true });
  }
  fade(t: number, fade: number): number {
    for (const g of this.wetOnly ? [this.out.gain, this.wetOnly.gain] : [this.out.gain]) {
      g.cancelScheduledValues(t);
      g.setTargetAtTime(0, t, fade / 4);
    }
    const stopAt = t + fade * 1.6 + 0.02;
    for (const s of this.sources) {
      try {
        s.stop(stopAt);
      } catch {
        /* never started or already stopped */
      }
    }
    return stopAt;
  }
}

class OneShot implements Voice {
  constructor(
    readonly kind: VoiceKind,
    readonly start: number,
    public end: number,
    private readonly vo: VoiceOut,
  ) {}
  release(t: number, fade = 0.06): void {
    if (t >= this.end) return;
    this.end = Math.min(this.end, this.vo.fade(t, fade));
  }
}

/** One sine partial with a linear attack and an exponential (T60) decay. Returns its end time. */
function partial(ac: BaseAudioContext, dest: AudioNode, vo: VoiceOut, f: number, amp: number, t: number, att: number, t60: number): number {
  const o = ac.createOscillator();
  o.frequency.value = f;
  const g = gainNode(ac, 0);
  g.gain.setValueAtTime(0, t);
  g.gain.linearRampToValueAtTime(amp, t + att);
  g.gain.setTargetAtTime(0, t + att, tcForT60(t60));
  o.connect(g);
  g.connect(dest);
  const end = t + att + t60 * 1.1; // ≈ −66 dB re. peak: the stop is inaudible
  o.start(t);
  o.stop(end);
  vo.track(o);
  return end;
}

/** A partial that swells in (time constant `rise`), holds, then decays — the "bloom". Returns its end time. */
function swell(ac: BaseAudioContext, dest: AudioNode, vo: VoiceOut, f: number, amp: number, t: number, rise: number, hold: number, t60: number): number {
  const o = ac.createOscillator();
  o.frequency.value = f;
  const g = gainNode(ac, 0);
  g.gain.setValueAtTime(0, t);
  g.gain.setTargetAtTime(amp, t, rise);
  g.gain.setTargetAtTime(0, t + hold, tcForT60(t60));
  o.connect(g);
  g.connect(dest);
  const end = t + hold + t60 * 1.1;
  o.start(t);
  o.stop(end);
  vo.track(o);
  return end;
}

const clamp = (x: number, a: number, b: number): number => Math.min(b, Math.max(a, x));
/** Lower notes ring longer, like a real bowl/bell. */
const noteT60 = (f: number): number => clamp(4.8 * Math.pow(196 / f, 0.32), 2.0, 5.6);

// ── One-shots

export interface TickOptions {
  level: number;
  send: number;
  transpose: number;
  noise: AudioBuffer;
  offset: number;
}

/** Press: tiny soft glass tick — a 3 ms band-passed noise click + a short ~2.49 kHz (E♭7) glass partial. */
export function playTick(bus: Bus, t: number, o: TickOptions): Voice {
  const ac = bus.ac;
  const vo = new VoiceOut(bus, o.level, o.send);
  const k = Math.pow(2, o.transpose / 12);
  const src = ac.createBufferSource();
  src.buffer = o.noise;
  const bp = biquad(ac, 'bandpass', 3800 * k, 0.8);
  const hp = biquad(ac, 'highpass', 1500, 0.7);
  const ng = gainNode(ac, 0);
  ng.gain.setValueAtTime(0, t);
  ng.gain.linearRampToValueAtTime(0.85, t + 0.0006);
  ng.gain.setTargetAtTime(0, t + 0.0006, 0.0028);
  src.connect(bp);
  bp.connect(hp);
  hp.connect(ng);
  ng.connect(vo.out);
  src.start(t, o.offset);
  src.stop(t + 0.035);
  vo.track(src);
  // Glass partial, settling from slightly sharp.
  const osc = ac.createOscillator();
  osc.frequency.setValueAtTime(2560 * k, t);
  osc.frequency.exponentialRampToValueAtTime(2489 * k, t + 0.018);
  const og = gainNode(ac, 0);
  og.gain.setValueAtTime(0, t);
  og.gain.linearRampToValueAtTime(0.5, t + 0.0012);
  og.gain.setTargetAtTime(0, t + 0.0012, 0.0105);
  osc.connect(og);
  og.connect(vo.out);
  osc.start(t);
  osc.stop(t + 0.1);
  vo.track(osc);
  // Faint body an octave below.
  const o2 = ac.createOscillator();
  o2.frequency.value = 1244.5 * k;
  const g2 = gainNode(ac, 0);
  g2.gain.setValueAtTime(0, t);
  g2.gain.linearRampToValueAtTime(0.16, t + 0.0015);
  g2.gain.setTargetAtTime(0, t + 0.0015, 0.006);
  o2.connect(g2);
  g2.connect(vo.out);
  o2.start(t);
  o2.stop(t + 0.06);
  vo.track(o2);
  vo.finish();
  return new OneShot('tick', t, t + 0.1, vo);
}

export interface ToneOptions {
  level: number;
  send: number;
  transpose: number;
  reduced: boolean;
}

/**
 * To light, at the diamond ring: a warm D♭maj9 bell chord. Partials strike at the flash (crisp but soft), then a
 * slightly detuned twin of each fundamental swells in over ~0.35 s — the chord blooms and beats gently like a
 * crystal bowl — and a low-pass closes from 9 kHz to 2.6 kHz as the sun cools into daylight.
 */
export function playChime(bus: Bus, t: number, o: ToneOptions): Voice {
  const ac = bus.ac;
  const vo = new VoiceOut(bus, o.level, o.send);
  const lp = biquad(ac, 'lowpass', 9000, 0.5);
  lp.frequency.setValueAtTime(9000, t);
  lp.frequency.exponentialRampToValueAtTime(o.reduced ? 3200 : 2600, t + (o.reduced ? 0.8 : 1.8));
  lp.connect(vo.out);
  const notes = o.reduced ? CHIME_SIMPLE : CHIME;
  const partials = o.reduced ? BELL.slice(0, 2) : BELL;
  let end = t;
  for (let i = 0; i < notes.length; i++) {
    const n = notes[i];
    const f0 = midiHz(n.m + o.transpose);
    const t0 = t + n.dt;
    const t60 = noteT60(f0) * (o.reduced ? 0.4 : 1);
    const ng = gainNode(ac, n.a);
    const np = panNode(ac, n.pan);
    ng.connect(np);
    np.connect(lp);
    for (const pt of partials) {
      const f = f0 * pt.r;
      if (f > 4800) continue;
      end = Math.max(end, partial(ac, ng, vo, f, pt.a * (f > 2000 ? 0.5 : 1), t0, pt.att, t60 * pt.t));
    }
    if (!o.reduced) end = Math.max(end, swell(ac, ng, vo, f0 + 0.55 + 0.23 * i, 0.35, t0, 0.12, 0.42, t60));
  }
  vo.finish();
  return new OneShot('chime', t, end, vo);
}

/**
 * To dark, at totality: a gentle glass ping on F5 (common tone of both keys) with a slow beating twin.
 * Reduced motion: shorter, plus a soft low B♭/F dyad instead of the pad.
 */
export function playPing(bus: Bus, t: number, o: ToneOptions): Voice {
  const ac = bus.ac;
  const vo = new VoiceOut(bus, o.level, o.send);
  const f0 = midiHz(77 + o.transpose);
  const t60 = o.reduced ? 1.3 : 2.8;
  let end = t;
  for (const pt of o.reduced ? GLASS.slice(0, 2) : GLASS) {
    end = Math.max(end, partial(ac, vo.out, vo, f0 * pt.r, pt.a, t, pt.att, t60 * pt.t));
  }
  if (!o.reduced) {
    end = Math.max(end, swell(ac, vo.out, vo, f0 + 0.8, 0.3, t, 0.15, 0.35, t60));
  } else {
    end = Math.max(end, partial(ac, vo.out, vo, midiHz(58 + o.transpose), 0.4, t, 0.01, 1.2));
    end = Math.max(end, partial(ac, vo.out, vo, midiHz(65 + o.transpose), 0.28, t + 0.012, 0.01, 1.1));
  }
  vo.finish();
  return new OneShot('ping', t, end, vo);
}

export interface PadOptions {
  level: number;
  send: number;
  transpose: number;
  wave: PeriodicWave;
}

/**
 * To dark: soft low B♭m(add9) pad (soft periodic wave, ±5 ¢ chorus pairs). Swells over ~0.5 s so it peaks around
 * totality, then settles with the dusk. Its low-pass follows the global theme each frame (darker as night falls).
 */
export class PadVoice implements Voice {
  readonly kind = 'pad' as const;
  end: number;
  private readonly vo: VoiceOut;
  private readonly lp: BiquadFilterNode;
  private lastF = 0;
  constructor(
    bus: Bus,
    readonly start: number,
    o: PadOptions,
  ) {
    const ac = bus.ac;
    const t = start;
    this.vo = new VoiceOut(bus, 0, o.send);
    const env = this.vo.out.gain;
    env.setValueAtTime(0, t);
    env.setTargetAtTime(o.level, t, 0.16);
    env.setTargetAtTime(0, t + 0.6, 0.52);
    this.end = t + 0.6 + 0.52 * 7.6;
    this.lp = biquad(ac, 'lowpass', 1900, 0.6);
    this.lp.connect(this.vo.out);
    for (const n of PAD) {
      const f = midiHz(n.m + o.transpose);
      const ng = gainNode(ac, n.a);
      const np = panNode(ac, n.pan);
      ng.connect(np);
      np.connect(this.lp);
      for (const cents of [-5, 5]) {
        const osc = ac.createOscillator();
        osc.setPeriodicWave(o.wave);
        osc.frequency.value = f;
        osc.detune.value = cents;
        osc.connect(ng);
        osc.start(t + n.dt);
        osc.stop(this.end + 0.05);
        this.vo.track(osc);
      }
    }
    this.vo.finish();
  }
  /** Follow the global theme mix: 1 (day) → 1.9 kHz … 0 (night) → 360 Hz. */
  track(now: number, theme: number): void {
    if (now >= this.end) return;
    const f = 360 + 1550 * Math.pow(clamp01(theme), 1.3);
    if (Math.abs(f - this.lastF) < 4) return;
    glide(this.lp.frequency, f, now, 0.08);
    this.lastF = f;
  }
  release(t: number, fade = 0.08): void {
    if (t >= this.end) return;
    this.end = Math.min(this.end, this.vo.fade(t, fade));
  }
}

/** Shared soft wave for the pad: fundamental with a gently falling harmonic series (warm, never buzzy). */
export function createSoftWave(ac: BaseAudioContext): PeriodicWave {
  const imag = new Float32Array([0, 1, 0.3, 0.1, 0.04, 0.015]);
  return ac.createPeriodicWave(new Float32Array(imag.length), imag);
}

// ── Continuous voices (driven every frame by the transition itself)

interface Resonator {
  f: number;
  g: GainNode;
  w: number;
}

export interface AirDrive {
  /** Overall air level (settings × mix). */
  level: number;
  shimmer: number;
  sigh: number;
  res: number;
  reduced: boolean;
}

/**
 * The breath of wind. One looping pink-noise source feeds:
 *  - shimmer (to light): band-passed air whose centre rises with p (≈620 Hz → 5.3 kHz),
 *  - sigh (to dark): low-passed breath whose cutoff falls with p (≈1.8 kHz → 200 Hz),
 *  - "singing air": narrow resonators on chord tones, weighted around the sweep, so the wind faintly sings the
 *    chord the bell is about to play.
 * Levels follow |dp/dt| (so drag-scrubbing breathes too) and fall silent on their own if not refreshed.
 */
export class AirVoice {
  private readonly vo: VoiceOut;
  private readonly shBP: BiquadFilterNode;
  private readonly shBP2: BiquadFilterNode;
  private readonly siLP: BiquadFilterNode;
  private readonly siLP2: BiquadFilterNode;
  private readonly siBody: BiquadFilterNode;
  private readonly shGain: Driven;
  private readonly siGain: Driven;
  private readonly upGain: Driven;
  private readonly downGain: Driven;
  private readonly up: Resonator[];
  private readonly down: Resonator[];
  private lastShF = 0;
  private lastSiF = 0;
  private released = false;
  constructor(bus: Bus, noise: AudioBuffer, t: number, o: { offset: number; send: number; transpose: number }) {
    const ac = bus.ac;
    this.vo = new VoiceOut(bus, 1, o.send);
    const src = ac.createBufferSource();
    src.buffer = noise;
    src.loop = true;
    // Pink noise is rich below 40 Hz: cut the rumble before anything else (breath has no energy there).
    const air = biquad(ac, 'highpass', 110, 0.7);
    src.connect(air);
    // Shimmer.
    const hp = biquad(ac, 'highpass', 260, 0.7);
    this.shBP = biquad(ac, 'bandpass', 900, 1.25);
    this.shBP2 = biquad(ac, 'bandpass', 1500, 2.2);
    const sh2 = gainNode(ac, 0.5);
    const shelf = biquad(ac, 'highshelf', 7500, 0.7, -7);
    const shOut = gainNode(ac, 0);
    air.connect(hp);
    hp.connect(this.shBP);
    hp.connect(this.shBP2);
    this.shBP2.connect(sh2);
    this.shBP.connect(shelf);
    sh2.connect(shelf);
    shelf.connect(shOut);
    shOut.connect(this.vo.out);
    this.shGain = new Driven(shOut.gain, 0.035);
    // Sigh.
    this.siLP = biquad(ac, 'lowpass', 1200, 0.85);
    this.siLP2 = biquad(ac, 'lowpass', 1800, 0.5);
    const siHP = biquad(ac, 'highpass', 180, 0.6);
    // A soft formant that sinks with the sweep: the breath goes from "haa" toward "hoo" as night falls.
    this.siBody = biquad(ac, 'peaking', 600, 0.9, 4);
    const siOut = gainNode(ac, 0);
    air.connect(siHP);
    siHP.connect(this.siLP);
    this.siLP.connect(this.siLP2);
    this.siLP2.connect(this.siBody);
    this.siBody.connect(siOut);
    siOut.connect(this.vo.out);
    this.siGain = new Driven(siOut.gain, 0.035);
    // Singing air (mono → resonators → alternating pan).
    const mono = ac.createGain();
    mono.channelCount = 1;
    mono.channelCountMode = 'explicit';
    mono.channelInterpretation = 'speakers';
    air.connect(mono);
    const upOut = gainNode(ac, 0);
    const downOut = gainNode(ac, 0);
    upOut.connect(this.vo.out);
    downOut.connect(this.vo.out);
    this.upGain = new Driven(upOut.gain, 0.05);
    this.downGain = new Driven(downOut.gain, 0.05);
    const bank = (tones: readonly number[], out: GainNode, q: number): Resonator[] => {
      // Alternate neighbouring tones left/right: two pan buses per bank.
      const sides = [panNode(ac, -0.38), panNode(ac, 0.38)];
      for (const sd of sides) sd.connect(out);
      return tones.map((m, i) => {
        const f = midiHz(m + o.transpose);
        const bp = biquad(ac, 'bandpass', f, q);
        const g = gainNode(ac, 0);
        mono.connect(bp);
        bp.connect(g);
        g.connect(sides[i % 2]);
        return { f, g, w: 0 };
      });
    };
    this.up = bank(UP_TONES, upOut, 28);
    this.down = bank(DOWN_TONES, downOut, 22);
    src.start(t, o.offset);
    this.vo.track(src);
    this.vo.finish();
  }

  drive(now: number, p: number, up: number, down: number, d: AirDrive): void {
    if (this.released) return;
    const k = d.level * (d.reduced ? 0.35 : 1);
    const shF = 620 * Math.pow(2, 3.1 * p);
    if (Math.abs(shF / (this.lastShF || 1) - 1) > 0.004) {
      glide(this.shBP.frequency, shF, now, 0.03);
      glide(this.shBP2.frequency, shF * 1.68, now, 0.03);
      this.lastShF = shF;
    }
    const siF = 200 * Math.pow(2, 3.2 * p);
    if (Math.abs(siF / (this.lastSiF || 1) - 1) > 0.004) {
      glide(this.siLP.frequency, siF, now, 0.03);
      glide(this.siLP2.frequency, siF * 1.5, now, 0.03);
      glide(this.siBody.frequency, Math.max(220, siF * 0.42), now, 0.03);
      this.lastSiF = siF;
    }
    this.shGain.set(d.shimmer * k * Math.pow(up, 1.15), now);
    this.siGain.set(d.sigh * k * Math.pow(down, 1.15), now);
    const resK = d.reduced ? 0 : d.res * d.level;
    this.upGain.set(resK * up, now);
    this.downGain.set(resK * down, now);
    if (resK > 0) {
      if (up > 0.001) this.weigh(this.up, shF * 0.9, now);
      if (down > 0.001) this.weigh(this.down, siF * 0.55, now);
    }
  }

  private weigh(bank: Resonator[], centre: number, now: number): void {
    for (const r of bank) {
      const x = Math.log2(r.f / centre) / 0.38;
      const w = Math.exp(-0.5 * x * x);
      if (Math.abs(w - r.w) < 0.02) continue;
      glide(r.g.gain, w, now, 0.04);
      r.w = w;
    }
  }

  release(t: number, fade = 0.25): void {
    if (this.released) return;
    this.released = true;
    this.vo.fade(t, fade);
  }
}

/**
 * The bloom at the diamond ring: glassy octave-up chord tones (each with a +1.9 ¢ twin for a slow crystal beat)
 * whose level is driven every frame by the flash envelope `ch.flare` — a quick swell as the bead flares, a slower
 * release as it fades — so it lands exactly with the picture however the choreography is timed. Mostly wet: the
 * reverb carries it on after the flash. Falls silent on its own if the frame loop stalls.
 */
export class BloomVoice {
  readonly kind = 'bloom' as const;
  private readonly vo: VoiceOut;
  private readonly lvl: GainNode;
  private env = 0;
  private lastSet = -1e9;
  private released = false;
  constructor(bus: Bus, t: number, o: { level: number; send: number; transpose: number }) {
    const ac = bus.ac;
    this.vo = new VoiceOut(bus, o.level, o.send);
    this.lvl = gainNode(ac, 0);
    const lp = biquad(ac, 'lowpass', 6200, 0.5);
    this.lvl.connect(lp);
    lp.connect(this.vo.out);
    HALO.forEach((h, i) => {
      const f = midiHz(h.m + o.transpose);
      const np = panNode(ac, i % 2 ? 0.3 : -0.3);
      np.connect(this.lvl);
      for (const ratio of [1, 1.0011]) {
        const osc = ac.createOscillator();
        osc.frequency.value = f * ratio;
        const g = gainNode(ac, h.a * 0.5);
        osc.connect(g);
        g.connect(np);
        osc.start(t);
        this.vo.track(osc);
      }
    });
    this.vo.finish();
  }
  /** Follow the flash: attack ≈ 30 ms, release ≈ 0.28 s (the reverb carries the rest). */
  drive(now: number, flare: number, k: number): void {
    if (this.released) return;
    const target = k * Math.pow(Math.max(0, flare), 1.15);
    const rising = target > this.env;
    if (Math.abs(target - this.env) < 1e-4 && now - this.lastSet < 0.15) return;
    this.env = target;
    this.lastSet = now;
    glide(this.lvl.gain, target, now, rising ? 0.03 : 0.28, 0.45);
  }
  get level(): number {
    return this.env;
  }
  release(t: number, fade = 0.6): void {
    if (this.released) return;
    this.released = true;
    this.vo.fade(t, fade);
  }
}

/**
 * Drag scrubbing: a very quiet wet-glass-rim resonance. Pitch follows p (A♭4 → A♭5), level follows |dp/dt|;
 * a +3.6 ¢ twin gives the slow beating of a rubbed glass.
 */
export class RimVoice {
  private readonly vo: VoiceOut;
  private readonly o1: OscillatorNode;
  private readonly o2: OscillatorNode;
  private readonly o3: OscillatorNode;
  private readonly level: Driven;
  private lastF = 0;
  private released = false;
  constructor(bus: Bus, t: number, o: { send: number }) {
    const ac = bus.ac;
    this.vo = new VoiceOut(bus, 1, o.send);
    const lvl = gainNode(ac, 0);
    const lp = biquad(ac, 'lowpass', 2800, 0.6);
    lvl.connect(lp);
    lp.connect(this.vo.out);
    this.o1 = ac.createOscillator();
    this.o2 = ac.createOscillator();
    this.o3 = ac.createOscillator();
    const g2 = gainNode(ac, 0.8);
    const g3 = gainNode(ac, 0.07);
    this.o1.connect(lvl);
    this.o2.connect(g2);
    g2.connect(lvl);
    this.o3.connect(g3);
    g3.connect(lvl);
    for (const osc of [this.o1, this.o2, this.o3]) {
      osc.frequency.value = 440;
      osc.start(t);
      this.vo.track(osc);
    }
    this.vo.finish();
    this.level = new Driven(lvl.gain, 0.05, 0.25);
  }
  drive(now: number, p: number, level: number, transpose: number): void {
    if (this.released) return;
    const f = midiHz(68 + transpose + 12 * clamp01(p));
    if (Math.abs(f - this.lastF) > 0.2) {
      const first = this.lastF === 0;
      const tc = first ? 0.001 : 0.04;
      glide(this.o1.frequency, f, now, tc);
      glide(this.o2.frequency, f * 1.0021, now, tc);
      glide(this.o3.frequency, f * 2.756, now, tc);
      this.lastF = f;
    }
    this.level.set(level, now);
  }
  release(t: number, fade = 0.2): void {
    if (this.released) return;
    this.released = true;
    this.vo.fade(t, fade);
  }
}