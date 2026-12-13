import type { Layout, ToggleState } from './types';
import { clamp } from './util/math';

/**
 * Liquid knob shape shared by every module (track icon coverage, shadows, caustics, celestial, glass).
 * Owned by the knob module author: internals may change, the signature must not.
 * Sets L.knobSize, L.knobRadius and L.knobCenter from L.knobX and the state.
 *
 * Model (toggle-local units; deterministic for a given input sequence):
 *  - strain e : horizontal stretch (sx = 1 + e). Follows a velocity stretch through an under-damped spring
 *               (≈6 Hz) so abrupt changes ring like jelly; squash impulse when the knob docks into a slot.
 *  - slosh  σ : signed asymmetry (+ → the +x side is fuller). Velocity gives a blunt leading edge and a
 *               tapered tail; acceleration sloshes the mass backwards (launch) / forwards (braking).
 *  - walls    : if the knob would leave the track, its leading edge is soft-clamped and the lost width is
 *               converted into height (area preserving): it compresses against the track end.
 *  - radius   : the reference knob is a near-stadium, so knobRadius ≈ 1.18 × DIM.knobR (≈0.73 at rest, ≈ the
 *               half height); everything that draws sdRoundBox(uKnobSize/2, uKnobRadius) matches the glass.
 * knobSize / knobCenter / knobRadius stay a plain rounded box (what every other module draws); the
 * asymmetry is exported separately through `knobLiquid` for the glass shader
 * (glass silhouette: y' = y / (1 + taper·s(u)), u = clamp(x / (knobSize.x/2), −1, 1), s(u) = u·(1.5 − 0.5u²),
 * relative to knobCenter — a smooth S-curve with zero slope at the ends, so the outline never kinks).
 *  - braking  : when the knob decelerates, the liquid keeps going and compresses along the motion (strongest when
 *               it docks into a slot), then rings through the strain spring: a visible squash + damped wobble.
 */
export interface KnobLiquid {
  /** Signed asymmetry: + → the +x half is taller/fuller (leading-edge bulge when moving right). ≈ ±0.07. */
  taper: number;
  /** Current horizontal strain (sx − 1). */
  strain: number;
  /** Horizontal speed (toggle units / s). */
  speed: number;
  /** Signed horizontal velocity (toggle units / s, + = moving right). */
  velX: number;
  /** 0..1 envelope that spikes when the knob docks into a slot or presses against a track end, then decays. */
  impact: number;
}

export const knobLiquid: KnobLiquid = { taper: 0, strain: 0, speed: 0, velX: 0, impact: 0 };

/** Tunables (the knob module registers them as tweaks). */
export const KNOB_LIQUID = {
  /** Strain per unit of speed (toggle units / s). */
  stretchPerSpeed: 0.035,
  maxStretch: 0.2,
  /** Strain spring (horizontal jelly mode). */
  strainHz: 6.4,
  strainZeta: 0.16,
  /** Slosh spring (asymmetry mode). */
  sloshHz: 4.2,
  sloshZeta: 0.22,
  /** Asymmetry per unit of speed (blunt front / tapered tail). */
  taperPerSpeed: 0.012,
  /** Asymmetry per unit of acceleration (mass lags on launch, surges on braking). */
  taperPerAccel: 0.0016,
  maxTaper: 0.055,
  /** Braking squash: strain per unit of deceleration (units/s²) — the liquid mass keeps going and compresses. */
  brakeSquash: 0.0036,
  /** …at most this much (strain). */
  maxSquash: 0.095,
  /** Share of the braking squash away from the slots (the knob decelerates into the eclipse hold by itself). */
  brakeMid: 0.3,
  /** Docking: extra squash impulse for a full-speed transit (≈3 units/s), released as a short impulse. */
  dockSquash: 0.03,
  /** Docking: peak asymmetry surge toward the slot end. */
  dockSurge: 0.022,
  /** Distance of the knob parameter (0..1) from its end at which the knob "docks". */
  dockZone: 0.06,
  /** Area preservation exponent for height vs. width. */
  volume: 0.62,
  /** Press squash (wider + shorter). */
  pressX: 0.035,
  pressY: 0.065,
  /** Soft wall smoothing (units). */
  wallSoft: 0.05,
  /** Corner radius relative to the contract's DIM.knobR (0.62): the reference knob is a near-stadium (r ≈ 0.73). */
  radiusScale: 1.18,
  /** Master switch for dynamic deformation (reduced motion forces it off). */
  enabled: 1,
};

