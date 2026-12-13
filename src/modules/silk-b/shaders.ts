import { GLSL_COMMON, GLSL_SHARED_UNIFORMS } from '../../core/glsl/common';
import { DRAPE_GLSL } from './drape';

/**
 * silk-b shaders. Linear HDR into the bg target (bands may exceed 1; rest ≲ 1).
 *
 * Vertex: displaces the plane by the analytic drape; passes the low-frequency drape terms (fold coordinate ψ, along-fold
 * modulation, broad undulation + toggle billow — duals, smooth over ~1 unit) for exact interpolation; occlusion from six
 * height taps; key-light visibility by marching the height field toward the climbing sun (soft, fold-aligned shadows).
 *
 * Fragment: the rolled folds per pixel on the interpolated ψ (exact chain-rule derivatives → smooth analytic normals);
 * satin gloss reflecting long strip softboxes (direction space, Gaussian diffuser ⊛ gloss lobe, energy-normalised);
 * the celestial body in the knob as a point light at its true world position (anisotropic gloss streaks + diffuse);
 * night studio (champagne key, faint cool rim, dim ambience) → totality hush → dawn swell on the crest bands → the key
 * climbs from a grazing rake to soft daylight while the sky fills; the shared light front weights daylight toward the
 * toggle. The silk's colour (black ↔ pearl) only changes during totality, when no diffuse light falls on it.
 */

/** Uniforms + helpers used by both stages. */
const SB_COMMON = /* glsl */ `
uniform vec2 uSbKeyEl;    // day key elevation: grazing (dawn) … high (day), rad
uniform vec2 uSbKeyQ;     // day key azimuth (toward the light) in composition space
uniform vec4 uSbShade;    // x occlusion strength, y shadow softness, z march start, w daylight floor away from the toggle
uniform float uSbSun;     // sunrise progress (module: from the light-front channel, so the climb reads over ~1 s)

float sbKeyElev() { return mix(uSbKeyEl.x, uSbKeyEl.y, smoothstep(0.0, 1.0, uSbSun)); }
// Spatial light weight: daylight reaches the cloth around the toggle first (a soft falloff, never a mask edge).
float sbSpread(vec2 uv) { return mix(uSbShade.w, 1.0, smoothstep(0.0, 1.0, themeAt(uv))); }
`;

export const SILKB_VERT = /* glsl */ `
${GLSL_SHARED_UNIFORMS}
${GLSL_COMMON}
${DRAPE_GLSL}
${SB_COMMON}
varying vec2 vQ;
varying vec3 vWorld;
varying vec2 vLit;   // x key-light visibility (soft height-field shadow), y occlusion
varying vec3 vPsi;   // low-frequency drape terms (dual: value, d/dqx, d/dqy)
varying vec3 vAS;
varying vec3 vAC;
varying vec3 vBase;

void main() {
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vec2 q = sbToComp(wp.xy);
  DrapeLow L = drapeLow(q);
  vPsi = L.psi;
  vAS = L.aS;
  vAC = L.aC;
  vBase = L.base;
  float h = drapeFolds(L.psi, L.aS, L.aC).x + L.base.x;
  wp.z += h * uSbComp.w;
  gl_Position = projectionMatrix * viewMatrix * wp;
  vQ = q;
  vWorld = wp.xyz;

  // occlusion: valleys and creases see less of the sky (six taps on two staggered rings)
  const vec2 D0 = vec2(0.955, 0.296), D1 = vec2(-0.221, 0.975), D2 = vec2(-0.733, -0.680);
  float acc = drapeH(q + D0 * 0.06) + drapeH(q + D1 * 0.06) + drapeH(q + D2 * 0.06);
  acc += 0.8 * (drapeH(q - D0 * 0.16) + drapeH(q - D1 * 0.16) + drapeH(q - D2 * 0.16));
  float ao = exp(-max(acc / 5.4 - h, 0.0) * uSbShade.x);

  // key-light visibility: march the height field toward the sun (only while it is up)
  float vis = 1.0;
  if (uSbSun > 0.001) {
    float tanE = tan(sbKeyElev());
    float minC = 1e3;
    float d = uSbShade.z;
    for (int i = 0; i < 9; i++) {
      minC = min(minC, (h + d * tanE - drapeH(q + uSbKeyQ * d)) / d);
      d *= 1.6;
    }
    float pen = uSbShade.y * (0.45 + 0.55 * smoothstep(0.1, 0.9, tanE));   // a low sun casts crisper shadows
    vis = smoothstep(-pen, pen, minC);
  }
  vLit = vec2(vis, ao);
}
`;

