/**
 * Silk satin fragment shader body. The module prepends GLSL_SHARED_UNIFORMS + GLSL_COMMON + linear palette constants.
 * Output: linear HDR into the bg target (crest lines/glints may exceed 1.0; rest of the cloth stays ≲ 1).
 *
 * Geometry
 * - Fold coordinate F(p): its iso-lines are the fold lines and the warp threads. Family y = SLOPE·x + Y0 + F·m(x),
 *   m(x) = 1 + KAP·(√((x−x0)²+r²) − (x−x0)) (soft-clamped beyond 16:10): upper lines bend into a V (the crest over the
 *   toggle and the deep valley above it), the base line is the straight lower crest, the folds fan out to the left.
 * - Height = m^0.6 · Σ generalised-Lorentzian lips(F) (sharp crests, one slope peak per side, long gentle tails) with
 *   analytic first/second derivatives (+ flare ripple). Slow breathing warps the lines (periods 23–37 s).
 * Shading
 * - Satin warp lobe: Kajiya–Kay along the thread tangent × visible-cylinder term across the fold (broad sheen + soft
 *   sheen + a sharp crest lobe, specular-anti-aliased from analytic curvature), wrapped diffuse, grazing sheen,
 *   1-D horizon shadows from the crests (vectorised), height/curvature occlusion, a softbox light pool.
 * - Dark: champagne sheen on near-black + faint cool fill. Light: pearl base, warm shading, white crest lines.
 *   Per pixel the two looks blend by the shared light front (themeField, cached at low res by the module, sampled a
 *   little further along the fold on crests so light runs along the ridges) in a gamma-0.6 space.
 * - The sun in the knob: a low point light just above the cloth (falloff stretched along the folds) that pours out at
 *   the diamond ring, rakes warm across the folds at the front (cool and soft at dusk), models the newly lit cloth
 *   while the transition runs, and silvers the fabric as the moon at dusk/dark rest.
 * Detail
 * - Woven fibres: tiling-texture value noise along the iso-lines, mip-blended so threads keep ~1.4 px on screen.
 * - Starlight threads: one hashed metallic micro-facet per weave-aligned cell, a tiny thread along the weave that
 *   flashes when its slowly precessing normal meets a pointer-swung half vector; only on dark cloth, ~150–200 visible.
 */