const sim = {
  e: 0,
  ev: 0,
  s: 0,
  sv: 0,
  lastX: Number.NaN,
  lastVx: 0,
  accel: 0,
  /** Smoothed deceleration (units/s², ≥ 0). */
  decel: 0,
  peak: 0,
  inDock: true,
  impact: 0,
  /** Pending impulses (velocity still to be injected; spread over ~35 ms so the onset is smooth). */
  kickE: 0,
  kickS: 0,
};

/** Polynomial smooth min (k > 0). */
function smin(a: number, b: number, k: number): number {
  const h = Math.max(k - Math.abs(a - b), 0) / k;
  return Math.min(a, b) - h * h * k * 0.25;
}

/** Damped spring step toward `target` (+ external acceleration) with semi-implicit Euler sub-steps. */
function step(x: number, v: number, target: number, hz: number, zeta: number, force: number, dt: number): [number, number] {
  const w = 2 * Math.PI * hz;
  const n = Math.max(1, Math.ceil(dt / (1 / 480)));
  const h = dt / n;
  for (let i = 0; i < n; i++) {
    const a = -w * w * (x - target) - 2 * zeta * w * v + force;
    v += a * h;
    x += v * h;
  }
  return [x, v];
}

/** Forget the simulation history (next update re-seeds at equilibrium). */
export function resetKnobShape(): void {
  sim.e = sim.ev = sim.s = sim.sv = 0;
  sim.lastX = Number.NaN;
  sim.lastVx = sim.accel = sim.decel = sim.peak = sim.impact = sim.kickE = sim.kickS = 0;
  sim.inDock = true;
}

