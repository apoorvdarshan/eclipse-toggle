import * as THREE from 'three';

/** Vertex shader for fullscreen-triangle meshes. Provides vUv (0..1 across the viewport). Ignores the camera. */
export const FULLSCREEN_VERT = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = position.xy * 0.5 + 0.5;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

let sharedGeometry: THREE.BufferGeometry | null = null;

/** One oversized triangle covering the viewport (clip-space positions). */
export function fullscreenGeometry(): THREE.BufferGeometry {
  if (!sharedGeometry) {
    sharedGeometry = new THREE.BufferGeometry();
    sharedGeometry.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3));
  }
  return sharedGeometry;
}

/** Mesh that covers the whole render target regardless of camera. Use FULLSCREEN_VERT as its vertex shader. */
export function fullscreenMesh(material: THREE.Material): THREE.Mesh {
  const mesh = new THREE.Mesh(fullscreenGeometry(), material);
  mesh.frustumCulled = false;
  return mesh;
}

/** Copies a texture (shared uniform object may be passed in to stay live). */
export function createCopyMaterial(src: { value: THREE.Texture | null } = { value: null }): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    name: 'eclipse.copy',
    uniforms: { tSrc: src },
    vertexShader: FULLSCREEN_VERT,
    fragmentShader: /* glsl */ `
      uniform sampler2D tSrc;
      varying vec2 vUv;
      void main() { gl_FragColor = texture2D(tSrc, vUv); }
    `,
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
  });
}