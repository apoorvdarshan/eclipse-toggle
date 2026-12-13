import { bump, lerp, smoothstep } from '../../core/util/math';

/** Width of the soft light-front band (normalised distance) — must match `soft` in GLSL themeField(). */
export const FRONT_SOFT = 0.32;
/** How far past the farthest corner the front radius ends at wave = 1 (`+ 0.05` in GLSL themeField()). */
export const FRONT_OVERSHOOT = 0.05;
/**
 * How far (normalised distance) the visible satin front may run ahead of this math: themeField() itself is
 * noise-free, but the silk lets light run ahead a little along its crests (it samples the field with an offset).
 */
export const FRONT_LEAD = 0.08;

/** Light-front radius for a wave value — identical to `R` in GLSL themeField(). */
export function frontRadius(wave: number): number {
  return lerp(-0.02, 1 + FRONT_SOFT + FRONT_OVERSHOOT, wave);
}

export interface RevealSample {
  /** 0 = still dark at this point … 1 = lit (light theme reached it). */
  t: number;
  /** Like t, but as if the front were FRONT_LEAD further out: > 0 means the visible front may already be here. */
  lead: number;
  /** 0..1 band at the moving edge of the front (already scaled by energy). */
  front: number;
}

/**
 * Exact CPU mirror of the shared GLSL `themeField()` (src/core/glsl/common.ts), so DOM chrome changes colour exactly
 * when the light front painted by the shaders reaches it.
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
  const r = frontRadius(wave);
  out.t = 1 - smoothstep(r - FRONT_SOFT, r, dn);
  out.lead = 1 - smoothstep(r - FRONT_SOFT, r, dn - FRONT_LEAD);
  out.front = bump(dn, r - FRONT_SOFT * 0.5, FRONT_SOFT * 0.4) * energy;
  return out;
}
