import * as THREE from 'three';
import type { AppContext, FrameInfo } from '../../core/types';
import { GLSL_COMMON, GLSL_SHARED_UNIFORMS } from '../../core/glsl/common';
import { FULLSCREEN_VERT, fullscreenMesh } from '../../core/util/fullscreen';
import { PALETTE } from '../../core/palette';

/**
 * DEBUG ONLY (`?posttest`): stand-in HDR content so the lens can be judged before/without the real modules —
 * a satin-like fold field with champagne ridges and micro-glints, a glass-pill rim, a knob rim and an eclipse with
 * corona, Baily's beads and a diamond bead whose intensities mimic what the real modules are asked to output.
 * Never loaded unless the URL has `posttest`.
 */
const SHARED = GLSL_SHARED_UNIFORMS + GLSL_COMMON;

const SILK_FRAG = /* glsl */ `
${SHARED}
uniform vec3 cDeep, cMid, cSheen, cHigh, lDeep, lBase, lSheen;
varying vec2 vUv;
void main() {
  vec2 uv = vUv;
  vec2 p = (uv - 0.5) * vec2(uAspect, 1.0);
  vec2 dir = normalize(vec2(1.0, 0.5));
  vec2 nrm = vec2(-dir.y, dir.x);
  float u = dot(p, nrm);
  float v = dot(p, dir);
  float t = uTime * 0.05;
  float x = u + 0.13 * sin(v * 2.2 + 0.7 + t) + 0.05 * sin(v * 5.1 - 1.3);
  float h = 0.55 * sin(x * 5.0 + 0.4) + 0.22 * sin(x * 10.5 - 0.6 + v * 1.4) + 0.06 * sin(x * 22.0 + v * 2.3);
  float dh = 0.55 * 5.0 * cos(x * 5.0 + 0.4) + 0.22 * 10.5 * cos(x * 10.5 - 0.6 + v * 1.4) + 0.06 * 22.0 * cos(x * 22.0 + v * 2.3);
  vec3 n = normalize(vec3(-dh * 0.09 * nrm, 1.0));
  vec3 Ld = normalize(vec3(-0.55, 0.6, 0.6));
  vec3 H = normalize(Ld + vec3(0.0, 0.0, 1.0));
  float diff = max(dot(n, Ld), 0.0);
  float sp = pow(max(dot(n, H), 0.0), 70.0);
  float spBroad = pow(max(dot(n, H), 0.0), 12.0);
  float fib = 0.92 + 0.08 * vnoise(vec2(dot(gl_FragCoord.xy, dir) * 0.02, dot(gl_FragCoord.xy, nrm) * 0.9));
  float valley = smoothstep(0.35, -0.6, h);
  vec3 dark = mix(cDeep, cMid, diff * diff) * fib * (1.0 - 0.85 * valley);
  dark += cSheen * spBroad * 0.35 + cHigh * sp * 1.9;
  vec3 light = mix(lDeep, lBase, 0.35 + 0.65 * diff) * fib * (1.0 - 0.25 * valley);
  light += lSheen * spBroad * 0.25 + vec3(1.0) * sp * 1.6;
  float th, fr;
  themeField(uv, th, fr);
  vec3 col = mix(dark, light, th);
  // micro glints (starlight threads)
  vec2 cell = floor(gl_FragCoord.xy / 11.0);
  float hs = hash12(cell);
  vec2 gp = (cell + 0.2 + 0.6 * hash22(cell + 7.0)) * 11.0;
  float gd = length(gl_FragCoord.xy - gp);
  float tw = 0.5 + 0.5 * sin(uTime * 3.0 + hs * 40.0);
  float glint = step(0.986, hs) * exp(-gd * gd * 0.9) * (2.5 + 7.0 * hash12(cell + 3.1)) * tw * (0.3 + diff);
  col += glint * vec3(1.0, 0.93, 0.82) * (1.0 - th) * uStars;
  // warm raking light at the front
  col += fr * vec3(1.0, 0.72, 0.42) * (0.25 * diff + 1.2 * spBroad);
  // celestial spill
  float kd = length((uv - uKnobUV) * vec2(uAspect, 1.0));
  col += vec3(1.0, 0.8, 0.55) * (uGlow * 0.18 + uFlare * 0.6) * exp(-kd * kd / 0.05) * (0.4 + diff);
  gl_FragColor = vec4(col, 1.0);
}
`;

