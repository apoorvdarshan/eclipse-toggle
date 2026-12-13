import { computeChannels, createChannels } from '../../core/choreo';
import type { Channels, ToggleState } from '../../core/types';
import { compressorMakeupGain, mulberry32, noiseChannel, reverbChannel, smooth01, toAudioBuffer, type ReverbShape } from './dsp';
import {
  AirVoice,
  BloomVoice,
  PadVoice,
  RimVoice,
  createSoftWave,
  glide,
  playChime,
  playPing,
  playTick,
  type Bus,
  type Voice,
  type VoiceKind,
} from './voices';

/**
 * Eclipse sound engine. Context-agnostic: it renders identically into a live AudioContext or an
 * OfflineAudioContext, because it never reads the audio clock itself — every frame passes `now`.
 *
 * Nothing here is timed by hand. Triggers are threshold crossings of the authoritative choreography
 * (`computeChannels`): the press easing, `ch.flare` rising through 0.5 (sub-sampled, so a fast fling can't skip
 * the diamond ring), `ch.energy` leaving a slot. Continuous layers follow p and dp/dt. So sound stays locked to the
 * picture through reversals, drag-scrubbing, reduced motion and the demo loop.
 */

/** Everything the engine reads per frame (built from FrameInfo live, or from a simulated timeline offline). */
export interface AudioFrame {
  /** Audio-clock time of this frame. */
  now: number;
  /** Frame delta (s); may be 0. */
  dt: number;
  p: number;
  /** Knob x normalised to the travel: −1 (left / light) … +1 (right / dark). */
  pan: number;
  flare: number;
  energy: number;
  theme: number;
  press: number;
  dragging: boolean;
  reduced: boolean;
  /** False while the context can't sound (suspended, no resume pending): track state, schedule nothing. */
  canPlay: boolean;
}

export interface AudioSettings {
  volume: number;
  reverb: number;
  air: number;
  chime: number;
  drag: number;
  /** Semitones. */
  transpose: number;
}

export const DEFAULT_SETTINGS: Readonly<AudioSettings> = { volume: 1, reverb: 1, air: 1, chime: 1, drag: 1, transpose: 0 };

export interface TriggerEvent {
  type: 'tick' | 'chime' | 'ping' | 'pad' | 'air' | 'rim' | 'bloom' | 'mute' | 'unmute';
  /** Audio time the sound starts. */
  time: number;
  p: number;
  /** Intensity (0..1) or other detail. */
  value: number;
}

/** Linear mix gains, calibrated with the offline renders (render-offline.mjs). */
export const MIX = {
  tick: { level: 0.0375, send: 0.1 },
  chime: { level: 0.084, send: 0.5 },
  /** Flare-driven bloom: quiet dry, mostly reverb (wet = level × send). */
  bloom: { level: 0.012, send: 3.2 },
  ping: { level: 0.066, send: 0.7 },
  pad: { level: 0.048, send: 0.35 },
  air: { shimmer: 0.25, sigh: 0.13, res: 1.0, send: 0.12 },
  rim: { level: 0.01, send: 0.3 },
  reverbReturn: 0.5,
};

export const REVERB: Readonly<ReverbShape> = {
  seconds: 3.4,
  rt60: 3.2,
  preDelay: 0.018,
  brightHz: 6500,
  darkHz: 1300,
  darken: 0.9,
  energy: 1,
  seed: 11,
};
/** Prebuilt buffers. Pure data, so they can be generated in idle time before any AudioContext exists. */
export interface EngineAssets {
  readonly sampleRate: number;
  readonly noise: AudioBuffer;
  readonly click: AudioBuffer;
  readonly ir: AudioBuffer;
}

const NOISE_SECONDS = 2;

/** Asset generation split into small steps (≈2–4 ms each) so it can be spread across idle callbacks. */
export function assetBuilder(sampleRate: number, seed = 1): { step(): boolean; result(): EngineAssets | null } {
  const noise: Float32Array<ArrayBuffer>[] = [];
  const ir: Float32Array<ArrayBuffer>[] = [];
  let click: Float32Array<ArrayBuffer> = new Float32Array(1);
  let done: EngineAssets | null = null;
  const steps: (() => void)[] = [
    () => noise.push(noiseChannel(sampleRate, NOISE_SECONDS, seed, 0)),
    () => noise.push(noiseChannel(sampleRate, NOISE_SECONDS, seed, 1)),
    () => {
      click = noiseChannel(sampleRate, 0.05, seed + 1, 0, 'white');
    },
    () => ir.push(reverbChannel(sampleRate, REVERB, 0)),
    () => ir.push(reverbChannel(sampleRate, REVERB, 1)),
    () => {
      done = {
        sampleRate,
        noise: toAudioBuffer(noise, sampleRate),
        click: toAudioBuffer([click], sampleRate),
        ir: toAudioBuffer(ir, sampleRate),
      };
    },
  ];
  let i = 0;
  return {
    step: () => {
      if (i < steps.length) steps[i++]();
      return i >= steps.length;
    },
    result: () => done,
  };
}

