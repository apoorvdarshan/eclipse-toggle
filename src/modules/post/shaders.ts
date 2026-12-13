/**
 * GLSL for the post module ("the lens"). Everything before FINAL_FRAG's tone-mapping step is linear HDR.
 * All function names are prefixed (ec*) so they never collide with three's injected chunks.
 */
import { GLSL_COMMON, GLSL_SHARED_UNIFORMS } from '../../core/glsl/common';

export const SHARED = GLSL_SHARED_UNIFORMS + GLSL_COMMON;

/** Soft-knee threshold (Unity-style, on the max channel so saturated highlights keep their hue). */
const GLSL_KNEE = /* glsl */ `
vec3 ecExcess(vec3 c, float thr, float kneeRatio) {
  float knee = max(thr * kneeRatio, 1e-3);
  float br = max(c.r, max(c.g, c.b));
  float rq = clamp(br - thr + knee, 0.0, 2.0 * knee);
  rq = rq * rq / (4.0 * knee);
  return c * (max(rq, br - thr) / max(br, 1e-4));
}
`;

/** Per-pixel theme (0 dark .. 1 light) from the low-res theme-field target, or a constant at rest. */
const GLSL_THEME = /* glsl */ `
uniform sampler2D tTheme;
uniform float uThemeMode;   // 0: constant, 1: sample tTheme
uniform float uThemeConst;
vec2 ecThemeFront(vec2 uv) {
  if (uThemeMode < 0.5) return vec2(uThemeConst, 0.0);
  return texture2D(tTheme, uv).rg;
}
`;

/** Shared light-front field, evaluated once per frame at 1/8 resolution while the front is moving. */
export const THEME_FRAG = /* glsl */ `
${SHARED}
varying vec2 vUv;
void main() {
  float th, fr;
  themeField(vUv, th, fr);
  gl_FragColor = vec4(th, fr, 0.0, 1.0);
}
`;

/** Full → half resolution: 13-tap (Jimenez 2014) downsample with per-tap soft threshold and a softened Karis average. */
export const PREFILTER_FRAG = /* glsl */ `
${GLSL_KNEE}
${GLSL_THEME}
uniform sampler2D tSrc;
uniform vec2 uTexel;        // 1 / source size
uniform vec2 uThreshold;    // x: dark, y: light
uniform float uKneeRatio;
uniform float uClampMax;
uniform float uKarisRef;
varying vec2 vUv;

float gThr;
vec3 tapT(vec2 uv) {
  vec3 c = texture2D(tSrc, uv).rgb;
  c = min(max(c, vec3(0.0)), vec3(uClampMax)); // also scrubs NaN/Inf so they can never spread through the chain
  return ecExcess(c, gThr, uKneeRatio);
}
float kw(vec3 c) { return 1.0 / (1.0 + dot(c, vec3(0.2126, 0.7152, 0.0722)) / uKarisRef); }

void main() {
  gThr = mix(uThreshold.x, uThreshold.y, ecThemeFront(vUv).x);
  vec2 t = uTexel;
#ifndef PRE13
  // 4 bilinear taps = 4x4 box, each weighted by the softened Karis average.
  vec3 q0 = tapT(vUv + t * vec2(-1.0, 1.0));
  vec3 q1 = tapT(vUv + t * vec2(1.0, 1.0));
  vec3 q2 = tapT(vUv + t * vec2(-1.0, -1.0));
  vec3 q3 = tapT(vUv + t * vec2(1.0, -1.0));
  float k0 = kw(q0), k1 = kw(q1), k2 = kw(q2), k3 = kw(q3);
  gl_FragColor = vec4((q0 * k0 + q1 * k1 + q2 * k2 + q3 * k3) / (k0 + k1 + k2 + k3), 1.0);
#else
  vec3 a = tapT(vUv + t * vec2(-2.0, 2.0));
  vec3 b = tapT(vUv + t * vec2(0.0, 2.0));
  vec3 c = tapT(vUv + t * vec2(2.0, 2.0));
  vec3 d = tapT(vUv + t * vec2(-2.0, 0.0));
  vec3 e = tapT(vUv);
  vec3 f = tapT(vUv + t * vec2(2.0, 0.0));
  vec3 g = tapT(vUv + t * vec2(-2.0, -2.0));
  vec3 h = tapT(vUv + t * vec2(0.0, -2.0));
  vec3 i = tapT(vUv + t * vec2(2.0, -2.0));
  vec3 j = tapT(vUv + t * vec2(-1.0, 1.0));
  vec3 k = tapT(vUv + t * vec2(1.0, 1.0));
  vec3 l = tapT(vUv + t * vec2(-1.0, -1.0));
  vec3 m = tapT(vUv + t * vec2(1.0, -1.0));
  vec3 g0 = (a + b + d + e) * 0.25;
  vec3 g1 = (b + c + e + f) * 0.25;
  vec3 g2 = (d + e + g + h) * 0.25;
  vec3 g3 = (e + f + h + i) * 0.25;
  vec3 g4 = (j + k + l + m) * 0.25;
  float w0 = 0.125 * kw(g0);
  float w1 = 0.125 * kw(g1);
  float w2 = 0.125 * kw(g2);
  float w3 = 0.125 * kw(g3);
  float w4 = 0.5 * kw(g4);
  vec3 o = (g0 * w0 + g1 * w1 + g2 * w2 + g3 * w3 + g4 * w4) / (w0 + w1 + w2 + w3 + w4);
  gl_FragColor = vec4(o, 1.0);
#endif
}
`;

