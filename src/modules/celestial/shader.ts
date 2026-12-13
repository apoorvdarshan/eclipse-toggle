/**
 * Celestial body shaders: moon ⇄ eclipse ⇄ sun, drawn as one quad under the knob glass.
 * Everything is linear HDR, premultiplied alpha. Prepend GLSL_SHARED_UNIFORMS + GLSL_COMMON to the fragment shader.
 *
 * Story (uEclipse e): 0 crescent moon → 0.5 totality (thin ring + corona, lens dark) → 1 sun.
 *  - Crescent phase: the umbra travels on one straight line from the upper-right bite of the crescent to the centre,
 *    thinning the crescent into a hairline ring (totality, fine streaming corona, the lens goes dark).
 *  - Diamond ring (uFlare): Baily's beads along the upper-right limb merge into one brilliant point.
 *  - Egress: the dark lunar disc (a true circle, drawn whole, in front of the sun and the corona) slides off toward
 *    the lower-left. The bead widens into a crescent of sun, the far side of the ring fades as the lunar limb leaves
 *    the sun, then the full disc. Brightness is held so the shapes read; the lens "sky" brightens with the sun.
 *  - Handoff: the disc condenses to the glyph size while 8 rays slide out from under it; as daylight fills the world
 *    (uGlow cools with the light front) the disc's light drains uniformly to ink while the limb and the rays hold
 *    a little gold a moment longer (the lit-edge sun of the reference), then everything settles to the ink glyph.
 *  Reverse plays the same path backwards (gold edges, the disc ignites, rays retract, the moon slides in, the bead
 *  gathers the light and snaps off, totality, the crescent).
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

/** Geometry shared with the CPU side (bead position for the lens burst). Keep in sync with the GLSL defines. */
export const BODY = { R_MOON: 0.216, RING_W: 0.0125, SWELL: 0.07, NB: [0.69465837, 0.7193398] as const };

