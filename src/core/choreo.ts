import type { Channels, ToggleState } from './types';
import { clamp } from './util/math';

/**
 * Master timing. p is driven toward the target by the controller (critically damped spring with angular
 * frequency `omega`), so it starts from rest, peaks in speed after ~1/omega s and settles softly; reversals keep
 * velocity continuous. With omega 3.2 a transition from rest reaches p ≈ 0.25 @ 0.30 s, 0.47 @ 0.50 s,
 * 0.83 @ 1.0 s, 0.96 @ 1.6 s, 0.99 @ 2.0 s (both directions trace the same time profile, mirrored in p).
 */
export const TIMING = {
  /** Spring angular frequency for p (rad/s). Totality ≈0.40–0.53 s (→light) / ≈0.53–0.67 s (→dark) after the click; light fills the screen ≈1.6 s. */
  omega: 3.2,
  /** Reduced-motion spring (fast, no drama). */
  reducedOmega: 14,
  /** Knob spring following knobPose(p) (≈60 ms of liquid lag). */
  knobOmega: 18,
  knobZeta: 0.55,
  /** Demo mode hold at each end (s). */
  demoHold: 2.2,
};

/**
 * Curve parameters in p-space (0 dark … 1 light). Mutable only so the debug panel can live-tune the story —
 * modules must never read these: read the channels (`f.ch.*` / `u*` uniforms) instead.
 *
 * Story, dark → light (light → dark plays the same path backwards):
 *   0.03          knob leaves the moon slot (anticipation squash comes from `press` before the click)
 *   0.10 – 0.40   the umbra slides over the crescent, thinning it to a hairline ring
 *   0.40 – 0.475  totality: corona, lens interior darkest; the knob lingers at the track centre (≈0.45)
 *   0.472         diamond ring at the end of totality (sharp attack, longer afterglow) — it *leads* the light front
 *   0.455 – 1.0   the light front pours out of the knob (eases out of the knob, then sweeps at a near-constant
 *                 rate in p, so it decelerates in time with the spring: past the track ≈0.77 s, whole screen ≈1.7 s)
 *   0.475 – 0.74  the sun emerges from the bead side;  0.54 – 0.84 its rays unfurl (once the disc is out)
 *   theme         follows the front with a slight lag (a function of the front radius, not of p directly)
 *   glow          builds with the corona as the ring forms, stays incandescent through the bead and the emerging
 *                 sun, cools to the ink glyph as daylight fills the world (→dark: the ink sun warms as dusk closes in)
 *   stars         fade with the spreading day (globally; silk also masks them spatially by themeField)
 */
export const CURVES = {
  /** Knob leaves its dark slot / arrives in its light slot. */
  knobStart: 0.03,
  knobEnd: 0.96,
  /** p at which the knob sits at the track centre (≈ totality, compensating the knob spring lag both ways). */
  knobCentre: 0.45,
  /** 0 = plain S-curve … 0.9 = near stop: how much the knob lingers at the centre during the eclipse. */
  knobHold: 0.6,
  /** Departure/arrival slope (0 = soft ease; >0 = the knob kicks off immediately). */
  knobEdge: 0.5,

  /** Umbra begins to cover the crescent. */
  umbraStart: 0.1,
  /** Totality plateau (eclipse = 0.5). */
  totalityStart: 0.4,
  totalityEnd: 0.475,
  /** Sun fully emerged (eclipse = 1). */
  sunFull: 0.74,

  /** Diamond-ring flash: peak and Gaussian widths before/after the peak. */
  flareP: 0.472,
  flareRise: 0.03,
  flareFall: 0.075,
  /** Flash strength under prefers-reduced-motion. */
  flareReduced: 0.55,

  /** Light front: start/end in p and the ease-in / ease-out fractions of that span. */
  waveStart: 0.455,
  waveEnd: 1.0,
  waveEaseIn: 0.06,
  waveEaseOut: 0.06,

  /** Global theme follows the front: wave range (radius) over which theme goes 0 → 1. */
  themeFrom: 0.1,
  themeTo: 0.62,

  /** Sun rays unfurl. */
  raysStart: 0.54,
  raysEnd: 0.84,

  /** Celestial glow: builds over [glowFrom, glowTo] in p, cools over [glowCoolFrom, glowCoolTo] of the front radius. */
  glowFrom: 0.24,
  glowTo: 0.43,
  glowCoolFrom: 0.12,
  glowCoolTo: 0.8,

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

export function createChannels(): Channels {
  return { theme: 0, wave: 0, eclipse: 0, flare: 0, rays: 0, stars: 1, glow: 0, energy: 0 };
}

/**
 * All channels are pure functions of p (and reduced motion), so any interruption/reversal is continuous.
 * See CURVES for the story.
 */
export function computeChannels(s: ToggleState, out: Channels): Channels {
  const C = CURVES;
  const p = clamp(Number.isFinite(s.p) ? s.p : 0);

  // Eclipse morph: crescent → (umbra slides over) → totality plateau → sun emerges.
  out.eclipse = 0.5 * s5(C.umbraStart, C.totalityStart, p) + 0.5 * s5(C.totalityEnd, C.sunFull, p);

  // Diamond ring: sharp attack, longer afterglow (→light); in reverse the light gathers into the bead and snaps off.
  out.flare = bump2(p, C.flareP, C.flareRise, C.flareFall) * (s.reducedMotion ? C.flareReduced : 1);

  // Light front radius: eases out of the knob right after the bead, then sweeps at constant rate in p.
  out.wave = cruise(ramp(C.waveStart, C.waveEnd, p), C.waveEaseIn, C.waveEaseOut);

  // Global palette mix lags the front slightly (it is a function of the front radius).
  out.theme = s5(C.themeFrom, C.themeTo, out.wave);

  // Rays unfurl once the disc is out.
  out.rays = s5(C.raysStart, C.raysEnd, p);

  // Stars fade as day spreads (spatial masking by themeField happens in the shaders).
  out.stars = 1 - s5(C.starsFrom, C.starsTo, out.wave);

  // Celestial emissive envelope: corona builds toward totality, incandescent through the bead and the emerging
  // sun, then cools to the ink glyph as daylight fills the world (→dark: the ink sun warms as dusk closes in).
  out.glow = s5(C.glowFrom, C.glowTo, p) * (1 - s5(C.glowCoolFrom, C.glowCoolTo, out.wave));

  // Transition activity.
  out.energy = Math.pow(Math.max(0, Math.sin(Math.PI * p)), C.energyPow);
  return out;
}

/**
 * Knob rest pose for a given p (direction independent → continuous reversals). 0 = right/dark, 1 = left/light.
 * Monotonic non-decreasing (strictly increasing on (knobStart, knobEnd)) so the controller can invert it by
 * bisection. Two monotone cubic halves meet at the track centre (knobCentre, 0.5) with a reduced slope, so the knob
 * glides in, lingers at the centre while the eclipse happens, then carries the light out to the sun slot.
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

/** Labelled p-space landmarks of the current curves (debug plot / tooling only). */
export function choreoMarks(): { p: number; label: string }[] {
  const C = CURVES;
  return [
    { p: C.knobStart, label: 'knob leaves' },
    { p: C.umbraStart, label: 'umbra' },
    { p: C.totalityStart, label: 'totality' },
    { p: C.knobCentre, label: 'centre' },
    { p: C.flareP, label: 'diamond' },
    { p: C.totalityEnd, label: 'sun' },
    { p: C.raysStart, label: 'rays' },
    { p: C.knobEnd, label: 'knob lands' },
  ];
}