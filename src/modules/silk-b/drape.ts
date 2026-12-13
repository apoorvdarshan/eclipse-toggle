/**
 * silk-b drape: the analytic height field of the satin (forward-mode dual numbers: vec3(value, d/dqx, d/dqy)).
 *
 * Composition space q: y spans the visible frame height at the cloth plane (−1 … 1), the toggle at the origin, scaled
 * with the toggle's size and rotated a little in portrait (module uniforms). Heights use the same units.
 *
 * Two parts, so the per-pixel cost stays small while the normals stay exact:
 * - drapeLow (smooth over ~1 unit, evaluated per vertex and interpolated): the fold coordinate ψ — S-curved fold lines
 *   that rise from the lower left, run calm (nearly level) behind the toggle and sweep up again right of it, with a
 *   slow breathing warp and a gentle convergence toward the right edge — plus the along-fold modulation, a broad soft
 *   undulation and the toggle billow.
 * - drapeFolds (per pixel): rolled folds ("lips") on ψ — rounded crests with steep flanks close to them and long gentle
 *   tails, so light catches near the crests while the cloth between folds stays calm. Exact chain-rule derivatives.
 */
export const DRAPE_GLSL = /* glsl */ `
uniform vec4 uSbDrape;    // breathing: x fold drift, y amplitude swell, z warp phase, w along-fold phase
uniform vec4 uSbRipple;   // toggle billow: xy origin (q), z radius, w amplitude
uniform vec4 uSbRipple2;  // x packet width, y fade radius
uniform vec4 uSbComp;     // x world→q scale, y cos, z sin (rotation), w q→world scale
uniform vec4 uSbFoldA;    // fold lines: x base slope, y S-curve sharpness, z S-curve step height, w hero-crest offset
uniform vec4 uSbFoldC;    // x right inflection, y left inflection distance, z inflections drift with height, w convergence
uniform vec4 uSbUnd;      // broad undulation: x amplitude, y wavelength (ψ), z phase, w along-fold tilt
#ifndef SB_FOLDS
#define SB_FOLDS 4
#endif
uniform vec4 uSbFold[SB_FOLDS];   // per fold: x position (ψ), y amplitude, z width below, w width above
uniform vec4 uSbFoldV[SB_FOLDS];  // per fold: y along-fold amplitude variation, z/w cos/sin of its phase

vec3 dc(float c) { return vec3(c, 0.0, 0.0); }
vec3 dMul(vec3 a, vec3 b) { return vec3(a.x * b.x, a.x * b.yz + a.yz * b.x); }
vec3 dSin(vec3 a) { return vec3(sin(a.x), cos(a.x) * a.yz); }
vec3 dCos(vec3 a) { return vec3(cos(a.x), -sin(a.x) * a.yz); }
vec3 dExp(vec3 a) { float e = exp(a.x); return vec3(e, e * a.yz); }
// tanh via a clamped rational approximation (|err| < 0.003 on the range used; exact limits ±1, smooth slope)
float sbTanh(float x) { float t = clamp(x, -3.0, 3.0); float t2 = t * t; return t * (27.0 + t2) / (27.0 + 9.0 * t2); }
vec3 dTanh(vec3 a) { float t = sbTanh(a.x); return vec3(t, (1.0 - t * t) * a.yz); }
vec3 dSqrt(vec3 a) { float s = sqrt(max(a.x, 1e-8)); return vec3(s, a.yz * (0.5 / s)); }

vec2 sbToComp(vec2 wxy) {
  vec2 p = wxy * uSbComp.x;
  return vec2(uSbComp.y * p.x - uSbComp.z * p.y, uSbComp.z * p.x + uSbComp.y * p.y);
}
/** Composition-space vector → world xy direction (rotation only). */
vec2 sbFromCompDir(vec2 v) { return vec2(uSbComp.y * v.x + uSbComp.z * v.y, -uSbComp.z * v.x + uSbComp.y * v.y); }

// Rolled fold: A·(1 + (s/w)²)^-1.5 with separate widths below/above the crest. Returns (value, d/ds).
vec2 sbLip(float s, float A, float wN, float wP) {
  float w = s > 0.0 ? wP : wN;
  float iw2 = 1.0 / (w * w);
  float iq = 1.0 / (1.0 + s * s * iw2);
  float v = A * iq * sqrt(iq);                  // (1 + s²/w²)^-1.5 without pow()
  return vec2(v, -3.0 * s * iw2 * v * iq);
}

struct DrapeLow { vec3 psi; vec3 aS; vec3 aC; vec3 base; };
DrapeLow drapeLow(vec2 q) {
  DrapeLow L;
  vec3 x = vec3(q.x, 1.0, 0.0);
  vec3 y = vec3(q.y, 0.0, 1.0);
  // S-curved fold lines; the two inflections drift with height so neighbouring folds are not parallel
  vec3 fx = uSbFoldC.z * y;
  vec3 yc = uSbFoldA.x * x
          + uSbFoldA.z * (dTanh(uSbFoldA.y * (x - dc(uSbFoldC.x) - fx)) + dTanh(uSbFoldA.y * (x + dc(uSbFoldC.y) - fx)));
  // slow organic warp of the fold lines (breathing)
  vec3 warp = 0.045 * dSin(1.05 * x + 0.55 * y + dc(uSbDrape.z));
  // the cloth is gathered toward the right edge: folds converge to the right and open out to the left (bounded)
  vec3 conv = dc(1.0) + (uSbFoldC.w * 1.6) * dTanh(x * (1.0 / 1.6));
  L.psi = dMul(y - dc(uSbFoldA.w) - yc - warp, conv);
  // one shared along-fold oscillation; each fold takes its own phase (angle addition: sin(a + p) = sa·cp + ca·sp)
  vec3 s = 0.9 * x + 0.44 * y;
  vec3 a = 1.15 * s + dc(uSbDrape.w);
  L.aS = dSin(a);
  L.aC = dCos(a);
  // broad soft undulation underneath (gentle modelling by day; too gentle to catch the night softboxes)
  L.base = uSbUnd.x * dSin((TAU / uSbUnd.y) * L.psi + uSbUnd.w * s + dc(uSbUnd.z));
  // toggle billow: one broad soft wave rolling outward from behind the knob
  if (uSbRipple.w > 1e-5) {
    vec3 dx = x - dc(uSbRipple.x);
    vec3 dy = y - dc(uSbRipple.y);
    vec3 r = dSqrt(dMul(dx, dx) + dMul(dy, dy) + dc(1e-4));
    vec3 v = (r - dc(uSbRipple.z)) * (1.0 / uSbRipple2.x);
    vec3 env = dExp(-dMul(v, v));
    vec3 fade = dExp(-dMul(r, r) * (1.0 / (uSbRipple2.y * uSbRipple2.y)));
    L.base += uSbRipple.w * dMul(dMul(v, env), fade);
  }
  return L;
}

vec3 drapeFolds(vec3 psi, vec3 aS, vec3 aC) {
  vec3 h = vec3(0.0);
  for (int i = 0; i < SB_FOLDS; i++) {
    vec4 F = uSbFold[i];
    vec4 FV = uSbFoldV[i];
    // amplitude varies along the fold: highlights swell, thin and hand over like real drapery
    vec3 am = dc(1.0) + FV.y * (FV.z * aS + FV.w * aC);
    vec2 lp = sbLip(psi.x - F.x - uSbDrape.x, F.y * uSbDrape.y, F.z, F.w);
    h += dMul(vec3(lp.x, lp.y * psi.yz), am);
  }
  return h;
}

/** Height only (vertex-stage taps). */
float drapeH(vec2 q) {
  DrapeLow L = drapeLow(q);
  return drapeFolds(L.psi, L.aS, L.aC).x + L.base.x;
}
`;