/** Mip i → i+1: 13-tap downsample (no aliasing / pulsing of thin highlights). */
export const DOWN_FRAG = /* glsl */ `
uniform sampler2D tSrc;
uniform vec2 uTexel;
varying vec2 vUv;
void main() {
  vec2 t = uTexel;
  vec3 a = texture2D(tSrc, vUv + t * vec2(-2.0, 2.0)).rgb;
  vec3 b = texture2D(tSrc, vUv + t * vec2(0.0, 2.0)).rgb;
  vec3 c = texture2D(tSrc, vUv + t * vec2(2.0, 2.0)).rgb;
  vec3 d = texture2D(tSrc, vUv + t * vec2(-2.0, 0.0)).rgb;
  vec3 e = texture2D(tSrc, vUv).rgb;
  vec3 f = texture2D(tSrc, vUv + t * vec2(2.0, 0.0)).rgb;
  vec3 g = texture2D(tSrc, vUv + t * vec2(-2.0, -2.0)).rgb;
  vec3 h = texture2D(tSrc, vUv + t * vec2(0.0, -2.0)).rgb;
  vec3 i = texture2D(tSrc, vUv + t * vec2(2.0, -2.0)).rgb;
  vec3 j = texture2D(tSrc, vUv + t * vec2(-1.0, 1.0)).rgb;
  vec3 k = texture2D(tSrc, vUv + t * vec2(1.0, 1.0)).rgb;
  vec3 l = texture2D(tSrc, vUv + t * vec2(-1.0, -1.0)).rgb;
  vec3 m = texture2D(tSrc, vUv + t * vec2(1.0, -1.0)).rgb;
  vec3 o = e * 0.125 + (a + c + g + i) * 0.03125 + (b + d + f + h) * 0.0625 + (j + k + l + m) * 0.125;
  gl_FragColor = vec4(o, 1.0);
}
`;

