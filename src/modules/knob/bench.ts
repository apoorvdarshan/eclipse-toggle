import * as THREE from 'three';
import type { AppContext, FrameInfo } from '../../core/types';
import { GLSL_COMMON, GLSL_SHARED_UNIFORMS } from '../../core/glsl/common';
import { FULLSCREEN_VERT, fullscreenMesh } from '../../core/util/fullscreen';
import { PALETTE } from '../../core/palette';

/**
 * DEV ONLY (?knobbench): crude stand-ins for silk / track / celestial so the glass optics can be judged
 * while the real modules are still stubs. Never loaded otherwise.
 */
const LOCAL_VERT = /* glsl */ `
uniform vec2 uHalf;
varying vec2 vLocal;
void main() {
  vLocal = position.xy * uHalf * 2.0;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(vLocal, 0.0, 1.0);
}
`;

const SILK_FRAG = /* glsl */ `
${GLSL_SHARED_UNIFORMS}
${GLSL_COMMON}
varying vec2 vUv;
uniform vec3 uDarkBase, uDarkSheen, uDarkHigh, uLightBase, uLightDeep, uLightSheen;
float H(vec2 q) {
  float s = dot(q, normalize(vec2(-0.5, 1.0)));
  float w = 0.22 * sin(q.x * 2.3 + 0.6) + 0.08 * sin(q.x * 5.1 - q.y * 1.7);
  float a = sin((s + w) * 7.0);
  float b = sin((s * 1.7 - w * 0.5) * 5.0 + 1.3);
  return 0.6 * a + 0.4 * b * b;
}
void main() {
  vec2 asp = vec2(uAspect, 1.0);
  vec2 q = vUv * asp;
  float e = 0.002;
  float h0 = H(q);
  vec2 grad = vec2(H(q + vec2(e, 0.0)) - h0, H(q + vec2(0.0, e)) - h0) / e;
  vec3 n = normalize(vec3(-grad * 0.06, 1.0));
  vec3 L = normalize(vec3(-0.55, 0.6, 0.6));
  vec3 Hh = normalize(L + vec3(0.0, 0.0, 1.0));
  float spec = pow(max(dot(n, Hh), 0.0), 60.0);
  float diff = max(dot(n, L), 0.0);
  vec2 dir = normalize(vec2(1.0, 0.5));
  float fib = hash12(floor(vec2(dot(gl_FragCoord.xy, dir) * 0.12, dot(gl_FragCoord.xy, vec2(-dir.y, dir.x)) * 1.5)));
  float th, front;
  themeField(vUv, th, front);
  vec3 dark = uDarkBase * (0.4 + 0.8 * diff) + uDarkSheen * spec * 0.9 + uDarkHigh * pow(spec, 6.0) * 0.6;
  dark *= 0.85 + 0.3 * fib;
  vec3 light = mix(uLightDeep, uLightBase, 0.35 + 0.65 * diff) + uLightSheen * spec * 0.35;
  light *= 0.96 + 0.08 * fib;
  vec3 col = mix(dark, light, th) + vec3(1.0, 0.85, 0.6) * front * 0.25;
  gl_FragColor = vec4(col, 1.0);
}
`;

const FLOOR_FRAG = /* glsl */ `
${GLSL_SHARED_UNIFORMS}
${GLSL_COMMON}
varying vec2 vLocal;
void main() {
  float d = sdStadium(vLocal, uTrackSize * 0.5);
  float fw = fwidth(d);
  float a = clamp(0.5 - d / fw, 0.0, 1.0);
  if (a <= 0.0) discard;
  float th = themeAt(gl_FragCoord.xy / uResolution);
  vec3 c = mix(vec3(0.004, 0.0035, 0.003), vec3(0.62, 0.6, 0.57), th);
  float shade = smoothstep(-0.5, 0.0, d);
  gl_FragColor = vec4(c * (1.0 - 0.3 * shade), a * mix(0.45, 0.35, th));
}
`;