export const SILKB_FRAG = /* glsl */ `
${GLSL_SHARED_UNIFORMS}
${GLSL_COMMON}
${DRAPE_GLSL}
${SB_COMMON}
varying vec2 vQ;
varying vec3 vWorld;
varying vec2 vLit;
varying vec3 vPsi;
varying vec3 vAS;
varying vec3 vAC;
varying vec3 vBase;

uniform vec3 uSbStripC[3];    // softbox centre directions (world, unit): 0 night key, 1 night rim, 2 day softbox
uniform vec3 uSbStripA[3];    // long axes (unit, ⟂ C)
uniform vec4 uSbStripP[3];    // diffuser: x extent along, y sigma across, z/w extra softness (rad)
uniform vec3 uSbStripCol[3];  // radiance (linear)
uniform vec4 uSbLobe;         // gloss: x core roughness, y broad roughness, z broad weight, w rim roughness
uniform vec2 uSbEnv;          // night: x dim studio ambience, y grazing sheen
uniform float uSbNightGain;   // night studio gain (the totality hush)
uniform vec3 uSbKnobPos;      // celestial body, world
uniform vec3 uSbKnobCol;      // its intensity (radiance × r²)
uniform float uSbKnobReach;   // lateral reach of its light on the cloth (world units)
uniform vec4 uSbKnobLobe;     // x gloss width along the threads, y across, z gloss gain, w black-silk scatter
uniform vec3 uSbAlbedoN;      // black silk
uniform vec3 uSbAlbedoD;      // pearl silk
uniform vec3 uSbSky;          // day sky radiance
uniform vec3 uSbKeyWarm;      // low sun, going light (dawn)
uniform vec3 uSbDusk;         // low sun, going dark (dusk)
uniform vec3 uSbKeyDay;       // high day key
uniform float uSbDir;         // 1 → light (warm dawn) … 0 → dark (cool dusk)
uniform vec4 uSbDayRamp;      // x key ramp end, y sky ramp start, z sky ramp power (in sunrise progress), w dawn swell
uniform float uSbDebug;

// Reflection of a long strip softbox (direction space): a diffuser with a bright core and soft falloff (Gaussian
// across, flat-topped along) convolved with the gloss lobe (stretched along the strip); the peak is normalised so a
// rougher lobe spreads the same energy wider instead of brightening. Two roughnesses at once (core + broad sheen).
// Angles from direction cosines (tangent along, sine across): identical near the strip, cheaper than atan/asin.
vec2 stripI2(vec3 R, vec3 c, vec3 a, vec4 P, vec2 rough) {
  vec3 b = cross(c, a);
  float rc = dot(R, c);
  float al = dot(R, a) / max(rc, 0.08);
  float be = dot(R, b);
  vec2 sa2 = P.x * P.x + P.z * P.z + 6.0 * rough * rough;
  vec2 sb2 = P.y * P.y + P.w * P.w + rough * rough;
  vec2 qa = (al * al) / sa2;
  vec2 v = exp(-0.5 * (qa * qa + (be * be) / sb2)) * (P.y * inversesqrt(sb2));
  return rc > -0.2 ? v : vec2(0.0);
}

void main() {
  // the rolled folds per pixel on the interpolated (smooth) fold coordinate → exact analytic normals, no faceting
  vec3 hd = drapeFolds(vPsi, vAS, vAC) + vBase;
  vec2 g = sbFromCompDir(hd.yz);                 // world slope of the cloth
  vec3 N = normalize(vec3(-g, 1.0));
  vec3 V = normalize(cameraPosition - vWorld);
  vec2 tw = sbFromCompDir(normalize(vec2(vPsi.z, -vPsi.y) + 1e-6));
  vec3 T = normalize(vec3(tw, dot(tw, g)));      // along the fold / warp threads
  vec3 Bt = normalize(cross(N, T));
  float NoV = max(dot(N, V), 1e-3);
  vec3 R = reflect(-V, N);
  float vis = vLit.x;
  float ao = vLit.y;
  float fv = 1.0 - NoV;
  float fv2 = fv * fv;
  float fres = 0.04 + 0.96 * fv2 * fv2 * fv;

  // ---------------- the celestial body in the knob: a point light at its true position ----------------
  vec3 Lv = uSbKnobPos - vWorld;
  float r2 = dot(Lv, Lv);
  vec3 Lk = Lv * inversesqrt(r2);
  float NoLk = max(dot(N, Lk), 0.0);
  vec3 Ik = uSbKnobCol / r2 * exp(-dot(Lv.xy, Lv.xy) / (uSbKnobReach * uSbKnobReach));
  vec3 Hk = normalize(Lk + V);
  float ht = dot(Hk, T), hb = dot(Hk, Bt), hn = max(dot(Hk, N), 1e-3);
  // satin gloss of a small bright source: tight across the threads, stretched along them (crisp streaks on the folds)
  float AT = uSbKnobLobe.x, AB = uSbKnobLobe.y;
  float Dk = exp(-(ht * ht / (AT * AT) + hb * hb / (AB * AB)) / (hn * hn)) / (PI * AT * AB * hn * hn * hn * hn);

  // ---------------- light story ----------------
  float th = uSbSun;
  float spread = sbSpread(gl_FragCoord.xy / uBgResolution);
  // the silk's colour changes only while no diffuse light falls on it (totality: the world is dark)
  float albK = smoothstep(0.42, 0.495, uEclipse);
  vec3 albedo = mix(uSbAlbedoN, uSbAlbedoD, albK);
  vec3 diffE = vec3(0.0);
  vec3 spec = vec3(0.0);

  // night studio: champagne key + faint cool rim, hushed through totality; the first light of day swells the crest
  // bands warm-white (dawn) or cools them (dusk) before they hand over to the day softbox
  float dawn = smoothstep(0.0, 0.12, th) * (1.0 - smoothstep(0.2, 0.55, th));
  float nightFade = smoothstep(0.15, 0.6, th);
  float nightK = uSbNightGain * (1.0 - nightFade) * (1.0 + uSbDayRamp.w * dawn * spread);
  if (nightK > 1e-3) {
    vec3 lowSun = mix(uSbDusk / max(luma(uSbDusk), 1e-3), uSbKeyWarm / max(luma(uSbKeyWarm), 1e-3), uSbDir);
    vec3 keyTint = mix(vec3(1.0), lowSun * 0.85 + 0.15, dawn);
    vec2 k2 = stripI2(R, uSbStripC[0], uSbStripA[0], uSbStripP[0], uSbLobe.xy);
    vec3 sN = uSbStripCol[0] * keyTint * ((1.0 - uSbLobe.z) * k2.x + uSbLobe.z * k2.y)
            + uSbStripCol[1] * stripI2(R, uSbStripC[1], uSbStripA[1], uSbStripP[1], uSbLobe.ww).x;
    // the dark studio is not pitch black: a dim warm ambience (brighter up-left) hints at the cloth's volume,
    // plus satin's grazing sheen on flanks turning away from the viewer
    float envT = saturate(0.5 + 0.5 * dot(R, normalize(vec3(-0.55, 0.65, 0.35))));
    vec3 envN = vec3(1.0, 0.9, 0.76) * (uSbEnv.x * envT * envT * (0.25 + 0.75 * ao));
    spec += ((sN + envN) * (fres * 12.0) + vec3(1.0, 0.88, 0.72) * (uSbEnv.y * fv2 * fv * ao)) * nightK;
  }

  // day: the climbing key (soft height-field shadows) + the filling sky + the white day softbox
  if (th > 1e-3) {
    float el = sbKeyElev();
    vec3 Lkey = vec3(sbFromCompDir(uSbKeyQ) * cos(el), sin(el));
    float NoL = max(dot(N, Lkey), 0.0);
    // while the sun is low only cloth turned toward it catches light; as it climbs the terminator relaxes
    float climb = smoothstep(0.3, 0.8, th);
    NoL = smoothstep(mix(0.36, 0.0, climb), mix(0.8, 1.0, climb), NoL);
    float keyRamp = smoothstep(0.0, uSbDayRamp.x, th) * spread;
    float skyRamp = pow(smoothstep(uSbDayRamp.y, 1.0, th), uSbDayRamp.z) * spread;
    vec3 keyCol = mix(mix(uSbDusk, uSbKeyWarm, uSbDir), uSbKeyDay, smoothstep(0.25, 0.7, th));
    diffE += keyCol * (NoL * vis * keyRamp);
    float skyT = 0.6 + 0.4 * dot(N, normalize(vec3(-0.25, 0.5, 0.83)));
    // a large window up-left: gentle falloff across the cloth (depth, never a hotspot)
    float window = 1.08 - 0.18 * smoothstep(-1.4, 1.8, dot(vQ, vec2(0.78, -0.5)));
    vec3 sky = uSbSky * (skyT * window) * (ao * 0.8 + 0.2);
    // interreflection inside the folds: the pale cloth bounces warm light into its own valleys
    sky += uSbSky * (1.0 - ao) * 0.75 * uSbAlbedoD * vec3(1.0, 0.92, 0.8);
    diffE += sky * skyRamp;
    vec3 sD = uSbStripCol[2] * stripI2(R, uSbStripC[2], uSbStripA[2], uSbStripP[2], vec2(0.1)).x;
    // the highlight bands hand over from the night studio to the day softbox without a gap
    spec += (sD * (fres * 12.0) * nightFade * spread + uSbSky * fres * 0.8 * skyRamp) * mix(0.6, 1.0, ao);
  }

  // the celestial light on the cloth: mostly an anisotropic gloss streaking along the folds (satin sheen); its
  // diffuse sees the silk as day has lit it so far (black silk at night still scatters a few percent, so the flash
  // briefly models the folds around the toggle; the pearl appears only as daylight arrives)
  vec3 albKnob = mix(max(uSbAlbedoN, vec3(uSbKnobLobe.w)), uSbAlbedoD, albK * smoothstep(0.3, 0.9, th));
  vec3 col = albedo * diffE + albKnob * Ik * NoLk + spec + Ik * (Dk * NoLk * fres * uSbKnobLobe.z);

  // ---------------- debug views (?sbdebug=1 clay, 2 normals, 3 height, 4 shadow/occlusion) ----------------
  if (uSbDebug > 0.5) {
    if (uSbDebug < 1.5) {
      vec3 Ld = normalize(vec3(-0.5, 0.6, 0.62));
      float c = 0.08 + 0.75 * max(dot(N, Ld), 0.0) + 0.25 * pow(max(dot(R, Ld), 0.0), 40.0);
      col = vec3(c * c);
    } else if (uSbDebug < 2.5) col = (N * 0.5 + 0.5) * (N * 0.5 + 0.5);
    else if (uSbDebug < 3.5) col = vec3(saturate(0.25 + 2.0 * hd.x));
    else col = vec3(vis, ao, 0.0);
  }

  // dither against banding in the smooth gradients (the output pass adds its own before 8-bit)
  col *= 1.0 + (ign(gl_FragCoord.xy) - 0.5) * 0.004;
  gl_FragColor = vec4(max(col, 0.0), 1.0);
}
`;
