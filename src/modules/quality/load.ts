import * as THREE from 'three';
import { FULLSCREEN_VERT, fullscreenMesh } from '../../core/util/fullscreen';

/**
 * Test fixture (`?qload=N`, never used otherwise): N iterations of ALU work per drawing-buffer pixel in the overlay
 * scene. Every fragment is discarded behind a condition the compiler cannot prove false, so nothing is ever drawn
 * but the work can't be eliminated (Apple GPUs blend in the shader: an alpha-0 additive output gets optimised away).
 * Its cost scales with DPR² like the real scene, so test.mjs can verify that adaptation converges on a fast GPU.
 */
export function createLoadFixture(iterations: number): { mesh: THREE.Mesh; dispose(): void } {
  const material = new THREE.ShaderMaterial({
    name: 'quality.loadFixture',
    uniforms: { uIter: { value: Math.min(4096, Math.max(1, Math.round(iterations))) } },
    vertexShader: FULLSCREEN_VERT,
    fragmentShader: /* glsl */ `
      uniform float uIter;
      varying vec2 vUv;
      void main() {
        vec2 p = vUv * 7.31 + gl_FragCoord.xy * 0.0013;
        float a = 0.0;
        for (int i = 0; i < 4096; i++) {
          if (float(i) >= uIter) break;
          p = fract(p * 1.6180339 + vec2(0.1234, 0.5678)) * 2.0 - 1.0;
          a += sin(p.x * 3.1 + a) * cos(p.y * 2.7 - a);
        }
        if (a < -1e30) gl_FragColor = vec4(a);
        else discard;
      }
    `,
    transparent: false,
    blending: THREE.NoBlending,
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
  });
  const mesh = fullscreenMesh(material);
  mesh.name = 'quality:loadFixture';
  mesh.renderOrder = 100000;
  return { mesh, dispose: () => material.dispose() };
}