const TOGGLE_VERT = /* glsl */ `
varying vec2 vLocal;
void main() {
  vLocal = position.xy;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

const TOGGLE_FRAG = /* glsl */ `
${SHARED}
varying vec2 vLocal;
float aa(float d) { float w = fwidth(d); return 1.0 - smoothstep(-w, w, d); }
float band(float d, float hw) { float w = fwidth(d); return 1.0 - smoothstep(hw - w, hw + w, abs(d)); }
void main() {
  vec2 p = vLocal;
  float th = themeAt(gl_FragCoord.xy / uResolution);
  vec3 em = vec3(0.0);
  float alpha = 0.0;

  // track: smoky interior + thin bright rim (brighter top-left)
  float dT = sdStadium(p, uTrackSize * 0.5);
  float inT = aa(dT);
  alpha = max(alpha, inT * mix(0.28, 0.12, th));
  float lit = 0.55 + 0.45 * dot(normalize(p + 1e-4), normalize(vec2(-0.6, 0.8)));
  em += band(dT + 0.012, 0.007) * mix(vec3(1.0, 0.92, 0.8) * (0.55 + 1.1 * lit), vec3(1.15) * (0.7 + 0.9 * lit), th);

  // knob: glassy interior + rim glints
  vec2 q = p - uKnobCenter;
  float dK = sdRoundBox(q, uKnobSize * 0.5, uKnobRadius);
  float inK = aa(dK);
  float rimK = band(dK + 0.02, 0.012);
  float tl = smoothstep(0.2, 1.0, dot(normalize(q + 1e-4), normalize(vec2(-0.7, 0.7))));
  float br = smoothstep(0.4, 1.0, dot(normalize(q + 1e-4), normalize(vec2(0.7, -0.7))));
  em += rimK * vec3(1.0, 0.95, 0.88) * (0.35 + 3.2 * tl + 1.6 * br);
  float ecl = uEclipse;
  float tot = bump(ecl, 0.5, 0.09);
  alpha = max(alpha, inK * mix(mix(0.25, 0.85, tot), 0.1, th));

  // celestial body
  float R = 0.21;
  vec2 c = q;
  float dMoon = sdCircle(c, R);
  vec2 umbraOff = vec2(0.36, 0.2) * R * 2.2 * (1.0 - smoothstep(0.0, 0.5, ecl));
  float dUmbra = sdCircle(c - umbraOff, R * 1.02);
  float crescent = aa(dMoon) * (1.0 - aa(dUmbra)) * (1.0 - step(0.5, ecl));
  em += crescent * mix(vec3(1.6, 1.55, 1.45), vec3(1.3), th);
  float ring = band(dMoon, 0.008) * tot;
  em += ring * vec3(4.5, 3.6, 2.4);
  float ang = atan(c.y, c.x);
  float streamers = 0.55 + 0.45 * vnoise(vec2(ang * 3.0, uTime * 0.2)) + 0.4 * pow(vnoise(vec2(ang * 9.0, 3.0)), 3.0);
  float cor = exp(-max(dMoon, 0.0) / 0.055) * (1.0 - aa(dMoon)) * tot * streamers;
  em += cor * vec3(1.5, 1.1, 0.65);
  vec2 beadP = R * vec2(cos(3.6), sin(3.6));
  float bd = length(c - beadP);
  em += vec3(1.0, 0.92, 0.8) * uFlare * 70.0 * exp(-bd * bd / 0.00012);
  for (int i = 0; i < 5; i++) {
    float a = 3.6 + (float(i) - 2.0) * 0.18;
    vec2 bp = R * vec2(cos(a), sin(a));
    float d2 = dot(c - bp, c - bp);
    em += vec3(1.0, 0.9, 0.75) * uFlare * 6.0 * exp(-d2 / 0.000025) * (0.5 + 0.5 * hash12(vec2(float(i), 1.0)));
  }
  // sun
  float sunOn = smoothstep(0.5, 0.62, ecl);
  float dSun = sdCircle(c, R * 0.62);
  vec3 sunHot = vec3(6.0, 5.2, 4.0) * (1.0 - th) + uInk * th;
  float rays = 0.0;
  for (int i = 0; i < 8; i++) {
    float a = float(i) * 0.785398;
    vec2 dirv = vec2(cos(a), sin(a));
    rays = max(rays, band(sdSegment(c, dirv * R * 0.85, dirv * R * mix(0.86, 1.25, uRays)), 0.016));
  }
  float sunMask = max(aa(dSun), rays * step(0.01, uRays)) * sunOn;
  em = mix(em, sunHot, sunMask * th);
  em += sunHot * sunMask * (1.0 - th);
  alpha = max(alpha, sunMask * th);
  gl_FragColor = vec4(em + vec3(0.0) * alpha, alpha);
}
`;

export function createTestcard(ctx: AppContext): { update(f: FrameInfo): void; dispose(): void } {
  const shared = ctx.uniforms as unknown as Record<string, THREE.IUniform>;
  const silkMat = new THREE.ShaderMaterial({
    name: 'eclipse.post.testcard.silk',
    uniforms: {
      ...shared,
      cDeep: { value: PALETTE.dark.deep },
      cMid: { value: PALETTE.dark.mid },
      cSheen: { value: PALETTE.dark.sheen },
      cHigh: { value: PALETTE.dark.high },
      lDeep: { value: PALETTE.light.deep },
      lBase: { value: PALETTE.light.base },
      lSheen: { value: PALETTE.light.sheen },
    },
    vertexShader: FULLSCREEN_VERT,
    fragmentShader: SILK_FRAG,
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
  });
  const silk = fullscreenMesh(silkMat);
  silk.name = 'post-testcard:silk';
  silk.renderOrder = -10;
  ctx.scenes.bgScreen.add(silk);

  const toggleMat = new THREE.ShaderMaterial({
    name: 'eclipse.post.testcard.toggle',
    uniforms: { ...shared },
    vertexShader: TOGGLE_VERT,
    fragmentShader: TOGGLE_FRAG,
    transparent: true,
    depthTest: false,
    depthWrite: false,
    blending: THREE.CustomBlending,
    blendSrc: THREE.OneFactor,
    blendDst: THREE.OneMinusSrcAlphaFactor,
    blendSrcAlpha: THREE.OneFactor,
    blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
    toneMapped: false,
  });
  const toggle = new THREE.Mesh(new THREE.PlaneGeometry(4.8, 2.6), toggleMat);
  toggle.name = 'post-testcard:toggle';
  toggle.frustumCulled = false;
  toggle.renderOrder = 100;
  ctx.roots.overlay.add(toggle);

  return {
    update() {},
    dispose() {
      ctx.scenes.bgScreen.remove(silk);
      ctx.roots.overlay.remove(toggle);
      silkMat.dispose();
      toggleMat.dispose();
      toggle.geometry.dispose();
    },
  };
}