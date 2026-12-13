import type { Channels } from '../../core/types';
import { TIMING, computeChannels, createChannels, knobPose } from '../../core/choreo';
import { clamp } from '../../core/util/math';
import { FRONT_MARKS as FM } from './style';

export interface Beat {
  label: string;
  /** Seconds after the click. */
  t: number;
}

/** Knob spring sub-step (matches the controller). */
const SUBSTEP = 1 / 600;

/**
 * One frame of the controller's integration: p follows the target on an exact critically damped spring (ω), the knob
 * follows knobPose(p) on an under-damped spring (semi-implicit Euler in 1/600 s sub-steps).
 */
export function stepSprings(
  st: { p: number; v: number; k: number; kv: number },
  target: number,
  dt: number,
  omega = TIMING.omega,
): void {
  if (!(dt > 0)) return;
  const n = Math.max(1, Math.ceil(dt / SUBSTEP));
  const h = dt / n;
  const e = Math.exp(-omega * h);
  const kw = TIMING.knobOmega;
  const kz = TIMING.knobZeta;
  for (let i = 0; i < n; i++) {
    const d = st.p - target;
    const c = st.v + omega * d;
    st.p = target + (d + c * h) * e;
    st.v = (st.v - c * omega * h) * e;
    if (st.p > 1) {
      st.p = 1;
      if (st.v > 0) st.v = 0;
    } else if (st.p < 0) {
      st.p = 0;
      if (st.v < 0) st.v = 0;
    }
    st.kv += (-2 * kz * kw * st.kv - kw * kw * (st.k - knobPose(st.p))) * h;
    st.k += st.kv * h;
  }
}

/**
 * Predicted beats of a transition from rest, simulated with the controller's springs. Used by the overlay when there
 * is no live history (capture mode) and to sanity-check tuning.
 */
export function predictBeats(toLight: boolean, fps = 240, seconds = 2.6): Beat[] {
  const dt = 1 / fps;
  const target = toLight ? 1 : 0;
  const sim = { p: toLight ? 0 : 1, v: 0, k: 0, kv: 0 };
  sim.k = knobPose(sim.p);
  const k0 = sim.k;
  const ch: Channels = createChannels();
  const st = { p: sim.p, reducedMotion: false } as Parameters<typeof computeChannels>[0];
  const out: Beat[] = [];
  const seen = new Set<string>();
  const mark = (label: string, t: number) => {
    if (seen.has(label)) return;
    seen.add(label);
    out.push({ label, t });
  };
  let flareMax = 0;
  let flareT = 0;
  for (let i = 0; i <= seconds * fps; i++) {
    const t = i * dt;
    const { k } = sim;
    st.p = sim.p;
    computeChannels(st, ch);
    if (Math.abs(k - k0) > 0.01) mark('knob', t);
    if (Math.abs(ch.eclipse - 0.5) < 0.004) mark('totality', t);
    if (ch.flare > flareMax) {
      flareMax = ch.flare;
      flareT = t;
    }
    if (toLight ? k >= 0.5 : k <= 0.5) mark('centre', t);
    if (toLight ? ch.wave >= FM.leavesKnob : ch.wave <= FM.leavesKnob) mark(toLight ? 'front out' : 'dusk at knob', t);
    if (toLight ? ch.wave >= FM.fullScreen : ch.wave <= 1e-4) mark(toLight ? 'screen lit' : 'light gone', t);
    if (toLight ? k >= 0.99 : k <= 0.01) mark('lands', t);
    stepSprings(sim, target, dt);
    sim.p = clamp(sim.p);
  }
  if (flareMax > 0.5) out.push({ label: 'diamond', t: flareT });
  return out.sort((a, b) => a.t - b.t);
}

export function formatBeats(beats: readonly Beat[]): string {
  return beats.map((b) => `${b.label} <b>${b.t.toFixed(2)}</b>`).join(' · ');
}