const RIM_FRAG = /* glsl */ `
${GLSL_SHARED_UNIFORMS}
${GLSL_COMMON}
varying vec2 vLocal;
float sunIcon(vec2 p, float s) {
  float d = abs(length(p) - 0.075 * s) - 0.011 * s;
  float ang = atan(p.y, p.x);
  float k = floor(ang / (TAU / 8.0) + 0.5);
  float a = k * TAU / 8.0;
  vec2 dir = vec2(cos(a), sin(a));
  d = min(d, sdSegment(p, dir * 0.115 * s, dir * 0.155 * s) - 0.011 * s);
  return d;
}
float moonIcon(vec2 p, float s) {
  float c = length(p) - 0.13 * s;
  float c2 = length(p - vec2(0.07, 0.06) * s) - 0.11 * s;
  float cres = max(c, -c2);
  return abs(cres) - 0.011 * s;
}
void main() {
  float d = sdStadium(vLocal, uTrackSize * 0.5);
  float fw = fwidth(d);
  float th = themeAt(gl_FragCoord.xy / uResolution);
  vec2 g = normalize(vLocal / (uTrackSize * 0.5) + 1e-5);
  float ang = 0.4 + 0.6 * max(dot(g, normalize(vec2(-0.6, 0.8))), 0.0) + 0.4 * max(dot(g, normalize(vec2(0.7, -0.7))), 0.0);
  float rim = exp(-pow(d / (fw * 1.2), 2.0)) * ang;
  vec3 rimCol = mix(vec3(0.9, 0.82, 0.7), vec3(1.0), th) * mix(0.9, 0.7, th);
  vec3 col = rimCol * rim;
  float a = rim;
  // icons
  float kx = uKnobCenter.x;
  vec2 ps = vLocal - vec2(-0.91, 0.0);
  vec2 pm = vLocal - vec2(0.91, 0.0);
  float vs = smoothstep(0.6, 1.3, abs(-0.91 - kx));
  float vm = smoothstep(0.6, 1.3, abs(0.91 - kx));
  float ds = sunIcon(ps, 1.0);
  float dm = moonIcon(pm, 1.0);
  float fi = fwidth(ds);
  float is = clamp(0.5 - ds / fi, 0.0, 1.0) * vs;
  float im = clamp(0.5 - dm / fi, 0.0, 1.0) * vm;
  vec3 ink = mix(vec3(0.85, 0.82, 0.78), vec3(0.07, 0.06, 0.05), th);
  float ia = max(is, im) * mix(0.6, 0.5, th);
  col = mix(col, ink, ia);
  a = max(a, ia);
  gl_FragColor = vec4(col, clamp(a, 0.0, 1.0));
}
`;

const BODY_FRAG = /* glsl */ `
${GLSL_SHARED_UNIFORMS}
${GLSL_COMMON}
varying vec2 vLocal;
uniform vec3 uMoon, uCorona, uInkL;
void main() {
  vec2 p = vLocal - uKnobCenter;
  float R = 0.2;
  float e = uEclipse;
  // dark disc offset: crescent (e=0) → totality (0.5) → leaving (1)
  float off = e < 0.5 ? mix(0.13, 0.0, e * 2.0) : mix(0.0, -0.45, (e - 0.5) * 2.0);
  float body = length(p) - R;
  float umbra = length(p - vec2(off, off * 0.75)) - R * 1.0;
  float fw = fwidth(body);
  float lit = clamp(0.5 - body / fw, 0.0, 1.0) * clamp(0.5 + umbra / fw, 0.0, 1.0);
  float disc = clamp(0.5 - body / fw, 0.0, 1.0);
  float th = uTheme;
  vec3 col = vec3(0.0);
  float a = 0.0;
  // dark disc at totality
  float tot = bump(e, 0.5, 0.08);
  col = mix(col, vec3(0.004), disc * tot);
  a = max(a, disc * tot);
  // ring
  float ring = exp(-pow(body / (fw * 1.3), 2.0)) * tot;
  float corona = exp(-max(body, 0.0) / 0.05) * tot * 0.5;
  vec3 emi = uMoon * (1.6 - 0.6 * smoothstep(0.6, 1.0, e)) * lit;
  // sun: ink in light
  float rays = 0.0;
  if (e > 0.5) {
    float ang = atan(p.y, p.x);
    float k = floor(ang / (TAU / 8.0) + 0.5);
    vec2 dir = vec2(cos(k * TAU / 8.0), sin(k * TAU / 8.0));
    float rd = sdSegment(p, dir * (R + 0.06), dir * (R + 0.06 + 0.09 * uRays)) - 0.022;
    rays = clamp(0.5 - rd / fw, 0.0, 1.0) * step(0.01, uRays);
  }
  float sunMask = max(lit, rays);
  vec3 sunCol = mix(uMoon * 1.8, uInkL, smoothstep(0.62, 0.95, e));
  col += emi * (1.0 - smoothstep(0.5, 0.6, e)) + uCorona * (ring * 3.0 + corona);
  col = mix(col, sunCol, sunMask * smoothstep(0.5, 0.56, e));
  a = max(a, max(lit, max(ring, corona)));
  a = max(a, rays * smoothstep(0.5, 0.56, e));
  gl_FragColor = vec4(col, clamp(a, 0.0, 1.0));
}
`;

