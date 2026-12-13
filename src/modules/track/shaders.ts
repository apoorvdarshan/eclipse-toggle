import { GLSL_COMMON, GLSL_SHARED_UNIFORMS } from '../../core/glsl/common';

/**
 * Track shaders. Both layers are quads in toggle-local units (origin = track centre, x right, y up).
 * The vertex shader scales a unit plane by `uQuad`, so `vLocal` is in toggle units, and passes the view-space
 * basis of the toggle plane so highlights respond to the pointer tilt.
 */
export const TRACK_VERT = /* glsl */ `
uniform vec2 uQuad;
varying vec2 vLocal;
varying vec3 vViewPos;
varying vec3 vBx;
varying vec3 vBy;
varying vec3 vBz;
void main() {
  vec2 local = position.xy * uQuad;
  vLocal = local;
  vec4 mv = modelViewMatrix * vec4(local, 0.0, 1.0);
  vViewPos = mv.xyz;
  vBx = normalize(normalMatrix * vec3(1.0, 0.0, 0.0));
  vBy = normalize(normalMatrix * vec3(0.0, 1.0, 0.0));
  vBz = normalize(normalMatrix * vec3(0.0, 0.0, 1.0));
  gl_Position = projectionMatrix * mv;
}
`;

/** Uniforms + helpers shared by both track fragment shaders. */
const TRACK_COMMON = /* glsl */ `
varying vec2 vLocal;
varying vec3 vViewPos;
varying vec3 vBx;
varying vec3 vBy;
varying vec3 vBz;

uniform float uDpr;
uniform vec3 uFrontWarm;
uniform vec3 uFrontCool;

// Rounded-box SDF + outward unit gradient (iq's sdgBox, rounded). x = distance (negative inside), yz = gradient.
vec3 trackSDG(vec2 p) {
  vec2 b = uTrackSize * 0.5;
  float r = min(uTrackRadius, min(b.x, b.y));
  vec2 w = abs(p) - (b - r);
  vec2 sg = vec2(p.x < 0.0 ? -1.0 : 1.0, p.y < 0.0 ? -1.0 : 1.0);
  float gm = max(w.x, w.y);
  vec2 q = max(w, 0.0);
  float l = length(q);
  vec2 grad = gm > 0.0 ? q / max(l, 1e-6) : (w.x > w.y ? vec2(1.0, 0.0) : vec2(0.0, 1.0));
  return vec3((gm > 0.0 ? l : gm) - r, sg * grad);
}

// On-screen direction of a toggle-local 2D direction (accounts for the pointer tilt).
vec2 toScreenDir(vec2 g) {
  vec2 v = vBx.xy * g.x + vBy.xy * g.y;
  return v / max(length(v), 1e-5);
}

// Size of one drawing-buffer pixel in toggle units at this fragment (tilt/perspective aware) -> crisp AA at any DPR.
float pixelUnits() {
  return max(length(fwidth(vLocal)) * 0.70710678, 1e-5);
}

// Light-front tint: warm sunlight when day arrives, cooler dusk when it leaves.
vec3 frontTint() {
  return mix(uFrontCool, uFrontWarm, smoothstep(0.15, 0.85, uTheme));
}
`;

/**
 * Floor (renderOrder 10): the frosted glass slab body. Samples the silk (tBackground, mipmapped) with a disc blur,
 * bent inward along the bevel (a convex edge compresses the view of the cloth), smoky in dark mode and milky in
 * light mode, per-pixel themed by the shared light front.
 */
