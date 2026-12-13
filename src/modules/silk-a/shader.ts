/**
 * silk-a — fullscreen height-field satin. The module prepends GLSL_SHARED_UNIFORMS + GLSL_COMMON + `#define NR/NS/NB`.
 * Output: linear HDR into the bg target.
 *
 * Drape
 *   A sum of NR sculpted ridges. Ridge i runs along the cubic centre line y = c0 + c1·x + c2·x² + c3·x³ (composition
 *   space: screen heights around the screen centre, rotated/zoomed for portrait). Across the ridge the profile is
 *   A·(w·r + (1-w)·r³), r = (1 + s²)^-1/2, s = d/σ with σ different below/above the crest (steep shadow side, long lit
 *   flank) and fanning along x; the amplitude tapers along x. Exact first/second derivatives → normals, curvature
 *   (cavity AO, specular anti-aliasing) and per-ridge horizon tests (the crest is the occluder) for the first NS
 *   (largest) ridges: soft sun shadows and specular occlusion of the reflection ray.
 * Shading
 *   Satin = glossy lobe (rough along the folds, tight across) + wrapped diffuse + grazing sheen. Environment: NB long
 *   softboxes on the dome (box ends along the strip, Gaussian across it, optional hard upper edge), prefiltered by the
 *   lobe, plus a smooth day dome. Lights: the sun (key) whose elevation, direction and strength follow the local
 *   daylight — a smooth radial falloff from the knob whose radius is the shared light-front radius — the sky, and a
 *   real point light in the knob (moon → diamond flash → sun pouring out) with inverse-square falloff and N·L.
 */
