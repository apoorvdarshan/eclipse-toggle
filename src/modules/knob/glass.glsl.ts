import { GLSL_COMMON, GLSL_SHARED_UNIFORMS } from '../../core/glsl/common';

/**
 * Crystal knob. A thick, flawless lens of liquid glass evaluated per pixel in toggle-local space:
 *   rounded box (uKnobSize / uKnobRadius, optional G2 superellipse corners, smooth liquid asymmetry uTaper)
 *   → bullnose rim (quarter-round of width W) over a gently domed elliptic face → surface normal
 *   → tilt-aware view / light vectors in toggle space (highlights slide when the toggle tilts under the pointer)
 *   → refraction of tBackdrop (the knob's neighbourhood, sampled through backdropUv): clear centre with slight magnification, the surroundings bent and compressed into
 *     the rim (outward), soft-focused toward the silhouette, spectral dispersion only inside the rim
 *   → Beer–Lambert absorption (smoky crystal in the dark, clear in the light), a soft darker mid-bevel ring
 *   → Fresnel reflection of a product-photography studio (black void / white cyc with flags, key softbox top-left,
 *     short strip lights behind) + the real, heavily blurred surroundings at grazing angles (luminous rim band)
 *   → art-directed but physically placed light: key-softbox sheen in the bevel, compact glints top-left and
 *     bottom-right, internal reflection band along the bottom inside edge, long soft face reflections, celestial
 *     light caught by the rim (bead sliver), crisp silhouette hairline + pale-theme definition bands.
 * Output: linear HDR radiance + coverage alpha (normal blending over the backdrop copy). No tone mapping here.
 */
export const GLASS_VERT = /* glsl */ `
uniform vec4 uQuad; // xy = centre, zw = size (toggle-local units)
varying vec2 vLocal;
varying vec3 vViewPos;
varying vec3 vBx;
varying vec3 vBy;
varying vec3 vBz;
void main() {
  vLocal = uQuad.xy + position.xy * uQuad.zw;
  vec4 mv = modelViewMatrix * vec4(vLocal, 0.0, 1.0);
  vViewPos = mv.xyz;
  vBx = normalize(normalMatrix * vec3(1.0, 0.0, 0.0));
  vBy = normalize(normalMatrix * vec3(0.0, 1.0, 0.0));
  vBz = normalize(normalMatrix * vec3(0.0, 0.0, 1.0));
  gl_Position = projectionMatrix * mv;
}
`;