export function buildAssets(sampleRate: number, seed = 1): EngineAssets {
  const b = assetBuilder(sampleRate, seed);
  while (!b.step()) {
    /* all steps now */
  }
  const r = b.result();
  if (!r) throw new Error('[eclipse:audio] asset build failed');
  return r;
}

export interface EngineOptions {
  seed?: number;
  /** Prebuilt assets (used when their sample rate matches the context's). */
  assets?: EngineAssets | null;
  /** Attach the reverb impulse response on the first update instead of in the constructor. A convolver prepares
   *  its FFT partitions synchronously when it gets a buffer; deferring keeps that work out of the gesture handler. */
  deferReverb?: boolean;
}

/** Gentle glue (soft knee), then a safety limiter; each compressor's built-in makeup gain is trimmed back out. */
const COMP = { threshold: -22, knee: 14, ratio: 2.5, attack: 0.008, release: 0.25 };
const LIMIT = { threshold: -12.5, knee: 2, ratio: 20, attack: 0.002, release: 0.1 };

/** One-shots start this far ahead of the frame so their attacks are never truncated. */
const LOOKAHEAD = 0.012;
/** |dp/dt| of a normal toggle near its peak (critically damped spring: ω/e ≈ 1.18). */
const VEL_REF = 1.05;
/** Bigger per-frame jumps are instant sets (load, capture poses, setTarget instant): silent. */
const TELEPORT = 0.45;
const PRESS_ON = 0.12;
const PRESS_OFF = 0.04;
const FLARE_ON = 0.5;
const FLARE_REARM = 0.25;
const MIN_FLARE_GAP = 0.2;
/** ch.energy at which the knob has visibly left a slot. */
const DEPART = 0.08;
const PAD_GAP = 1.2;
/** Max stereo offset from the knob position (subtle). */
const PAN_WIDTH = 0.25;

function setCompressor(c: DynamicsCompressorNode, o: typeof COMP): void {
  c.threshold.value = o.threshold;
  c.knee.value = o.knee;
  c.ratio.value = o.ratio;
  c.attack.value = o.attack;
  c.release.value = o.release;
}

export class EclipseAudioEngine {
  readonly ac: BaseAudioContext;
  readonly settings: AudioSettings;
  /** Verification hook: every sound the engine decides to play. */
  onTrigger: ((e: TriggerEvent) => void) | null = null;

  private readonly bus: Bus;
  private readonly dry: GainNode;
  private readonly panner: StereoPannerNode;
  private readonly panComp: GainNode;
  private readonly wet: GainNode;
  private readonly wetReturn: GainNode;
  private readonly convolver: ConvolverNode;
  private readonly ir: AudioBuffer;
  private reverbReady = false;
  private readonly muteGain: GainNode;
  private readonly duck: GainNode;
  private readonly out: GainNode;
  private readonly noise: AudioBuffer;
  private readonly click: AudioBuffer;
  private readonly softWave: PeriodicWave;
  private readonly rnd: () => number;
  private readonly scratch: ToggleState = {
    target: 0,
    p: 0,
    pVel: 0,
    knob: 0,
    knobVel: 0,
    press: 0,
    hover: 0,
    focus: 0,
    dragging: false,
    pointer: { x: 0, y: 0 },
    pointerActive: 0,
    reducedMotion: false,
    muted: false,
  };
  private readonly scratchCh: Channels = createChannels();

  private voices: Voice[] = [];
  private pad: PadVoice | null = null;
  private air: AirVoice | null = null;
  private rim: RimVoice | null = null;
  private bloom: BloomVoice | null = null;
  private bloomQuiet = 0;
  private airIdle = 0;
  private rimIdle = 0;