export const SILKA_FRAG = /* glsl */ `
varying vec2 vUv;

uniform vec4 uRC[NR];     // centre line coefficients c0..c3
uniform vec4 uRP[NR];     // A, 1/sigma below (d<0), 1/sigma above (d>0), fan f (1/sigma *= 1 - f·x)
uniform vec4 uRT[NR];     // amplitude taper x0, 1/(x1-x0), tMin; w: tail weight of the profile
uniform vec4 uSwell;      // broad undulation: amp, kx, ky, phase

uniform vec4 uComp;       // rotation cos, sin, zoom, portrait-ness
uniform vec2 uPar;        // composition parallax offset (screen heights)
uniform vec4 uWorld;      // x: world units per screen height at the cloth plane, y: cloth plane z
uniform vec3 uCam;        // virtual camera for the cloth's reflections (pointer sway)
uniform float uDepth;     // relief

uniform vec2 uKeyAz;      // unit horizontal direction toward the full-day key
uniform vec4 uKeyE;       // x: tan(elevation) at the dawn edge, y: in full day, z: penumbra, w: shadow strength
uniform vec3 uKeyLo;      // key radiance at the dawn/dusk edge
uniform vec3 uKeyHi;      // key radiance in full day
uniform vec3 uSky;        // sky irradiance in full day
uniform vec3 uSkyLo;      // sky irradiance at the dawn/dusk edge (warm)
uniform vec3 uSkyDir;     // brighter part of the sky

uniform vec3 uBoxC[NB];   // softbox centre direction
uniform vec3 uBoxU[NB];   // softbox long axis
uniform vec3 uBoxV[NB];   // softbox short axis (toward higher elevation)
uniform vec4 uBoxS[NB];   // half length (gnomonic), Gaussian sigma across, unused, hard upper edge (0 = none)
uniform vec3 uBoxN[NB];   // night radiance
uniform vec3 uBoxD[NB];   // day radiance
uniform vec3 uDome;       // day dome radiance (reflection)
uniform vec4 uPool;       // night studio falloff: centre xy (screen-centred), radius, depth

uniform vec3 uKnobPos;    // knob light, world
uniform vec3 uKnobDif;    // knob light intensity for the diffuse term
uniform vec3 uKnobSpc;    // ... for the glossy term
uniform vec4 uKnobP;      // x: softening radius² (world²), y: lobe alpha along, z: lobe alpha across, w: lit
uniform float uKnobReach; // 1 / reach² (world⁻²) of the knob light's pool

uniform vec3 uAlbN;       // night satin albedo
uniform vec3 uAlbD;       // day satin albedo
uniform float uAlbMix;    // night → day material (global; changes while the world is dark)
uniform vec4 uMat;        // x: alpha along folds, y: alpha across, z: sheen, w: specular occlusion (cavity)
uniform vec3 uSheenN;
uniform vec3 uSheenD;
uniform vec4 uAO;         // x: min (valleys), y: h lo, z: h hi, w: cavity strength
uniform vec3 uBounce;     // warm inter-reflection in the day's cavities
uniform float uSpecOccR;  // reflection-ray horizon occlusion strength
uniform vec3 uSpread;     // x: feather of the softboxes, y: relaxation to uniform day, z: daylight falloff radius scale

uniform vec4 uRipple;     // x: radius (screen heights), y: amplitude, z: width
uniform float uExpo;
uniform float uDbg;

float sig(float z) { return z * inversesqrt(1.0 + z * z); }

void main() {
  vec2 asp = vec2(uAspect, 1.0);
  vec2 sc = (vUv - 0.5) * asp;                 // screen-centred, screen heights
  mat2 Rm = mat2(uComp.x, uComp.y, -uComp.y, uComp.x);
  mat2 Rt = transpose(Rm);
  float zoom = uComp.z;
  vec2 q = (Rm * (sc - uPar)) * zoom;
  float x = q.x;

  // ---------------- drape ----------------
  float h = 0.0;
  vec2 g = vec2(0.0);
  float kc = 0.0;
  vec2 tw = vec2(1e-4, 0.0);
  float dI[NS];
  vec2 nI[NS];
  float cI[NS];
  for (int i = 0; i < NR; i++) {
    vec4 c = uRC[i];
    vec4 P = uRP[i];
    vec4 Tp = uRT[i];
    float cy = c.x + x * (c.y + x * (c.z + x * c.w));
    float cd = c.y + x * (2.0 * c.z + 3.0 * x * c.w);
    float inv = inversesqrt(1.0 + cd * cd);
    float d = (q.y - cy) * inv;
    float isg0 = d < 0.0 ? P.y : P.z;
    float isg = isg0 * (1.0 - P.w * x);       // fan: σ ≈ σ0·(1 + f·x), tighter folds toward the top-left
    float s = d * isg;
    if (i >= NS && abs(s) > 7.0) continue;  // small accents: nothing left to add this far out
    float r1 = inversesqrt(1.0 + s * s);
    float r2 = r1 * r1;
    float r3 = r2 * r1;
    float wt0 = Tp.w;
    float pr = wt0 * r1 + (1.0 - wt0) * r3;
    float dpr = -s * r3 * (wt0 + 3.0 * (1.0 - wt0) * r2);
    float d2pr = r3 * r2 * (wt0 * (2.0 * s * s - 1.0) + 3.0 * (1.0 - wt0) * (5.0 * s * s * r2 - 1.0));
    float Tm = 1.0;
    float dTm = 0.0;
    if (Tp.z < 1.0) {                         // amplitude taper along the fold (uniform branch)
      float u01 = clamp((x - Tp.x) * Tp.y, 0.0, 1.0);
      Tm = mix(Tp.z, 1.0, u01 * u01 * (3.0 - 2.0 * u01));
      dTm = (1.0 - Tp.z) * 6.0 * u01 * (1.0 - u01) * Tp.y;
    }
    float A = P.x * Tm;
    float f = A * pr;
    float df = A * dpr;
    vec2 n = vec2(-cd, 1.0) * inv;
    // ∇s = n/σ + d·∂(1/σ)/∂x · e_x
    vec2 gs = n * isg;
    gs.x -= d * isg0 * P.w;
    h += f;
    g += df * gs + vec2(P.x * dTm * pr, 0.0);
    kc += A * d2pr * isg * isg;
    if (i < 2) tw += vec2(1.0, cd) * (inv * r1);   // fold direction from the two hero folds, by proximity
    if (i < NS) {
      dI[i] = d;
      nI[i] = n;
      cI[i] = A - f;                            // this ridge's crest above the pixel
    }
  }
  float sw = uSwell.y * q.x + uSwell.z * q.y + uSwell.w;
  h += uSwell.x * sin(sw);
  g += uSwell.x * cos(sw) * uSwell.yz;

  // to screen space: heights scale with 1/zoom, slopes are zoom invariant
  float H0 = uDepth * h / zoom;
  vec2 G0 = uDepth * (Rt * g);

  // toggle billow: one soft packet (crest + trough) pushed out from the toggle's outline, settling as it spreads
  if (uRipple.y > 1e-4) {
    vec2 rq = (vUv - uTrackUV) * asp;
    float ppu = uPxPerUnit / uResolution.y;              // screen heights per toggle unit
    float hx = (uTrackSize.x * 0.5 - uTrackRadius) * ppu;
    vec2 dv = rq - vec2(clamp(rq.x, -hx, hx), 0.0);
    float dd = length(dv) + 1e-5;
    float rr = max(dd - uTrackRadius * ppu, 0.0);
    float xr = (rr - uRipple.x) / uRipple.z;
    float ge = exp(-xr * xr);
    float env = uRipple.y * smoothstep(0.0, 0.06, rr) / (1.0 + 2.0 * rr);
    H0 += env * xr * ge * uRipple.z;
    G0 += env * (1.0 - 2.0 * xr * xr) * ge * (dv / dd);
  }

  vec3 N = normalize(vec3(-G0, 1.0));
  vec2 t2 = normalize(Rt * tw);
  vec3 T = normalize(vec3(t2, dot(t2, G0)));
  vec3 B = cross(N, T);

  // ---------------- local daylight ----------------
  // A smooth radial falloff from the sun in the knob whose radius is the shared light-front radius; it relaxes to
  // uniform day as the front completes. No plateau, no edge: it reads as light reaching out, not as a mask.
  float Dl = uSpread.y >= 1.0 ? 1.0 : 0.0;
  if (uWave > 1e-4 && uSpread.y < 1.0) {
    vec2 kd = (vUv - uKnobUV) * asp;
    float kdn = length(kd) / max(length(max(uKnobUV, 1.0 - uKnobUV) * asp), 1e-3);
    float Rf = max(mix(-0.02, 1.37, uWave), 0.0);
    float xr = kdn / max(Rf * uSpread.z, 1e-3);
    Dl = mix(1.0 / (1.0 + xr * xr * sqrt(xr)), 1.0, uSpread.y);
  }
  float De = Dl * Dl * (3.0 - 2.0 * Dl);
  float wK = Dl;
  float wS = Dl * sqrt(Dl);
  float wE = Dl * Dl;
  wE *= wE;                         // reflections of the day studio lag the light itself (no bare metallic sheen)

  // ---------------- world position, view ----------------
  vec3 Pw = vec3(sc * uWorld.x, uWorld.y + H0 * uWorld.x);
  vec3 V = normalize(uCam - Pw);
  float NoV = max(dot(N, V), 1e-3);
  vec3 R = reflect(-V, N);
  vec3 Lk = uKnobPos - Pw;

  // ---------------- the sun: rakes out from the knob, low, at the dawn edge; the high studio key in full day ----------
  float tanE = uKeyE.y;
  vec2 Lxy = uKeyAz;
  if (De < 1.0) {
    tanE = mix(uKeyE.x, uKeyE.y, De);
    vec2 lkh = Lk.xy * inversesqrt(max(dot(Lk.xy, Lk.xy), 1e-8));
    Lxy = mix(lkh, uKeyAz, De);
  }
  float lxyLen = length(Lxy);
  vec3 L = normalize(vec3(Lxy, tanE));

  // ---------------- horizon tests against the big crests: sun shadow + reflection-ray occlusion ----------------
  vec2 lq = Rm * (Lxy / max(lxyLen, 1e-4));
  float tanS = tanE / max(lxyLen, 1e-4);
  float hR = length(R.xy);
  vec2 lqR = Rm * (R.xy / max(hR, 1e-4));
  float tanR = R.z / max(hR, 1e-4);
  float penR = 0.06 + 2.0 * uMat.y;
  // the reflection-ray test matters where the night studio shows (no daylight yet); the sun's shadows where daylight
  // is: both only in the narrow overlap, so a pixel never pays for two loops outside it
  vec2 visKR = vec2(1.0);
  bool doK = wK > 1e-4 && lxyLen > 0.05;
  float rFade = 1.0 - smoothstep(0.05, 0.3, wK);
  bool doR = uSpecOccR * rFade > 1e-3;
  if (doK && doR) {
    for (int i = 0; i < NS; i++) {
      vec2 dl = vec2(dot(nI[i], lq), dot(nI[i], lqR));
      vec2 t = -dI[i] / (dl + vec2(dl.x >= 0.0 ? 1e-4 : -1e-4, dl.y >= 0.0 ? 1e-4 : -1e-4));   // → ±∞ along the ridge
      vec2 over = uDepth * cI[i] - t * vec2(tanS, tanR);
      vec2 pen = 0.003 + max(t, 0.0) * vec2(uKeyE.z, penR);
      visKR *= 1.0 - smoothstep(vec2(0.0), 2.0 * pen, over) * step(vec2(0.0), t);
    }
  } else if (doK || doR) {
    vec2 ld = doK ? lq : lqR;
    float tn = doK ? tanS : tanR;
    float pk = doK ? uKeyE.z : penR;
    float v1 = 1.0;
    for (int i = 0; i < NS; i++) {
      float dl = dot(nI[i], ld);
      float t = -dI[i] / (dl + (dl >= 0.0 ? 1e-4 : -1e-4));
      float over = uDepth * cI[i] - t * tn;
      float pen = 0.003 + max(t, 0.0) * pk;
      v1 *= 1.0 - smoothstep(0.0, 2.0 * pen, over) * step(0.0, t);
    }
    if (doK) visKR.x = v1; else visKR.y = v1;
  }
  float vis = mix(1.0, visKR.x, uKeyE.w * step(0.05, lxyLen));
  float visR = mix(1.0, visKR.y, uSpecOccR * rFade);

  // ---------------- material ----------------
  float pxq = 1.0 / uBgResolution.y;
  float kq0 = abs(kc) * uDepth * zoom;
  float aB2 = uMat.y * uMat.y + 0.5 * (kq0 * pxq) * (kq0 * pxq);
  float su0 = sqrt(uSpread.x * uSpread.x + 4.0 * uMat.x * uMat.x);    // lobe footprint along the strip (folds)
  float sv0 = sqrt(uSpread.x * uSpread.x + 4.0 * aB2);               // ... across it
  float cav = smoothstep(4.0, 40.0, kc * uDepth * zoom);
  float ao = mix(uAO.x, 1.0, smoothstep(uAO.y, uAO.z, h)) * (1.0 - uAO.w * cav);
  vec3 alb = mix(uAlbN, uAlbD, uAlbMix);      // switched globally during totality, when no diffuse light exists

  // ---------------- glossy: softboxes + dome ----------------
  vec3 spec = vec3(0.0);
  for (int i = 0; i < NB; i++) {
    vec3 bc = mix(uBoxN[i], uBoxD[i], wE);
    if (bc.x + bc.y + bc.z < 3e-3) continue;
    float rc = dot(R, uBoxC[i]);
    if (rc <= 0.03) continue;
    float ir = 1.0 / rc;
    vec4 S = uBoxS[i];
    float bx = dot(R, uBoxU[i]) * ir;
    float by = dot(R, uBoxV[i]) * ir;
    float su = su0 * ir;
    float sv = sv0 * ir;
    float wx = clamp(0.5 + (S.x - abs(bx)) / (2.0 * su), 0.0, 1.0);
    float v2 = S.y * S.y + 0.64 * sv * sv;
    float wy = exp(-0.5 * by * by / v2) * S.y * inversesqrt(v2);
    // optional hard upper edge: a crisp edge toward the crest, a long falloff down the flank
    if (S.w > 0.0) wy *= 0.5 + 0.5 * sig(1.25 * (S.w - by) / sqrt(0.0004 + sv * sv));
    spec += bc * (wx * wy);
  }
  vec2 pq = (sc - uPool.xy) * vec2(0.72, 1.0) / uPool.z;
  float pool = mix(1.0 - uPool.w, 1.0, exp(-dot(pq, pq)));   // the night studio light falls off toward the edges
  spec *= mix(pool, 1.0, wE) * mix(1.0, ao, uMat.w) * visR;
  spec += uDome * (wE * (0.55 + 0.45 * saturate(R.z)) * ao);

  // ---------------- the knob light ----------------
  vec3 sk = vec3(0.0);
  vec3 Ekn = vec3(0.0);
  if (uKnobP.w > 0.5) {
    float dk2 = dot(Lk, Lk);
    vec3 Lkn = Lk * inversesqrt(dk2);
    // inverse-square falloff × the light's reach (it pours further out as the sun brightens)
    float lat2 = dot(Lk.xy, Lk.xy);
    float fall = exp(-lat2 * uKnobReach) / (dk2 + uKnobP.x);
    float NoLk = dot(N, Lkn);
    vec3 Hk = normalize(Lkn + V);
    float tH = dot(T, Hk) / uKnobP.y;
    float bH = dot(B, Hk) / uKnobP.z;
    float nH = max(dot(N, Hk), 0.0);
    float den = tH * tH + bH * bH + nH * nH;
    float Dg = 1.0 / (PI * uKnobP.y * uKnobP.z * den * den);
    sk = uKnobSpc * (Dg * fall * saturate(NoLk * 3.0) / (4.0 * NoV));
    Ekn = uKnobDif * (fall * saturate((NoLk + 0.1) / 1.1));
  }

  // ---------------- diffuse ----------------
  float NoL = dot(N, L);
  float wrapK = saturate((NoL + 0.35) / 1.35);
  vec3 Ekey = mix(uKeyLo, uKeyHi, De) * (wK * wrapK * vis);
  vec3 Esky = mix(uSkyLo, uSky, De) * (wS * (0.78 + 0.22 * dot(N, uSkyDir)) * ao);
  vec3 dif = alb * (Ekey + Esky + Ekn) + alb * alb * uBounce * (wS * (1.0 - ao));

  float gv = 1.0 - NoV;
  vec3 sheen = mix(uSheenN, uSheenD, wE) * (gv * gv * gv) * uMat.z;

  vec3 col = (dif + spec + sk + sheen) * uExpo;

#ifdef SILKA_DEBUG
  if (uDbg > 0.5 && uDbg < 6.5) {
    if (uDbg < 1.5) col = N * 0.5 + 0.5;
    else if (uDbg < 2.5) col = vec3(vis * 0.8 + 0.1, 0.1, visR * 0.8 + 0.1);
    else if (uDbg < 3.5) col = vec3(Dl, wK, wS);
    else if (uDbg < 4.5) col = vec3(h * 4.0 + 0.3);
    else if (uDbg < 5.5) col = vec3(ao);
    else col = vec3(cav, 0.0, 0.0);
    col = col * col;
  }
  if (uDbg > 6.5 && (any(isnan(col)) || any(isinf(col)))) col = vec3(50.0, 0.0, 50.0);
#endif

  // dither (relative, sub-quantum: the half-float target never bands; this only decorrelates the 8-bit output)
  col *= 1.0 + (ign(gl_FragCoord.xy) - 0.5) * 0.008;
  gl_FragColor = vec4(max(col, vec3(0.0)), 1.0);
}
`;