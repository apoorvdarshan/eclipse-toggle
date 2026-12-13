/**
 * Celestial body shaders: moon ⇄ eclipse ⇄ sun, drawn as one quad under the knob glass.
 * Everything is linear HDR, premultiplied alpha. Prepend GLSL_SHARED_UNIFORMS + GLSL_COMMON to the fragment shader.
 *
 * Story (uEclipse e): 0 crescent moon → 0.5 totality (thin ring + corona, lens dark) → 1 sun.
 *  - The umbra (dark disc) travels on one straight line: from the upper-right bite of the crescent, through the
 *    centre at totality, out to the lower-left. So the diamond ring / first sunlight appears on the upper-right limb.
 *  - The sun is born incandescent at the diamond ring; as daylight fills the world (uGlow cools with the light
 *    front) its light drains out: an ink core spreads from the centre to the rim, then the 8 ink rays slide out
 *    from under the disc and rotate into place. Reverse plays the same path backwards (rays retract, the rim
 *    re-ignites and the light floods back into the disc, the umbra covers it, diamond, totality, crescent).
 */
export const CELESTIAL_VERT = /* glsl */ `
uniform vec2 uMeshCenter;
uniform vec2 uMeshSize;
varying vec2 vLocal;
void main() {
  // Toggle-local coordinates of this fragment (the mesh is a unit plane positioned/scaled to match).
  vLocal = uMeshCenter + position.xy * uMeshSize;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

export const CELESTIAL_FRAG = /* glsl */ `
uniform vec2  uBodyCenter;   // toggle-local centre of the floating body (knob centre + inertia + idle drift)
uniform float uBodyScale;
uniform vec3  uMoonColor;
uniform vec3  uMoonWarm;
uniform vec3  uCool;
uniform vec3  uCoronaColor;
uniform vec3  uPearl;
uniform vec3  uSunColor;
uniform vec3  uSunInkColor;
uniform vec3  uDeepColor;
uniform vec3  uShadowColor;
uniform float uMoonI;
uniform float uRingI;
uniform float uCoronaI;
uniform float uBeadI;
uniform float uSunI;
uniform float uEarthshine;
uniform float uVignette;
uniform float uHalo;
uniform float uDetail;
varying vec2 vLocal;

#define R_MOON  0.216
#define R_SUN   0.124
#define RAY_IN  0.176
#define RAY_OUT 0.260
#define RAY_HW  0.0148
#define RING_W  0.0125

const vec2 NB = vec2(0.69465837, 0.71933980);   // 46°: crescent bite → bead → umbra path (upper-right)
const vec2 EQ = vec2(0.95630476, -0.29237170);  // corona "equator" (-17°), long streamers along it
const float BEAD_OFF[6] = float[6](-0.47, -0.31, -0.16, 0.13, 0.27, 0.41);
const float BEAD_THR[6] = float[6](0.46, 0.27, 0.10, 0.16, 0.34, 0.55);

vec4 over(vec4 dst, vec4 src) { return src + dst * (1.0 - src.a); }
// Coverage of the region d < 0 with a 1-px linear ramp (px = pixel footprint in the same units as d).
float fill(float d, float px) { return clamp(0.5 - d / px, 0.0, 1.0); }
vec2 rot2(vec2 v, float a) { float c = cos(a), s = sin(a); return vec2(c * v.x - s * v.y, s * v.x + c * v.y); }

// Fine, faintly streaming corona around a disc of radius Rd. Returns intensity (unitless, ~1 at the limb).
// Radial filaments = angular noise that barely changes with height; slow drift outward with time.
float coronaField(vec2 dir, float r, float Rd, float px) {
  float s = max(r - Rd, 0.0);
  vec2 td = rot2(dir, s * 0.35);                   // the faintest curvature, like field lines
  float eq = abs(dot(dir, EQ));
  float eq3 = eq * eq * eq;
  float t = uTime * 0.03;
  float n1 = snoise(td * 3.1 + vec2(1.7, -0.3) + vec2(0.0, s * 0.7 - t));
  float n2 = snoise(td * 9.0 + vec2(-2.1, 4.2) + vec2(s * 1.4 - t * 1.3, 0.0));
  float hi = uDetail * (1.0 - smoothstep(0.004, 0.010, px));
  float n3 = hi > 0.001 ? snoise(td * 23.0 + vec2(5.3, 1.1) + vec2(0.0, s * 2.6 - t * 1.9)) : 0.0;
  float fil = max(0.0, 0.5 + 0.27 * n1 + 0.2 * n2 + 0.12 * n3 * hi);
  float inner = exp(-s / 0.009);                   // bright inner corona hugging the limb
  float mid = exp(-s / 0.032) * (0.5 + 0.5 * fil);
  float lam = mix(0.028, 0.07, eq3);               // longer equatorial streamers, short polar brushes
  float outer = exp(-s / lam) * fil * fil * (0.25 + 0.55 * eq3);
  return inner * 0.4 + mid * 0.42 + outer * 0.45;
}

