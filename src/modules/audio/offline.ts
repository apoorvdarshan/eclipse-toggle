import { TIMING, computeChannels, createChannels, knobPose, stepStory } from '../../core/choreo';
import { KNOB_TRAVEL, knobLocalX } from '../../core/layout';
import type { Theme, ToggleState } from '../../core/types';
import { clamp, damp, spring } from '../../core/util/math';
import { DEFAULT_SETTINGS, EclipseAudioEngine, type AudioFrame, type AudioSettings, type TriggerEvent } from './engine';

/**
 * Offline verification (browser side, loaded by render-offline.mjs through the Vite dev server; never imported by
 * the app). Simulates the controller exactly like the core FallbackDriver — the story-paced timeline on p (stepStory)
 * with the knob spring, eased press — frame by frame, feeds the real engine, and renders the result with an
 * OfflineAudioContext. Also reports when ch.flare rose through 0.5, so onsets can be checked against the picture.
 */

type Action =
  | { t: number; type: 'toggle'; source?: string }
  | { t: number; type: 'press' | 'release' | 'mute' | 'unmute' | 'drop' }
  | { t: number; type: 'drag'; to: number; dur: number };

export interface Scenario {
  seconds: number;
  start: Theme;
  fps?: number;
  reduced?: boolean;
  actions: Action[];
  /** Calibration: steady sine levels (dBFS) per second into the master chain instead of the simulation. */
  calib?: number[];
  /** Settings overrides (e.g. isolate one layer). */
  settings?: Partial<AudioSettings>;
}

const click = (t: number, source = 'pointer'): Action[] => [
  { t: t - 0.09, type: 'press' },
  { t, type: 'release' },
  { t, type: 'toggle', source },
];

export const SCENARIOS: Record<string, Scenario> = {
  tick: { seconds: 0.6, start: 0, actions: [{ t: 0.05, type: 'press' }, { t: 0.3, type: 'release' }] },
  /** Same tick 0.3 s and 1.2 s into the context's life (the master compressors must not colour the first sound). */
  'tick-late': {
    seconds: 1.6,
    start: 0,
    actions: [
      { t: 0.35, type: 'press' },
      { t: 0.5, type: 'release' },
      { t: 1.25, type: 'press' },
      { t: 1.4, type: 'release' },
    ],
  },
  'to-light': { seconds: 6.5, start: 0, actions: click(0.3) },
  'to-dark': { seconds: 6.5, start: 1, actions: click(0.3) },
  /** Same timeline as `scripts/shot.mjs --video 8` (30 fps, toggles at 1 s and 4.5 s). */
  cycle: { seconds: 8, start: 0, fps: 30, actions: [{ t: 1, type: 'toggle', source: 'capture' }, { t: 4.5, type: 'toggle', source: 'capture' }] },
  drag: {
    seconds: 6.5,
    start: 0,
    actions: [
      { t: 0.2, type: 'press' },
      { t: 0.3, type: 'drag', to: 0.72, dur: 1.4 },
      { t: 1.9, type: 'drag', to: 0.22, dur: 0.9 },
      { t: 3.0, type: 'drag', to: 0.82, dur: 0.55 },
      { t: 3.55, type: 'drop' },
      { t: 3.55, type: 'release' },
    ],
  },
  rapid: {
    seconds: 7,
    start: 0,
    actions: [0.3, 0.62, 0.95, 1.35, 1.6, 2.2, 2.45, 2.75, 3.3].flatMap((t) => click(t)),
  },
  'reduced-to-light': { seconds: 3, start: 0, reduced: true, actions: click(0.3, 'keyboard') },
  'reduced-to-dark': { seconds: 3, start: 1, reduced: true, actions: click(0.3, 'keyboard') },
  mute: { seconds: 3, start: 0, actions: [...click(0.3), { t: 0.95, type: 'mute' }] },
  /** Isolated layers (levels): the drag rim alone, and the air alone. */
  'solo-rim': {
    seconds: 3,
    start: 0,
    settings: { air: 0, chime: 0 },
    actions: [
      { t: 0.2, type: 'press' },
      { t: 0.3, type: 'drag', to: 0.7, dur: 0.9 },
      { t: 1.3, type: 'drag', to: 0.2, dur: 0.6 },
      { t: 2.0, type: 'drop' },
      { t: 2.0, type: 'release' },
    ],
  },
  'solo-air': { seconds: 4, start: 0, settings: { chime: 0 }, actions: [{ t: 0.3, type: 'toggle' }, { t: 2.2, type: 'toggle' }] },
  calib: { seconds: 4, start: 0, actions: [], calib: [-40, -20, -14, -6] },
};

export interface RenderResult {
  name: string;
  sampleRate: number;
  seconds: number;
  /** base64 little-endian float32, per channel. */
  channels: string[];
  triggers: TriggerEvent[];
  /** Frames where ch.flare rose through 0.5 (time, direction of p). */
  flares: { t: number; dir: number; p: number }[];
  /** Frames where p settled (|p − target| < 0.002). */
  settles: { t: number; p: number }[];
  /** Main-thread cost of building the engine (reverb IR + noise), ms. */
  constructMs: number;
}

function b64(f: Float32Array): string {
  const bytes = new Uint8Array(f.buffer, f.byteOffset, f.byteLength);
  let s = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) s += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  return btoa(s);
}