/** Upsample: 3x3 tent of the coarser level, blended with this level (normalised: weights sum to 1). */
export const UP_FRAG = /* glsl */ `
uniform sampler2D tLow;
uniform sampler2D tHigh;
uniform vec2 uTexel;     // 1 / low size
uniform float uRadius;
uniform float uScatter;
varying vec2 vUv;
void main() {
#ifndef UP9
  // 4 bilinear taps at ±½ texel ≈ the 3x3 tent (1-2-1), less than half the fetches.
  vec2 h = uTexel * (0.5 * uRadius);
  vec3 s = (texture2D(tLow, vUv + vec2(-h.x, -h.y)).rgb + texture2D(tLow, vUv + vec2(h.x, -h.y)).rgb
          + texture2D(tLow, vUv + vec2(-h.x, h.y)).rgb + texture2D(tLow, vUv + vec2(h.x, h.y)).rgb) * 0.25;
#else
  vec2 d = uTexel * uRadius;
  vec3 s = texture2D(tLow, vUv).rgb * 4.0;
  s += (texture2D(tLow, vUv + vec2(-d.x, 0.0)).rgb + texture2D(tLow, vUv + vec2(d.x, 0.0)).rgb
      + texture2D(tLow, vUv + vec2(0.0, -d.y)).rgb + texture2D(tLow, vUv + vec2(0.0, d.y)).rgb) * 2.0;
  s += texture2D(tLow, vUv + vec2(-d.x, -d.y)).rgb + texture2D(tLow, vUv + vec2(d.x, -d.y)).rgb
     + texture2D(tLow, vUv + vec2(-d.x, d.y)).rgb + texture2D(tLow, vUv + vec2(d.x, d.y)).rgb;
  s *= 1.0 / 16.0;
#endif
  vec3 hi = texture2D(tHigh, vUv).rgb;
  gl_FragColor = vec4(mix(hi, s, uScatter), 1.0);
}
`;

/**
 * Anamorphic streak source: full-res scene → (W/16 × H/4), a 16×4 box built from 16 bilinear taps with a per-tap
 * high threshold, so only the very brightest light near the celestial body (the diamond bead) feeds the streak and it
 * runs exactly through it. The corona ring (a few × threshold) stays out.
 */
export const STREAK_DOWN_FRAG = /* glsl */ `
${SHARED}
uniform sampler2D tSrc;
uniform vec2 uTexel;       // 1 / source (full-res) size
uniform float uThresh;     // linear HDR (max channel)
uniform float uComp;       // soft compression knee: the streak's look no longer depends on how blinding the bead is
uniform float uMaskR;      // px (main buffer) around the knob centre
varying vec2 vUv;
vec3 hot(vec2 uv) {
  vec3 c = min(max(texture2D(tSrc, uv).rgb, vec3(0.0)), vec3(256.0));
  float br = max(c.r, max(c.g, c.b));
  float ex = max(br - uThresh, 0.0);
  return c * (ex / max(br, 1e-4)) / (1.0 + ex / uComp);
}
void main() {
  vec3 s = vec3(0.0);
  for (int i = 0; i < 8; i++) {
    float x = (float(i) * 2.0 - 7.0) * uTexel.x;
    s += hot(vUv + vec2(x, -uTexel.y)) + hot(vUv + vec2(x, uTexel.y));
  }
  s *= 1.0 / 16.0;
  float dpx = length((vUv - uKnobUV) * uResolution);
  s *= 1.0 - smoothstep(uMaskR * 0.8, uMaskR, dpx);
  gl_FragColor = vec4(s, 1.0);
}
`;

/** Horizontal exponential blur (bright core + long soft tail). */
export const STREAK_BLUR_FRAG = /* glsl */ `
uniform sampler2D tSrc;
uniform vec2 uTexel;
uniform float uStep;    // texels between taps
uniform float uL1;      // core e-folding length (texels)
uniform float uL2;      // tail e-folding length (texels)
varying vec2 vUv;
#define STREAK_TAPS 24
void main() {
  vec3 acc = texture2D(tSrc, vUv).rgb * 1.16;
  float wsum = 1.16;
  // Each tap is a pair of bilinear fetches ±uStep/4 apart: at high resolutions the step exceeds one texel and a
  // one-texel bead would otherwise fall between taps (a dashed streak).
  float h = 0.25 * uStep * uTexel.x;
  for (int i = 1; i <= STREAK_TAPS; i++) {
    float x = float(i) * uStep;
    float w = exp(-x / uL1) + 0.16 * exp(-x / uL2);
    vec2 o = vec2(x * uTexel.x, 0.0);
    vec2 d = vec2(h, 0.0);
    acc += (texture2D(tSrc, vUv + o - d).rgb + texture2D(tSrc, vUv + o + d).rgb
          + texture2D(tSrc, vUv - o - d).rgb + texture2D(tSrc, vUv - o + d).rgb) * (0.5 * w);
    wsum += 2.0 * w;
  }
  gl_FragColor = vec4(acc / wsum, 1.0);
}
`;

