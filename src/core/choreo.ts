import type { Channels, ToggleState } from './types';
import { clamp } from './util/math';

/**
 * Master timing.
 *
 * p is driven toward the target by a **story-paced timeline** (`stepTimeline`, used by the controller): p chases a
 * choreographed speed field `paceAt(p)` (p/s) through a velocity servo, so every phase of the story plays at its own
 * pace — a confident glide, a held breath at totality, a sunrise that pours out — and eases onto the target on a
 * critically damped landing spring. Everything is a function of (p, pVel, target): reversals, interruptions and drag
 * releases stay velocity-continuous, and the pace field is direction independent, so both directions spend the same
 * time in every phase (only the launch / landing ends differ).
 *
 * From rest (60 fps; both directions): the knob leaves within ~3 frames · the ring closes ≈0.35 s → the full ring is
 * held ≈0.5 s → diamond ≈0.85 s (→dark: light gathers ≈0.55 s, ring held until ≈1.07 s) · knob docks ≈1.4 s ·
 * light settled ≈1.75 s. `scripts/curves.mjs` measures the current beats and maps them to capture frames.
 */
export const TIMING = {
  /**
   * Plain critically damped spring for p (rad/s) — used only by drivers that have not adopted `stepTimeline` yet
   * (core fallback driver, no-WebGL page, offline audio renders). The controller uses the paced timeline below.
   */
  omega: 3.2,
  /** Reduced-motion spring (fast, no drama, no hold). */
  reducedOmega: 14,
  /** Knob spring following knobTarget(p, pVel): liquid lag on the glide, a small overshoot when it docks. */
  knobOmega: 22,
  knobZeta: 0.5,
  /** The knob spring chases knobPose(p + pVel·knobLead): cancels most of its lag (it leaves at once) yet keeps the overshoot. */
  knobLead: 0.04,
  /** Demo mode hold at each end (s). */
  demoHold: 2.2,

  /** Story pace (p per second) while the knob glides between a slot and the centre (crescent ⇄ ring). */
  paceGlide: 1.95,
  /** …while the full ring is held (ring closes → Baily's beads → diamond): the world holds its breath. */
  paceHold: 0.24,
  /** …while the light pours out of the sun / dusk closes in (the light half of the story). */
  paceOut: 1.05,
  /** p-widths over which the pace eases into the hold (before CURVES.holdFrom) and out of it (after holdTo). */
  holdEaseIn: 0.09,
  holdEaseOut: 0.04,
  /** Velocity servo rate (1/s): how quickly p takes up the pace (launch snap, reversals). */
  accel: 26,
  /** The servo reads the pace this far ahead (s × pVel) so it brakes into the hold in time instead of overrunning it. */
  paceLead: 0.03,
  /** Thrust limit of the servo (p/s²): a reversal at full glide turns around firmly but never jerks. */
  maxAccel: 26,
  /**
   * Landing: once p approaches the target as fast as a critically damped spring of landOmega (rad/s) would from that
   * distance, the spring takes over — so p always eases onto the target without overshoot, whatever the pace.
   */
  landOmega: 12,
  /** Approach ratio (closing speed / landOmega·distance) around which the landing spring takes over (±0.15). */
  landEngage: 0.95,
};

/**
 * Curve parameters in p-space (0 dark … 1 light). Mutable only so the debug panel can live-tune the story —
 * modules must never read these: read the channels (`f.ch.*` / `u*` uniforms) instead.
 *
 * Story, dark → light (light → dark plays the same path backwards):
 *   0.012         the knob leaves the moon slot at once (the press squash is the anticipation)
 *   0.03 – 0.39   the umbra slides over the crescent while the knob glides to the centre; the ring closes as it
 *                 arrives (≈0.39) and the pace eases into the hold
 *   0.39 – 0.512  HOLD (paceHold, ≈0.5 s): the ring closes and tightens to a hairline by ringSet 0.466 (corona
 *                 blooms, lens darkest, the world hushes); Baily's beads gather on the bead side from 0.46 as the last
 *                 of the umbra settles (eclipse → 0.5 at 0.505); the diamond fires at 0.51 — the knob only drifts
 *   0.505 – 1.0   the light front pours out of the knob behind the diamond (sunrise); dusk closes in when reversed
 *   0.516 – 0.64  the sun breaks out of the umbra (brisk: the pace is accelerating);  0.58 – 0.88 its rays unfurl
 *   0.98          the knob docks in the sun slot (with a small liquid overshoot from its spring)
 *   theme         follows the front with a slight lag (a function of the front radius, not of p directly)
 *   glow          builds with the corona as the ring forms, stays incandescent through the diamond and the emerging
 *                 sun, cools to the ink glyph as daylight fills the world (→dark: the ink sun warms as dusk closes in)
 *   stars         fade with the spreading day (globally; silk also masks them spatially by themeField)
 */