export async function renderScenario(name: string, sampleRate = 48000): Promise<RenderResult> {
  const sc = SCENARIOS[name];
  if (!sc) throw new Error(`unknown scenario "${name}"`);
  const fps = sc.fps ?? 60;
  const dt = 1 / fps;
  const ac = new OfflineAudioContext({ numberOfChannels: 2, length: Math.ceil(sc.seconds * sampleRate), sampleRate });
  const c0 = performance.now();
  const engine = new EclipseAudioEngine(ac, ac.destination, { ...DEFAULT_SETTINGS, ...sc.settings });
  const constructMs = performance.now() - c0;
  const triggers: TriggerEvent[] = [];
  engine.onTrigger = (e) => triggers.push(e);
  const flares: RenderResult['flares'] = [];
  const settles: RenderResult['settles'] = [];

  if (sc.calib) {
    const osc = ac.createOscillator();
    osc.frequency.value = 1000;
    const g = ac.createGain();
    g.gain.value = 0;
    sc.calib.forEach((db, i) => g.gain.setValueAtTime(Math.pow(10, db / 20), i));
    osc.connect(g);
    g.connect(engine.input);
    osc.start(0);
  } else {
    const s: ToggleState = {
      target: sc.start,
      p: sc.start,
      pVel: 0,
      knob: knobPose(sc.start),
      knobVel: 0,
      press: 0,
      hover: 0,
      focus: 0,
      dragging: false,
      pointer: { x: 0, y: 0 },
      pointerActive: 0,
      reducedMotion: !!sc.reduced,
      muted: false,
    };
    const ch = createChannels();
    const actions = [...sc.actions].sort((a, b) => a.t - b.t);
    let ai = 0;
    let pressTarget = 0;
    let drag: { from: number; to: number; t0: number; dur: number } | null = null;
    let prevFlare = computeChannels(s, ch).flare;
    let settled = true;
    const fr: AudioFrame = {
      now: 0,
      dt,
      p: s.p,
      pan: 1,
      flare: 0,
      energy: 0,
      theme: 0,
      press: 0,
      dragging: false,
      reduced: s.reducedMotion,
      canPlay: true,
    };
    const n = Math.floor(sc.seconds * fps);
    for (let i = 0; i < n; i++) {
      const t = i * dt;
      while (ai < actions.length && actions[ai].t <= t + 1e-9) {
        const a = actions[ai++];
        if (a.type === 'toggle') {
          s.target = s.target === 1 ? 0 : 1;
          settled = false;
          if (a.source !== 'drag') engine.onToggle(s.target, s.p, t, true, s.reducedMotion);
        } else if (a.type === 'press') pressTarget = 1;
        else if (a.type === 'release') pressTarget = 0;
        else if (a.type === 'mute') {
          s.muted = true;
          engine.setMuted(true, t);
        } else if (a.type === 'unmute') {
          s.muted = false;
          engine.setMuted(false, t);
          engine.tick(t + 0.03, 0.55);
        } else if (a.type === 'drag') {
          drag = { from: s.p, to: a.to, t0: t, dur: a.dur };
          s.dragging = true;
        } else if (a.type === 'drop') {
          s.dragging = false;
          drag = null;
          const tgt: Theme = s.p >= 0.5 ? 1 : 0;
          if (tgt !== s.target) s.target = tgt; // source 'drag': the engine ignores the commit
          settled = false;
        }
      }
      const prevP = s.p;
      if (s.dragging) {
        if (drag) {
          const u = clamp((t + dt - drag.t0) / drag.dur);
          const e = u * u * (3 - 2 * u);
          s.p = drag.from + (drag.to - drag.from) * e;
        }
        s.pVel = (s.p - prevP) / dt;
        [s.knob, s.knobVel] = spring(s.knob, s.knobVel, knobPose(s.p), TIMING.knobOmega, s.reducedMotion ? 1 : TIMING.knobZeta, dt);
      } else {
        // the controller's story-paced timeline + knob spring
        const st = { p: s.p, v: s.pVel, k: s.knob, kv: s.knobVel };
        stepStory(st, s.target, dt, s.reducedMotion);
        s.p = clamp(st.p);
        s.pVel = st.v;
        s.knob = st.k;
        s.knobVel = st.kv;
        if (Math.abs(s.p - s.target) < 1e-3 && Math.abs(s.pVel) < 5e-3) {
          s.p = s.target;
          s.pVel = 0;
        }
      }
      s.press = damp(s.press, pressTarget, pressTarget > s.press ? 50 : 16, dt);
      computeChannels(s, ch);
      if (prevFlare < 0.5 && ch.flare >= 0.5) flares.push({ t, dir: Math.sign(s.p - prevP), p: s.p });
      prevFlare = ch.flare;
      if (!settled && !s.dragging && Math.abs(s.p - s.target) < 0.002) {
        settled = true;
        settles.push({ t, p: s.p });
      }
      fr.now = t;
      fr.p = s.p;
      fr.pan = knobLocalX(s.knob) / KNOB_TRAVEL;
      fr.flare = ch.flare;
      fr.energy = ch.energy;
      fr.theme = ch.theme;
      fr.press = s.press;
      fr.dragging = s.dragging;
      engine.update(fr);
    }
  }
  const buf = await ac.startRendering();
  return {
    name,
    sampleRate,
    seconds: sc.seconds,
    channels: [b64(buf.getChannelData(0)), b64(buf.getChannelData(1))],
    triggers,
    flares,
    settles,
    constructMs,
  };
}