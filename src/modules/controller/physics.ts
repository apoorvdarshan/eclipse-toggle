import { knobPose } from '../../core/choreo';

/** Fixed integration sub-step for springs whose target moves within a frame (s). */
export const SUBSTEP = 1 / 600;

/**
 * Exact critically damped (ζ = 1) spring step toward a fixed target: frame-rate independent,
 * never overshoots from rest, and keeps velocity continuous when the target flips.
 */
export function critStep(x: number, v: number, target: number, omega: number, h: number): [number, number] {
  if (!(h > 0)) return [x, v];
  const d = x - target;
  const c = v + omega * d;
  const e = Math.exp(-omega * h);
  return [target + (d + c * h) * e, (v - c * omega * h) * e];
}

/** Critically damped ease for 0..1 scalars (press, hover, focus): clamps and kills velocity at the bounds. */
export function ease01(x: number, v: number, target: number, omega: number, dt: number): [number, number] {
  if (!(dt > 0)) return [x, v];
  let [nx, nv] = critStep(x, v, target, omega, dt);
  if (nx <= 0) {
    nx = 0;
    if (nv < 0) nv = 0;
  } else if (nx >= 1) {
    nx = 1;
    if (nv > 0) nv = 0;
  }
  return [nx, nv];
}

/** Monotonic inverse of knobPose on [0, 1] by bisection (knobPose is owned by choreo and may change). */
export function invKnobPose(k: number): number {
  if (!(k > 0)) return 0;
  if (k >= 1) return 1;
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 34; i++) {
    const mid = 0.5 * (lo + hi);
    if (knobPose(mid) < k) lo = mid;
    else hi = mid;
  }
  return 0.5 * (lo + hi);
}

/**
 * Knob position → p while dragging. knobPose is flat near both ends (anticipation zone), so its exact inverse
 * jumps the moment the knob leaves an end; blend linearly over the last EDGE of travel to keep p continuous.
 */
const EDGE = 0.02;
export function knobToP(k: number): number {
  if (!(k > 0)) return 0;
  if (k >= 1) return 1;
  if (k < EDGE) return (k / EDGE) * invKnobPose(EDGE);
  if (k > 1 - EDGE) return 1 - ((1 - k) / EDGE) * (1 - invKnobPose(1 - EDGE));
  return invKnobPose(k);
}

/** d knobPose / dp (numerical). */
export function knobPoseSlope(p: number): number {
  const h = 1e-4;
  const a = Math.max(0, p - h);
  const b = Math.min(1, p + h);
  return b > a ? (knobPose(b) - knobPose(a)) / (b - a) : 0;
}

/** iOS-style rubber band beyond [0, 1]: resistance grows with the overshoot, asymptotic to `limit`. */
export function rubberBand(x: number, limit: number, c = 0.55): number {
  if (x >= 0 && x <= 1) return x;
  const over = x < 0 ? -x : x - 1;
  const r = (1 - 1 / ((over * c) / limit + 1)) * limit;
  return x < 0 ? -r : 1 + r;
}

export interface Sample {
  /** event.timeStamp (ms) */
  t: number;
  /** raw knob position (knob units) */
  k: number;
}

/**
 * Release velocity (knob units / s) from the pointer samples: least squares over the most recent motion only
 * (the last `windowMs`, widened just enough to span ≥ 2 samples and ≥ 4 ms when events arrive bunched), then faded
 * out by how long the pointer rested before release (full up to ~2 input frames, zero after 100 ms). A press-and-hold
 * before the flick therefore doesn't dilute it, and "drag, pause, let go" is never mistaken for a flick.
 */
export function flickVelocity(samples: readonly Sample[], now: number, windowMs = 60): number {
  const n = samples.length;
  if (n < 2) return 0;
  const last = samples[n - 1];
  const rest = Math.max(0, now - last.t);
  if (rest >= 100) return 0;
  let i0 = n - 1;
  while (i0 > 0 && last.t - samples[i0 - 1].t <= windowMs) i0--;
  while (i0 > 0 && (n - i0 < 2 || last.t - samples[i0].t < 4) && last.t - samples[i0 - 1].t <= 150) i0--;
  const count = n - i0;
  if (count < 2 || last.t - samples[i0].t < 1) return 0;
  let st = 0;
  let sk = 0;
  let stt = 0;
  let stk = 0;
  for (let i = i0; i < n; i++) {
    const t = (samples[i].t - last.t) / 1000;
    const k = samples[i].k;
    st += t;
    sk += k;
    stt += t * t;
    stk += t * k;
  }
  const den = count * stt - st * st;
  if (Math.abs(den) < 1e-12) return 0;
  const fade = Math.min(1, Math.max(0, 1 - (rest - 32) / 68));
  return ((count * stk - st * sk) / den) * fade;
}

/** 2D rounded-box SDF (negative inside), same as GLSL sdRoundBox. */
export function sdRoundBox(px: number, py: number, hx: number, hy: number, r: number): number {
  const qx = Math.abs(px) - hx + r;
  const qy = Math.abs(py) - hy + r;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}