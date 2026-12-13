import * as THREE from 'three';
import type { AppContext } from '../../core/types';
import { GLSL_COMMON, GLSL_SHARED_UNIFORMS } from '../../core/glsl/common';
import { PALETTE } from '../../core/palette';
import { FULLSCREEN_VERT, fullscreenMesh } from '../../core/util/fullscreen';

/**
 * Development stand-in for the silk (only with `?trackbg` and when the silk module is not loaded): a simple
 * folded-satin field in both palettes, themed per pixel by the shared light front, so the frosted refraction,
 * rim and icons of the track can be judged in isolation. Never active in the shipped page.
 */
export function addDevBackground(ctx: AppContext): () => void {
  const mat = new THREE.ShaderMaterial({
    name: 'track.devbg',
    uniforms: {
      ...ctx.uniforms,
      uDBase: { value: PALETTE.dark.base.clone() },
      uDMid: { value: PALETTE.dark.mid.clone() },
      uDSheen: { value: PALETTE.dark.sheen.clone() },
      uDHigh: { value: PALETTE.dark.high.clone() },
      uLDeep: { value: PALETTE.light.deep.clone() },
      uLBase: { value: PALETTE.light.base.clone() },
      uLHigh: { value: PALETTE.light.high.clone() },
    },
    vertexShader: FULLSCREEN_VERT,
    fragmentShader: /* glsl */ `
      ${GLSL_SHARED_UNIFORMS}
      ${GLSL_COMMON}
      uniform vec3 uDBase; uniform vec3 uDMid; uniform vec3 uDSheen; uniform vec3 uDHigh;
      uniform vec3 uLDeep; uniform vec3 uLBase; uniform vec3 uLHigh;
      varying vec2 vUv;
      const vec2 DIR = vec2(0.9063, 0.4226);
      float H(vec2 q) {
        vec2 nrm = vec2(-DIR.y, DIR.x);
        float al = dot(q, DIR), ac = dot(q, nrm);
        ac += 0.12 * sin(al * 1.9 + 0.5) + 0.05 * sin(al * 4.1 - 1.2);
        return 0.6 * sin(ac * 4.4 + 0.2) + 0.28 * sin(ac * 9.3 + 2.1 + al * 0.9) + 0.07 * sin(ac * 19.0 - al * 1.7);
      }
      void main() {
        vec2 asp = vec2(uAspect, 1.0);
        vec2 q = (vUv - 0.5) * asp;
        float e = 0.0015;
        float h = H(q);
        vec2 grad = vec2(H(q + vec2(e, 0.0)) - H(q - vec2(e, 0.0)), H(q + vec2(0.0, e)) - H(q - vec2(0.0, e))) / (2.0 * e);
        vec3 n = normalize(vec3(-grad * 0.06, 1.0));
        vec3 L = normalize(uKeyDir);
        vec3 V = vec3(0.0, 0.0, 1.0);
        vec3 Hh = normalize(L + V);
        float al = dot(q, DIR), ac = dot(q, vec2(-DIR.y, DIR.x));
        float fib = vnoise(vec2(al * 6.0, ac * 900.0)) * 0.55 + vnoise(vec2(al * 2.0, ac * 300.0)) * 0.45;
        float nh = saturate(dot(n, Hh));
        float dif = saturate(dot(n, L));
        float broad = pow(nh, 14.0);
        float crisp = pow(nh, 160.0);
        float cav = smoothstep(-0.9, 0.7, h);
        float top = smoothstep(0.95, 0.55, vUv.y) * 0.6 + 0.4;
        vec3 dark = uDBase * 0.5 + uDSheen * (broad * 0.55 * (0.75 + 0.5 * fib)) * cav * top + uDHigh * crisp * 0.8 * (0.7 + 0.6 * fib) + uDMid * dif * 0.05;
        vec3 light = mix(uLDeep, uLBase, smoothstep(0.1, 0.95, dif) * (0.35 + 0.65 * cav)) * 1.5
                   + uLHigh * (broad * 0.55 + crisp * 0.8) * (0.8 + 0.3 * fib);
        float th, fr;
        themeField(vUv, th, fr);
        vec3 col = mix(dark, light, th) + PALETTE_FRONT * fr * 0.25 * (0.4 + broad);
        gl_FragColor = vec4(col, 1.0);
      }    `.replace('PALETTE_FRONT', `vec3(${PALETTE.corona.r.toFixed(4)}, ${PALETTE.corona.g.toFixed(4)}, ${PALETTE.corona.b.toFixed(4)})`),
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
  });
  const mesh = fullscreenMesh(mat);
  mesh.name = 'track.devbg';
  ctx.scenes.bgScreen.add(mesh);
  return () => {
    ctx.scenes.bgScreen.remove(mesh);
    mat.dispose();
  };
}