/**
 * The diamond-ring burst: screen-space light scattering (GPU Gems 3, ch. 13) toward the bead itself, sampling only
 * the hottest pixels around it (the bead, not the ring). Samples are soft-compressed so the bead cannot become a
 * searchlight beam; the march stops short of the source, so the burst is short by construction. Because every tap
 * of a pixel lies on the same radial line, the fine angular shafts and the fade-in around the bead's core are
 * applied once per pixel.
 */
export const RAYS_FRAG = /* glsl */ `
${SHARED}
uniform sampler2D tSrc;
uniform float uDensity;
uniform float uDecay;
uniform float uMaskR;   // source radius (px)
uniform float uInner;   // output fade-in start (px from the knob centre)
uniform float uOuter;   // output fade-in end (px)
uniform float uThresh;  // extra threshold on the bloom excess
uniform float uComp;    // sample compression knee
uniform float uSeed;
uniform vec2 uBurstUV;  // the bead (screen uv)
varying vec2 vUv;
#define RAY_TAPS 40
void main() {
  vec2 toL = uBurstUV - vUv;
  vec2 stepv = toL * (uDensity / float(RAY_TAPS));
  vec2 p = vUv + stepv * hash12(gl_FragCoord.xy + uSeed);
  float decay = 1.0;
  vec3 acc = vec3(0.0);
  for (int i = 0; i < RAY_TAPS; i++) {
    vec3 s = texture2D(tSrc, p).rgb;
    float br = max(s.r, max(s.g, s.b));
    s *= max(br - uThresh, 0.0) / max(br, 1e-4);
    s *= 1.0 / (1.0 + max(br - uThresh, 0.0) / uComp);
    float dpx = length((p - uBurstUV) * uResolution);
    acc += s * ((1.0 - smoothstep(uMaskR * 0.6, uMaskR, dpx)) * decay);
    decay *= uDecay;
    p += stepv;
  }
  vec2 dc = (vUv - uBurstUV) * uResolution;
  float dl = length(dc);
  vec2 cs = dc / max(dl, 1e-3);
  float shafts = 0.6 * vnoise(cs * 5.5 + 17.0) + 0.4 * vnoise(cs * 13.0 + 5.0);
  shafts = 0.55 + 0.9 * shafts * shafts;
  float ramp = smoothstep(uInner, uOuter, dl);
  gl_FragColor = vec4(acc * (shafts * ramp / float(RAY_TAPS)), 1.0);
}
`;