export function updateKnobShape(L: Layout, s: ToggleState, dt: number): void {
  const d = L.dims;
  const P = KNOB_LIQUID;
  const travel = Math.max(1e-3, L.knobTravel);
  const motion = s.reducedMotion ? 0 : P.enabled;
  // Knob parameter 0 (right) … 1 (left) → x velocity in units/s (+ = right).
  const vx = -s.knobVel * 2 * travel;
  const speed = Math.abs(vx);

  // Teleports (capture stills, instant theme changes, first frame): re-seed the simulation at equilibrium.
  const jump = Number.isFinite(sim.lastX) ? Math.abs(L.knobX - sim.lastX) : Infinity;
  const teleport = jump > Math.max(0.2, speed * Math.max(dt, 1 / 60) * 2.5 + 0.06);
  let eTarget = Math.min(speed * P.stretchPerSpeed, P.maxStretch) * motion;
  const sTarget = clamp(vx * P.taperPerSpeed, -P.maxTaper, P.maxTaper) * motion;

  if (teleport) {
    sim.e = eTarget;
    sim.ev = 0;
    sim.s = sTarget;
    sim.sv = 0;
    sim.accel = 0;
    sim.decel = 0;
    sim.lastVx = vx;
    sim.peak = speed;
    sim.impact = 0;
    sim.kickE = 0;
    sim.kickS = 0;
    sim.inDock = Math.min(s.knob, 1 - s.knob) < P.dockZone;
  } else if (dt > 0) {
    // Smoothed acceleration (units/s²).
    const aRaw = (vx - sim.lastVx) / dt;
    sim.accel += (aRaw - sim.accel) * (1 - Math.exp(-40 * dt));
    // Braking (speed falling): the liquid keeps going and compresses along the motion — strongest when docking.
    const dRaw = Math.max(0, (Math.abs(sim.lastVx) - speed) / dt);
    sim.decel += (dRaw - sim.decel) * (1 - Math.exp(-35 * dt));
    sim.lastVx = vx;
    const endDist = Math.min(s.knob, 1 - s.knob);
    const nearEnd = 1 - clamp((endDist - 0.02) / 0.22);
    const brakeGain = P.brakeMid + (1 - P.brakeMid) * nearEnd * nearEnd * (3 - 2 * nearEnd);
    eTarget -= Math.min(sim.decel * P.brakeSquash * brakeGain, P.maxSquash) * motion;

    // Peak speed of the current transit (decays slowly so a long drag doesn't keep a stale peak).
    sim.peak = Math.max(speed, sim.peak * Math.exp(-0.6 * dt));

    // Docking into a slot: entering the end zone while heading into it → squash impulse + forward surge.
    const distEnd = Math.min(s.knob, 1 - s.knob);
    const inDock = distEnd < P.dockZone;
    const headingIn = (s.knob > 0.5 && s.knobVel > 0) || (s.knob < 0.5 && s.knobVel < 0);
    if (inDock && !sim.inDock && headingIn && sim.peak > 0.25) {
      const k = Math.min(sim.peak / 3, 1.2) * motion;
      // Peak displacement of an impulsively started damped oscillator ≈ v0 / ω.
      sim.kickE -= P.dockSquash * k * 2 * Math.PI * P.strainHz;
      sim.kickS += Math.sign(vx || 1) * P.dockSurge * k * 2 * Math.PI * P.sloshHz;
      sim.impact = Math.min(1, sim.impact + 0.8 * k);
      sim.peak *= 0.3;
    }
    sim.inDock = inDock;
    const inject = 1 - Math.exp(-dt / 0.035);
    sim.ev += sim.kickE * inject;
    sim.kickE -= sim.kickE * inject;
    sim.sv += sim.kickS * inject;
    sim.kickS -= sim.kickS * inject;

    // Springs.
    [sim.e, sim.ev] = step(sim.e, sim.ev, eTarget, P.strainHz, P.strainZeta, 0, dt);
    const sForce = -sim.accel * P.taperPerAccel * motion * Math.pow(2 * Math.PI * P.sloshHz, 2);
    [sim.s, sim.sv] = step(sim.s, sim.sv, sTarget, P.sloshHz, P.sloshZeta, sForce, dt);
    sim.impact *= Math.exp(-3.2 * dt);
    if (!motion) {
      sim.e = 0;
      sim.ev = 0;
      sim.s = 0;
      sim.sv = 0;
    }
  }
  sim.lastX = L.knobX;

  const e = clamp(sim.e, -0.16, P.maxStretch + 0.06);
  const taper = clamp(sim.s, -P.maxTaper, P.maxTaper);

  // Base size: strain (area-preserving-ish) + press squash.
  const press = clamp(s.press);
  const pressK = s.reducedMotion ? 0.5 : 1;
  let sx = (1 + e) * (1 + P.pressX * press * pressK);
  let sy = Math.pow(1 + e, -P.volume) * (1 - P.pressY * press * pressK);
  let w = d.knobW * sx;

  // Soft walls: keep the knob inside the track; compress against the end instead of penetrating it.
  const lim = d.trackW / 2 - d.inset * 0.55;
  let xr = L.knobX + w / 2;
  let xl = L.knobX - w / 2;
  xr = smin(xr, lim, P.wallSoft);
  xl = -smin(-xl, lim, P.wallSoft);
  const minW = d.knobW * 0.72;
  if (xr - xl < minW) {
    const c = (xr + xl) / 2;
    xr = c + minW / 2;
    xl = c - minW / 2;
  }
  const w2 = xr - xl;
  if (w2 < w - 1e-6) {
    const squeeze = w / w2;
    sy *= Math.pow(squeeze, P.volume);
    sim.impact = Math.max(sim.impact, clamp((squeeze - 1) * 6));
  }
  w = w2;
  sx = w / d.knobW;
  // Height limit: stay inside the track with a hairline gap.
  const h = Math.min(d.knobH * sy, d.trackH - d.inset * 0.7);

  L.knobSize.set(w, h);
  L.knobRadius = Math.min(d.knobR * P.radiusScale * Math.sqrt(sy * Math.min(sx, 1.05)), h * 0.5 * 0.985, w * 0.5);
  L.knobCenter.set((xr + xl) / 2, 0);

  knobLiquid.taper = taper;
  knobLiquid.strain = sx - 1;
  knobLiquid.speed = speed;
  knobLiquid.velX = vx;
  knobLiquid.impact = sim.impact;
}