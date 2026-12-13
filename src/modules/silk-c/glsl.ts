/**
 * silk-c GLSL: the analytic drape (shared by the GPU drape pass and the material), the drape pass (height +
 * gradient into a half-float target) and the light-occlusion pass (soft heightfield shadows toward the celestial
 * point light and the softboxes + horizon AO).
 *
 * Space: q = cloth coordinates in screen heights at the cloth plane, centred on the screen (y ∈ [−0.5, 0.5]).
 * The fold family is F(q) = (y + warp − g(x)) / m(x): g is the S-curved centre line of the hero crest, m a gentle
 * fan (folds spread toward the lower-left, gather toward the upper-right). Fold lines are the iso-lines of F.
 */

export const FOLD_UNIFORMS = /* glsl */ `
uniform vec4 uFold;    // x: hero-crest height at x=0, y: slope, z: S-curve (cubic), w: fan
uniform vec4 uBreath;  // x: drift, y: swell A, z: swell B, w: time (s)
uniform vec4 uPlane;   // xy: plane size in q units, zw: parallax offset (q)
`;

export const FOLD_FIELD = /* glsl */ `
vec2 silkQ(vec2 uv) { return (uv - 0.5) * uPlane.xy + uPlane.zw; }
float foldG(float x) { return uFold.x + uFold.y * x + uFold.z * x * x * x; }
float foldGd(float x) { return uFold.y + 3.0 * uFold.z * x * x; }
// Slow breathing of the fold lines (q units, periods 29 s / 37 s).
float foldWarp(vec2 q) {
  float t = uBreath.w;
  return uBreath.x
    + 0.0042 * sin(q.x * 2.1 - q.y * 0.7 + t * 0.21666)
    + 0.0028 * sin(q.x * 3.3 + q.y * 1.9 + t * 0.16982 + 1.3);
}
// x: across-fold coordinate F (measured perpendicular to the fold lines, so steep folds keep their width),
// y: fan factor m
vec2 foldFM(vec2 q) {
  float m = exp(-uFold.w * q.x);
  float gd = foldGd(q.x);
  return vec2((q.y + foldWarp(q) - foldG(q.x)) * inversesqrt(1.0 + gd * gd) / m, m);
}
// Unit direction along the folds (q space): perpendicular to the gradient of F (by central differences).
vec2 foldTangent(vec2 q) {
  const float e = 0.002;
  float fx = foldFM(q + vec2(e, 0.0)).x - foldFM(q - vec2(e, 0.0)).x;
  float fy = foldFM(q + vec2(0.0, e)).x - foldFM(q - vec2(0.0, e)).x;
  return normalize(vec2(fy, -fx));
}
`;

/** The drape height (q units): smooth, sculpted satin folds. */
export const DRAPE_HEIGHT = /* glsl */ `
// A fold lip across F: generalised Lorentzian on each side (rounded crest, long soft tails).
float lip(float s, float A, float wl, float wr, float k) {
  float w = s < 0.0 ? wl : wr;
  float t = s / w;
  return A * pow(1.0 + t * t, -k);
}

float drapeHeight(vec2 q) {
  vec2 fm = foldFM(q);
  float F = fm.x;
  float m = fm.y;
  float u = dot(q, vec2(0.93, 0.37));            // along the folds
  float sA = uBreath.y;
  float sB = uBreath.z;
  float right = smoothstep(-0.25, 0.8, q.x);
  float left = 1.0 - smoothstep(-0.85, 0.1, q.x);
  float h = 0.0;
  // bottom-right: tighter secondary folds gathering toward the right edge
  h += lip(F + 0.58 + 0.008 * sin(u * 3.7 + 1.0), 0.040 * right, 0.032, 0.055, 1.3);
  h += lip(F + 0.45 + 0.008 * sin(u * 3.1 + 2.2), 0.050 * right, 0.036, 0.062, 1.25);
  // lower broad fold
  h += lip(F + 0.27 + 0.010 * sin(u * 2.1 + 0.3), 0.075 * (0.90 + 0.10 * sin(u * 2.9 + 0.7)), 0.060, 0.105, 1.0);
  // hero S-crest just below the toggle: the tallest, crispest lip
  h += lip(F + 0.006 * sin(u * 1.7 + 2.0), 0.130 * sA, 0.034, 0.095, 1.35);
  // the deep valley above it (the toggle sits in it)
  h -= lip(F - 0.16, 0.036, 0.085, 0.065, 1.0);
  // upper fold: one long luminous band across the top, a broad face rolling back from its lip
  h += lip(F - 0.35 + 0.008 * sin(u * 2.3 + 0.4), 0.11 * sB * (0.9 + 0.1 * sin(u * 2.4 + 1.2)), 0.045, 0.13, 1.15);
  // top-left: one tighter secondary fold that dies out toward the centre
  h += lip(F - 0.53, 0.046 * left * left, 0.030, 0.06, 1.3);
  // folds on the open (left) side stand a little taller
  return h * pow(m, 0.75);
}
`;