/** Final: bloom composite, burst, CA, vignette, exposure, tone mapping (AgX | Khronos Neutral), grade, sRGB, grain, dither. */
export const FINAL_FRAG = /* glsl */ `
${SHARED}
${GLSL_KNEE}
${GLSL_THEME}
uniform sampler2D tScene;
uniform sampler2D tBloom;
uniform sampler2D tStreak;
uniform sampler2D tRays;
uniform float uBloomOn;
uniform vec2 uBloomStrength;  // dark, light
uniform vec2 uThreshold;      // dark, light
uniform float uKneeRatio;
uniform float uConserve;
uniform float uBurstOn;
uniform vec3 uStreakColor;    // tint × gain × envelope
uniform vec3 uRaysColor;
uniform float uRaysReach;     // px from the bead: beyond this the rays buffer is ~0
uniform vec2 uBurstUV;        // the bead (screen uv)
uniform float uRaysOn;
uniform vec3 uGlareColor;     // bead glare: tint × gain × envelope
uniform vec3 uGlareShape;     // x core radius (px), y halo radius (px), z shaft contrast
uniform float uCAPx;          // lateral CA at the corners (px)
uniform vec2 uVignette;       // dark, light (mixed by the global theme)
uniform vec2 uExposure;       // dark, light (mixed by the global theme)
uniform float uToneMapper;    // 0 AgX, 1 Khronos PBR Neutral
uniform float uLightNeutral;  // day: blend toward Khronos Neutral in the highlights (global theme; clean pearl, AgX keeps the night's champagne)
uniform vec4 uGradeDark;      // x contrast power, y highlight lift, z highlight tint amount, w saturation
uniform vec4 uGradeLight;
uniform vec3 uHiTintDark;
uniform vec3 uHiTintLight;
uniform float uBlackDark;     // encoded black point (rich blacks) — dark theme
uniform float uGrain;         // amplitude (fraction of full scale)
uniform float uGrainSeed;
uniform float uDitherOffset;
uniform float uDither;
uniform float uDebugView;     // 0 off, 1 HDR false colour, 2 bloom only, 3 burst only
varying vec2 vUv;

vec3 ecFalseColour(float l) {
  // < 0.25 deep blue · < 1 grey ramp · 1–2 cyan · 2–4 green · 4–8 yellow · 8–16 orange · 16–32 red · > 32 magenta
  if (l < 0.25) return vec3(0.0, 0.0, 0.2 + l * 2.0);
  if (l < 1.0) return vec3(l * 0.8);
  if (l < 2.0) return vec3(0.0, 0.8, 0.9);
  if (l < 4.0) return vec3(0.1, 0.85, 0.2);
  if (l < 8.0) return vec3(0.95, 0.9, 0.1);
  if (l < 16.0) return vec3(1.0, 0.55, 0.0);
  if (l < 32.0) return vec3(1.0, 0.1, 0.05);
  return vec3(1.0, 0.0, 1.0);
}

const mat3 EC_SRGB_TO_REC2020 = mat3(
  vec3(0.6274, 0.0691, 0.0164),
  vec3(0.3293, 0.9195, 0.0880),
  vec3(0.0433, 0.0113, 0.8956)
);
const mat3 EC_REC2020_TO_SRGB = mat3(
  vec3(1.6605, -0.1246, -0.0182),
  vec3(-0.5876, 1.1329, -0.1006),
  vec3(-0.0728, -0.0083, 1.1187)
);
vec3 ecAgxContrast(vec3 x) {
  vec3 x2 = x * x;
  vec3 x4 = x2 * x2;
  return 15.5 * x4 * x2 - 40.14 * x4 * x + 31.96 * x4 - 6.868 * x2 * x + 0.4298 * x2 + 0.1191 * x - 0.00232;
}
// Identical to three's AgXToneMapping (Filament / Blender AgX base), minus the exposure uniform.
vec3 ecAgX(vec3 color) {
  const mat3 inset = mat3(
    vec3(0.856627153315983, 0.137318972929847, 0.11189821299995),
    vec3(0.0951212405381588, 0.761241990602591, 0.0767994186031903),
    vec3(0.0482516061458583, 0.101439036467562, 0.811302368396859)
  );
  const mat3 outset = mat3(
    vec3(1.1271005818144368, -0.1413297634984383, -0.14132976349843826),
    vec3(-0.11060664309660323, 1.157823702216272, -0.11060664309660294),
    vec3(-0.016493938717834573, -0.016493938717834257, 1.2519364065950405)
  );
  const float minEv = -12.47393;
  const float maxEv = 4.026069;
  color = EC_SRGB_TO_REC2020 * color;
  color = inset * color;
  color = max(color, 1e-10);
  color = log2(color);
  color = (color - minEv) / (maxEv - minEv);
  color = clamp(color, 0.0, 1.0);
  color = ecAgxContrast(color);
  color = outset * color;
  color = pow(max(vec3(0.0), color), vec3(2.2));
  color = EC_REC2020_TO_SRGB * color;
  return clamp(color, 0.0, 1.0);
}
// Khronos PBR Neutral (same as three's NeutralToneMapping).
vec3 ecNeutral(vec3 color) {
  const float startCompression = 0.8 - 0.04;
  const float desaturation = 0.15;
  float x = min(color.r, min(color.g, color.b));
  float offset = x < 0.08 ? x - 6.25 * x * x : 0.04;
  color -= offset;
  float peak = max(color.r, max(color.g, color.b));
  if (peak < startCompression) return color;
  float d = 1.0 - startCompression;
  float newPeak = 1.0 - d * d / (peak + d - startCompression);
  color *= newPeak / peak;
  float g = 1.0 - 1.0 / (desaturation * (peak - newPeak) + 1.0);
  return mix(color, vec3(newPeak), g);
}
vec3 ecSrgbEncode(vec3 c) {
  c = clamp(c, 0.0, 1.0);
  return mix(pow(c, vec3(0.41666)) * 1.055 - vec3(0.055), c * 12.92, vec3(lessThanEqual(c, vec3(0.0031308))));
}

void main() {
  vec2 uv = vUv;
  // Local light front: only the bloom threshold/strength follow it (pale satin never hazes where it is day).
  // Everything that shapes the tone (curve, exposure, grade, vignette) uses the global theme: one curve per frame,
  // so nothing can seam along the front.
  vec2 tf = ecThemeFront(uv);
  float th = tf.x;
  float thG = saturate(uTheme);

  // Radial coordinate: 0 at the centre … 1 in the corners (aspect-correct).
  vec2 asp = vec2(uAspect, 1.0);
  vec2 dc = (uv - 0.5) * asp;
  float r = length(dc) / length(0.5 * asp);

  // Scene, with a whisper of lateral chromatic aberration toward the corners (≤ ~1 px).
  vec3 col;
  float ca = uCAPx * r * r;
  if (ca > 0.3) {
    vec2 off = normalize((uv - 0.5) * uResolution + 1e-4) * (ca / uResolution);
    col = vec3(texture2D(tScene, uv - off).r, texture2D(tScene, uv).g, texture2D(tScene, uv + off).b);
  } else {
    col = texture2D(tScene, uv).rgb;
  }
  col = max(col, vec3(0.0));
  if (uDebugView > 0.5 && uDebugView < 1.5) {
    vec3 raw = texture2D(tScene, uv).rgb;
    gl_FragColor = vec4(ecFalseColour(max(raw.r, max(raw.g, raw.b))), 1.0);
    return;
  }
  if (uDebugView > 1.5) col = vec3(0.0);

  // Energy-conserving bloom: the scattered fraction of the excess leaves the core and lands in the halo.
  if (uBloomOn > 0.5) {
    vec3 b = texture2D(tBloom, uv).rgb;
    float thr = mix(uThreshold.x, uThreshold.y, th);
    float k = mix(uBloomStrength.x, uBloomStrength.y, th);
    col += uDebugView > 2.5 ? vec3(0.0) : k * (b - (uDebugView > 1.5 ? 0.0 : uConserve) * ecExcess(col, thr, uKneeRatio));
  }

  // Diamond-ring burst (only rendered while the flare is alive): the streak, the bead's glare, optional rays.
  if (uBurstOn > 0.5) {
    col += texture2D(tStreak, uv).rgb * uStreakColor;
    // Bead glare: the lens' point-spread around the brilliant point — a tight core glow and a short soft halo
    // with fine angular shafts (sampled on the unit direction: seamless), centred exactly on the bead.
    if (uGlareColor.r > 1e-4) {
      vec2 gp = (uv - uBurstUV) * uResolution;
      float gd = length(gp);
      vec2 gc = gp / max(gd, 1e-3);
      float sh = 0.62 * vnoise(gc * 7.0 + 31.0) + 0.38 * vnoise(gc * 17.0 + 3.0);
      sh = mix(1.0, 0.25 + 1.5 * sh * sh, uGlareShape.z);
      float hr = gd / uGlareShape.y;
      float glare = 0.9 * exp(-gd / uGlareShape.x) + 0.32 * sh / (1.0 + hr * hr * hr);
      col += uGlareColor * glare;
    }
    if (uRaysOn > 0.5 && length((uv - uBurstUV) * uResolution) < uRaysReach) {
      vec2 rt = 1.5 / (uResolution * 0.25);
      vec3 rays = texture2D(tRays, uv).rgb * 0.4
        + (texture2D(tRays, uv + vec2(rt.x, 0.0)).rgb + texture2D(tRays, uv - vec2(rt.x, 0.0)).rgb
         + texture2D(tRays, uv + vec2(0.0, rt.y)).rgb + texture2D(tRays, uv - vec2(0.0, rt.y)).rgb) * 0.15;
      col += rays * uRaysColor;
    }
  }

  // Vignette: deeper at night, barely there by day.
  float vg = smoothstep(0.18, 1.2, r);
  col *= 1.0 - mix(uVignette.x, uVignette.y, thG) * vg * vg;

  col *= mix(uExposure.x, uExposure.y, thG);

  // One tone curve for the whole frame. AgX everywhere at night (rich toe, champagne highlights that never turn
  // mustard); by day Khronos Neutral is blended into the highlights (pearl/ivory instead of AgX grey). The blend is
  // global (theme channel) and weighted by luminance, so the shadows keep the same AgX toe in both themes: the
  // remaining night is not re-graded while the day spreads, and the curve stays monotonic.
  float nk = uToneMapper > 0.5 ? 1.0 : saturate(uLightNeutral * thG) * smoothstep(0.05, 0.42, luma(col));
  vec3 tm;
  if (nk <= 0.0) tm = ecAgX(col);
  else if (nk >= 1.0) tm = ecNeutral(col);
  else tm = mix(ecAgX(col), ecNeutral(col), nk);
  vec3 s = ecSrgbEncode(tm);

  // Grade (display-encoded space), mixed by the global theme.
  vec4 G = mix(uGradeDark, uGradeLight, thG);
  s = pow(max(s, vec3(0.0)), vec3(G.x));
  float bp = uBlackDark * (1.0 - thG);
  s = max(s - bp, 0.0) / (1.0 - bp);
  s += G.y * s * (1.0 - s);
  float L = luma(s);
  vec3 hiTint = mix(uHiTintDark, uHiTintLight, thG);
  s *= mix(vec3(1.0), hiTint, G.z * smoothstep(0.2, 0.95, L));
  L = luma(s);
  s = clamp(mix(vec3(L), s, G.w), 0.0, 1.0);

  // Film grain: fine, luminance-weighted, re-seeded at 24 Hz (no crawling patterns).
  vec2 px = gl_FragCoord.xy;
  float n = hash13(vec3(px, uGrainSeed)) + hash13(vec3(px + 71.3, uGrainSeed + 19.7)) - 1.0;
  float gw = mix(0.15, 1.0, smoothstep(0.0, 0.3, L)) * (1.0 - 0.55 * smoothstep(0.7, 1.0, L));
  s += n * uGrain * gw;

  // Triangular dither before 8-bit quantisation (IGN pair → no banding in the dark gradients).
  float d = ign(px + uDitherOffset) + ign(px.yx + vec2(23.0, 61.0) + uDitherOffset) - 1.0;
  s += d * (uDither / 255.0);

  gl_FragColor = vec4(s, 1.0);
}
`;