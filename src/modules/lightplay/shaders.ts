import { GLSL_COMMON, GLSL_SHARED_UNIFORMS } from '../../core/glsl/common';

/** Toggle-local quad: passes position.xy (toggle-local units) to the fragment shader. */
export const LOCAL_VERT = /* glsl */ `
varying vec2 vLocal;
void main() {
  vLocal = position.xy;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

/** Helpers shared by both lightplay passes. */
const LP_COMMON = /* glsl */ `
// Cosine-weighted fraction of the sky hidden from a ground point by an opaque half-plane floating at height h,
// the point being at signed distance d from the plane's edge (d < 0: underneath). Exact for a straight edge.
float skyOcclusion(float d, float h) { return 0.5 - 0.5 * d * inversesqrt(d * d + h * h); }

// In-plane displacement of a cast shadow per unit of height (away from the key light).
vec2 shadowDir() {
  vec3 L = normalize(uKeyDir);
  return -L.xy / max(L.z, 0.3);
}

// Gaussian line profile with separate widths on either side of the crest.
float crest2(float x, float sOut, float sIn) {
  float s = x > 0.0 ? sOut : sIn;
  return exp(-0.5 * x * x / (s * s));
}
`;

/**
 * Pass 1 (renderOrder 5): soft drop shadow of the floating glass pill onto the silk.
 * Multiplicative (blend: dst * src.rgb), warm-grey in light, a subtle deepening in dark.
 */
export const SILK_SHADOW_FRAG = /* glsl */ `
${GLSL_SHARED_UNIFORMS}
${GLSL_COMMON}
${LP_COMMON}
uniform float uLift;     // layout.lift (toggle units)
uniform vec2  uTilt;     // layout.tilt (radians)
uniform vec4  uSilkA;    // x: float height of the pill above the cloth, y: penumbra per height, z: sky-occlusion height scale, w: extra knob height
uniform vec4  uSilkB;    // x: key-shadow density dark, y: light, z: sky occlusion dark, w: light
uniform vec3  uTintDark; // multiplier at full occlusion
uniform vec3  uTintLight;
varying vec2 vLocal;

void main() {
  vec2 p = vLocal;
  vec2 hs = uTrackSize * 0.5;
  // Height of the glass above the cloth here: base + hover lift + a hint of the pointer tilt.
  float h = max(uSilkA.x + uLift * 1.6 + 0.3 * (p.y * uTilt.x - p.x * uTilt.y), 0.04);
  vec2 sdir = shadowDir();
  float dK = sdRoundBox(p - sdir * h, hs, uTrackRadius);
  float dA = sdRoundBox(p - sdir * (h * 0.3) - vec2(0.0, 0.03), hs, uTrackRadius);
  const float REACH = 0.95;
  if (min(dK, dA) > REACH) discard;

  // Glass transmits: deep under the slab the cloth still gets most of the light; the rounded rim bends light
  // away, so the shadow is densest along its border.
  float w = 0.035 + h * uSilkA.y;
  float key = 1.0 - smoothstep(-w, w, dK);
  key *= mix(0.32, 1.0, exp(-max(-dK - 0.5 * w, 0.0) / (1.4 * w + 0.03)));

  // Sky light: wide, soft occlusion under the floating slab (windowed to exactly zero inside the quad).
  float ao = skyOcclusion(dA, 0.1 + h * uSilkA.z) * (1.0 - smoothstep(0.42, REACH, dA));
  ao *= mix(1.0, 0.45, smoothstep(-0.05, -0.45, dA));

  // The thick knob adds a little density on its side.
  float dKn = sdRoundBox(p - uKnobCenter - sdir * (h + uSilkA.w), uKnobSize * 0.5, uKnobRadius);
  float aoK = skyOcclusion(dKn, 0.12 + h) * (1.0 - smoothstep(0.2, 0.62, dKn));
  aoK *= mix(1.0, 0.4, smoothstep(-0.05, -0.4, dKn));

  float theme, front;
  themeField(gl_FragCoord.xy / uResolution, theme, front);
  float occ = mix(uSilkB.x, uSilkB.y, theme) * key + mix(uSilkB.z, uSilkB.w, theme) * (ao + 0.4 * aoK);
  // While the knob itself is the light source (the bead, the emerging incandescent sun) the light pouring out of
  // the toggle onto the cloth can't be shadowed by it: the drop shadow relaxes.
  float emit = saturate(uFlare + uGlow * smoothstep(0.49, 0.62, uEclipse));
  occ = clamp(occ * (1.0 - 0.3 * emit), 0.0, 0.9);
  vec3 tint = mix(uTintDark, uTintLight, theme);
  gl_FragColor = vec4(mix(vec3(1.0), tint, occ), 1.0);
}
`;

/**
 * Pass 2 (renderOrder 20, on the track floor): knob shadow, contact occlusion and focused light (multiplicative,
 * via alpha — may exceed 1 where the lens concentrates light), caustic glow + celestial spill (additive, via rgb).
 * Blend: dst * src.a + src.rgb.
 */
export const FLOOR_FRAG = /* glsl */ `
${GLSL_SHARED_UNIFORMS}
${GLSL_COMMON}
${LP_COMMON}
uniform vec4  uKnobA;   // x: lens height above the floor, y: penumbra per height, z: shadow density dark, w: light
uniform vec4  uKnobB;   // x: lens thickness (body shadow), y: body shadow weight, z: fold gap darkness, w: corner radius scale
uniform vec4  uCausA;   // x: caustic glow (additive) dark, y: light, z: secondary filaments, w: detail (0 skips them)
uniform vec4  uCausB;   // x: focusing gain (multiplicative) dark, y: light, z: core brightening, w: totality dimming
uniform vec4  uSpillA;  // x: moonlight, y: sunlight, z: diamond flash, w: totality darkness
uniform vec3  uLiquid;  // x: taper (liquid asymmetry, + → +x half fuller), y: dock/wall impact, z: slosh (smoothed x velocity)
uniform float uPhase;   // liquid phase (slow drift + accumulated motion/deformation)
uniform vec3  uCausDark;
uniform vec3  uCausLight;
uniform vec3  uMoonCol;
uniform vec3  uSunCol;
uniform vec3  uFlashCol;
varying vec2 vLocal;