export const GLASS_FRAG = /* glsl */ `
${GLSL_SHARED_UNIFORMS}
${GLSL_COMMON}

varying vec2 vLocal;
varying vec3 vViewPos;
varying vec3 vBx;
varying vec3 vBy;
varying vec3 vBz;

uniform float uTaper;        // liquid asymmetry (+ → +x half fuller)
uniform float uImpact;       // dock / wall impact envelope
uniform float uCornerN;      // corner superellipse exponent (2 = circular, >2 = G2 squircle corner)
uniform float uRimWidth;     // bullnose width at rest (units)
uniform float uProfileK;     // rim profile exponent (2 = quarter circle … 3 = flatter shoulder)
uniform float uBevel;        // rim height / width (tilt of the bullnose)
uniform float uDome;         // face curvature (tan of tilt at the edge of the face)
uniform float uRefract;      // outward displacement at the silhouette (units)
uniform float uMagnify;      // centre magnification
uniform float uDispersion;   // spectral spread in the rim
uniform float uRimBlur;      // soft focus of the refracted surroundings inside the rim (mip levels)
uniform float uSmoke;        // dark-theme absorption per unit path (0 = clear)
uniform float uReflect;      // studio reflection gain
uniform float uGlint;        // sharp specular gain
uniform float uEdge;         // silhouette hairline gain
uniform float uTIR;          // steep-bevel darkening (definition ring)
uniform float uInnerBand;    // internal reflection band (bottom inside edge)
uniform float uFaceBands;    // long soft softbox reflections across the face
uniform float uSheen;        // soft luminous band inside the rim (key softbox)
uniform float uCatch;        // celestial light caught by the rim
uniform vec3  uCorona;
uniform float uDebugView;    // 0 off, 1 normals, 2 profile, 3 transmitted, 4 reflected, 5 adds, 6 raw refraction

// Rounded box whose corners are superellipse (L^n) arcs: G2-continuous where they meet the straight edges.
// Returns (distance, outward unit gradient). Exact on the straight edges, L^n metric inside the corners.
vec3 sdgKnob(vec2 p, vec2 b, float r, float n) {
  vec2 sgn = vec2(p.x < 0.0 ? -1.0 : 1.0, p.y < 0.0 ? -1.0 : 1.0);
  vec2 q = abs(p) - b + r;
  float m = max(q.x, q.y);
  if (m > 0.0) {
    vec2 qp = max(q, 0.0) / m;
    vec2 qn = pow(qp, vec2(n));
    float l = m * pow(qn.x + qn.y, 1.0 / n);
    vec2 gr = pow(qp, vec2(n - 1.0));
    return vec3(l - r, sgn * normalize(gr));
  }
  return vec3(m - r, sgn * (q.x > q.y ? vec2(1.0, 0.0) : vec2(0.0, 1.0)));
}

vec3 toLocal(vec3 v) { return vec3(dot(v, vBx), dot(v, vBy), dot(v, vBz)); }

// Soft-edged rectangular light in direction space: centre direction c, long axis a (unit, ⟂ c), half extents e (radians-ish).
float panel(vec3 R, vec3 c, vec3 a, vec2 e, float soft) {
  float cz = dot(R, c);
  if (cz <= 0.0) return 0.0;
  vec3 b = cross(c, a);
  vec2 q = vec2(dot(R, a), dot(R, b)) / cz;      // gnomonic projection onto the panel plane
  vec2 k = abs(q) - e;
  float dd = length(max(k, 0.0)) + min(max(k.x, k.y), 0.0);
  return 1.0 - smoothstep(-soft, soft, dd);
}

// Product-photography studio (toggle-local, z toward the viewer). th: 0 dark .. 1 light at this pixel.
vec3 studio(vec3 R, vec3 Lk, float th, float tot) {
  float up = R.y;
  // Dark: black velvet void with the faintest warm overhead falloff.  Light: white cyc, brighter overhead.
  vec3 ambD = vec3(0.0016, 0.0014, 0.0012) + vec3(0.010, 0.0085, 0.0065) * smoothstep(-0.3, 1.0, up);
  vec3 ambL = mix(vec3(0.30, 0.297, 0.29), vec3(1.0, 0.99, 0.97), smoothstep(-0.5, 0.95, up)) * mix(0.55, 1.0, smoothstep(-0.2, 0.6, R.z)) * mix(1.0, 0.6, smoothstep(0.8, 1.0, R.z));
  vec3 col = mix(ambD, ambL, th);
  // Black flags just off the horizon behind the glass (photographers' trick for crisp glass edges on white).
  float flag = smoothstep(0.35, 0.0, abs(R.z + 0.12)) * smoothstep(-0.95, -0.2, up) * (1.0 - smoothstep(0.55, 0.95, up));
  col *= 1.0 - flag * mix(0.0, 0.7, th);

  vec3 warm = mix(uKeyColor, uCorona * 1.15, tot * (1.0 - th));
  // Key: big softbox top-left (front), long axis tilted along the diagonal.
  vec3 ka = normalize(cross(Lk, vec3(0.62, 0.78, 0.0)));
  float key = panel(R, Lk, ka, vec2(0.60, 0.34), 0.22);
  col += warm * key * mix(1.5, 1.2, th) * (1.0 - 0.55 * tot);
  // Strip lights behind the glass, upper-left and lower-right: short bars → luminous arcs on the outer bevel
  // only where a photographer would put them (never a uniform outline).
  vec3 sl = normalize(vec3(-0.80, 0.52, -0.30));
  vec3 sr = normalize(vec3(0.78, -0.56, -0.28));
  float stripL = panel(R, sl, normalize(cross(sl, vec3(0.0, 0.0, 1.0))), vec2(0.42, 0.09), 0.10);
  float stripR = panel(R, sr, normalize(cross(sr, vec3(0.0, 0.0, 1.0))), vec2(0.34, 0.08), 0.10);
  col += warm * stripL * mix(2.4, 2.2, th) * (1.0 - 0.4 * tot);
  col += mix(uRimColor * 1.2, vec3(1.0), th) * stripR * mix(1.8, 2.0, th) * (1.0 - 0.3 * tot);
  return col;
}

const vec3 SPEC0 = vec3(1.00, 0.10, 0.00) / vec3(2.10, 2.30, 2.10);
const vec3 SPEC1 = vec3(0.80, 0.55, 0.05) / vec3(2.10, 2.30, 2.10);
const vec3 SPEC2 = vec3(0.25, 1.00, 0.25) / vec3(2.10, 2.30, 2.10);
const vec3 SPEC3 = vec3(0.05, 0.55, 0.80) / vec3(2.10, 2.30, 2.10);
const vec3 SPEC4 = vec3(0.00, 0.10, 1.00) / vec3(2.10, 2.30, 2.10);
const vec2 BEAD_DIR = vec2(0.69465837, 0.71933980); // where the diamond ring appears (celestial NB)

void main() {
  vec2 hs = uKnobSize * 0.5;
  vec2 p = vLocal - uKnobCenter;

  // ---------- silhouette ----------
  // Liquid asymmetry: the height scales by ty(x) = 1 + taper·s(x / hw), s(u) = u(1.5 − 0.5u²) — smooth, with zero
  // slope at the ends so the outline stays a clean S-curve into the corners (no kinks).
  float ax = clamp(p.x / hs.x, -1.0, 1.0);
  float ty = 1.0 + uTaper * ax * (1.5 - 0.5 * ax * ax);
  vec2 pw = vec2(p.x, p.y / ty);
  float rc = min(uKnobRadius, min(hs.x, hs.y));
  vec3 sg = sdgKnob(pw, hs, rc, uCornerN);
  float d = sg.x;
  float dty = abs(p.x) < hs.x ? uTaper * 1.5 * (1.0 - ax * ax) / hs.x : 0.0;
  vec2 g = normalize(vec2(sg.y - sg.z * pw.y * dty / ty, sg.z / ty));
  float px = clamp(length(vec2(dFdx(d), dFdy(d))), 1e-5, 4.0 / uPxPerUnit);
  float cover = clamp(0.5 - d / px, 0.0, 1.0);
  if (cover <= 0.0) discard;

  // ---------- height field: bullnose rim + domed face ----------
  float rin = max(-d, 0.0);
  float minH = max(min(hs.x, hs.y), 1e-3);
  float W = uRimWidth * clamp(minH / 0.74, 0.8, 1.12);
  float tt = rin / W;                                            // unclamped depth into the glass (rim widths)
  float t = clamp(tt, 0.0, 1.0);
  float u = 1.0 - t;
  float K = uProfileK;
  float base = max(1.0 - pow(u, K), 1e-5);
  float h = pow(base, 1.0 / K);                                  // 0 at the silhouette → 1 on the face
  float dhdt = pow(max(u, 1e-5), K - 1.0) * pow(base, 1.0 / K - 1.0);
  float press = uPress;
  float tanRim = min(uBevel * (1.0 + 0.2 * press) * dhdt, 7.0);
  // Smooth elliptic dome over the face (no SDF medial-axis creases): slope grows linearly toward the edge.
  vec2 domeSlope = uDome * (1.0 + 0.25 * press) * vec2(p.x / hs.x, p.y / (hs.y * ty));
  vec3 N = normalize(vec3(g * tanRim + domeSlope, 1.0));
  float rim = 1.0 - h;

  // View / lights in toggle space (tilt aware).
  vec3 V = normalize(toLocal(normalize(-vViewPos)));
  vec2 ptr = uPointer * (0.3 + 0.7 * uHover);
  vec3 Lk = normalize(toLocal(uKeyDir) + vec3(ptr * vec2(0.10, 0.08), 0.0));
  float NdV = max(dot(N, V), 1e-3);

  // ---------- refraction ----------
  vec2 uv = gl_FragCoord.xy / uResolution;
  vec2 toUv = vec2(uPxPerUnit) / uResolution;
  float A = uRefract * (1.0 + 0.3 * press + 0.3 * uImpact);
  float hf = smoothstep(0.0, 1.0, h);
  vec2 magOff = -p * (1.0 - 1.0 / uMagnify) * hf;                 // clear centre, slight magnification
  float rimShape = rim * rim * (3.0 - 2.0 * rim);
  vec2 rimOff = g * A * rimShape;                                 // the surroundings bend into the rim
  // View parallax through the slab: the image under the glass shifts a touch against the tilt.
  vec2 par = -(V.xy / max(V.z, 0.3)) * 0.05 * hf;
  float comp = 1.0 + A * 6.0 * rim * (1.0 - rim) * dhdt / W;
  float lod = clamp(log2(comp) * 0.5 + uRimBlur * smoothstep(0.08, 0.9, rim), 0.0, 5.0);
  vec2 baseUv = uv + (magOff + par) * toUv;
  vec2 rimUv = rimOff * toUv;
  vec3 refr;
  float disp = uDispersion * smoothstep(0.05, 0.5, rim) * (1.0 - smoothstep(0.7, 0.95, rim));
  if (disp > 0.003) {
    refr  = textureLod(tBackdrop, backdropUv(baseUv + rimUv * (1.0 - disp)), lod).rgb * SPEC0;
    refr += textureLod(tBackdrop, backdropUv(baseUv + rimUv * (1.0 - 0.5 * disp)), lod).rgb * SPEC1;
    refr += textureLod(tBackdrop, backdropUv(baseUv + rimUv), lod).rgb * SPEC2;
    refr += textureLod(tBackdrop, backdropUv(baseUv + rimUv * (1.0 + 0.5 * disp)), lod).rgb * SPEC3;
    refr += textureLod(tBackdrop, backdropUv(baseUv + rimUv * (1.0 + disp)), lod).rgb * SPEC4;
  } else {
    refr = textureLod(tBackdrop, backdropUv(baseUv + rimUv), lod).rgb;
  }

  // ---------- medium ----------
  float th, front;
  themeField(uv, th, front);
  float tot = bump(uEclipse, 0.5, 0.08) * (1.0 - th);
  // Beer–Lambert: longer path through the bevel; dark theme = smoky crystal, light theme = near-perfectly clear.
  float path = 1.0 + 0.8 * rim;
  vec3 sigma = vec3(0.16, 0.175, 0.20) * uSmoke * (1.0 - th) + vec3(0.012, 0.012, 0.014) * th;
  vec3 trans = refr * exp(-sigma * path);
  // Mid-bevel: refracted rays dive under the glass into its own contact shadow (and partly leave sideways by total
  // internal reflection) → a soft darker ring inside the bright grazing band — the classic thick-glass edge
  // (bright edge, dark ring, clear centre). Strong on the pale theme (definition), a whisper in the dark.
  float tir = exp(-pow((rin / W - 0.58) / 0.22, 2.0));
  trans *= 1.0 - uTIR * tir * mix(0.12, 0.85, th);

  // ---------- reflection ----------
  float F = 0.04 + 0.96 * pow(1.0 - NdV, 5.0);
  vec3 R = reflect(-V, N);
  vec3 env = studio(R, Lk, th, tot);
  // Grazing reflections look at the scene beside the knob: the real surroundings (silk folds, track rim), heavily
  // blurred, give the rim its soft luminous band — brighter where the cloth around is bright.
  float graze = smoothstep(0.55, -0.25, R.z);
  vec3 refl = env * F * uReflect;
  if (graze > 0.001) {
    vec3 around = textureLod(tBackdrop, backdropUv(uv + g * (0.16 + 0.30 * rim) * toUv), 4.2).rgb;
    float Fr = mix(F, 0.35 + 0.65 * F, graze);
    refl += around * graze * Fr * mix(0.65, 0.35, th) * (1.0 - smoothstep(0.25, 0.75, tt)) * uReflect;
  }

  // ---------- art-directed light, placed by the key / kicker directions, the tilt and the pointer ----------
  // (positions are functions of the SDF frame (t, g), so they follow every liquid deformation)
  // Ring profiles use the unclamped depth tt (declared with the height field) so they vanish long before the
  // medial axis of the SDF (rin ≈ half height), where g flips direction.
  vec2 k2 = normalize(Lk.xy);                                    // key, projected into the toggle plane (up-left)
  vec2 r2 = normalize(vec2(0.72, -0.69) - ptr * vec2(0.10, 0.08)); // kicker (bottom-right)
  float fk = dot(g, k2);
  float fr = dot(g, r2);
  float shiftT = dot(g, V.xy) * 1.4;                           // the tilt slides highlights across the bevel
  // Soft luminous band inside the rim (the big key softbox seen in the curved bevel): broad around the top-left.
  float sheenR = (exp(-pow((tt - 0.56 + shiftT) / 0.26, 2.0)) + 0.22 * (1.0 - th) * exp(-max(tt - 0.56, 0.0) / 2.2)) * smoothstep(0.02, 0.2, tt);
  float sheenA = pow(saturate(0.55 + 0.45 * fk), 3.0);
  vec3 sheen = mix(uKeyColor * 0.10, vec3(0.20, 0.198, 0.192), th) * sheenR * sheenA * (1.0 - 0.6 * tot) * uSheen;
  // Glints: compact and crisp — top-left in the sheen, bottom-right on the kicker side.
  float aK = acos(clamp(fk, -1.0, 1.0));
  float aR = acos(clamp(fr, -1.0, 1.0));
  float g1 = exp(-pow(aK / 0.22, 2.0)) * exp(-pow((tt - 0.38 + shiftT) / 0.065, 2.0));
  float g2 = exp(-pow(aR / 0.15, 2.0)) * exp(-pow((tt - 0.26 + shiftT) / 0.06, 2.0));
  g1 = g1 * g1 * (3.0 - 2.0 * g1);
  g2 = g2 * g2 * (3.0 - 2.0 * g2);
  vec3 warmGl = mix(uKeyColor, uCorona * 1.25, tot);
  vec3 glints = (warmGl * g1 * 4.6 * (1.0 - 0.35 * tot) + mix(uRimColor * 1.5, vec3(1.1), th) * g2 * 4.2) * uGlint;

  // Internal reflection: key light refracted in at the top-left, bounced off the base, pooling inside the bottom
  // edge — a crisp-edged luminous band right inside the rim that fades softly up into the face (the convex,
  // drop-like read of a thick lens; brightest bottom-right).
  float bandProf = smoothstep(0.2, 0.75, tt) * (0.55 * exp(-pow((tt - 0.95) / 0.35, 2.0)) + 0.45 * exp(-max(tt - 0.95, 0.0) / 1.6));
  float bottom = smoothstep(0.0, 0.9, dot(g, normalize(vec2(0.30, -1.0))));
  vec3 bandCol = mix(uKeyColor * 0.06, vec3(0.13, 0.128, 0.124), th) * (1.0 - 0.7 * tot);
  vec3 inner = bandCol * bandProf * bottom * uInnerBand;

  // Long soft softbox reflections across the (slightly domed) face.
  vec2 pn = p / hs;
  float diag = dot(pn, normalize(vec2(0.80, 0.60)));
  vec2 dN = domeSlope;
  float along = dot(pn, normalize(vec2(-0.6, 0.8)));
  float b1 = exp(-pow((diag + 0.40 + dN.x * 2.0) / 0.20, 2.0)) * exp(-pow(along / 0.95, 4.0));
  float b2 = exp(-pow((dot(pn, normalize(vec2(-0.55, 0.835))) - 0.60 - dN.y * 2.0) / 0.24, 2.0));
  float faceMask = hf * (1.0 - tot * 0.85);
  vec3 faceCol = mix(uKeyColor * 0.016, vec3(0.022), th) * (b1 * 1.0 + b2 * 0.6) * faceMask * uFaceBands;

  // Celestial light caught by the glass: a whisper of glow in the rim, and the diamond-ring bead throws a short
  // bright sliver on the rim nearest to it.
  float toward = max(dot(g, BEAD_DIR), 0.0);
  float sliver = exp(-pow((tt - 0.42) / 0.14, 2.0)) * pow(toward, 28.0) * uFlare;
  float rimGlow = exp(-pow((tt - 0.25) / 0.3, 2.0)) * uGlow * (1.0 - th) * 0.035 * (0.3 + 0.7 * toward);
  vec3 caught = uCorona * (rimGlow + sliver * 1.4) * uCatch;

  // The light front rakes across the bevel as it passes.
  vec3 frontCol = mix(vec3(0.62, 0.66, 0.74), uCorona, uTheme) * front * rim * 0.18;

  // Silhouette: a crisp bright hairline (~1–2 px), brightest top-left / bottom-right, then (thick glass) a thin
  // darker band just inside it where the steep bevel sees the dark ground — definition on the pale theme.
  float hw = max(1.25 * px, 0.0055);
  float hair = 1.0 - smoothstep(0.45 * hw, 1.25 * hw, rin);
  float ang = 0.30 + 0.70 * pow(saturate(fk), 1.5) + 0.55 * pow(saturate(fr), 2.0);
  vec3 hairCol = mix(uKeyColor * 0.75, vec3(1.25, 1.24, 1.22), th) * mix(1.0, 0.8, tot);
  vec3 edge = hairCol * hair * ang * uEdge;
  float outerDark = exp(-pow((rin - 2.6 * hw) / (1.5 * hw + 0.25 * W), 2.0)) * (1.0 - hair);
  float innerShade = exp(-pow((tt - 0.93) / 0.18, 2.0));
  float shade = 1.0 - th * (0.28 * outerDark * (1.0 - 0.6 * saturate(fk)) + 0.10 * innerShade * (0.5 + 0.5 * saturate(-fk)));

  vec3 col = (trans * (1.0 - F) + refl) * shade + sheen + glints + inner + faceCol * (1.0 - F) + caught + frontCol;
  col = mix(col, edge, saturate(hair * ang * uEdge * mix(0.7, 0.85, th)));

  if (uDebugView > 0.5) {
    int dv = int(uDebugView + 0.5);
    if (dv == 1) col = N * 0.5 + 0.5;
    else if (dv == 2) col = vec3(h, t, tir);
    else if (dv == 3) col = trans * (1.0 - F);
    else if (dv == 4) col = refl;
    else if (dv == 5) col = sheen + glints + inner + faceCol + caught + frontCol + edge * hair;
    else if (dv == 6) col = refr;
  }
  gl_FragColor = vec4(max(col, 0.0), cover);
}
`;