export const CURVES = {
  /** Knob leaves its dark slot / arrives in its light slot. */
  knobStart: 0.012,
  knobEnd: 0.98,
  /** p at which the knob sits at the track centre (middle of the hold). */
  knobCentre: 0.455,
  /** 0 = plain S-curve … 0.9 = near stop: how slowly the knob drifts across the centre (on top of the held pace). */
  knobHold: 0.55,
  /** Departure/arrival slope (0 = soft ease; >0 = the knob kicks off immediately / docks with momentum). */
  knobEdge: 1.6,

  /** Umbra begins to cover the crescent (right as the knob leaves, so the thinning spans the whole glide). */
  umbraStart: 0.03,
  /**
   * The ring has closed and thinned to a hairline (eclipse 0.4965; it visibly closes at 0.475, ≈80 % of the way from
   * umbraStart): totality as far as the eye can tell, the world fully hushed. The last 0.7 % of the umbra settles
   * from here to totalityStart (eclipse 0.5) while Baily's beads gather.
   */
  ringSet: 0.466,
  /** Totality plateau (eclipse = 0.5). */
  totalityStart: 0.505,
  totalityEnd: 0.516,
  /** Sun fully emerged (eclipse = 1): it breaks out briskly behind the diamond (and is swallowed briskly in reverse). */
  sunFull: 0.64,

  /** The held window of the timeline (paceHold): from the ring closing to just after the diamond. */
  holdFrom: 0.39,
  holdTo: 0.512,

  /** Diamond ring: peak, sharp attack width, afterglow width (Gaussian widths in p). */
  flareP: 0.51,
  flareRise: 0.0085,
  flareFall: 0.045,
  /** Baily's beads: the flare first gathers to `flareBeadsLevel` over this p-span before the diamond fires. */
  flareBeads: 0.05,
  flareBeadsLevel: 0.25,
  /** Flash strength under prefers-reduced-motion. */
  flareReduced: 0.55,

  /**
   * Light front over [waveStart, waveEnd]: a burst share (front-loaded, the light pours out of the knob right behind
   * the diamond) plus a tail share whose exponent < 1 keeps it spreading into the far corners while p lands — in time
   * a sunrise that bursts out and decelerates (→dark: dusk rushes in from the edges and slows as the light gathers
   * into the sun). waveEaseIn smooths the start.
   */
  waveStart: 0.505,
  waveEnd: 1.0,
  waveEaseIn: 0.04,
  waveBurst: 0.6,
  waveTail: 0.45,

  /** Global theme follows the front: wave range (radius) over which theme goes 0 → 1. */
  themeFrom: 0.1,
  themeTo: 0.62,

  /** Sun rays unfurl. */
  raysStart: 0.58,
  raysEnd: 0.88,

  /**
   * Celestial glow: builds over [glowFrom, glowTo] in p; cools as 1 − x^glowCoolPow with x = the front radius from
   * glowCoolFrom to 1 — so the sun stays white-hot while the light bursts out, then settles into the ink glyph
   * gradually (≈0.2 s through the ember ring) as the front decelerates; →dark it warms early in the dusk.
   */
  glowFrom: 0.22,
  glowTo: 0.43,
  glowCoolFrom: 0.1,
  glowCoolPow: 3,

  /** Stars fade over this wave range. */
  starsFrom: 0.03,
  starsTo: 0.75,

  /** Transition activity exponent: energy = sin(πp)^energyPow. */
  energyPow: 0.65,
};

export type CurveParams = typeof CURVES;

/** Safe normalised ramp (degenerate ranges become a step at b). */
function ramp(a: number, b: number, x: number): number {
  const d = b - a;
  if (!(Math.abs(d) > 1e-6)) return x >= b ? 1 : 0;
  return clamp((x - a) / d);
}
function s5(a: number, b: number, x: number): number {
  const t = ramp(a, b, x);
  return t * t * t * (t * (t * 6 - 15) + 10);
}
/** Gaussian bump with different widths left/right of the centre (C1 at the peak). */
function bump2(x: number, c: number, wl: number, wr: number): number {
  const d = (x - c) / Math.max(1e-4, x < c ? wl : wr);
  return Math.exp(-d * d);
}
/**
 * C1 "trapezoidal speed" profile on [0,1]: quadratic ease-in over `ein`, constant speed, quadratic ease-out over
 * the last `eout`. Monotonic, 0 → 1.
 */
