import { GLSL_COMMON, GLSL_SHARED_UNIFORMS } from '../../core/glsl/common';

/**
 * Liquid-glass knob. A 2.5D height-field lens evaluated per pixel in toggle-local space:
 *   near-stadium rounded box (uKnobSize / uKnobRadius, optional G2 superellipse corners, + liquid asymmetry
 *   uTaper) → steep squircle rim over a gently domed face → normal → screen-space refraction of tBackdrop
 *   (centre magnification, rim compression, 5-tap spectral dispersion, compression-aware mip blur) →
 *   absorption / milkiness / totality darkening → Fresnel reflection of a procedural studio + the real
 *   surroundings → glints, inner reflection band, internal caustic, hairlines, light-front sheen.
 * Output: linear HDR radiance + coverage alpha (normal blending over the backdrop copy). No tone mapping here.
 */
export const GLASS_VERT = /* glsl */ `
uniform vec4 uQuad; // xy = centre, zw = size (toggle-local units)
varying vec2 vLocal;
void main() {
  vLocal = uQuad.xy + position.xy * uQuad.zw;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(vLocal, 0.0, 1.0);
}
`;

export const GLASS_FRAG = /* glsl */ `
${GLSL_SHARED_UNIFORMS}
${GLSL_COMMON}

varying vec2 vLocal;

uniform float uTaper;        // liquid asymmetry (+ → +x half fuller)
uniform float uImpact;       // dock / wall impact envelope
uniform float uCornerN;      // corner superellipse exponent (2 = circular, >2 = G2-continuous squircle corner)
uniform float uCornerScale;  // corner radius scale relative to uKnobRadius (clamped to the half height)
uniform float uRimWidth;     // rim band width at rest (units)
uniform float uProfileK;     // rim profile exponent (2 = circular arc … 4 = squircle)
uniform float uBevel;        // rim steepness (tan of tilt per unit profile slope)
uniform float uDome;         // face curvature (tan of tilt at the rim of the face)
uniform float uRefract;      // rim refraction / compression amplitude (units)
uniform float uMagnify;      // centre magnification
uniform float uDispersion;   // spectral spread at the rim
uniform float uLodBias;      // compression-aware blur scale
uniform float uRimFrost;     // extra mip blur inside the rim band (softens refracted contours)
uniform float uSmoke;        // dark-theme absorption
uniform float uMilk;         // light-theme milky haze (rim)
uniform float uReflect;      // environment reflection gain
uniform float uGlint;        // sharp specular gain
uniform float uInnerBand;    // internal reflection band (bottom inside edge)
uniform float uEdgeDark;     // dark definition line (light theme)
uniform float uHairline;     // bright silhouette hairline
uniform float uSheen;        // broad face / rim sheen
uniform float uTotalityDark; // interior darkening at totality
uniform float uInnerGlow;    // celestial light caught by the rim
uniform vec3  uCorona;
uniform float uDebugView;    // 0 off, 1 normals, 2 profile, 3 transmitted, 4 reflected, 5 art-directed adds, 6 raw refraction

// Rounded box whose corners are superellipse (L^n) arcs: G2-continuous where they meet the straight edges.
// Returns (distance, outward unit gradient). Exact on the straight edges, L^n metric inside the corners.
vec3 sdgKnob(vec2 p, vec2 b, float r, float n) {
  vec2 sgn = vec2(p.x < 0.0 ? -1.0 : 1.0, p.y < 0.0 ? -1.0 : 1.0);
  vec2 q = abs(p) - b + r;
  float m = max(q.x, q.y);
  if (m > 0.0) {
    vec2 qp = max(q, 0.0) / m;            // max component = 1 (precision)
    vec2 qn = pow(qp, vec2(n));
    float l = m * pow(qn.x + qn.y, 1.0 / n);
    vec2 gr = pow(qp, vec2(n - 1.0));
    return vec3(l - r, sgn * normalize(gr));
  }
  return vec3(m - r, sgn * (q.x > q.y ? vec2(1.0, 0.0) : vec2(0.0, 1.0)));
}

// Procedural soft studio, view space (z toward the viewer). th: 0 dark .. 1 light at this pixel.
vec3 studio(vec3 R, vec3 Lk, vec3 Lr, float th, float tot) {
  float up = R.y * 0.5 + 0.5;
  vec3 ambD = mix(vec3(0.0035, 0.003, 0.0028), vec3(0.030, 0.026, 0.021), up * up);
  vec3 ambL = mix(vec3(0.34, 0.325, 0.30), vec3(1.05, 1.02, 0.97), up);
  vec3 amb = mix(ambD, ambL, th) * mix(1.0, 0.35, smoothstep(0.55, 1.0, R.z));
  float ck = max(dot(R, Lk), 0.0);
  float box = pow(ck, 10.0) * 0.75 + smoothstep(0.90, 0.985, ck) * 0.6;
  float halo = pow(ck, 4.0);
  vec3 keyTint = mix(uKeyColor, uCorona * 1.1, tot * (1.0 - th));
  vec3 key = keyTint * (box * mix(8.0, 4.5, th) + halo * mix(0.7, 0.5, th)) * (1.0 - 0.6 * tot);
  float cr = max(dot(R, Lr), 0.0);
  vec3 kick = mix(uRimColor, vec3(1.0), th) * (pow(cr, 14.0) * 0.8 + smoothstep(0.88, 0.98, cr) * 0.8) * mix(4.0, 4.5, th) * (1.0 - 0.5 * tot);
  return amb + key + kick;
}

const vec3 SPEC0 = vec3(1.00, 0.10, 0.00) / vec3(2.10, 2.30, 2.10);
const vec3 SPEC1 = vec3(0.80, 0.55, 0.05) / vec3(2.10, 2.30, 2.10);
const vec3 SPEC2 = vec3(0.25, 1.00, 0.25) / vec3(2.10, 2.30, 2.10);
const vec3 SPEC3 = vec3(0.05, 0.55, 0.80) / vec3(2.10, 2.30, 2.10);
const vec3 SPEC4 = vec3(0.00, 0.10, 1.00) / vec3(2.10, 2.30, 2.10);

void main() {
  vec2 hs = uKnobSize * 0.5;
  vec2 p = vLocal - uKnobCenter;

  // Liquid asymmetry: the half toward +x scales its height by (1 + taper·x/hw).
  float ax = clamp(p.x / hs.x, -1.0, 1.0);
  float ty = 1.0 + uTaper * ax;
  vec2 pw = vec2(p.x, p.y / ty);
  float rc = min(uKnobRadius * uCornerScale, min(hs.x, hs.y));
  vec3 sg = sdgKnob(pw, hs, rc, uCornerN);
  float d = sg.x;
  // Chain rule through the warp (pw.y = p.y / ty(p.x)).
  float dty = abs(p.x) < hs.x ? uTaper / hs.x : 0.0;
  vec2 g = normalize(vec2(sg.y - sg.z * pw.y * dty / ty, sg.z / ty));

  float fw = clamp(fwidth(d), 1e-5, 3.0 / uPxPerUnit);
  float cover = clamp(0.5 - d / fw, 0.0, 1.0);
  if (cover <= 0.0) discard;

  float rin = max(-d, 0.0);
  float W = uRimWidth * clamp(min(hs.x, hs.y) / 0.74, 0.75, 1.15);
  float t = clamp(rin / W, 0.0, 1.0);
  float K = uProfileK;
  float u = 1.0 - t;
  float uk = pow(u, K);
  float base = max(1.0 - uk, 1e-4);
  float h = pow(base, 1.0 / K);                                  // 0 at the edge → 1 on the face
  float dhdt = pow(max(u, 1e-4), K - 1.0) * pow(base, 1.0 / K - 1.0);
  float press = uPress;
  float tanRim = min(uBevel * (1.0 + 0.25 * press) * dhdt, 5.0);
  // Gentle dome over the face: tilt grows toward the rim (rho: 0 deep inside → 1 at the silhouette).
  vec2 pn = p / hs;
  float rho = clamp(1.0 + d / max(min(hs.x, hs.y), 1e-3), 0.0, 1.0);
  float tanDome = uDome * pow(rho, 2.2) * (1.0 + 0.2 * press);
  vec3 N = normalize(vec3(g * (tanRim + tanDome), 1.0));
  float rimness = 1.0 - h;

  // ---------- refraction ----------
  vec2 uv = gl_FragCoord.xy / uResolution;
  vec2 toUv = vec2(uPxPerUnit) / uResolution;
  float A = uRefract * (1.0 + 0.3 * press + 0.25 * uImpact);
  vec2 magOff = -p * (1.0 - 1.0 / uMagnify) * h;
  float rimOff = A * rimness;
  // Local compression of the background (screen px per sampled px) → mip level, avoids shimmering.
  float comp = 1.0 + A * dhdt / W;
  float lod = clamp(log2(comp) * uLodBias + uRimFrost * smoothstep(0.0, 0.6, rimness), 0.0, 5.0);
  vec2 baseUv = uv + magOff * toUv;
  vec2 rimUv = g * rimOff * toUv;
  vec3 refr;
  float disp = uDispersion * smoothstep(0.02, 0.5, rimness);
  if (disp > 0.004) {
    refr  = textureLod(tBackdrop, baseUv + rimUv * (1.0 - disp), lod).rgb * SPEC0;
    refr += textureLod(tBackdrop, baseUv + rimUv * (1.0 - 0.5 * disp), lod).rgb * SPEC1;
    refr += textureLod(tBackdrop, baseUv + rimUv, lod).rgb * SPEC2;
    refr += textureLod(tBackdrop, baseUv + rimUv * (1.0 + 0.5 * disp), lod).rgb * SPEC3;
    refr += textureLod(tBackdrop, baseUv + rimUv * (1.0 + disp), lod).rgb * SPEC4;
  } else {
    refr = textureLod(tBackdrop, baseUv + rimUv, lod).rgb;
  }

  // ---------- medium ----------
  float th, front;
  themeField(uv, th, front);
  float tot = bump(uEclipse, 0.5, 0.075) * (1.0 - th);
  float thick = mix(0.4, 1.0, h);
  vec3 smokeTint = vec3(0.80, 0.765, 0.73);
  vec3 trans = refr * mix(vec3(1.0), smokeTint, uSmoke * thick * (1.0 - th));
  float dimMask = 1.0 - smoothstep(0.25, 1.6, luma(refr));
  trans *= 1.0 - uTotalityDark * tot * max(dimMask, 0.85 * smoothstep(0.0, 0.5, rimness));
  vec3 milkCol = vec3(0.93, 0.915, 0.89);
  trans = mix(trans, milkCol, uMilk * th * 2.4 * rimness * rimness);

  // ---------- lights ----------
  vec2 ptr = uPointer * (0.35 + 0.65 * uHover);
  vec3 Lk = normalize(vec3(uKeyDir.xy * vec2(1.05, 1.0) + ptr * vec2(0.10, 0.08), uKeyDir.z * 0.92));
  vec3 Lr = normalize(vec3(0.64 + ptr.x * 0.05, -0.52 + ptr.y * 0.04, 0.58));
  vec3 V = vec3(0.0, 0.0, 1.0);
  float NdV = max(N.z, 0.0);
  float F = 0.04 + 0.96 * pow(1.0 - NdV, 5.0);
  vec3 R = reflect(-V, N);
  vec3 env = studio(R, Lk, Lr, th, tot);
  // Grazing reflections look into the scene beside the knob: use the real (blurred) surroundings there.
  float graze = smoothstep(0.05, -0.6, R.z);
  if (graze > 0.0) {
    vec3 around = textureLod(tBackdrop, uv + g * (0.22 + 0.25 * rimness) * toUv, 3.5).rgb;
    env = mix(env, around * 0.7 + env * 0.25, graze * 0.4);
  }
  vec3 refl = env * F * uReflect;

  // Sharp glints: key (top-left) and kicker (bottom-right), HDR so the bloom just catches them.
  vec3 Hk = normalize(Lk + V);
  vec3 Hr = normalize(Lr + V);
  float gk = pow(max(dot(N, Hk), 0.0), 420.0);
  float gr = pow(max(dot(N, Hr), 0.0), 700.0);
  vec3 glintKey = mix(uKeyColor, uCorona * 1.2, tot);
  vec3 glints = (glintKey * gk * 3.0 * (1.0 - 0.45 * tot) + mix(uRimColor, vec3(1.0), th) * gr * 2.4) * uGlint;

  // Bright internal reflection band along the bottom inside edge.
  float band = exp(-pow((rin - W * 0.30) / (W * 0.20), 2.0));
  float bottom = smoothstep(0.15, 0.95, dot(g, normalize(vec2(0.38, -1.0))));
  vec3 bandCol = mix(uKeyColor * 0.075, vec3(1.0, 0.985, 0.95) * 0.55, th) * (1.0 - 0.6 * tot);
  vec3 inner = bandCol * band * bottom * uInnerBand;

  // Broad reflection across the flat face (softbox seen at near-normal incidence) + a faint diagonal sweep.
  float diag = dot(pn, normalize(vec2(0.78, -0.62)));
  float sweep = exp(-pow((dot(pn, normalize(vec2(0.62, 0.78))) + 0.15) / 0.42, 2.0));
  // Localised to the upper-left of the face so the centre (celestial body) stays clear.
  float face = (smoothstep(-0.05, -1.05, diag) + sweep * mix(0.12, 0.15, th)) * h;
  vec3 faceCol = mix(vec3(0.050, 0.046, 0.040), vec3(0.06, 0.059, 0.057), th) * (1.0 - 0.7 * tot) * face * uSheen;

  // Broad soft sheen hugging the top-left rim (large softbox seen across the curved bevel).
  float tl = max(dot(g, normalize(Lk.xy)), 0.0);
  float rimSheenW = exp(-pow((rin - W * 0.32) / (W * 0.45), 2.0));
  vec3 rimSheen = mix(uKeyColor * 0.11, vec3(0.85), th) * pow(tl, mix(4.0, 2.6, th)) * rimSheenW * uSheen * (1.0 - 0.6 * tot);

  // Internal caustic: key light focused by the lens toward the lower-right inside of the glass (soft, broad).
  vec2 cpos = p - hs * vec2(0.40, -0.58);
  float caus = exp(-dot(cpos / (hs * vec2(0.50, 0.28)), cpos / (hs * vec2(0.50, 0.28))));
  caus *= smoothstep(0.0, 0.5, t) * (0.6 + 0.4 * h);
  vec3 causCol = mix(uKeyColor * 0.022, vec3(0.07, 0.068, 0.066), th) * caus * uInnerBand * (1.0 - 0.75 * tot);

  // Celestial light trapped in the glass: a warm glow hugging the inside of the rim while it shines.
  float glowAmt = (uGlow * 0.55 * (1.0 - tot) + uFlare * 1.6) * (1.0 - 0.75 * th);
  vec3 trapped = uCorona * glowAmt * exp(-rin / (W * 0.45)) * 0.16 * uInnerGlow;

  // The moving light front rakes across the glass: its curved rim catches the band of low light first.
  vec3 frontTint = mix(vec3(0.62, 0.70, 0.86), uCorona, uTheme);
  vec3 frontSheen = frontTint * front * (0.10 + 0.5 * smoothstep(0.0, 0.7, rimness)) * 0.35;

  // Silhouette: bright hairline (grazing Fresnel) brighter top-left / bottom-right, dark definition line inside.
  float hairD = exp(-rin / (fw * 1.4));
  float ang = 0.30 + 0.70 * pow(max(dot(g, normalize(vec2(-0.62, 0.78))), 0.0), 1.5)
                   + 0.55 * pow(max(dot(g, normalize(vec2(0.70, -0.70))), 0.0), 2.0);
  vec3 hairCol = mix(uKeyColor * 0.55, vec3(1.25), th) * mix(1.0, 0.75, tot);
  vec3 hair = hairCol * hairD * ang * uHairline * (1.0 - 0.45 * th);
  // Light theme: a thin grey line just inside the bright silhouette, then a soft bright line (thick-glass contour).
  float darkLine = exp(-pow((rin - fw * 2.4) / (fw * 1.5), 2.0)) * uEdgeDark * th;
  float brightLine = exp(-pow((rin - fw * 5.0) / (fw * 1.6), 2.0)) * th * (0.45 + 0.55 * ang);
  // Bevel shading: the side of the rim facing the key light brightens, the far side dims.
  float facing = dot(g, normalize(Lk.xy));
  float bw = smoothstep(0.0, 0.18, t) * (1.0 - smoothstep(0.55, 1.0, t));
  float bevelShade = 1.0 + facing * bw * mix(0.10, 0.30, th);

  vec3 col = (trans * (1.0 - F) + faceCol * (1.0 - F) + causCol) * bevelShade + refl + rimSheen + inner + glints + trapped + frontSheen + hair;
  col = col * (1.0 - darkLine) + vec3(1.0, 0.995, 0.985) * brightLine * 0.25;

  if (uDebugView > 0.5) {
    int dv = int(uDebugView + 0.5);
    if (dv == 1) col = N * 0.5 + 0.5;
    else if (dv == 2) col = vec3(h, t, rimness);
    else if (dv == 3) col = trans * (1.0 - F) * bevelShade;              // transmitted only
    else if (dv == 4) col = refl;                                         // reflection only
    else if (dv == 5) col = rimSheen + inner + glints + causCol + trapped + frontSheen + hair + faceCol; // art-directed adds
    else if (dv == 6) col = refr;                                         // raw refracted backdrop
  }
  gl_FragColor = vec4(max(col, 0.0), cover);
}
`;