  private started = false;
  private prevP = 0;
  private prevPress = 0;
  private prevEnergy = 0;
  private prevFlare = 0;
  /** Direction of the last p movement (+1 toward light, −1 toward dark). */
  private dir = 1;
  private vel = 0;
  private pressArmed = true;
  private flareArmed = true;
  private lastFlareAt = -1e9;
  private lastPadAt = -1e9;
  private lastPan = Number.NaN;
  private muted = false;
  private hidden = false;
  private busyUntil = 0;
  private disposed = false;

  constructor(ac: BaseAudioContext, destination: AudioNode, settings: AudioSettings, opts: EngineOptions = {}) {
    const seed = opts.seed ?? 1;
    this.ac = ac;
    this.settings = settings;
    this.rnd = mulberry32(seed * 2654435761);
    const assets = opts.assets && opts.assets.sampleRate === ac.sampleRate ? opts.assets : buildAssets(ac.sampleRate, seed);
    const gain = (v: number): GainNode => {
      const g = ac.createGain();
      g.gain.value = v;
      return g;
    };
    const stereo = (n: AudioNode): void => {
      n.channelCount = 2;
      n.channelCountMode = 'explicit';
      n.channelInterpretation = 'speakers';
    };
    // Buses are forced to stereo so pan law and reverb input never change with the voice mix.
    this.dry = gain(1);
    stereo(this.dry);
    this.panner = ac.createStereoPanner();
    this.wet = gain(1);
    stereo(this.wet);
    const convolver = ac.createConvolver();
    convolver.normalize = false;
    this.convolver = convolver;
    this.ir = assets.ir;
    if (!opts.deferReverb) this.attachReverb();
    this.wetReturn = gain(MIX.reverbReturn * settings.reverb);
    this.muteGain = gain(1);
    this.duck = gain(1);
    // Nothing useful lives below 30 Hz; keep subsonics out of the compressor and the speakers.
    const subsonic = ac.createBiquadFilter();
    subsonic.type = 'highpass';
    subsonic.frequency.value = 30;
    subsonic.Q.value = Math.SQRT1_2;
    const comp = ac.createDynamicsCompressor();
    setCompressor(comp, COMP);
    const trim = gain(1 / compressorMakeupGain(COMP.threshold, COMP.knee, COMP.ratio));
    const limiter = ac.createDynamicsCompressor();
    setCompressor(limiter, LIMIT);
    const limTrim = gain(1 / compressorMakeupGain(LIMIT.threshold, LIMIT.knee, LIMIT.ratio));
    // DynamicsCompressorNode starts in a fully-attenuating state and needs ≈200 ms to settle, which would duck the
    // very first sound after unlock (the press tick). Start on a time-aligned bypass (each compressor delays by its
    // fixed 6 ms look-ahead) and cross-fade into the compressed path once it has settled; nothing loud can happen
    // that early.
    const t0 = ac.currentTime;
    const lookahead = (2 * Math.floor(0.006 * ac.sampleRate)) / ac.sampleRate;
    const bypassDelay = ac.createDelay(0.05);
    bypassDelay.delayTime.value = lookahead;
    const bypass = gain(1);
    const compOut = gain(0);
    bypass.gain.setValueAtTime(1, t0 + 0.25);
    bypass.gain.linearRampToValueAtTime(0, t0 + 0.32);
    compOut.gain.setValueAtTime(0, t0 + 0.25);
    compOut.gain.linearRampToValueAtTime(1, t0 + 0.32);
    this.out = gain(settings.volume);
    // Constant loudness while panning: a stereo balance pan of centred content gains 1 + sin θ in power.
    this.panComp = gain(1);

    this.dry.connect(this.panner);
    this.panner.connect(this.panComp);
    this.panComp.connect(this.muteGain);
    this.wet.connect(convolver);
    convolver.connect(this.wetReturn);
    this.wetReturn.connect(this.muteGain);
    this.muteGain.connect(this.duck);
    this.duck.connect(subsonic);
    subsonic.connect(comp);
    comp.connect(trim);
    trim.connect(limiter);
    limiter.connect(limTrim);
    limTrim.connect(compOut);
    compOut.connect(this.out);
    subsonic.connect(bypassDelay);
    bypassDelay.connect(bypass);
    bypass.connect(this.out);
    this.out.connect(destination);

    this.bus = { ac, dry: this.dry, wet: this.wet };
    this.noise = assets.noise;
    this.click = assets.click;
    this.softWave = createSoftWave(ac);
  }

  /** Smoothed dp/dt (1/s). */
  get velocity(): number {
    return this.vel;
  }