export const FLOOR_FRAG = /* glsl */ `
${GLSL_SHARED_UNIFORMS}
${GLSL_COMMON}
${TRACK_COMMON}

uniform float uFrost;          // blur radius (toggle units)
uniform float uRefract;        // bevel refraction displacement (toggle units)
uniform float uBevel;          // bevel width (toggle units)
uniform float uDarkTransmit;   // how much cloth light passes in dark mode
uniform float uLightTransmit;  // ... in light mode
uniform float uSmoke;          // smoky veil (dark)
uniform float uDarkDesat;      // dark-mode desaturation of the transmitted cloth
uniform float uMilk;           // milky veil (light)
uniform float uFloorAlpha;
uniform vec3 uSmokeColor;
uniform vec3 uMilkColor;
uniform vec3 uShadeColor;      // inner shadow tint (light)

const vec2 VOGEL[12] = vec2[12](
  vec2(0.07397, 0.19025), vec2(-0.31706, -0.15644), vec2(0.43824, -0.12758), vec2(-0.28039, 0.46157),
  vec2(-0.11910, -0.60068), vec2(0.54567, 0.40073), vec2(-0.73168, 0.07948), vec2(0.52186, -0.59385),
  vec2(0.01739, 0.84145), vec2(-0.61445, -0.64352), vec2(0.93332, 0.06251), vec2(-0.76442, 0.61155)
);

void main() {
  vec2 p = vLocal;
  vec3 sdg = trackSDG(p);
  float d = sdg.x;
  float px = pixelUnits();
  float cov = clamp(0.5 - d / px, 0.0, 1.0);
  if (cov <= 0.0) discard;
  vec2 g = sdg.yz;
  float s = max(-d, 0.0);
  vec2 gs = toScreenDir(g);

  vec2 suv = gl_FragCoord.xy / uResolution;
  float th, fr;
  themeField(suv, th, fr);

  // Bevel: slope 1 at the outer edge -> 0 at uBevel inside. Refraction pulls the cloth from further inside.
  float e = saturate(s / uBevel);
  float slope = (1.0 - e) * (1.0 - e);
  vec2 uv = suv - gs * (uRefract * slope * uPxPerUnit) / uResolution;

  // Frosted transmission: Vogel-disc blur on the mip chain (smooth, no noise, 12 cached taps).
  float bgScale = uBgResolution.x / uResolution.x;
  float rPx = uFrost * uPxPerUnit * bgScale;
  float lod = log2(max(rPx * 0.42, 1.0));
  vec2 rUV = vec2(rPx) / uBgResolution;
  vec3 frost = vec3(0.0);
  for (int i = 0; i < 12; i++) frost += textureLod(tBackground, uv + VOGEL[i] * rUV, lod).rgb;
  frost *= 1.0 / 12.0;
  float lum = luma(frost);

  // Dark: smoky crystal - the cloth glows through, dimmed, with a faint grey veil that lifts pure blacks.
  vec3 darkC = mix(frost, vec3(lum), uDarkDesat) * uDarkTransmit + uSmokeColor * uSmoke;

  // Light: milky - slightly desaturated and softly lifted by scattered light (relative to the light actually arriving
  // here, so the glass never glows ahead of the cloth while the front is still passing), soft inner shadow at the bottom.
  vec3 lightC = mix(frost, vec3(lum), 0.1) * uLightTransmit + uMilkColor * (uMilk * lum);
  float bottom = saturate(-gs.y * 1.2 + 0.1);
  float innerShade = exp(-s / 0.035) * (0.2 + 0.8 * bottom);
  lightC = mix(lightC, lightC * uShadeColor, 0.45 * innerShade);

  vec3 col = mix(darkC, lightC, th);

  // Flat top surface: faint reflection of the key softbox (moves with tilt), stronger on the pale theme.
  vec3 V = normalize(-vViewPos);
  vec3 R = reflect(-V, normalize(vBz));
  float box = smoothstep(0.35, 0.95, dot(R, normalize(uKeyDir + vec3(0.0, 0.0, 0.6))));
  col += uKeyColor * box * mix(0.004, 0.012, th);

  // The passing light front scatters inside the frosted glass.
  col += frontTint() * fr * mix(0.035, 0.06, th) * (0.6 + 0.4 * slope);

  // Faint inner glow while pressed.
  col += uFrontWarm * uPress * mix(0.06, 0.1, th) * exp(-s / 0.09) * (0.35 + 0.65 * lum / (lum + 0.15));

  float a = cov * uFloorAlpha;
  gl_FragColor = vec4(col * a, a);
}
`;

/**
 * Rim + inactive icons + focus ring (renderOrder 30, above lightplay's floor effects at 20).
 * Premultiplied output: ink and outlines composite "over", highlights are additive (alpha untouched).
 */