export const CELESTIAL_FRAG = /* glsl */ `
uniform vec2  uBodyCenter;   // toggle-local centre of the floating body (knob centre + inertia + idle drift)
uniform float uBodyScale;
uniform vec3  uMoonColor;
uniform vec3  uMoonWarm;
uniform vec3  uCool;
uniform vec3  uCoronaColor;
uniform vec3  uPearl;
uniform vec3  uSunColor;
uniform vec3  uSunGold;      // deep champagne gold: young crescent limb, cooling disc, lit edge, warm rays
uniform vec3  uSunEmber;     // tint the disc passes through as its light drains (multiplier)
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
// eclipse-b (0 at the end of totality … 1 sun) at which the moon has slid clear of the sun's disc
#define EGRESS_B 0.32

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
  bool sunPhase = e > 0.5;
  float a = saturate(e * 2.0);                 // crescent → ring
  float b = saturate(e * 2.0 - 1.0);           // ring → sun
  float tot = 1.0 - abs(e - 0.5) * 2.0;        // 1 at totality

  // ---- sun-phase timeline (functions of the channels only) ----
  // g:     egress — the moon slides off the disc (0 at the end of totality → 1 once it has cleared the disc)
  // cond:  the disc condenses from the eclipse size to the glyph disc while the rays unfurl
  // kDisc: incandescence of the disc, 1 white-gold … 0 ink (the heat rides uGlow, which cools with the front);
  //        it cannot cool before the moon has cleared the disc (a cooling sun behind the moon would read as nothing)
  // kRim:  the limb and the rays hold their gold a little longer
  float g = sunPhase ? pow(saturate(b / EGRESS_B), 0.7) : 0.0;
  float cond = smoothstep(0.22, 0.72, b);
  float H = sunPhase ? uGlow : 1.0;
  float kDisc = max(smoothstep(0.66, 0.93, H), 1.0 - smoothstep(0.7, 1.0, g));
  float kRim = max(smoothstep(0.08, 0.5, H), kDisc);
  // Brightness of the gold the edges hold: bright gold while the sun is white-hot (it reads against the dusky lens),
  // a deeper antique gold once the disc has gone to ink and the lens is pale (pale yellow would wash out on cream).
  float edgeI = mix(0.32, 1.0, smoothstep(0.55, 0.95, H));

  // Knob footprint: the body and everything around it stays inside the lens.
  float dK = sdRoundBox(L - uKnobCenter, uKnobSize * 0.5, uKnobRadius);
  float kMask = 1.0 - smoothstep(-0.16, 0.02, dK);

  // ---------------------------------------------------------------- shapes
  float swell = 0.07 * smoothstep(0.4, 1.0, a) * (1.0 - smoothstep(0.0, 0.5, b));
  float Rm = R_MOON * (1.0 + swell);                     // moon / eclipse disc
  float Rd = mix(Rm, R_SUN, cond);                       // condenses into the sun glyph disc
  vec2 cu;
  float ru;
  if (!sunPhase) {
    // T: lit thickness opposite the bite; O: how far the umbra overhangs the limb at the bite (tips open while > 0).
    float T = mix(0.72 * Rm, RING_W, smoothstep(0.0, 1.0, a));
    float O = mix(0.40 * Rm, -RING_W, pow(a, 2.6));
    ru = Rm + 0.5 * (O - T);
    cu = NB * (0.5 * (O + T));
  } else {
    // The lunar disc keeps its totality size and slides straight off toward the lower-left.
    ru = Rm - RING_W;
    cu = -NB * (g * (Rm + ru + 2.0 * RING_W));
  }
  float dD = r - Rd;
  float dU = length(q - cu) - ru;
  float cD = fill(dD, ipx);
  float cU = fill(dU, ipx);
  float lit = clamp(cD - cU, 0.0, 1.0);        // crescent / ring / emerging sun
  // Unlit body: the shadowed part of the moon (crescent phase) / the whole lunar disc in front of the sun (egress),
  // which melts into the daylight once it has slid clear of the disc.
  float moonA = sunPhase ? 1.0 - smoothstep(0.8, 1.0, g) : 1.0;
  float hidden = sunPhase ? cU * moonA : min(cD, cU);
  float dLit = max(dD, -dU);
  float hd = max(dLit, 0.0);                   // distance to the lit shape

  vec4 acc = vec4(0.0);

  // ---------------------------------------------------------------- 1. the lens "sky"
  // Dark through totality; it brightens with the emerging sun (to a dusk while the disc is incandescent, so the
  // sun reads as a light source), and clears as the disc's light drains into the world. Uniform across the lens.
  float darkT = sunPhase ? mix(1.0, 0.93, smoothstep(0.3, 1.0, g)) * pow(kDisc, 1.2) : smoothstep(0.45, 0.97, a);
  float kIn = 1.0 - smoothstep(-0.2, 0.0, dK);
  vec2 qe = (L - uKnobCenter) / vec2(1.0, 0.78);
  float radial = exp(-pow(dot(qe, qe), 1.25));
  float vig = uVignette * darkT * kIn * mix(0.84 + 0.16 * radial, 1.0, exp(-r * r * 30.0));
  acc = over(acc, vec4(uDeepColor * vig, vig));

  // ---------------------------------------------------------------- 2. corona (centred on the sun, behind the moon)
  float corGate = sunPhase ? 1.0 - smoothstep(0.0, 0.55, g) : smoothstep(0.82, 1.0, tot);
  float corAmp = uCoronaI * corGate * smoothstep(0.3, 0.8, uGlow);
  if (corAmp > 1e-3) {
    float c = coronaField(dir, r, Rd, ipx);
    vec3 cc = mix(uCoronaColor, uPearl, smoothstep(0.0, 0.14, r - Rd));
    float occ = (1.0 - cD) * (1.0 - cU);
    acc = over(acc, vec4(cc * (c * corAmp * occ * kMask), 0.0));
  }

  // ---------------------------------------------------------------- 3. unlit body: earthshine → silhouette
  float silA = sunPhase ? mix(0.92, 1.0, smoothstep(0.0, 0.15, g)) : 0.92 * smoothstep(0.2, 0.95, a);
  float es = uEarthshine * (sunPhase ? 0.3 : mix(1.0, 0.3, smoothstep(0.0, 1.0, a)));
  float limb = smoothstep(-0.03, 0.0, sunPhase ? dU : dD);
  vec3 esCol = uCool * (es * (0.6 + 0.5 * limb));
  // In front of the emerging sun the lunar disc is the darkest thing in the frame.
  vec3 silCol = uShadowColor * (sunPhase ? mix(1.0, 0.4, smoothstep(0.0, 0.2, g)) : 1.0);
  acc = over(acc, vec4(silCol * silA + esCol, silA) * hidden);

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
  vec3 moonCol = mix(uMoonColor, uMoonWarm, 0.85 * warm + 0.1 * maria) * (termShade * (1.0 - 0.035 * maria) * uMoonI * (1.0 + 0.05 * uHover));
  // Ring of light: the crescent thins into the limb of the hidden sun.
  float ringK = smoothstep(0.55, 1.0, a);
  float ringEdge = smoothstep(0.0, RING_W * 1.2, max(dU, 0.0));
  float beadSide = pow(saturate(dot(dir, NB)), 8.0);
  // Whiter where the photosphere is about to break through (bead side), chromosphere-warm on the far limb.
  float farSide = smoothstep(-0.3, 1.0, dot(dir, -NB));
  vec3 ringCol = mix(uCoronaColor, uPearl, (0.3 + 0.55 * ringEdge) * (1.0 - 0.75 * farSide)) * (uRingI * (1.0 + 0.8 * uFlare * beadSide));
  vec3 col = mix(moonCol, ringCol, ringK);
  float inkCov = 0.0;
  float sunK = 0.0;
  if (sunPhase) {
    // Photosphere: warm white, gentle limb darkening (the young crescent is mostly limb: golder, calmer), held
    // well below blinding so the crescent's shape reads; it takes over from the ring light as the crescent grows.
    float mu = sqrt(saturate(1.0 - (r * r) / (Rd * Rd)));
    vec3 photo = mix(uSunGold, uSunColor, sqrt(mu)) * (uSunI * (0.16 + 0.84 * pow(mu, 0.85)));
    sunK = smoothstep(0.0, 0.4, g);
    vec3 hot = mix(ringCol, photo, sunK);
    // The light drains out of the disc uniformly (no hot rim around a dark core), like molten gold cooling:
    // white-gold → rich gold → bronze → ink. The hue slides to saturated gold first, the intensity falls faster
    // than the hue, so it never lingers in a pale peach or a muddy brown.
    float kd2 = kDisc * kDisc;
    float lum = max(dot(hot, vec3(0.2126, 0.7152, 0.0722)), 1e-4);
    vec3 emis = mix(uSunEmber * lum, hot, kd2) * (kDisc * kd2);
    col = emis + uSunInkColor * (1.0 - kDisc);
    // The limb holds a hairline of gold a moment longer.
    float rimW = max(0.0075, 1.4 * ipx);
    float rimB = 1.0 - smoothstep(0.4 * rimW, rimW, -dD);
    col += uSunGold * (uSunI * 0.62 * edgeI * kRim * (1.0 - kDisc) * cond) * rimB;
    inkCov = lit * (1.0 - kDisc);
  }

  // ---------------------------------------------------------------- 5. rays unfurl (drawn under the disc)
  if (uRays > 0.001) {
    float ry = uRays;
    float rot = 0.38 * (1.0 - ry) * (1.0 - ry) - 0.045 * sin(PI * ry) * ry;
    float th = atan(q.y, abs(q.x) < 1e-6 ? 1e-6 : q.x) - rot;
    const float SECT = 0.78539816;
    float ta = mod(th + SECT * 0.5, SECT) - SECT * 0.5;
    vec2 rq = vec2(cos(ta), sin(ta)) * r;
    // Each ray is born as a point in the gap beside the disc and draws itself out to its full length while
    // rotating into place (in reverse they shrink back to points and vanish).
    float grow = smoothstep(0.0, 1.0, ry);
    float rc = mix(RAY_IN + 0.016, 0.5 * (RAY_IN + RAY_OUT), grow);
    float halfLen = 0.5 * (RAY_OUT - RAY_IN) * grow;
    float hw = RAY_HW * smoothstep(0.0, 0.3, ry);
    float dR = sdSegment(rq, vec2(rc - halfLen, 0.0), vec2(rc + halfLen, 0.0)) - hw;
    float cR = fill(dR, ipx) * (1.0 - cU * moonA);
    // Warm gold while the sun still glows; a newborn ray carries a spark of the sun's light and cools to ink as
    // it reaches its length (in reverse the retracting rays warm back to gold before they vanish into the disc).
    float rayWarm = max(kRim, 1.0 - smoothstep(0.25, 0.85, ry));
    vec3 rayHot = uSunGold * vec3(1.0, 0.9, 0.7) * (uSunI * 0.55 * edgeI);
    vec3 rayCol = mix(uSunInkColor, rayHot, rayWarm * rayWarm);
    acc = over(acc, vec4(rayCol, 1.0) * cR);
    inkCov = max(inkCov, cR * (1.0 - rayWarm));
  }

  // ---------------------------------------------------------------- 6. the lit body (moon / ring / sun / ink)
  acc = over(acc, vec4(col, 1.0) * lit);

  // ---------------------------------------------------------------- 7. light only where light is (additive)
  vec3 glow = vec3(0.0);
  float moonK = (1.0 - ringK) * (sunPhase ? 0.0 : 1.0);
  vec3 haloCol = mix(mix(uCool, uMoonColor, 0.5), uMoonWarm, 0.45 * smoothstep(-0.2, 1.0, dot(vec2(-0.94, -0.34), dir)));
  glow += haloCol * (0.05 * uHalo * moonK * exp(-hd / 0.05) * (1.0 - 0.8 * hidden));
  float ringGlow = ringK * (1.0 - sunK) * (0.35 + 0.65 * uGlow);
  glow += mix(uCoronaColor, uPearl, 0.5) * (ringGlow * uHalo * (0.22 * exp(-hd / 0.007) + 0.09 * exp(-hd / 0.03))) * (1.0 - 0.85 * hidden * sunK);
  if (sunPhase) {
    // Far side of the ring: the inner corona hugging the lunar limb fades as the limb slides off the sun.
    float sig = max(RING_W * 0.6, ipx * 0.75);
    float outD = max(dU, 0.0);
    float band = exp(-outD * outD / (2.0 * sig * sig)) * smoothstep(-ipx, 0.0, dU);
    float nearSun = exp(-max(dD, 0.0) / 0.022);
    glow += ringCol * (band * nearSun * (1.0 - cD) * smoothstep(0.0, 0.03, g) * (1.0 - smoothstep(0.0, 0.7, g)) * 0.85);
    // Tight aureole while the disc is incandescent, held off the lunar disc so its circle stays crisp.
    float sunGlowK = sunK * kDisc * kDisc * uHalo;
    glow += mix(uSunGold, uSunColor, 0.4) * (sunGlowK * (0.14 * exp(-hd / 0.008) + 0.07 * exp(-hd / 0.03) + 0.02 * exp(-hd / 0.08))) * (1.0 - 0.9 * hidden);
    // Cooled disc: a thin gold glow outlines it while the limb still holds the light.
    float edgeK = kRim * (1.0 - kDisc) * cond;
    glow += uSunGold * (edgeK * edgeI * uSunI * (0.11 * exp(-max(dD, 0.0) / 0.004) + 0.02 * exp(-max(dD, 0.0) / 0.016))) * (1.0 - cD);
  }

  // Baily's beads (as the flare builds) → the diamond (one brilliant point) → it opens into the crescent.
  float beadGate = sunPhase ? 1.0 - smoothstep(0.0, 0.03, g) : smoothstep(0.88, 1.0, a);
  float diaGate = sunPhase ? 1.0 - smoothstep(0.0, 0.42, g) : smoothstep(0.9, 1.0, a);
  if (uFlare * max(beadGate, diaGate) > 0.002) {
    float fl = uFlare;
    float baseAng = atan(NB.y, NB.x);
    float beads = 0.0;
    if (beadGate > 0.0) {
      for (int i = 0; i < 6; i++) {
        float an = baseAng + BEAD_OFF[i];
        vec2 bp = vec2(cos(an), sin(an)) * (Rd - RING_W * 0.45);
        float s0 = 0.0042 + 0.0022 * hash12(vec2(float(i), 3.7));
        float sz = max(s0, ipx * 0.8);
        float amp = smoothstep(BEAD_THR[i], BEAD_THR[i] + 0.18, fl) * (1.0 - smoothstep(0.72, 0.97, fl)) * beadGate;
        float d = length(q - bp);
        beads += amp * (s0 * s0) / (sz * sz) * exp(-d * d / (sz * sz));
      }
    }
    vec2 mp = NB * (Rd - RING_W * 0.35);
    float dm = length(q - mp);
    float s0 = 0.0075;
    float sz = max(s0, ipx * 0.9);
    float f2 = fl * fl * diaGate;
    float core = f2 * (s0 * s0) / (sz * sz) * exp(-dm * dm / (sz * sz));
    // Compact glare only: the lens (post) adds the streak and the brief burst; no broad haze in the glass.
    float halo = f2 * (exp(-dm / 0.0045) * 2.2 + exp(-dm / 0.014) * 0.55 + exp(-dm / 0.04) * 0.06);
    glow += mix(uPearl, uSunColor, 0.5) * (uBeadI * (beads * 8.0 + core * 140.0 + halo * 3.0)) * (1.0 - 0.55 * hidden);
  }
  acc = over(acc, vec4(glow * (kMask * (1.0 - inkCov)), 0.0));

  gl_FragColor = acc;
}
`;