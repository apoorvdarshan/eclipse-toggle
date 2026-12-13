/**
 * Shared GLSL. Prepend `GLSL_SHARED_UNIFORMS + GLSL_COMMON` to fragment shaders whose material spreads
 * `...ctx.uniforms`. Never redeclare these uniforms. Everything is linear HDR until the output pass.
 */
export const GLSL_SHARED_UNIFORMS = /* glsl */ `
uniform float uTime;
uniform float uDt;
uniform vec2  uResolution;   // main drawing-buffer size (px). Screen uv for sampling targets: gl_FragCoord.xy / uResolution
uniform vec2  uBgResolution; // bg target size (px); bg-layer shaders should use vUv instead
uniform float uAspect;       // width / height
uniform float uP;            // master progress 0 dark .. 1 light
uniform float uTheme;        // global palette mix
uniform float uWave;         // light-front radius (see themeField)
uniform float uEclipse;      // 0 crescent .. 0.5 totality .. 1 sun
uniform float uFlare;        // diamond-ring flash
uniform float uRays;         // sun rays extension
uniform float uStars;        // star/glint visibility
uniform float uGlow;         // celestial emissive envelope
uniform float uEnergy;       // transition activity
uniform float uKnob;         // 0 right/dark .. 1 left/light
uniform float uKnobVel;      // knob velocity (1/s)
uniform float uPress;
uniform float uHover;
uniform float uFocus;
uniform vec2  uPointer;      // NDC, smoothed
uniform vec2  uKnobUV;       // knob centre, screen uv
uniform vec2  uTrackUV;      // track centre, screen uv
uniform vec2  uKnobPx;       // knob centre, drawing-buffer px
uniform float uPxPerUnit;    // drawing-buffer px per toggle-local unit
uniform vec2  uTrackSize;    // toggle-local units (w, h)
uniform float uTrackRadius;
uniform vec2  uKnobCenter;   // toggle-local knob centre (after liquid shape rules)
uniform vec2  uKnobSize;     // toggle-local deformed knob size (w, h)
uniform float uKnobRadius;   // toggle-local knob corner radius
uniform vec3  uKeyDir;       // view-space unit vector toward the key light
uniform vec3  uKeyColor;
uniform vec3  uFillColor;
uniform vec3  uAmbient;
uniform vec3  uRimColor;
uniform vec3  uAccent;
uniform vec3  uInk;
uniform vec3  uGlassTint;
uniform sampler2D tBackground; // bg layer: silk (+ bgScreen), linear HDR, mipmapped, possibly reduced resolution
uniform sampler2D tBackdrop;   // everything under the knob glass, around the knob only (1:1, mipmapped): use backdropUv()
uniform vec4  uBackdropRect;   // screen-uv rect covered by tBackdrop (xy origin, zw size)
`;