function cruise(x: number, ein: number, eout: number): number {
  const t = clamp(x);
  const a = clamp(ein, 1e-4, 0.95);
  const b = clamp(eout, 1e-4, 0.95 - a);
  const m = 1 / (1 - a / 2 - b / 2);
  if (t < a) return (m * t * t) / (2 * a);
  if (t <= 1 - b) return m * (t - a / 2);
  const u = 1 - t;
  return 1 - (m * u * u) / (2 * b);
}
/** Cubic Hermite on one interval. */
function hermite(x0: number, y0: number, m0: number, x1: number, y1: number, m1: number, x: number): number {
  const h = x1 - x0;
  const t = (x - x0) / h;
  const t2 = t * t;
  const t3 = t2 * t;
  return (2 * t3 - 3 * t2 + 1) * y0 + (t3 - 2 * t2 + t) * h * m0 + (-2 * t3 + 3 * t2) * y1 + (t3 - t2) * h * m1;
}
/** Fritsch–Carlson limit so a Hermite segment with secant `sec` stays monotonic. */
function limitSlope(m: number, sec: number): number {
  return clamp(m, 0, 3 * sec);
}

/** Eclipse value held through the hold (ring closed, hairline): totality to the eye, below the 0.497 "emerging" gates. */
const RING_SET = 0.4965;

export function createChannels(): Channels {
  return { theme: 0, wave: 0, eclipse: 0, flare: 0, rays: 0, stars: 1, glow: 0, energy: 0 };
}

/**
 * Diamond-ring envelope: Baily's beads gather (slow S-curve to `flareBeadsLevel`), then the diamond fires with a
 * sharp attack and a longer afterglow. Reversed (→dark) the light gathers into the bead, snaps off and the beads
 * wink out one by one. C1 everywhere (peak 1 at flareP).
 */
function flareEnvelope(p: number): number {
  const C = CURVES;
  if (p >= C.flareP) return bump2(p, C.flareP, C.flareRise, C.flareFall);
  const lv = clamp(C.flareBeadsLevel, 0, 0.95);
  const beads = lv * s5(C.flareP - Math.max(1e-4, C.flareBeads), C.flareP, p);
  return beads + (1 - lv) * bump2(p, C.flareP, C.flareRise, C.flareFall);
}

/**
 * All channels are pure functions of p (and reduced motion), so any interruption/reversal is continuous.
 * See CURVES for the story.
 */
export function computeChannels(s: ToggleState, out: Channels): Channels {
  const C = CURVES;
  const p = clamp(Number.isFinite(s.p) ? s.p : 0);

  // Eclipse morph: crescent → (umbra slides over, ring closes) → hairline ring held → totality → sun emerges.
  out.eclipse = RING_SET * s5(C.umbraStart, C.ringSet, p) + (0.5 - RING_SET) * s5(C.ringSet, C.totalityStart, p) + 0.5 * s5(C.totalityEnd, C.sunFull, p);

  // Baily's beads → diamond ring (→light); the light gathers into the bead and snaps off (→dark).
  out.flare = flareEnvelope(p) * (s.reducedMotion ? C.flareReduced : 1);

  // Light front radius: bursts out of the knob behind the diamond, then decelerates into the far corners.
  const wc = 1 - cruise(ramp(C.waveStart, C.waveEnd, p), C.waveEaseIn, 1e-4);
  const burst = clamp(C.waveBurst);
  out.wave = clamp(1 - burst * wc * wc * wc - (1 - burst) * Math.pow(wc, clamp(C.waveTail, 0.2, 1)));

  // Global palette mix lags the front slightly (it is a function of the front radius).
  out.theme = s5(C.themeFrom, C.themeTo, out.wave);

  // Rays unfurl once the disc is out.
  out.rays = s5(C.raysStart, C.raysEnd, p);

  // Stars fade as day spreads (spatial masking by themeField happens in the shaders).
  out.stars = 1 - s5(C.starsFrom, C.starsTo, out.wave);

  // Celestial emissive envelope: corona builds toward totality, incandescent through the bead and the emerging
  // sun, then cools to the ink glyph as daylight fills the world (→dark: the ink sun warms as dusk closes in).
  out.glow = s5(C.glowFrom, C.glowTo, p) * (1 - Math.pow(ramp(C.glowCoolFrom, 1, out.wave), Math.max(0.5, C.glowCoolPow)));

  // Transition activity.
  out.energy = Math.pow(Math.max(0, Math.sin(Math.PI * p)), C.energyPow);
  return out;
}