void main() {
  vec2 L = vLocal;
  float px = max(length(fwidth(L)) * 0.70710678, 1e-5);
  float ipx = px / uBodyScale;                 // pixel footprint in body units
  vec2 q = (L - uBodyCenter) / uBodyScale;     // body-relative
  float r = length(q);
  vec2 dir = q / max(r, 1e-5);

  float e = uEclipse;
  float a = saturate(e * 2.0);                 // crescent → ring
  float b = saturate(e * 2.0 - 1.0);           // ring → sun
  float tot = 1.0 - abs(e - 0.5) * 2.0;        // 1 at totality

  // Shared light front at this pixel (dissolves the dark lens from the knob outward).
  float lth, lfront;
  themeField(gl_FragCoord.xy / uResolution, lth, lfront);
  // Heat of the sun: the glow envelope carries it (incandescent through the bead, cools as daylight fills the world).
  float heat = e > 0.5 ? uGlow : 1.0;

  // Knob footprint: the body and everything around it stays inside the lens.
  float dK = sdRoundBox(L - uKnobCenter, uKnobSize * 0.5, uKnobRadius);
  float kMask = 1.0 - smoothstep(-0.16, 0.02, dK);

  // ---------------------------------------------------------------- shapes
  float swell = 0.07 * smoothstep(0.4, 1.0, a) * (1.0 - smoothstep(0.0, 0.5, b));
  float Rm = R_MOON * (1.0 + swell);                     // moon / eclipse disc
  float Rd = mix(Rm, R_SUN, smoothstep(0.08, 0.62, b));  // contracts into the sun glyph disc
  vec2 cu;
  float ru;
  float umbraAlive = 1.0;
  if (e <= 0.5) {
    // T: lit thickness opposite the bite; O: how far the umbra overhangs the limb at the bite (tips open while > 0).
    float T = mix(0.72 * Rm, RING_W, smoothstep(0.0, 1.0, a));
    float O = mix(0.40 * Rm, -RING_W, pow(a, 2.6));
    ru = Rm + 0.5 * (O - T);
    cu = NB * (0.5 * (O + T));
  } else {
    float s = smoothstep(0.0, 0.3, b);
    ru = Rm - RING_W;
    cu = -NB * (s * (Rd + ru + 0.03));
    umbraAlive = 1.0 - smoothstep(0.28, 0.3, b);
  }
  float dD = r - Rd;
  float dU = length(q - cu) - ru;
  float cD = fill(dD, ipx);
  float cU = fill(dU, ipx) * umbraAlive;
  float lit = clamp(cD - cU, 0.0, 1.0);        // crescent / ring / emerging sun
  float hidden = min(cD, cU);                  // the unlit part of the disc
  float dLit = max(dD, -dU * umbraAlive - (1.0 - umbraAlive));
  float hd = max(dLit, 0.0);                   // distance to the lit shape

  vec4 acc = vec4(0.0);

  // ---------------------------------------------------------------- 1. the lens goes dark around totality
  float darkT = e <= 0.5 ? smoothstep(0.45, 0.97, a) : 1.0 - smoothstep(0.02, 0.32, b);
  float kIn = 1.0 - smoothstep(-0.22, 0.02, dK);
  vec2 qe = (L - uKnobCenter) / vec2(0.80, 0.60);
  float radial = exp(-pow(dot(qe, qe), 1.15));
  float vig = uVignette * darkT * kIn * (1.0 - lth) * mix(radial, 1.0, exp(-r * r * 30.0));
  acc = over(acc, vec4(uDeepColor * vig, vig));

  // ---------------------------------------------------------------- 2. corona
  float corAmp = uCoronaI * smoothstep(0.82, 1.0, tot) * smoothstep(0.3, 0.8, uGlow) * (1.0 - lth);
  if (corAmp > 1e-3) {
    float c = coronaField(dir, r, Rd, ipx);
    vec3 cc = mix(uCoronaColor, uPearl, smoothstep(0.0, 0.14, r - Rd));
    float occ = (1.0 - cD) * (1.0 - cU);
    acc = over(acc, vec4(cc * (c * corAmp * occ * kMask), 0.0));
  }

  // ---------------------------------------------------------------- 3. unlit disc: earthshine → silhouette
  float silA = e <= 0.5 ? 0.92 * smoothstep(0.2, 0.95, a) : mix(0.92, 1.0, smoothstep(0.0, 0.1, b));
  float es = uEarthshine * (e <= 0.5 ? mix(1.0, 0.3, smoothstep(0.0, 1.0, a)) : 0.3);
  float limb = smoothstep(-0.03, 0.0, dD);
  vec3 esCol = uCool * (es * (0.6 + 0.5 * limb));
  acc = over(acc, vec4(uShadowColor * silA + esCol, silA) * hidden);

  // ---------------------------------------------------------------- 4. the lit body: colour
  // Moon: pearl, softly dimmer toward the terminator, a whisper of champagne on the western limb, faint maria.
  float termShade = mix(0.8, 1.0, smoothstep(0.0, 0.07, max(dU, 0.0)));
  const vec2 WEST = vec2(-0.94, -0.34);
  float west = smoothstep(-0.2, 1.0, dot(WEST, dir));
  float warm = west * smoothstep(0.3, 1.0, r / Rd);
  float maria = 0.0;
  if (lit > 0.0 && e < 0.5) {
    vec2 mq = q / Rd;
    maria = smoothstep(-0.15, 0.55, fbm(mq * 2.3 + vec2(3.1, 7.7))) * (1.0 - smoothstep(0.55, 1.0, length(mq + vec2(0.18, 0.1))));
  }
  vec3 moonCol = mix(uMoonColor, uMoonWarm, 0.85 * warm + 0.3 * maria) * (termShade * (1.0 - 0.1 * maria) * uMoonI * (1.0 + 0.05 * uHover));
  // Ring of light: the crescent thins into the limb of the hidden sun.
  float ringK = smoothstep(0.55, 1.0, a);
  float ringEdge = smoothstep(0.0, RING_W * 1.2, max(dU, 0.0));
  float beadSide = pow(saturate(dot(dir, NB)), 8.0);
  // Whiter where the photosphere is about to break through (bead side), chromosphere-warm on the far limb.
  float farSide = smoothstep(-0.3, 1.0, dot(dir, -NB));
  vec3 ringCol = mix(uCoronaColor, uPearl, (0.3 + 0.55 * ringEdge) * (1.0 - 0.75 * farSide)) * (uRingI * (1.0 + 0.8 * uFlare * beadSide));
  vec3 col = mix(moonCol, ringCol, ringK);
  // Photosphere of the emerging sun (gentle limb darkening).
  float mu = sqrt(saturate(1.0 - (r * r) / (Rd * Rd)));
  vec3 photo = mix(uCoronaColor, uSunColor, 0.3 + 0.7 * mu) * (uSunI * (0.55 + 0.45 * sqrt(mu)));
  float sunK = smoothstep(0.0, 0.3, b);
  col = mix(col, photo, sunK);
  // Cooling: the light drains out of the sun into the world. The ink core grows from the centre (fading in so it
  // never pops in as a dot) and the rim stays hot the longest — for a moment an annular "ring of fire".
  float inkS = smoothstep(0.12, 0.46, 1.0 - heat);
  float rInk = (Rd + 0.014) * inkS;
  float inkA = smoothstep(0.05, 0.35, inkS);
  float inkEdge = mix(0.016, 0.0035, inkS);
  float inked = inkA * (1.0 - smoothstep(rInk - inkEdge, rInk + inkEdge, r));
  float ember = (1.0 - smoothstep(0.0, 0.016, r - rInk)) * (1.0 - inked) * inkA * (1.0 - inkS);
  float inkCov = lit * inked;
  vec3 hot = mix(col, mix(uCoronaColor, uSunColor, 0.35) * (uSunI * 1.15), ember);
  // ---------------------------------------------------------------- 5. rays unfurl (drawn under the disc)
  if (uRays > 0.001) {
    float ry = uRays;
    float rot = 0.38 * (1.0 - ry) * (1.0 - ry) - 0.045 * sin(PI * ry) * ry;
    float th = atan(q.y, abs(q.x) < 1e-6 ? 1e-6 : q.x) - rot;
    const float SECT = 0.78539816;
    float ta = mod(th + SECT * 0.5, SECT) - SECT * 0.5;
    vec2 rq = vec2(cos(ta), sin(ta)) * r;
    // Each ray slides out from under the disc while it lengthens (and retracts back under it in reverse).
    // Rays wait until the light has drained from most of the disc, then shoot out (retract first in reverse).
    float ext = smoothstep(0.0, 1.0, ry) * smoothstep(0.55, 1.0, inkS);
    float rOut = mix(Rd - 0.012, RAY_OUT, ext);
    float rLen = mix(0.03, RAY_OUT - RAY_IN, smoothstep(0.15, 1.0, ry));
    float hw = RAY_HW * mix(0.8, 1.0, smoothstep(0.0, 0.5, ry));
    float dR = sdSegment(rq, vec2(rOut - rLen, 0.0), vec2(rOut, 0.0)) - hw;
    float cR = fill(dR, ipx) * (1.0 - cU);
    // Rays are drawn in ink wherever the world is already lit (hot rays only read against the dark).
    vec3 rayHot = mix(uCoronaColor, uSunColor, 0.6) * (uSunI * 0.6);
    float rayInk = max(lth, inkS);
    acc = over(acc, vec4(mix(rayHot, uSunInkColor, rayInk), 1.0) * cR);
    inkCov = max(inkCov, cR * rayInk);
  }

  // ---------------------------------------------------------------- 6. the lit body (moon / ring / sun / ink)
  acc = over(acc, vec4(mix(hot, uSunInkColor, inked), 1.0) * lit);

  // ---------------------------------------------------------------- 7. light only where light is (additive)
  vec3 glow = vec3(0.0);
  float moonK = (1.0 - ringK) * (1.0 - step(0.5, e));
  vec3 haloCol = mix(mix(uCool, uMoonColor, 0.5), uMoonWarm, 0.45 * smoothstep(-0.2, 1.0, dot(vec2(-0.94, -0.34), dir)));
  glow += haloCol * (0.05 * uHalo * moonK * exp(-hd / 0.05) * (1.0 - 0.8 * hidden));
  float ringGlow = ringK * (1.0 - sunK) * (0.35 + 0.65 * uGlow);
  glow += mix(uCoronaColor, uPearl, 0.5) * (ringGlow * uHalo * (0.22 * exp(-hd / 0.007) + 0.09 * exp(-hd / 0.03)));
  float sunGlow = sunK * (1.0 - inkS) * uHalo;
  float hdHot = max(hd, rInk - r);
  glow += uCoronaColor * (sunGlow * (0.7 * exp(-hdHot / 0.018) + 0.25 * exp(-hdHot / 0.055))) * (1.0 - hidden);

  // Baily's beads → the diamond.
  float beadGate = e <= 0.5 ? smoothstep(0.88, 1.0, a) : 1.0 - smoothstep(0.0, 0.05, b);
  float diaGate = e <= 0.5 ? smoothstep(0.9, 1.0, a) : 1.0 - smoothstep(0.02, 0.25, b);
  if (uFlare * diaGate > 0.002) {
    float fl = uFlare;
    float baseAng = atan(NB.y, NB.x);
    float beads = 0.0;
    for (int i = 0; i < 6; i++) {
      float an = baseAng + BEAD_OFF[i];
      vec2 bp = vec2(cos(an), sin(an)) * (Rd - RING_W * 0.45);
      float s0 = 0.0042 + 0.0022 * hash12(vec2(float(i), 3.7));
      float sz = max(s0, ipx * 0.8);
      float amp = smoothstep(BEAD_THR[i], BEAD_THR[i] + 0.18, fl) * (1.0 - smoothstep(0.72, 0.97, fl)) * beadGate;
      float d = length(q - bp);
      beads += amp * (s0 * s0) / (sz * sz) * exp(-d * d / (sz * sz));
    }
    vec2 mp = NB * (Rd - RING_W * 0.35);
    float dm = length(q - mp);
    float s0 = 0.0085;
    float sz = max(s0, ipx * 0.9);
    float f2 = fl * fl * diaGate;
    float core = f2 * (s0 * s0) / (sz * sz) * exp(-dm * dm / (sz * sz));
    float halo = f2 * (exp(-dm / 0.006) * 2.5 + exp(-dm / 0.018) * 1.2 + exp(-dm / 0.055) * 0.22);
    glow += mix(uPearl, uSunColor, 0.5) * (uBeadI * (beads * 8.0 + core * 140.0 + halo * 3.0));
  }
  acc = over(acc, vec4(glow * (kMask * (1.0 - inkCov)), 0.0));

  gl_FragColor = acc;
}
`;