  /** Dry bus input (verification: calibration tones through the master chain). */
  get input(): AudioNode {
    return this.dry;
  }

  /** Give the convolver its impulse response (idempotent). */
  attachReverb(): void {
    if (this.reverbReady) return;
    this.reverbReady = true;
    this.convolver.buffer = this.ir;
  }

  update(fr: AudioFrame): void {
    if (this.disposed) return;
    this.attachReverb();
    const { now, p } = fr;
    if (!this.started) {
      this.started = true;
      this.prevP = p;
      this.prevEnergy = fr.energy;
      this.prevFlare = fr.flare;
      this.prevPress = 0; // a press already under way when audio wakes up still ticks
    }
    const dp = p - this.prevP;
    if (dp !== 0) this.dir = dp > 0 ? 1 : -1;
    const teleport = Math.abs(dp) > TELEPORT;
    if (teleport) this.vel = 0;
    else if (fr.dt > 0) this.vel += (dp / fr.dt - this.vel) * (1 - Math.exp(-fr.dt * 30));

    this.prune(now);
    this.updatePan(fr);
    const play = fr.canPlay && !this.muted && !this.hidden;

    if (!teleport) {
      // Press: tiny glass tick on the rising edge of the press easing.
      if (this.pressArmed && this.prevPress < PRESS_ON && fr.press >= PRESS_ON) {
        this.pressArmed = false;
        if (play) this.tick(now + LOOKAHEAD, 1);
      }
      // Diamond ring: the live flash channel rising through 0.5 (whatever drives it); if a fast fling carried p across
      // the whole flash between two frames, the authoritative curve is sub-sampled so the moment is never skipped.
      const live = this.prevFlare < FLARE_ON && fr.flare >= FLARE_ON;
      if (this.flareArmed && now - this.lastFlareAt > MIN_FLARE_GAP && (live || (dp !== 0 && this.crossedFlare(this.prevP, p)))) {
        this.flareArmed = false;
        this.lastFlareAt = now;
        if (play) {
          if (this.dir > 0) this.chime(now, fr);
          else this.ping(now, fr);
        }
      }
      // Dusk: the knob leaves the light slot → soft low pad (the sigh comes from the air layer).
      if (play && dp < 0 && p > 0.5 && this.prevEnergy < DEPART && fr.energy >= DEPART) this.startPad(now, fr.reduced);
    }
    if (fr.press < PRESS_OFF) this.pressArmed = true;
    if (fr.flare < FLARE_REARM) this.flareArmed = true;

    this.updateAir(fr, play);
    this.updateRim(fr, play);
    this.updateBloom(fr, play);
    if (this.pad) {
      if (now < this.pad.end) this.pad.track(now, fr.theme);
      else this.pad = null;
    }
    this.prevP = p;
    this.prevPress = fr.press;
    this.prevEnergy = fr.energy;
    this.prevFlare = fr.flare;
  }

  /** Committed toggle (not drags: those already played their story while scrubbing). */
  onToggle(target: 0 | 1, p: number, now: number, canPlay: boolean, reduced: boolean): void {
    if (!canPlay || this.muted || this.hidden || this.disposed) return;
    // Clicking toward dark: start the pad on the click itself (also covers reversals mid-transition).
    if (target === 0 && p > 0.5) this.startPad(now, reduced);
  }

  /** Press tick (also used, quieter, to confirm unmute). */
  tick(t: number, k = 1): void {
    if (this.muted || this.hidden || this.disposed) return;
    this.admit('tick', 4, t);
    this.add(
      playTick(this.bus, t, {
        level: MIX.tick.level * k,
        send: MIX.tick.send,
        transpose: this.settings.transpose,
        noise: this.click,
        offset: 0, // the same click every time: consistent, like a well-made physical switch
      }),
    );
    this.emit('tick', t, this.prevP, k);
  }

  /** Mute ramps the master down in ≈50 ms (and frees the voices); unmute ramps back up. */
  setMuted(muted: boolean, now: number): void {
    if (muted === this.muted) return;
    this.muted = muted;
    const g = this.muteGain.gain;
    g.cancelScheduledValues(now);
    g.setTargetAtTime(muted ? 0 : 1, now, 0.0125);
    if (muted) {
      g.setValueAtTime(0, now + 0.08);
      this.silenceAll(now + 0.06);
    }
    this.emit(muted ? 'mute' : 'unmute', now, this.prevP, 0);
  }