/**
 * Knob rest pose for a given p (direction independent → continuous reversals). 0 = right/dark, 1 = left/light.
 * Monotonic non-decreasing (strictly increasing on (knobStart, knobEnd)) so the controller can invert it by
 * bisection. Two monotone cubic halves meet at the track centre (knobCentre, 0.5) with a reduced slope, so the knob
 * glides in, drifts across the centre while the eclipse is held, then carries the light out to the sun slot.
 */
export function knobPose(p: number): number {
  const C = CURVES;
  const x = clamp(Number.isFinite(p) ? p : 0);
  const s = clamp(C.knobStart, 0, 0.45);
  const e = clamp(C.knobEnd, 0.55, 1);
  if (x <= s) return 0;
  if (x >= e) return 1;
  const c = clamp(C.knobCentre, s + 0.05, e - 0.05);
  const secL = 0.5 / (c - s);
  const secR = 0.5 / (e - c);
  const mc = (1 - clamp(C.knobHold, 0, 0.95)) * 1.5 * (1 / (e - s));
  const edge = Math.max(0, C.knobEdge);
  if (x < c) return hermite(s, 0, limitSlope(edge, secL), c, 0.5, limitSlope(mc, secL), x);
  return hermite(c, 0.5, limitSlope(mc, secR), e, 1, limitSlope(edge, secR), x);
}

/**
 * Where the knob spring is pulled to: the rest pose a moment ahead along the motion (TIMING.knobLead × pVel), so the
 * spring's lag is cancelled while moving (the knob leaves the instant p does) but its overshoot survives when p
 * decelerates into a slot. Equals knobPose(p) at rest.
 */
export function knobTarget(p: number, pVel: number): number {
  const v = Number.isFinite(pVel) ? pVel : 0;
  return knobPose(p + v * TIMING.knobLead);
}

// ───────────────────────────────────────────── timeline (p dynamics) ─────────────────────────────────────────────

/** Sub-step for integrating the timeline (and anything that follows p within a frame), s. */
export const TIMELINE_SUBSTEP = 1 / 600;

/** Geometric blend (equal ratios per unit of t): pace changes decelerate like friction, never abruptly. */
function gmix(a: number, b: number, t: number): number {
  return a * Math.pow(b / a, t);
}

/**
 * Choreographed speed of the story at p (p/s, > 0, direction independent): glide → held breath across the full
 * ring (CURVES.holdFrom … holdTo) → the light half. Both directions spend the same time in every phase.
 * `rush` (0..1) lifts the hold toward the light pace — the controller sets it when the user reverses mid-flight, so
 * changing your mind during totality doesn't replay the whole held breath.
 */
export function paceAt(p: number, rush = 0): number {
  const T = TIMING;
  const C = CURVES;
  const x = clamp(Number.isFinite(p) ? p : 0);
  const glide = Math.max(0.05, T.paceGlide);
  const out = Math.max(0.05, T.paceOut);
  const hold = gmix(Math.max(0.02, T.paceHold), out, clamp(rush));
  const into = s5(C.holdFrom - Math.max(1e-3, T.holdEaseIn), C.holdFrom, x);
  const leave = s5(C.holdTo, C.holdTo + Math.max(1e-3, T.holdEaseOut), x);
  return gmix(gmix(glide, hold, into), out, leave);
}

/**
 * dpVel/dt of the paced timeline for state (p, v) heading to `target`. A velocity servo (TIMING.accel, thrust-limited
 * by maxAccel, reading the pace slightly ahead) makes p take up the story pace; it hands over to a critically damped
 * landing spring (landOmega) as soon as p closes in on the target as fast as that spring's own approach (v ≈ ω·Δ) —
 * or is within a hair of it — so p eases onto the target without overshoot from any pace and rests there. Reduced
 * motion: a plain critically damped spring (reducedOmega) — quick, no hold. `rush`: see paceAt.
 */