export const RIM_FRAG = /* glsl */ `
${GLSL_SHARED_UNIFORMS}
${GLSL_COMMON}
${TRACK_COMMON}

uniform float uRimGain;
uniform float uLineWidth;      // minimum rim line width (toggle units); never thinner than ~1.25 px
uniform float uBevelGlow;
uniform vec3 uRimDark;
uniform vec3 uRimLight;
uniform vec3 uOutline;         // darker definition line (light theme)
uniform float uOutlineAlpha;
uniform vec3 uInkDark;
uniform vec3 uInkLight;
uniform float uInkAlphaDark;
uniform float uInkAlphaLight;
uniform vec2 uIconVis;         // x: sun (left slot), y: moon (right slot) - from knob coverage x calm (CPU)
uniform float uIconX;          // slot centre |x|
uniform float uIconScale;
uniform float uStroke;         // icon stroke width (toggle units)
uniform vec3 uFocusDark;
uniform vec3 uFocusLight;
uniform vec3 uSpill;           // celestial light colour
uniform float uMotion;         // 0 under prefers-reduced-motion (freezes the focus-ring sweep)

// Thin outline sun: ring + 8 short rounded rays (octant folding, no trig).
float sdSunIcon(vec2 q, float hw) {
  const float RING = 0.072;
  const float R1 = 0.122;
  const float R2 = 0.164;
  float ring = abs(length(q) - RING) - hw;
  q = abs(q);
  if (q.y > q.x) q = q.yx;
  float r0 = sdSegment(q, vec2(R1, 0.0), vec2(R2, 0.0));
  float r45 = sdSegment(q, vec2(R1) * 0.70710678, vec2(R2) * 0.70710678);
  return min(ring, min(r0, r45) - hw);
}

// Thin outline crescent: outer circle minus a bite circle (up-right); exact distance to both arcs -> round joins.
float sdMoonIcon(vec2 q, float hw) {
  const float MR = 0.162;
  vec2 tA = vec2(0.0, MR);
  vec2 tB = vec2(MR, 0.0);
  float tips = min(length(q - tA), length(q - tB));
  float dOuter = (q.x > 0.0 && q.y > 0.0) ? tips : abs(length(q) - MR);
  vec2 qb = q - vec2(0.5 * MR);
  float dInner = (qb.x + qb.y <= 0.0) ? abs(length(qb) - 0.70710678 * MR) : tips;
  return min(dOuter, dInner) - hw;
}

void overC(inout vec4 acc, vec3 c, float a) {
  acc.rgb = c * a + acc.rgb * (1.0 - a);
  acc.a = a + acc.a * (1.0 - a);
}

void main() {
  vec2 p = vLocal;
  vec3 sdg = trackSDG(p);
  float d = sdg.x;
  vec2 g = sdg.yz;
  float px = pixelUnits();
  float s = -d;

  vec2 ai = vec2(abs(p.x) - uIconX, p.y);
  bool nearIcon = max(uIconVis.x, uIconVis.y) > 0.002 && abs(ai.x) < 0.25 && abs(ai.y) < 0.25;
  bool nearEdge = d > -0.2 && d < 0.03 + 2.0 * px;
  bool nearFocus = uFocus > 0.002 && d > -0.01 && d < 0.2;
  if (!(nearIcon || nearEdge || nearFocus)) discard;

  vec2 suv = gl_FragCoord.xy / uResolution;
  float th, fr;
  themeField(suv, th, fr);

  vec4 acc = vec4(0.0);

  // ---- inactive icons (ink) ----
  if (nearIcon) {
    float a = 0.0;
    float hw = 0.5 * uStroke;
    if (uIconVis.x > 0.002) {
      float sc = uIconScale * mix(0.9, 1.0, uIconVis.x);
      float di = sdSunIcon((p - vec2(-uIconX, 0.0)) / sc, hw / sc) * sc;
      a = max(a, clamp(0.5 - di / px, 0.0, 1.0) * uIconVis.x);
    }
    if (uIconVis.y > 0.002) {
      float sc = uIconScale * mix(0.9, 1.0, uIconVis.y);
      float di = sdMoonIcon((p - vec2(uIconX, 0.0)) / sc, hw / sc) * sc;
      a = max(a, clamp(0.5 - di / px, 0.0, 1.0) * uIconVis.y);
    }
    float alpha = min(a * mix(uInkAlphaDark, uInkAlphaLight, th) * (1.0 + 0.08 * uHover), 0.97);
    overC(acc, mix(uInkDark, uInkLight, th), alpha);
  }

  // ---- rim: crisp specular line, inner bevel, definition outline ----
  if (nearEdge) {
    float cov = clamp(0.5 - d / px, 0.0, 1.0);
    vec2 gs = toScreenDir(g);
    vec2 k2 = normalize(uKeyDir.xy);
    float kd = dot(gs, k2);
    float lobeKey = pow(saturate(kd), 2.0);
    float lobeKick = pow(saturate(-kd), 3.0);
    float lobeHor = gs.y * gs.y;
    float wl = max(uLineWidth * mix(1.0, 1.5, th), 1.25 * px);
    float band = cov - clamp(0.5 - (d + wl) / px, 0.0, 1.0);   // box-filtered line d in [-wl, 0]
    float past = clamp((s - wl) / px + 0.5, 0.0, 1.0);          // inside the line
    float tail = exp(-max(s - wl, 0.0) / (wl * 1.4)) * past;     // soft inward falloff of the line

    // Light theme: soft darker band just inside the white rim (the bevel's shadow side) + whisper of an outline
    // outside it. Profile k*e^(1-k): ramps in from the line, peaks bandW inside it, relaxes into the milky interior.
    float bandW = mix(0.011, gs.y > 0.0 ? 0.0065 : 0.017, abs(gs.y)); // tight under the top edge, soft along the bottom
    float kb = max(s - wl, 0.0) / bandW;
    float darkBand = past * kb * exp(1.0 - kb) * mix(0.85, 1.0, saturate(-gs.y));
    overC(acc, uOutline, darkBand * uOutlineAlpha * th);
    float outer = clamp(0.5 + d / px, 0.0, 1.0) * (1.0 - smoothstep(0.0, 0.014, d));
    overC(acc, uOutline, outer * uOutlineAlpha * 0.45 * th);

    vec3 rimCol = mix(uRimDark, uRimLight, th);
    // Hover: the whole rim lifts a little and glints where the pointer is closest (reads as a live reflection).
    vec2 ptrPx = (uPointer * 0.5 + 0.5) * uResolution;
    float ptrD = length(gl_FragCoord.xy - ptrPx) / uPxPerUnit;
    float glint = uHover * exp(-ptrD * ptrD * 3.2);
    float I = uRimGain * mix(1.0, 3.2, th) * (0.55 + 1.3 * lobeKey + 0.6 * lobeKick + 0.7 * lobeHor)
            * (1.0 + 0.3 * uHover + 0.9 * glint);
    vec3 hl = rimCol * I * (band + 0.06 * (1.0 - th) * tail);

    // Inner bevel: soft internal reflection just inside the line (dark theme); on the pale theme a faint lit band
    // sits behind the dark definition line, so the edge reads as a thick glass bevel.
    float bev = exp(-max(s, 0.0) / 0.035) * clamp(s / px + 0.5, 0.0, 1.0);
    hl += rimCol * bev * uBevelGlow * (0.35 + lobeKey + 0.6 * lobeHor) * (1.0 - th);
    float litBand = smoothstep(wl + 0.008, wl + 0.03, s) * exp(-max(s - wl - 0.03, 0.0) / 0.035);
    hl += rimCol * litBand * th * 0.12 * (0.5 + lobeKey + 0.5 * lobeHor);

    // The light front rakes across the glass edge: a warm glint runs along the rim as day (or dusk) passes.
    hl += frontTint() * fr * (band * 2.0 + tail * 0.35 + bev * 0.12);

    // Celestial light from the knob catches the rim (sun mid-transition / diamond ring).
    vec2 toK = uKnobCenter - p;
    float dist = length(toK);
    float facing = saturate(dot(-g, toK / max(dist, 1e-4)));
    float spill = (uGlow * 0.8 + uFlare * 2.0) * exp(-dist * 1.4) * (0.3 + 0.7 * facing);
    hl += uSpill * spill * (band * 1.6 + bev * 0.1);

    // Faint inner glow while pressed.
    hl += uFrontWarm * uPress * 0.05 * bev;

    acc.rgb += hl;
  }

  // ---- keyboard focus ring: 0.06 outside the pill, ~2 CSS px, slow luminous sweep ----
  if (nearFocus) {
    float fe = smoothstep(0.0, 1.0, uFocus);
    float off = mix(0.03, 0.06, fe);
    float wf = 2.0 * uDpr / uPxPerUnit;
    float dr = abs(d - off) - 0.5 * wf;
    float ring = clamp(0.5 - dr / px, 0.0, 1.0) * fe;
    float ang = atan(p.y, p.x * (uTrackSize.y / uTrackSize.x));
    float sweep = 0.78 + 0.22 * cos(ang - uTime * 1.3 * uMotion);
    overC(acc, mix(uFocusDark, uFocusLight, th) * sweep, ring);
  }

  gl_FragColor = acc;
}
`;