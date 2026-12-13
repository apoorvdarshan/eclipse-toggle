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
/**
 * Sharp upsample of a (possibly smaller) texture to the current target: Catmull-Rom from 5 bilinear taps (corner taps
 * dropped), exact copy when the sizes match. `srcSize` = source texel size (shared uniform object may be passed in).
 */
export function createUpsampleMaterial(
  src: { value: THREE.Texture | null },
  srcSize: { value: THREE.Vector2 },
  dstSize: { value: THREE.Vector2 },
): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    name: 'eclipse.upsample',
    uniforms: { tSrc: src, uSrcSize: srcSize, uDstSize: dstSize },
    vertexShader: FULLSCREEN_VERT,
    fragmentShader: /* glsl */ `
      uniform sampler2D tSrc;
      uniform vec2 uSrcSize;
      uniform vec2 uDstSize;
      varying vec2 vUv;
      void main() {
        if (abs(uSrcSize.x - uDstSize.x) < 0.5 && abs(uSrcSize.y - uDstSize.y) < 0.5) {
          gl_FragColor = texture2D(tSrc, vUv);
          return;
        }
        vec2 samplePos = vUv * uSrcSize;
        vec2 tc1 = floor(samplePos - 0.5) + 0.5;
        vec2 f = samplePos - tc1;
        vec2 w0 = f * (-0.5 + f * (1.0 - 0.5 * f));
        vec2 w1 = 1.0 + f * f * (-2.5 + 1.5 * f);
        vec2 w2 = f * (0.5 + f * (2.0 - 1.5 * f));
        vec2 w3 = f * f * (-0.5 + 0.5 * f);
        vec2 w12 = w1 + w2;
        vec2 tc0 = (tc1 - 1.0) / uSrcSize;
        vec2 tc3 = (tc1 + 2.0) / uSrcSize;
        vec2 tc12 = (tc1 + w2 / w12) / uSrcSize;
        vec4 c = texture2D(tSrc, vec2(tc12.x, tc0.y)) * (w12.x * w0.y)
               + texture2D(tSrc, vec2(tc0.x, tc12.y)) * (w0.x * w12.y)
               + texture2D(tSrc, vec2(tc12.x, tc12.y)) * (w12.x * w12.y)
               + texture2D(tSrc, vec2(tc3.x, tc12.y)) * (w3.x * w12.y)
               + texture2D(tSrc, vec2(tc12.x, tc3.y)) * (w12.x * w3.y);
        float wsum = w12.x * w0.y + w0.x * w12.y + w12.x * w12.y + w3.x * w12.y + w12.x * w3.y;
        gl_FragColor = vec4(max(c.rgb / wsum, 0.0), 1.0);
      }
    `,
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
  });
}

/** Exact 1:1 copy of a pixel region of `src` (texel offset `offset`, origin bottom-left) into the current target. */
export function createRegionCopyMaterial(src: { value: THREE.Texture | null }, offset: { value: THREE.Vector2 }): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    name: 'eclipse.regionCopy',
    uniforms: { tSrc: src, uOffset: offset },
    vertexShader: FULLSCREEN_VERT,
    fragmentShader: /* glsl */ `
      uniform sampler2D tSrc;
      uniform vec2 uOffset;
      varying vec2 vUv;
      void main() {
        ivec2 sz = textureSize(tSrc, 0);
        ivec2 p = clamp(ivec2(gl_FragCoord.xy) + ivec2(uOffset), ivec2(0), sz - 1);
        gl_FragColor = texelFetch(tSrc, p, 0);
      }
    `,
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
  });
}