export function timelineAccel(p: number, v: number, target: number, reduced = false, rush = 0): number {
  const T = TIMING;
  const d = target - p;
  if (reduced) {
    const w = T.reducedOmega;
    return w * w * d - 2 * w * v;
  }
  const wl = Math.max(0.5, T.landOmega);
  const land = wl * wl * d - 2 * wl * v;
  const dir = d >= 0 ? 1 : -1;
  // Approach ratio: closing speed over the landing spring's critical approach speed from here.
  const ad = Math.abs(d);
  const r = (v * dir) / (wl * Math.max(ad, 1e-5));
  const k = Math.max(s5(T.landEngage - 0.15, T.landEngage + 0.15, r), 1 - s5(0.002, 0.006, ad));
  if (k >= 1) return land;
  const amax = Math.max(0.5, T.maxAccel);
  const servo = clamp(T.accel * (dir * paceAt(p + v * T.paceLead, rush) - v), -amax, amax);
  return servo + (land - servo) * k;
}

/**
 * Advances the timeline state by one sub-step `h` (≤ TIMELINE_SUBSTEP; semi-implicit Euler), clamping p to [0, 1].
 * Callers that also integrate something following p (e.g. the knob spring) interleave it per sub-step.
 */
export function timelineSubstep(st: { p: number; v: number }, target: number, h: number, reduced = false, rush = 0): void {
  st.v += timelineAccel(st.p, st.v, target, reduced, rush) * h;
  st.p += st.v * h;
  if (st.p > 1) {
    st.p = 1;
    if (st.v > 0) st.v = 0;
  } else if (st.p < 0) {
    st.p = 0;
    if (st.v < 0) st.v = 0;
  }
}

/** Advances the timeline by `dt` seconds in TIMELINE_SUBSTEP sub-steps (frame-rate independent, deterministic). */
export function stepTimeline(st: { p: number; v: number }, target: number, dt: number, reduced = false, rush = 0): void {
  if (!(dt > 0)) return;
  const n = Math.max(1, Math.ceil(dt / TIMELINE_SUBSTEP));
  const h = dt / n;
  for (let i = 0; i < n; i++) timelineSubstep(st, target, h, reduced, rush);
}

/**
 * The timeline and the knob spring, interleaved per sub-step — exactly what the controller integrates — for drivers
 * that run without it (core fallback driver, no-WebGL page, offline audio renders). The knob spring chases
 * knobTarget(p, pVel); reduced motion makes it critically damped.
 */
export function stepStory(st: { p: number; v: number; k: number; kv: number }, target: number, dt: number, reduced = false, rush = 0): void {
  if (!(dt > 0)) return;
  const n = Math.max(1, Math.ceil(dt / TIMELINE_SUBSTEP));
  const h = dt / n;
  const w = TIMING.knobOmega;
  const z = reduced ? 1 : TIMING.knobZeta;
  for (let i = 0; i < n; i++) {
    timelineSubstep(st, target, h, reduced, rush);
    st.kv += (-2 * z * w * st.kv - w * w * (st.k - knobTarget(st.p, st.v))) * h;
    st.k += st.kv * h;
  }
}

/**
 * Rush to apply after a toggle (0..1): 1 when the user reverses a transition in flight before, during or just after
 * the held window (the way back would replay the held breath they have just seen), else 0. Callers decay it with
 * RUSH_DECAY and pass it to the timeline; a toggle from rest, or late in a transition, gets the full story.
 */
export function rushOnToggle(p: number, pVel: number, target: number): number {
  const C = CURVES;
  const T = TIMING;
  if (!(Math.abs(pVel) > 0.05) || pVel * (target - p) >= 0) return 0;
  const margin = 0.15;
  return pVel > 0 ? (p < C.holdTo + T.holdEaseOut + margin ? 1 : 0) : p > C.holdFrom - T.holdEaseIn - margin ? 1 : 0;
}
/** Exponential decay rate of the rush (1/s). */
export const RUSH_DECAY = 1.4;

/** Labelled p-space landmarks of the current curves (debug plot / tooling only). */
export function choreoMarks(): { p: number; label: string }[] {
  const C = CURVES;
  return [
    { p: C.knobStart, label: 'knob leaves' },
    { p: C.umbraStart, label: 'umbra' },
    { p: C.holdFrom, label: 'hold' },
    { p: C.ringSet, label: 'ring set' },
    { p: C.knobCentre, label: 'centre' },
    { p: C.totalityStart, label: 'totality' },
    { p: C.flareP, label: 'diamond' },
    { p: C.totalityEnd, label: 'sun' },
    { p: C.raysStart, label: 'rays' },
    { p: C.knobEnd, label: 'knob lands' },
  ];
}