/** Pass 1: drape height (world units) + gradient (dh/dx, dh/dy, dimensionless) + fold coordinate. */
export const DRAPE_FRAG = /* glsl */ `
precision highp float;
varying vec2 vUv;
${FOLD_UNIFORMS}
uniform vec2 uTexelQ;   // q units per drape texel
uniform float uHc;      // visible frame height at the cloth plane (world units per q unit)
uniform vec4 uRipple;   // xy: centre (q), z: radius (q), w: amplitude (q)
uniform float uRippleW; // packet width (q)
${FOLD_FIELD}
${DRAPE_HEIGHT}

// One soft billow travelling outward from the toggle (leading swell + trailing dip), fading with distance.
float rippleH(vec2 q) {
  if (uRipple.w <= 1e-6) return 0.0;
  vec2 d = (q - uRipple.xy) * vec2(1.0, 1.15);
  float r = length(d);
  float x = (r - uRipple.z) / uRippleW;
  float env = uRipple.w * smoothstep(0.0, 0.12, r) * (1.0 - smoothstep(0.35, 1.25, r));
  return env * x * exp(-x * x);
}

float H(vec2 q) { return drapeHeight(q) + rippleH(q); }

void main() {
  vec2 q = silkQ(vUv);
  float e = 0.5 * uTexelQ.y;
  float h = H(q);
  float hx = (H(q + vec2(e, 0.0)) - H(q - vec2(e, 0.0))) / (2.0 * e);
  float hy = (H(q + vec2(0.0, e)) - H(q - vec2(0.0, e))) / (2.0 * e);
  gl_FragColor = vec4(h * uHc, hx, hy, foldFM(q).x);
}
`;

/**
 * Pass 2 (low res): soft heightfield occlusion. r: visibility of the celestial point light (ray-marched horizon with a
 * penumbra from the light's size), g: sky openness (8-direction horizon AO), b: visibility toward the key softbox,
 * a: toward the rising sun key.
 */