export const SILK_FRAG = /* glsl */ `
varying vec2 vUv;

uniform float uSilkFoldScale;
uniform float uSilkDepth;
uniform float uSilkSheen;
uniform float uSilkCrest;
uniform float uSilkFibre;
uniform float uSilkGlint;
uniform float uSilkGlintDensity;
uniform float uSilkExpDark;
uniform float uSilkExpLight;
uniform float uSilkBreath;
uniform float uSilkParallax;
uniform vec4  uSilkRipple;   // x radius (screen heights), y amplitude, z width
uniform float uSilkDir;      // 1 = going light (warm front) .. 0 = going dark (cool front)
uniform float uSilkDebug;
uniform float uSilkHush;     // totality hush depth (how far the night cloth dims while the umbra covers the sun)
uniform vec3  uSilkKey;      // the cloth's key light (view space, unit): shared pointer-nudged key swung left and lowered
uniform vec3  uSilkBreathK;  // breathing scalars from the module: x = fold-vertex drift, y/z = fold amplitude swells
uniform sampler2D tSilkNoise; // 256² tiling RGBA value noise (one random value per texel and channel)
uniform sampler2D tSilkTheme; // low-res themeField() (r = theme, g = front), refreshed by the module only while transitioning

// Value noise from the tiling texture: cells at integer coordinates, hardware bilinear between them. The along-thread
// axis (x) gets a smoothstep warp so streaks stay C1 along their length. ch selects an independent channel.
float silkTex(vec2 c, vec4 ch) {
  vec2 i = floor(c);
  vec2 f = c - i;
  f.x = f.x * f.x * (3.0 - 2.0 * f.x);
  return dot(texture2D(tSilkNoise, (i + f + 0.5) * (1.0 / 256.0)), ch);
}

const float SLOPE = 0.34;
const float Y0 = -0.33;
const float KAP = 1.16;
const float R0 = 0.20;

struct SilkField { float F; vec2 dF; float m; float dm; float u; };

SilkField silkField(vec2 p, float t) {
  SilkField f;
  float br = uSilkBreath;
  float x0 = -0.12 + uSilkBreathK.x;
  float dx = p.x - x0;
  float q = sqrt(dx * dx + R0 * R0);
  float V0 = q - dx;
  float dV0 = dx / q - 1.0;
  // soft-clamp the fan beyond the 16:10 frame so ultrawide screens don't get warp-speed streaks
  float sc = max(V0 - 1.1, 0.0);
  float V = V0 - 0.6 * sc * sc / (1.0 + sc);
  float dV = dV0 * (1.0 - 0.6 * (sc * sc + 2.0 * sc) / ((1.0 + sc) * (1.0 + sc)));
  f.m = 1.0 + KAP * V;
  f.dm = KAP * dV;
  // breathing: slow, tiny undulation of the fold lines (periods 29 s / 37 s)
  float a1 = p.x * 1.7 - p.y * 0.6 + t * (TAU / 29.0);
  float a2 = p.x * 2.9 + p.y * 2.1 + t * (TAU / 37.0) + 1.3;
  float w  = br * (0.0065 * sin(a1) + 0.0040 * sin(a2));
  float wx = br * (0.0065 * 1.7 * cos(a1) + 0.0040 * 2.9 * cos(a2));
  float wy = br * (-0.0065 * 0.6 * cos(a1) + 0.0040 * 2.1 * cos(a2));
  f.F = (p.y + w - SLOPE * p.x - Y0) / f.m;
  f.dF = vec2((wx - SLOPE - f.F * f.dm) / f.m, (1.0 + wy) / f.m);
  f.u = dot(p, vec2(0.947, 0.322));
  return f;
}

// Fold lip centred at c: a generalised Lorentzian A·(1 + (s/w)²)^-k on each side (−F side: wN,kN; +F side: wP,kP).
// Sharp crest (curvature −2kA/w²), a single slope peak per side (no doubled highlight lines) and long gentle tails,
// so the cloth keeps undulating between folds. Returns (h, dh/dF, d2h/dF2).
vec3 silkLip(float F, float c, float A, float wN, float kN, float wP, float kP) {
  float s = F - c;
  bool pos = s > 0.0;
  float w = pos ? wP : wN;
  float k = pos ? kP : kN;
  float iw2 = 1.0 / (w * w);
  float q = 1.0 + s * s * iw2;
  float hq = A * pow(q, -k);
  float d1 = -2.0 * k * s * iw2 * hq / q;
  float d2 = (-2.0 * k * iw2 + 4.0 * k * (k + 1.0) * s * s * iw2 * iw2 / q) * hq / q;
  return vec3(hq, d1, d2);
}

// Fold profile across the folds (F) with gentle variation along them (u). Returns (h, dh/dF, d2h/dF2)
// and the crest positions/heights used for the horizon shadows.
vec3 silkProfile(float F, float u, float x, float t, out vec4 crestF, out vec4 crestH) {
  float b1 = uSilkBreathK.y;                         // slow amplitude swells (breathing), computed by the module
  float b2 = uSilkBreathK.z;
  // gentle variation along the folds from three incommensurate waves
  float s1 = sin(u * 2.3 + 0.7);
  float s2 = sin(u * 1.6 + 2.0);
  float s3 = sin(u * 2.9 + 1.3);
  // D: low crest in the bottom-right corner
  float cD = -0.30 + 0.02 * s3;
  float aD = 0.045 * (0.8 + 0.2 * s2);
  // A: lower fold, sharp lip; its broad light-facing face runs up toward the toggle
  float cA = 0.0 + 0.015 * s1;
  float aA = 0.090 * b1 * (0.85 + 0.15 * s3);
  // E: soft broad crest behind the toggle
  float cE = 0.30 + 0.012 * s2;
  float aE = 0.030 * b2;
  // B: the V crest just above the toggle; broad panel below it, steeper drop into the valley
  float cB = 0.45 + 0.010 * s3;
  float aB = 0.130 * b2 * (0.92 + 0.08 * s1);
  // C: far fold beyond the deep valley
  float cC = 0.66 + 0.012 * s2;
  float aC = 0.100 * b1;
  vec3 h = vec3(0.0);
  h += silkLip(F, cD, aD, 0.050, 1.5, 0.090, 1.0);
  h += silkLip(F, cA, aA, 0.046, 1.6, 0.060, 0.65);
  h += silkLip(F, cE, aE, 0.150, 1.0, 0.150, 1.0);
  h += silkLip(F, cB, aB, 0.055, 0.60, 0.040, 1.8);
  h += silkLip(F, cC, aC, 0.060, 1.5, 0.120, 1.0);
  crestF = vec4(cA, cB, cC, cE);
  crestH = vec4(aA, aB, aC, aE);
  return h;
}

// Woven fibres along the fold lines. v = across coordinate (F), dP = |grad F| (F units per screen-height unit),
// pxP = screen-height units per bg pixel. Mip-blended so the thread width stays ~constant on screen.
float silkFibres(float u, float v, float dP, float pxP) {
  float wP = 0.0015;                          // thread cell width in screen-height units (~1.35 px at 900 px)
  float kStar = 1.0 / max(wP * dP, 1e-5);     // desired cells per F unit
  float L = log2(kStar / 64.0);
  float Li = floor(L);
  float Lf = L - Li;
  float kA = 64.0 * exp2(Li);
  float kB = kA * 2.0;
  float wA = 1.0 - Lf;
  float nrm = inversesqrt(wA * wA + Lf * Lf);
  // fine streaks of finite length (each octave level uses its own offset → seamless level changes)
  const vec4 R = vec4(1.0, 0.0, 0.0, 0.0), G = vec4(0.0, 1.0, 0.0, 0.0), B = vec4(0.0, 0.0, 1.0, 0.0), A = vec4(0.0, 0.0, 0.0, 1.0);
  float fA = silkTex(vec2(u * 16.0 + Li * 13.7, v * kA), R);
  float fB = silkTex(vec2(u * 16.0 + (Li + 1.0) * 13.7, v * kB), R);
  float fine = ((fA - 0.5) * wA + (fB - 0.5) * Lf) * nrm;
  // longer, slightly wider strands
  float sA = silkTex(vec2(u * 4.5 + Li * 7.3 + 40.0, v * kA * 0.5), G);
  float sB = silkTex(vec2(u * 4.5 + (Li + 1.0) * 7.3 + 40.0, v * kB * 0.5), G);
  float strand = (sA * wA + sB * Lf) * nrm * (wA + Lf) / max(wA + Lf, 1e-3);
  float bright = smoothstep(0.70, 0.95, strand);
  // finer octave, visible only when pixels are small enough (high DPR)
  float k2 = kStar * 2.2;
  float a2 = 1.0 - smoothstep(0.30, 0.60, k2 * dP * pxP);
  float n2 = silkTex(vec2(u * 30.0 + 7.1, v * k2), B) - 0.5;
  // slow density bands
  float n0 = silkTex(vec2(u * 1.3 + 3.3, v * kStar * 0.04), A) - 0.5;
  float a1 = 1.0 - smoothstep(0.55, 1.0, pxP / wP);   // fade threads if the target is very low-res
  return 0.5 + 0.14 * n0 + a1 * (0.40 * fine + 0.10 * (strand - 0.5) + 0.16 * bright) + 0.28 * a2 * n2;
}

// Starlight threads: sparse metallic micro-facets woven into the satin. One facet per cell (cells aligned with the
// threads), elongated along the thread; it flashes when its slowly precessing normal meets the half vector Hg.
vec3 silkGlints(vec2 p, vec2 t2, vec3 N, vec3 T, vec3 B, vec3 Hg, float pxP, float t) {
  float cs = 0.0165 / max(uSilkGlintDensity, 0.25);
  vec2 csz = vec2(cs * 1.6, cs / 1.6);         // cells elongated along the weave, so threads fit inside them
  vec2 ax = vec2(0.947, 0.322);
  vec2 g = vec2(dot(p, ax), p.y - SLOPE * p.x) / csz;
  vec2 id = floor(g);
  vec2 r1 = hash22(id + 11.7);
  vec2 d = (g - id - 0.3 - 0.4 * r1) * csz;    // offset from the facet centre (kept 30% away from cell edges)
  float sB0 = max(0.00062, 0.6 * pxP);
  float sTmax = min(sB0 * 5.4, 0.3 * csz.x / 2.45);
  if (dot(d, d) > 6.0 * sTmax * sTmax) return vec3(0.0);   // beyond the longest possible thread
  vec2 r2 = hash22(id + 47.3);
  float r3 = hash12(id + 91.1);
  vec2 tl = vec2(dot(t2, ax), dot(t2, vec2(-ax.y, ax.x)));
  float dT = d.x * tl.x + d.y * tl.y;
  float dB = -d.x * tl.y + d.y * tl.x;
  float sB = sB0 * (0.75 + 0.5 * r2.y);
  float sT = min(sB * (2.6 + 2.8 * r2.x), sTmax);
  float shape = exp(-(dT * dT) / (sT * sT) - (dB * dB) / (sB * sB));
  if (shape < 0.003) return vec3(0.0);
  // facet normal: random tilt around the macro normal, precessing slowly (twinkle)
  float ph = TAU * r3 * 7.0;
  vec2 tilt = (r2 * 2.0 - 1.0) * 0.34 + 0.045 * vec2(sin(t * 0.61 + ph), cos(t * 0.47 + ph * 1.3));
  vec3 Nf = normalize(N + T * tilt.x + B * tilt.y);
  float al = max(dot(Nf, Hg), 0.0);
  float lobe = exp((al - 1.0) * 520.0);
  vec3 tint = mix(vec3(1.0, 0.85, 0.64), vec3(0.88, 0.93, 1.0), step(0.7, r1.x));
  return tint * (lobe * shape * (0.22 + 1.5 * r3 * r3 * r3));
}

void main() {
  float t = uTime;
  vec2 P0 = (vUv - 0.5) * vec2(uAspect, 1.0);             // screen-height units, centred
  vec2 P = P0 - uPointer * (0.006 * uSilkParallax);       // the cloth sits behind the toggle: tiny parallax
  float fs = max(uSilkFoldScale, 0.2);
  vec2 p = P / fs;
  float pxP = 1.0 / max(uBgResolution.y, 1.0);           // screen-height units per bg pixel
  float pxp = pxP / fs;

  // ---------------- geometry ----------------
  SilkField fd = silkField(p, t);
  vec4 crestF, crestH;
  vec3 prof = silkProfile(fd.F, fd.u, p.x, t, crestF, crestH);

  // fan amplitude: wider folds on the left stand a little taller
  float am = pow(fd.m, 0.6);
  float dam = 0.6 * am / fd.m * fd.dm;

  float h = am * prof.x;
  vec2 dh = am * prof.y * fd.dF + vec2(dam * prof.x, 0.0);
  float gF2 = dot(fd.dF, fd.dF);
  float gF = sqrt(gF2);
  float curv = am * prof.z * gF2;                        // across-fold curvature (+ concave)

  // calmer cloth behind the toggle; no crest streak behind the knob rest slots
  vec2 trk = (uTrackUV - 0.5) * vec2(uAspect, 1.0);
  float ppu = uPxPerUnit / max(uResolution.y, 1.0);      // screen-height units per toggle unit
  vec2 trkHalf = vec2(2.0, 0.86) * ppu;
  float sdT = sdStadium(P0 - trk, trkHalf);
  float calm = 1.0 - smoothstep(-0.25 * trkHalf.y, 0.9 * trkHalf.y, sdT);
  vec2 kHalf = vec2(0.97, 0.74) * ppu;
  vec2 kOff = vec2(0.91 * ppu, 0.0);
  float sdK = min(sdRoundBox(P0 - trk + kOff, kHalf, 0.62 * ppu), sdRoundBox(P0 - trk - kOff, kHalf, 0.62 * ppu));
  float knobCalm = 1.0 - smoothstep(-0.2 * kHalf.y, 0.5 * kHalf.y, sdK);

  // flare ripple: one soft wave packet (leading crest + trailing trough) travelling outward from the knob
  vec2 kp = (uKnobUV - 0.5) * vec2(uAspect, 1.0);
  if (uSilkRipple.y > 1e-4) {
    vec2 dk = P0 - kp;
    float dd = length(dk) + 1e-5;
    float w = uSilkRipple.z;
    float x = (dd - uSilkRipple.x) / w;
    float env = uSilkRipple.y * (1.0 - smoothstep(0.2, 1.2, dd)) * smoothstep(0.0, 0.1, dd) * 0.018;
    float g = exp(-x * x);
    h += env * x * g;
    dh += env * (1.0 - 2.0 * x * x) * g / w * (dk / dd);
  }

  float depth = uSilkDepth * mix(1.0, 0.75, calm);
  vec3 N = normalize(vec3(-dh * depth, 1.0));

  // ---------------- theme field ----------------
  float hn = saturate(h / 0.12);
  vec2 t2 = normalize(vec2(fd.dF.y, -fd.dF.x));           // thread / fold direction
  float th, fr;
  if (uWave <= 0.0) { th = 0.0; fr = 0.0; }
  else if (uWave >= 1.0 && uEnergy < 1e-3) { th = 1.0; fr = 0.0; }
  else {
    // light runs ahead along the ridges: crests read the shared front a little further along the fold toward the knob
    vec2 toKn = kp - P0;
    float dkn = length(toKn) + 1e-4;
    float along = dot(t2, toKn / dkn);                    // continuous: fades where the fold is perpendicular
    float reach = 0.06 * smoothstep(0.25, 0.95, hn) * smoothstep(0.0, 0.25, dkn);
    vec2 tf = texture2D(tSilkTheme, vUv + along * t2 * reach / vec2(uAspect, 1.0)).rg;   // = themeField(uv)
    th = tf.x;
    fr = tf.y;
  }
  float thB = saturate(th + (hn - 0.42) * 1.3 * th * (1.0 - th));   // crests turn a little earlier in the band
  thB = smoothstep(0.03, 0.97, thB);                                // a decisive ramp across the band, not a smoky haze

  // ---------------- frames ----------------
  vec3 V = normalize(vec3(-P0 * 0.22, 1.0));              // mild perspective
  vec3 L = uSilkKey;
  vec3 H = normalize(L + V);
  vec3 T = normalize(vec3(t2, dot(t2, dh * depth)));
  vec3 Bv = normalize(cross(N, T));

  float fib = silkFibres(fd.u, fd.F, gF / fs, pxP);
  float fibC = (fib - 0.5) * uSilkFibre;
  vec3 Nm = normalize(N + Bv * fibC * 0.06);

  float NoL = dot(Nm, L);
  float NoV = max(dot(Nm, V), 1e-3);

  // satin warp lobe: Kajiya–Kay along the threads × visible-cylinder term across the fold
  float TdH = dot(T, H);
  float sTH2 = max(1.0 - TdH * TdH, 1e-4);
  vec3 Nc = (H - TdH * T) * inversesqrt(sTH2);
  float cyl = max(dot(Nm, Nc), 0.0);
  float alongS = sTH2 * sTH2;                            // sin^4
  float alongB = alongS * sTH2;                          // sin^6: broad along the threads
  float kpx = abs(curv) * depth * pxp;                   // specular AA: per-pixel normal spread widens the sharp lobe
  float qS = 1.0 / (1.0 / 260.0 + 0.6 * kpx * kpx);
  float c2 = cyl * cyl, c4 = c2 * c2, c8 = c4 * c4, c16 = c8 * c8;
  float broad = alongB * c16 * c8 * c2;                  // cyl^26
  float soft = alongB * c8;
  float sharp = alongS * pow(cyl, qS);
  float gv = 1.0 - NoV;
  float sheenG = (gv * gv) * (gv * gv);

  // 1-D horizon shadows: crests between the pixel and the light shade it (A, B, C, E at once)
  vec2 nF = fd.dF / max(gF, 1e-4);
  float across = dot(L.xy, nF);                          // + : light comes from the +F side
  float tanE = L.z / max(abs(across), 0.05);
  vec4 dist4 = (crestF - fd.F) * (fs / max(gF, 1e-4)) * sign(across);   // > 0 when the crest lies toward the light
  vec4 over4 = (am * crestH - h) * fs - dist4 * tanE;
  vec4 pen4 = 0.003 + 0.20 * max(dist4, 0.0);
  vec4 o4 = 1.0 - smoothstep(-pen4, pen4, over4) * step(0.002, dist4) * smoothstep(0.0, 0.2, abs(across));
  float vis = o4.x * o4.y * o4.z * o4.w;
  float ao = mix(0.12, 1.0, smoothstep(-0.004, 0.075, h)) * (1.0 - 0.4 * smoothstep(8.0, 80.0, curv));
  float wrapD = saturate((NoL + 0.25) / 1.25);
  float diff = wrapD * wrapD;
  // light pool: the key is a large softbox aimed up-left of the toggle
  float pool = 1.0 - 0.68 * smoothstep(0.1, 1.1, length((P0 - vec2(-0.26, 0.12)) * vec2(0.70, 1.0)));

  float sheenK = uSilkSheen * mix(1.0, 0.75, calm);
  float crestK = uSilkCrest * mix(1.0, 0.5, calm) * (1.0 - 0.75 * knobCalm);
  float fibS = 1.0 + 1.1 * fibC;

  // ---------------- totality hush ----------------
  // As the umbra closes the night world dims (only the corona and the starlight threads are left), held through
  // totality; the diamond bead relights it. Gated by the eclipse geometry and the flare channel, so it plays the
  // same path backwards (dusk → bead snaps off → hush → the crescent's light returns).
  float hush = smoothstep(0.30, 0.49, uEclipse) * (1.0 - smoothstep(0.497, 0.51, uEclipse)) * (1.0 - uFlare);

  // ---------------- the sun (or moon) in the knob: a low point light just above the cloth ----------------
  float gl = uGlow * 0.9 * (1.0 - 0.7 * hush) + uFlare * 2.4;
  float moonGate = 1.0 - smoothstep(0.3, 0.6, uEclipse);
  float rakeK = 0.0, sheenKn = 0.0, crestKn = 0.0, glowLobe = 0.0, dFold2 = 1.0;
  if (uEnergy > 1e-3 || gl > 1e-3 || (thB < 1.0 && moonGate > 0.0)) {
    vec2 toK = kp - P0;
    float aT = dot(toK, t2);
    float aN = dot(toK, vec2(-t2.y, t2.x));
    dFold2 = aT * aT * 0.30 + aN * aN;                   // stretched along the folds: light pours along them
    vec3 Lk = normalize(vec3(toK, 0.10));                // rakes low far from the knob, overhead near it
    rakeK = saturate(dot(Nm, Lk));
    vec3 Hk = normalize(Lk + V);
    float TdHk = dot(T, Hk);
    float sk2 = max(1.0 - TdHk * TdHk, 1e-4);
    float cylK = max(dot(Nm, (Hk - TdHk * T) * inversesqrt(sk2)), 0.0);
    float k2 = cylK * cylK, k4 = k2 * k2;
    float sk4 = sk2 * sk2;
    sheenKn = sk4 * k4 * k4 * k4 * k2;                   // cyl^14
    glowLobe = sk4 * k4 * cylK;                          // cyl^5
    crestKn = sk4 * pow(cylK, min(qS, 120.0));
  }
  const vec3 sunWarm = SUN_WARM;

  // ---------------- dark look: champagne sheen on near-black ----------------
  vec3 dark = vec3(0.0);
  if (thB < 1.0) {
    const vec3 champ = CHAMP;
    dark = DK_DEEP * 0.5;
    dark += DK_MID * 0.6 * diff * vis * ao * pool * (1.0 + 0.3 * fibC);
    dark += champ * 1.25 * sheenK * broad * vis * ao * pool * pool * fibS;
    dark += DK_SHEEN * 0.10 * sheenK * soft * vis * ao * pool * fibS;
    dark += DK_HIGH * 0.95 * crestK * sharp * vis * pool * (1.0 + 0.7 * fibC);
    dark += champ * 0.05 * sheenG * ao * pool;
    // faint cool moonlight fill from the opposite side
    float mfill = saturate((dot(Nm, vec3(0.6418, -0.4901, 0.6418)) + 0.2) / 1.2);
    dark += MOON_FILL * mfill * mfill * ao;
    dark *= 1.0 - uSilkHush * hush;
  }

  // ---------------- light look: pearl satin, warm shading, white crest lines ----------------
  vec3 light = vec3(0.0);
  if (thB > 0.0) {
    float shadeL = ao * mix(0.5, 1.0, vis);
    vec3 warmShade = mix(vec3(0.50, 0.40, 0.30), vec3(1.0), smoothstep(0.05, 0.95, shadeL));
    light = LT_BASE * (0.28 + 0.78 * diff) * warmShade;
    light *= (1.0 + 0.16 * fibC) * vec3(1.02, 1.0, 0.965);
    const vec3 pearlSheen = PEARL_SHEEN;
    float fibL = 1.0 + 1.5 * fibC;
    light += pearlSheen * 0.26 * soft * sheenK * mix(0.5, 1.0, vis) * fibL;
    light += LT_SHEEN * 0.38 * broad * sheenK * mix(0.5, 1.0, vis) * fibL;
    light += LT_HIGH * 0.85 * crestK * sharp * mix(0.4, 1.0, vis) * (1.0 + 0.5 * fibC);
    light += LT_SHEEN * 0.05 * sheenG;
    light *= mix(1.0, pool, 0.3);
    // while the transition runs the day look is lit by the low sun in the knob: folds are modelled toward it
    light *= mix(1.0, 0.48 + 0.72 * rakeK, 0.8 * uEnergy * mix(0.8, 1.0, uSilkDir));
    // across the band the daylight itself ramps (dawn brightening / dusk dimming) instead of a white veil
    light *= mix(0.42, 1.0, smoothstep(0.12, 0.92, th));
    // new daylight starts warm (dawn) and cools to ivory; retreating light cools toward silver (dusk)
    light *= mix(vec3(1.0), mix(vec3(0.96, 0.97, 1.01), vec3(1.10, 0.98, 0.82), uSilkDir), 0.65 * uEnergy);
  }

  // blend in a gamma-0.6 space inside the band: an even ramp of light without a foggy midpoint
  vec3 col;
  if (thB <= 0.0) col = dark * uSilkExpDark;
  else if (thB >= 1.0) col = light * uSilkExpLight;
  else {
    col = mix(pow(max(dark * uSilkExpDark, 0.0), vec3(0.6)), pow(max(light * uSilkExpLight, 0.0), vec3(0.6)), thB);
    col = pow(col, vec3(1.0 / 0.6));
  }

  // (a) celestial glow / diamond-ring flash lighting the cloth around the toggle
  if (gl > 1e-3) {
    float fall = 1.0 / (1.0 + dFold2 / (0.30 * 0.30));
    fall *= fall;
    vec3 cc = mix(CORONA, LT_ACCENT, 0.2);
    col += cc * gl * fall * (0.07 * rakeK + (0.40 * glowLobe + 0.35 * crestKn) * fibS) * mix(1.0, 0.6, thB);
  }

  // (b) light front: dawn rakes across the folds from the knob (warm), dusk closes in cool and soft;
  //     strongest just ahead of the shared front, on still-dark cloth, where low light reads best
  float lead = max(uEnergy * 6.75 * th * (1.0 - th) * (1.0 - th), fr * (1.0 - 0.55 * thB));
  if (lead > 1e-3) {
    vec3 fcol = mix(vec3(0.70, 0.73, 0.79) * 0.32, sunWarm * 1.35, uSilkDir);   // dusk: a faint silver, not a grey haze
    float sharpF = mix(0.55, 1.0, uSilkDir);             // dusk is softer
    col += fcol * lead * mix(0.30, 1.0, hn) * mix(1.0, 0.7, calm)
         * (0.55 * rakeK * rakeK + (1.6 * sheenKn + 1.2 * crestKn * sharpF) * fibS + 0.05);
  }

  // (c) while the transition runs, newly lit cloth is modelled by the sun in the knob (long, low light)
  float sunK = uEnergy * thB * mix(0.35, 1.0, uSilkDir);
  if (sunK > 1e-3) {
    float fall = 1.0 / (1.0 + dFold2 / (0.55 * 0.55));
    col += sunWarm * sunK * fall * (0.10 * rakeK * rakeK + 0.30 * sheenKn * fibS);
  }

  // (d) the moon silvers the fabric: faint, barely cool sheen from the knob, strongest as dusk completes
  float moonK = (1.0 - thB) * (0.35 + 0.65 * uEnergy * (1.0 - uSilkDir)) * moonGate;
  if (moonK > 1e-3) {
    float fall = 1.0 / (1.0 + dFold2 / (0.42 * 0.42));
    col += vec3(0.80, 0.82, 0.86) * moonK * fall * 0.05 * (sheenKn * fibS + 0.10 * rakeK) * (1.0 - 0.6 * knobCalm);
  }

  // ---------------- starlight threads ----------------
  float starK = uStars * (1.0 - thB) * uSilkGlint;
  if (starK > 1e-3) {
    // starlight from the viewer's side, swung by the pointer (and a little by the key): facets facing it flash
    vec3 Hg = normalize(normalize(vec3(uPointer * 0.32 + uKeyDir.xy * 0.18, 1.0)) + V);
    vec3 gcol = silkGlints(P, t2, N, T, Bv, Hg, pxP, t);
    float darkness = 1.0 - smoothstep(0.004, 0.05, luma(dark));
    float gmask = (1.0 - 0.65 * calm) * darkness * mix(0.5, 1.0, ao);
    gmask *= 1.0 - 0.7 * smoothstep(0.55, 1.15, length(P0 * vec2(0.85, 1.0)));   // stars gather near the toggle
    col += gcol * starK * gmask * 2.2;
  }

  // ---------------- debug views (?silkDebug=N) ----------------
  if (uSilkDebug > 0.5) {
    if (uSilkDebug < 1.5) col = vec3(hn);
    else if (uSilkDebug < 2.5) col = N * 0.5 + 0.5;
    else if (uSilkDebug < 3.5) col = vec3(fract(fd.F * 20.0), fract(fd.u * 5.0), vis);
    else if (uSilkDebug < 4.5) col = vec3(vis, ao, calm);
    else if (uSilkDebug < 5.5) col = vec3(th, fr, thB);
    else if (uSilkDebug < 6.5) col = vec3(fib);
    else col = vec3(broad, sharp, diff);
    col *= col;
  }

  gl_FragColor = vec4(max(col, 0.0), 1.0);
}
`;