export const GLSL_COMMON = /* glsl */ `
#ifndef ECLIPSE_COMMON
#define ECLIPSE_COMMON
#define PI 3.14159265359
#define TAU 6.28318530718

float saturate(float x) { return clamp(x, 0.0, 1.0); }
vec3 saturate(vec3 x) { return clamp(x, 0.0, 1.0); }
float remap01(float x, float a, float b) { return saturate((x - a) / (b - a)); }
float smootherstep(float a, float b, float x) { float t = remap01(x, a, b); return t * t * t * (t * (t * 6.0 - 15.0) + 10.0); }
float bump(float x, float c, float w) { float d = (x - c) / w; return exp(-d * d); }
float luma(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }

// Hashes (Dave Hoskins), no trig.
float hash12(vec2 p) { vec3 p3 = fract(vec3(p.xyx) * 0.1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }
vec2 hash22(vec2 p) { vec3 p3 = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973)); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.xx + p3.yz) * p3.zy); }
float hash13(vec3 p3) { p3 = fract(p3 * 0.1031); p3 += dot(p3, p3.zyx + 31.32); return fract((p3.x + p3.y) * p3.z); }

// Smooth value noise 0..1
float vnoise(vec2 p) {
  vec2 i = floor(p); vec2 f = fract(p);
  vec2 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  float a = hash12(i), b = hash12(i + vec2(1.0, 0.0)), c = hash12(i + vec2(0.0, 1.0)), d = hash12(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

// 2D simplex noise (Ashima / stegu), returns -1..1
vec3 eclipseMod289(vec3 x) { return x - floor(x * (1.0 / 289.0)) * 289.0; }
vec2 eclipseMod289(vec2 x) { return x - floor(x * (1.0 / 289.0)) * 289.0; }
vec3 eclipsePermute(vec3 x) { return eclipseMod289(((x * 34.0) + 10.0) * x); }
float snoise(vec2 v) {
  const vec4 C = vec4(0.211324865405187, 0.366025403784439, -0.577350269189626, 0.024390243902439);
  vec2 i = floor(v + dot(v, C.yy));
  vec2 x0 = v - i + dot(i, C.xx);
  vec2 i1 = (x0.x > x0.y) ? vec2(1.0, 0.0) : vec2(0.0, 1.0);
  vec4 x12 = x0.xyxy + C.xxzz;
  x12.xy -= i1;
  i = eclipseMod289(i);
  vec3 p = eclipsePermute(eclipsePermute(i.y + vec3(0.0, i1.y, 1.0)) + i.x + vec3(0.0, i1.x, 1.0));
  vec3 m = max(0.5 - vec3(dot(x0, x0), dot(x12.xy, x12.xy), dot(x12.zw, x12.zw)), 0.0);
  m = m * m; m = m * m;
  vec3 x = 2.0 * fract(p * C.www) - 1.0;
  vec3 h = abs(x) - 0.5;
  vec3 ox = floor(x + 0.5);
  vec3 a0 = x - ox;
  m *= 1.79284291400159 - 0.85373472095314 * (a0 * a0 + h * h);
  vec3 g;
  g.x = a0.x * x0.x + h.x * x0.y;
  g.yz = a0.yz * x12.xz + h.yz * x12.yw;
  return 130.0 * dot(m, g);
}
float fbm(vec2 p) {
  float s = 0.0, a = 0.5;
  for (int i = 0; i < 4; i++) { s += a * snoise(p); p = mat2(1.6, 1.2, -1.2, 1.6) * p; a *= 0.5; }
  return s;
}

// 2D SDFs (negative inside)
float sdRoundBox(vec2 p, vec2 halfSize, float r) { vec2 q = abs(p) - halfSize + r; return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r; }
float sdStadium(vec2 p, vec2 halfSize) { return sdRoundBox(p, halfSize, min(halfSize.x, halfSize.y)); }
float sdCircle(vec2 p, float r) { return length(p) - r; }
float sdSegment(vec2 p, vec2 a, vec2 b) { vec2 pa = p - a, ba = b - a; float h = clamp(dot(pa, ba) / dot(ba, ba), 0.0, 1.0); return length(pa - ba * h); }
float smin(float a, float b, float k) { float h = max(k - abs(a - b), 0.0) / k; return min(a, b) - h * h * k * 0.25; }

// Interleaved gradient noise (for dithering), px = gl_FragCoord.xy
float ign(vec2 px) { return fract(52.9829189 * fract(dot(px, vec2(0.06711056, 0.00583715)))); }

// Shared radial light front centred on the knob. theme: 0 dark .. 1 light at this screen uv.
// front: 0..1 band at the moving boundary (already scaled by uEnergy). Identical for every module.
void themeField(vec2 uv, out float theme, out float front) {
  vec2 asp = vec2(uAspect, 1.0);
  float d = length((uv - uKnobUV) * asp);
  vec2 far = max(uKnobUV, 1.0 - uKnobUV) * asp;
  float dn = d / max(length(far), 1e-3);
  const float soft = 0.32;
  float R = mix(-0.02, 1.0 + soft + 0.05, uWave);
  theme = 1.0 - smoothstep(R - soft, R, dn);
  front = bump(dn, R - soft * 0.5, soft * 0.4) * uEnergy;
}
float themeAt(vec2 uv) { float t, f; themeField(uv, t, f); return t; }
// Screen uv → tBackdrop uv (the backdrop target holds the knob's neighbourhood only, at the same texel density).
vec2 backdropUv(vec2 uv) { return (uv - uBackdropRect.xy) / uBackdropRect.zw; }
#endif
`;