  /** Hidden tab: duck to silence quickly (the module then suspends the context). */
  setHidden(hidden: boolean, now: number): void {
    if (hidden === this.hidden) return;
    this.hidden = hidden;
    const g = this.duck.gain;
    g.cancelScheduledValues(now);
    g.setTargetAtTime(hidden ? 0 : 1, now, 0.012);
    if (hidden) this.silenceAll(now + 0.06);
  }

  /** Re-read volume / reverb from settings (tweaks). */
  applySettings(now: number): void {
    glide(this.wetReturn.gain, MIX.reverbReturn * this.settings.reverb, now, 0.05);
    glide(this.out.gain, this.settings.volume, now, 0.05);
  }

  /** Mark activity (e.g. a resume) so the idle timer restarts. */
  touch(now: number): void {
    if (now > this.busyUntil) this.busyUntil = now;
  }

  /** True when nothing has sounded (reverb tail included) for `quiet` seconds. */
  idle(now: number, quiet: number): boolean {
    return !this.air && !this.rim && !this.bloom && now > this.busyUntil + REVERB.seconds + quiet;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.silenceAll(this.ac.currentTime);
    this.out.disconnect();
  }

  // ── internals

  private flareAt(p: number): number {
    this.scratch.p = p;
    return computeChannels(this.scratch, this.scratchCh).flare;
  }

  /** Did ch.flare rise through FLARE_ON between p0 and p1? Sub-sampled with the authoritative curve. */
  private crossedFlare(p0: number, p1: number): boolean {
    const d = p1 - p0;
    const steps = Math.min(96, Math.max(1, Math.ceil(Math.abs(d) / 0.004)));
    let prev = this.flareAt(p0);
    for (let i = 1; i <= steps; i++) {
      const f = this.flareAt(p0 + (d * i) / steps);
      if (prev < FLARE_ON && f >= FLARE_ON) return true;
      prev = f;
    }
    return false;
  }

  /** 0.45 (slow scrub through the moment) … 1 (normal toggle or faster). */
  private intensity(): number {
    return 0.45 + 0.55 * smooth01((Math.abs(this.vel) - 0.04) / 0.8);
  }

  private chime(now: number, fr: AudioFrame): void {
    const t = now + LOOKAHEAD;
    const k = this.intensity();
    this.admit('chime', 3, t);
    this.add(
      playChime(this.bus, t, {
        level: MIX.chime.level * this.settings.chime * k * (fr.reduced ? 1.12 : 1),
        send: MIX.chime.send * (fr.reduced ? 0.6 : 1),
        transpose: this.settings.transpose,
        reduced: fr.reduced,
      }),
    );
    this.emit('chime', t, fr.p, k);
    // The bloom rides the flash envelope from here on (see updateBloom).
    if (!fr.reduced && this.settings.chime > 0) {
      this.bloom?.release(t, 0.08);
      this.bloom = new BloomVoice(this.bus, t, {
        level: MIX.bloom.level * this.settings.chime * k,
        send: MIX.bloom.send,
        transpose: this.settings.transpose,
      });
      this.bloomQuiet = 0;
      this.emit('bloom', t, fr.p, k);
    }
  }

  private ping(now: number, fr: AudioFrame): void {
    const t = now + LOOKAHEAD;
    const k = this.intensity();
    this.admit('ping', 3, t);
    this.add(
      playPing(this.bus, t, {
        level: MIX.ping.level * this.settings.chime * k * (fr.reduced ? 0.85 : 1),
        send: MIX.ping.send * (fr.reduced ? 0.6 : 1),
        transpose: this.settings.transpose,
        reduced: fr.reduced,
      }),
    );
    this.emit('ping', t, fr.p, k);
  }

  private startPad(now: number, reduced: boolean): void {
    if (reduced || now - this.lastPadAt < PAD_GAP) return;
    this.lastPadAt = now;
    const t = now + LOOKAHEAD;
    this.admit('pad', 2, t);
    this.pad = new PadVoice(this.bus, t, {
      level: MIX.pad.level * this.settings.chime,
      send: MIX.pad.send,
      transpose: this.settings.transpose,
      wave: this.softWave,
    });
    this.add(this.pad);
    this.emit('pad', t, this.prevP, 1);
  }

