import { bump, lerp, smoothstep } from '../../core/util/math';

/** Width of the soft light-front band (normalised distance) — must match `soft` in GLSL themeField(). */
export const FRONT_SOFT = 0.24;

/**
 * How far (normalised distance) the visible satin front may run ahead of this noise-free math: themeField's fbm wobble
 * (±0.085) plus the silk letting light run ahead along crests.
 */
export const FRONT_LEAD = 0.13;

export interface RevealSample {
  /** 0 = still dark at this point … 1 = lit (light theme reached it). */
  t: number;
  /** Like t, but as if the front were FRONT_LEAD further out: > 0 means the visible front may already be here. */
  lead: number;
  /** 0..1 band at the moving edge of the front (already scaled by energy). */
  front: number;
}

/**
 * CPU mirror of the shared GLSL `themeField()` (src/core/glsl/common.ts) without its fbm wobble, so DOM chrome
 * changes colour exactly when the light front painted by the silk reaches it.
 * (u, v): screen uv with origin bottom-left; (knobU, knobV): knob centre in the same space.
 */
export function revealAt(
  u: number,
  v: number,
  knobU: number,
  knobV: number,
  aspect: number,
  wave: number,
  energy: number,
  out: RevealSample,
): RevealSample {
  const d = Math.hypot((u - knobU) * aspect, v - knobV);
  const far = Math.hypot(Math.max(knobU, 1 - knobU) * aspect, Math.max(knobV, 1 - knobV));
  const dn = d / Math.max(far, 1e-3);
  const r = lerp(-0.02, 1 + FRONT_SOFT + 0.15, wave);
  out.t = 1 - smoothstep(r - FRONT_SOFT, r, dn);
  out.lead = 1 - smoothstep(r - FRONT_SOFT, r, dn - FRONT_LEAD);
  out.front = bump(dn, r - FRONT_SOFT * 0.55, FRONT_SOFT * 0.45) * energy;
  return out;
}