// Same silhouette as the glass: rounded box with the glass' corner scale and its liquid asymmetry warp.
float sdKnob(vec2 q) {
  vec2 hs = uKnobSize * 0.5;
  float ax = clamp(q.x / hs.x, -1.0, 1.0);
  float ty = 1.0 + uLiquid.x * ax * (1.5 - 0.5 * ax * ax); // the glass' smooth taper s(u) = u(1.5 − 0.5u²)
  float rc = min(uKnobRadius * uKnobB.w, min(hs.x, hs.y));
  return sdRoundBox(vec2(q.x, q.y / ty), hs, rc);
}

void main() {
  vec2 p = vLocal;

  // Only the track floor receives these (the rim, drawn later, covers the wall band).
  float dT = sdRoundBox(p, uTrackSize * 0.5, uTrackRadius);
  float aaT = max(fwidth(dT), 1e-4);
  float floorMask = 1.0 - smoothstep(-0.03 - aaT, 0.0, dT);
  if (floorMask <= 0.0) discard;

  float theme, front;
  themeField(gl_FragCoord.xy / uResolution, theme, front);

  vec2 sdir = shadowDir();
  float hK = uKnobA.x * (1.0 - 0.45 * uPress);
  vec2 q = p - uKnobCenter;          // knob frame
  vec2 qs = q - sdir * hK;           // projected (shadow) frame of the bottom outline
  float kd = sdKnob(q);
  float sd = sdKnob(qs);
  float px = 1.0 / max(uPxPerUnit, 1.0);

  // ---- Occlusion ------------------------------------------------------------------------------
  // Contact/sky occlusion hugging the lens edge; the flat glass centre passes most light through.
  float ao = skyOcclusion(kd, 0.045 + hK * 0.6);
  ao *= mix(1.0, 0.15, smoothstep(0.0, -0.14, kd));
  // Key shadow of the bottom outline: denser under the projected rim band (its light is bent into the caustic),
  // light under the flat centre.
  float w = 0.02 + hK * uKnobA.y;
  float keyOcc = 1.0 - smoothstep(-w, w, sd);
  float rimZone = smoothstep(-0.26, -0.02, sd);
  float key = keyOcc * mix(0.05, 0.4, rimZone);
  // Body shadow of the thick lens (projected from mid-thickness): soft and wide, mostly transmitted where it
  // overlaps the glass itself.
  float sb = sdKnob(q - sdir * (hK + 0.5 * uKnobB.x));
  float wb = 0.04 + 0.6 * uKnobB.x;
  float body = (1.0 - smoothstep(-wb, wb, sb)) * mix(1.0, 0.25, smoothstep(0.02, -0.2, kd));
  float occ = mix(uKnobA.z, uKnobA.w, theme) * (key + 0.6 * ao + uKnobB.y * body);

  // ---- Caustics ------------------------------------------------------------------------------
  vec2 e = vec2(0.003, 0.0);
  vec2 g = vec2(sdKnob(qs + e.xy) - sdKnob(qs - e.xy), sdKnob(qs + e.yx) - sdKnob(qs - e.yx));
  vec2 n = g / max(length(g), 1e-6);           // outward normal of the projected outline
  vec2 ld = normalize(sdir);
  // Liquid lag: while gliding, the focused light leans toward the trailing edge.
  float slosh = clamp(uLiquid.z * 0.07, -0.3, 0.3);
  float far = dot(n, ld) - n.x * slosh;        // 1 on the side facing away from the key light
  // Crescent: brightest where the outline faces straight away from the light, tapering along both sides.
  float arc = pow(saturate((far - 0.2) / 0.8), 1.8);
  // Main fold just inside the projected outline: razor-sharp outer edge, short inner tail (the glass rim
  // magnifies whatever lies here, so the tail must stay tight to read as a sliver through it).
  // The dark-theme key is a small studio light (sharp fold); daylight is a broad sky (softer, wider, brighter).
  float cDist = mix(0.045, 0.075, arc);
  float x = sd + cDist;
  float sOut = mix(0.0045, 0.0075, theme) + 0.005 * (1.0 - arc);
  float sIn = mix(0.012, 0.018, theme);
  float fold = arc * crest2(x, max(sOut, 0.75 * px), max(sIn, 1.4 * px));
  float glow = arc * exp(-0.5 * pow((x + 0.035) / 0.045, 2.0));
  // The light gathered into the fold leaves a thin darker band just outside it.
  float gap = arc * exp(-0.5 * pow((x - 0.6 * cDist) / (0.4 * cDist + 0.004), 2.0));

  // Secondary filaments: the liquid surface is not perfectly smooth, so fainter folds ripple alongside the
  // main one and touch it in soft cusps, wandering as the lens moves and deforms (noise sampled on the unit
  // direction, so it is seamless around the outline).
  float fil = 0.0;
  if (uCausA.w > 0.5) {
    vec2 dirq = normalize(qs / uKnobSize + 1e-5);
    float w1 = snoise(dirq * 0.8 + vec2(0.23 * uPhase, -0.17 * uPhase));
    float w2 = snoise(dirq * 1.15 + vec2(-0.19 * uPhase, 0.27 * uPhase) + 4.7);
    float x1 = x + 0.024 + 0.02 * w1;
    float x2 = x + 0.058 + 0.026 * w2;
    fil = 0.7 * crest2(x1, max(0.0035, 0.7 * px), max(0.009, 1.2 * px))
        + 0.3 * crest2(x2, max(0.005, 0.8 * px), max(0.014, 1.5 * px));
    fil *= pow(saturate((far + 0.05) / 0.8), 1.5);
  }

  // The whole lens converges light a little: a soft brighter core inside the projected outline.
  float core = smoothstep(-0.02, -0.5, sd) * (1.0 - 0.6 * rimZone);

  // A docking wobble momentarily re-focuses the liquid lens: the caustic flares and sharpens, then settles.
  float impact = 1.0 + 0.7 * uLiquid.y;
  float focus = (fold + 0.12 * glow + uCausA.z * fil) * impact;
  vec3 causCol = mix(uCausDark * uCausA.x, uCausLight * uCausA.y, theme);

  // ---- Celestial spill --------------------------------------------------------------------
  float r = length(q);
  float fall = 1.0 / (1.0 + pow(max(r - 0.45, 0.0) / 0.85, 2.0));
  fall *= 1.0 - smoothstep(2.4, 4.4, r);
  float flashFall = 1.0 / (1.0 + pow(max(r - 0.25, 0.0) / 0.45, 2.0));
  float moonFall = 1.0 / (1.0 + r * r / 1.2);
  float moon = uSpillA.x * (1.0 - smoothstep(0.1, 0.46, uEclipse));
  float sun = uSpillA.y * smoothstep(0.49, 0.6, uEclipse) * uGlow;
  // Totality hush: builds as the crescent thins, holds through totality, and ends with the bead — once the
  // sun's edge is out (eclipse > 0.5) daylight is returning, so it never comes back during the afterglow.
  float tot = smoothstep(0.3, 0.49, uEclipse) * (1.0 - smoothstep(0.5, 0.53, uEclipse)) * (1.0 - uFlare);
  float hushR = exp(-r * r / 3.2);
  float hush = 1.0 - uSpillA.w * tot * hushR;
  // Under the glass itself the hush holds through the bead (until the sun's edge is out or daylight reaches the
  // lens): the lens interior stays dark around the diamond ring instead of showing the flash-lit floor as fog.
  float totLens = smoothstep(0.3, 0.49, uEclipse) * (1.0 - smoothstep(0.5, 0.53, uEclipse)) * (1.0 - theme);
  float inLens = 1.0 - smoothstep(-0.12, 0.04, kd);
  float hushLens = totLens * inLens;
  hush *= 1.0 - 0.7 * hushLens;

  // The eclipse hush dims the studio light near the knob too, so the corona owns the moment.
  float causDim = 1.0 - uCausB.w * tot * hushR;
  vec3 add = causCol * focus * causDim;
  float boost = mix(uCausB.x, uCausB.y, theme) * focus * causDim + uCausB.z * core;
  add += (uMoonCol * moon * moonFall + uSunCol * sun * fall) * (1.0 - 0.75 * theme) + uFlashCol * (uSpillA.z * smoothstep(0.3, 1.0, uFlare)) * flashFall * (1.0 - 0.85 * hushLens);
  // The advancing light front grazes the floor as it passes (cool early in the story, warm late — like the silk).
  add += mix(uMoonCol, uSunCol, uTheme) * front * 0.015 * fall;

  float mul = (1.0 - clamp(occ + uKnobB.z * gap, 0.0, 0.9)) * (1.0 + boost) * hush;
  gl_FragColor = vec4(add * floorMask, mix(1.0, mul, floorMask));
}
`;