export function createBench(ctx: AppContext) {
  const disposables: { dispose(): void }[] = [];
  // ?knobbench=1 → all stand-ins; ?knobbench=silk,track,body → only those.
  const spec = (ctx.params.get('knobbench') ?? '1').split(',').map((x) => x.trim());
  const want = (k: string) => spec.includes('1') || spec.includes('all') || spec.includes(k);
  const added: THREE.Object3D[] = [];
  const silkMat = new THREE.ShaderMaterial({
    uniforms: {
      ...ctx.uniforms,
      uDarkBase: { value: PALETTE.dark.mid.clone().multiplyScalar(0.55) },
      uDarkSheen: { value: PALETTE.dark.sheen.clone() },
      uDarkHigh: { value: PALETTE.dark.high.clone() },
      uLightBase: { value: PALETTE.light.base.clone() },
      uLightDeep: { value: PALETTE.light.deep.clone() },
      uLightSheen: { value: PALETTE.light.sheen.clone() },
    },
    vertexShader: FULLSCREEN_VERT,
    fragmentShader: SILK_FRAG,
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
  });
  const silk = fullscreenMesh(silkMat);
  silk.name = 'knobbench.silk';
  if (want('silk')) ctx.scenes.bgScreen.add(silk);
  disposables.push(silkMat);

  const plane = new THREE.PlaneGeometry(1, 1);
  disposables.push(plane);
  const mk = (frag: string, half: [number, number], order: number, extra: Record<string, { value: unknown }> = {}) => {
    const m = new THREE.ShaderMaterial({
      uniforms: { ...ctx.uniforms, uHalf: { value: new THREE.Vector2(...half) }, ...extra },
      vertexShader: LOCAL_VERT,
      fragmentShader: frag,
      transparent: true,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
    });
    const mesh = new THREE.Mesh(plane, m);
    mesh.renderOrder = order;
    mesh.frustumCulled = false;
    disposables.push(m);
    return mesh;
  };
  const floor = mk(FLOOR_FRAG, [2.1, 0.95], 10);
  const rim = mk(RIM_FRAG, [2.1, 0.95], 30);
  const body = mk(BODY_FRAG, [2.4, 1.0], 40, {
    uMoon: { value: PALETTE.moon.clone() },
    uCorona: { value: PALETTE.corona.clone() },
    uInkL: { value: PALETTE.light.ink.clone() },
  });
  if (want('track')) added.push(floor, rim);
  if (want('body')) added.push(body);
  for (const m of added) ctx.roots.backdrop.add(m);

  return {
    update(_f: FrameInfo) {},
    dispose() {
      ctx.scenes.bgScreen.remove(silk);
      for (const m of added) ctx.roots.backdrop.remove(m);
      for (const d of disposables) d.dispose();
    },
  };
}