export const SHADE_FRAG = /* glsl */ `
precision highp float;
varying vec2 vUv;
uniform sampler2D tDrape;
uniform vec2 uPlaneW;     // plane size (world)
uniform vec3 uLightPos;   // celestial light, cloth-local (world units; z above the undisplaced cloth)
uniform float uLightSize; // light radius (world)
uniform vec3 uKeyDirC;    // toward the key softbox (cloth-local unit vector)
uniform vec3 uSunDirC;    // toward the rising sun key (directional)
uniform float uAoRadius;  // world units

float hAt(vec2 uv) { return texture2D(tDrape, uv).r; }

// Soft visibility along a horizontal direction for a light at elevation tanL (tangent), penumbra pen (tangent units).
float march(vec2 uv, float h0, vec2 dir, float tanL, float maxD, float pen) {
  float vis = 1.0;
  vec2 duv = dir / uPlaneW;
  for (int k = 1; k <= 28; k++) {
    float f = float(k) / 28.0;
    float t = maxD * f * f;
    float hk = hAt(uv + duv * t);
    float rise = (hk - h0) / t;
    vis = min(vis, clamp(0.5 + (tanL - rise) / pen, 0.0, 1.0));
  }
  return vis;
}

float marchSoft(vec2 uv, float h0, vec2 dir, float tanL, float maxD, float pen) {
  float vis = 1.0;
  vec2 duv = dir / uPlaneW;
  for (int k = 1; k <= 12; k++) {
    float f = float(k) / 12.0;
    float t = maxD * f * f;
    float rise = (hAt(uv + duv * t) - h0) / t;
    vis = min(vis, clamp(0.5 + (tanL - rise) / pen, 0.0, 1.0));
  }
  return vis;
}

void main() {
  vec2 uv = vUv;
  float h0 = hAt(uv);
  vec3 P = vec3((uv - 0.5) * uPlaneW, h0);

  // celestial point light
  vec3 dL = uLightPos - P;
  float r = length(dL.xy);
  float vis = 1.0;
  if (dL.z <= 0.0) {
    vis = 0.0;
  } else if (r > 1e-3) {
    float tanL = dL.z / r;
    float ang = uLightSize / max(length(dL), 1e-3);
    float pen = max(2.0 * ang * (1.0 + tanL * tanL), 0.12);
    vis = march(uv, h0, dL.xy / r, tanL, min(r, 2.0), pen);
  }

  // softboxes (directional, broad penumbra)
  float rk = length(uKeyDirC.xy);
  float keyVis = rk > 1e-3 ? marchSoft(uv, h0, uKeyDirC.xy / rk, uKeyDirC.z / rk, 1.6, 0.35) : 1.0;
  // rising sun key: long grazing shadows at dawn that shorten as it climbs (sharper penumbra than the softboxes)
  float rs = length(uSunDirC.xy);
  float sunVis = rs > 1e-3 ? march(uv, h0, uSunDirC.xy / rs, uSunDirC.z / rs, 2.0, 0.26) : 1.0;

  // horizon AO (6 directions x 4 steps), cosine weighted
  float occ = 0.0;
  for (int i = 0; i < 6; i++) {
    float a = float(i) * 1.047198 + 0.2618;
    vec2 dir = vec2(cos(a), sin(a));
    vec2 duv = dir / uPlaneW;
    float mr = 0.0;
    for (int k = 1; k <= 4; k++) {
      float t = uAoRadius * float(k) / 4.0;
      mr = max(mr, (hAt(uv + duv * t) - h0) / t);
    }
    occ += mr * inversesqrt(1.0 + mr * mr);
  }
  float ao = 1.0 - occ / 6.0;
  gl_FragColor = vec4(vis, ao * ao, keyVis, sunVis);
}
`;
/** Composite: the reduced-resolution cloth render → bg layer, Catmull-Rom upsample (5 bilinear taps, corners dropped). */
export const COMPOSITE_FRAG = /* glsl */ `
precision highp float;
varying vec2 vUv;
uniform sampler2D tCloth;
uniform vec2 uClothSize;
void main() {
  vec2 samplePos = vUv * uClothSize;
  vec2 tc1 = floor(samplePos - 0.5) + 0.5;
  vec2 f = samplePos - tc1;
  vec2 w0 = f * (-0.5 + f * (1.0 - 0.5 * f));
  vec2 w1 = 1.0 + f * f * (-2.5 + 1.5 * f);
  vec2 w2 = f * (0.5 + f * (2.0 - 1.5 * f));
  vec2 w3 = f * f * (-0.5 + 0.5 * f);
  vec2 w12 = w1 + w2;
  vec2 tc0 = (tc1 - 1.0) / uClothSize;
  vec2 tc3 = (tc1 + 2.0) / uClothSize;
  vec2 tc12 = (tc1 + w2 / w12) / uClothSize;
  vec3 c = texture2D(tCloth, vec2(tc12.x, tc0.y)).rgb * (w12.x * w0.y)
         + texture2D(tCloth, vec2(tc0.x, tc12.y)).rgb * (w0.x * w12.y)
         + texture2D(tCloth, vec2(tc12.x, tc12.y)).rgb * (w12.x * w12.y)
         + texture2D(tCloth, vec2(tc3.x, tc12.y)).rgb * (w3.x * w12.y)
         + texture2D(tCloth, vec2(tc12.x, tc3.y)).rgb * (w12.x * w3.y);
  float wsum = w12.x * w0.y + w0.x * w12.y + w12.x * w12.y + w3.x * w12.y + w12.x * w3.y;
  gl_FragColor = vec4(max(c / wsum, 0.0), 1.0);
}
`;