  private updatePan(fr: AudioFrame): void {
    const target = Math.max(-1, Math.min(1, fr.pan)) * PAN_WIDTH;
    const comp = 1 / Math.sqrt(1 + Math.sin((Math.abs(target) * Math.PI) / 2));
    if (Number.isNaN(this.lastPan)) {
      this.panner.pan.setValueAtTime(target, fr.now);
      this.panComp.gain.setValueAtTime(comp, fr.now);
      this.lastPan = target;
      return;
    }
    if (Math.abs(target - this.lastPan) < 0.004) return;
    glide(this.panner.pan, target, fr.now, 0.05);
    glide(this.panComp.gain, comp, fr.now, 0.05);
    this.lastPan = target;
  }

  private updateAir(fr: AudioFrame, play: boolean): void {
    const now = fr.now;
    const moving = Math.abs(this.vel) > 0.015 || fr.dragging;
    const level = this.settings.air;
    if (!this.air) {
      if (!play || !moving || level <= 0) return;
      this.air = new AirVoice(this.bus, this.noise, now, {
        offset: this.rnd() * (NOISE_SECONDS - 0.2),
        send: MIX.air.send,
        transpose: this.settings.transpose,
      });
      this.airIdle = 0;
      this.emit('air', now, fr.p, 1);
    }
    this.airIdle = moving ? 0 : this.airIdle + fr.dt;
    if (!play || this.airIdle > 1.2) {
      this.air.release(now, 0.25);
      this.air = null;
      return;
    }
    const gate = smooth01(fr.energy / 0.12);
    const up = smooth01(this.vel / VEL_REF) * gate;
    const down = smooth01(-this.vel / VEL_REF) * gate;
    this.air.drive(now, fr.p, up, down, {
      level,
      shimmer: MIX.air.shimmer,
      sigh: MIX.air.sigh,
      res: MIX.air.res,
      reduced: fr.reduced,
    });
  }

  /** The bloom follows ch.flare every frame; released once the flash has faded (or sound stops). */
  private updateBloom(fr: AudioFrame, play: boolean): void {
    const b = this.bloom;
    if (!b) return;
    const now = fr.now;
    if (!play) {
      b.release(now, 0.05);
      this.bloom = null;
      return;
    }
    b.drive(now, fr.flare, 1);
    this.bloomQuiet = fr.flare < 0.015 ? this.bloomQuiet + fr.dt : 0;
    if (this.bloomQuiet > 0.35) {
      b.release(now, 0.9);
      this.busyUntil = Math.max(this.busyUntil, now + 1);
      this.bloom = null;
    }
  }

  private updateRim(fr: AudioFrame, play: boolean): void {
    const now = fr.now;
    if (!this.rim) {
      if (!play || !fr.dragging || this.settings.drag <= 0) return;
      this.rim = new RimVoice(this.bus, now, { send: MIX.rim.send });
      this.rimIdle = 0;
      this.emit('rim', now, fr.p, 1);
    }
    this.rimIdle = fr.dragging ? 0 : this.rimIdle + fr.dt;
    if (!play || this.rimIdle > 0.4) {
      this.rim.release(now, 0.2);
      this.rim = null;
      return;
    }
    const level = fr.dragging
      ? MIX.rim.level * this.settings.drag * (fr.reduced ? 0.6 : 1) * Math.pow(smooth01(Math.abs(this.vel) / 0.9), 0.8)
      : 0;
    this.rim.drive(now, fr.p, level, this.settings.transpose);
  }

  /** Voice stealing: at most `max` overlapping voices of a kind; the oldest fades in 60 ms. */
  private admit(kind: VoiceKind, max: number, t: number): void {
    let count = 0;
    let oldest: Voice | null = null;
    for (const v of this.voices) {
      if (v.kind !== kind || v.end <= t) continue;
      count++;
      if (!oldest || v.start < oldest.start) oldest = v;
    }
    if (oldest && count >= max) oldest.release(t, 0.06);
  }

  private add(v: Voice): void {
    this.voices.push(v);
    if (v.end > this.busyUntil) this.busyUntil = v.end;
  }

  private prune(now: number): void {
    let j = 0;
    for (let i = 0; i < this.voices.length; i++) {
      const v = this.voices[i];
      if (v.end > now) this.voices[j++] = v;
    }
    this.voices.length = j;
  }

  private silenceAll(t: number): void {
    for (const v of this.voices) v.release(t, 0.03);
    this.air?.release(t, 0.03);
    this.air = null;
    this.rim?.release(t, 0.03);
    this.rim = null;
    this.bloom?.release(t, 0.03);
    this.bloom = null;
    this.pad = null;
  }

  private emit(type: TriggerEvent['type'], time: number, p: number, value: number): void {
    this.onTrigger?.({ type, time, p, value });
  }
}