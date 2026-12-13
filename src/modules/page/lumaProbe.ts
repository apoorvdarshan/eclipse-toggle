import * as THREE from 'three';
import { Pass } from 'three/addons/postprocessing/Pass.js';
import { FULLSCREEN_VERT, fullscreenMesh } from '../../core/util/fullscreen';

/** Max chrome elements probed (one output pixel each). */
export const PROBE_MAX = 4;

export interface ProbeRect {
  /** Screen uv (origin bottom-left) of the element box. */
  u0: number;
  v0: number;
  u1: number;
  v1: number;
  /** Mip level to sample (≈ log2 of the footprint in bg-target px). */
  lod: number;
}

/**
 * Measures how bright the satin actually is behind each chrome element, straight from the bg target (linear HDR,
 * mipmapped): five mip-averaged taps across the element → mean, min and max. Light ink fails on the bright patches,
 * dark ink on the dark ones, so the chrome weighs each ink's contrast toward its own worst case.
 * Runs as a no-op post pass so it sees this frame's satin; reads back asynchronously (PBO + fence, no pipeline stall)
 * in live mode and synchronously in capture mode (deterministic stills).
 * Output per element, each 0..1 as sqrt(L / (1 + L)) of linear luminance (so v² ≈ tone-mapped display luminance).
 */
export class LumaProbe {
  readonly values = new Float32Array(PROBE_MAX).fill(-1);
  /** Darkest / brightest tap behind each element (same encoding as values; −1 = none). */
  readonly mins = new Float32Array(PROBE_MAX).fill(-1);
  readonly maxs = new Float32Array(PROBE_MAX).fill(-1);
  /** False when readback failed (context loss, unsupported) — callers fall back to the light-front math. */
  ok = true;
  /** Number of completed reads (0 until the first sample landed). */
  reads = 0;
  readonly pass: ProbePass;
  private readonly target: THREE.WebGLRenderTarget;
  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private readonly material: THREE.ShaderMaterial;
  private readonly rects: THREE.Vector4[];
  private readonly lods: THREE.Vector4;
  private readonly buffer = new Uint8Array(PROBE_MAX * 4);
  private pending = false;
  count = 0;

  constructor(
    private readonly renderer: THREE.WebGLRenderer,
    tBackground: { value: THREE.Texture | null },
    private readonly sync: boolean,
    private readonly onSample: () => void,
  ) {
    this.target = new THREE.WebGLRenderTarget(PROBE_MAX, 1, {
      type: THREE.UnsignedByteType,
      format: THREE.RGBAFormat,
      depthBuffer: false,
      stencilBuffer: false,
      generateMipmaps: false,
      minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter,
    });
    this.target.texture.name = 'page.lumaProbe';
    this.rects = Array.from({ length: PROBE_MAX }, () => new THREE.Vector4(0.5, 0.5, 0.5, 0.5));
    this.lods = new THREE.Vector4();
    this.material = new THREE.ShaderMaterial({
      name: 'page.lumaProbe',
      uniforms: { tBackground, uRects: { value: this.rects }, uLods: { value: this.lods } },
      vertexShader: FULLSCREEN_VERT,
      fragmentShader: /* glsl */ `
        uniform sampler2D tBackground;
        uniform vec4 uRects[${PROBE_MAX}];
        uniform vec4 uLods;
        varying vec2 vUv;
        float lumAt(vec2 uv, float lod) {
          vec3 c = textureLod(tBackground, clamp(uv, vec2(0.002), vec2(0.998)), lod).rgb;
          return max(dot(c, vec3(0.2126, 0.7152, 0.0722)), 0.0);
        }
        void main() {
          int i = int(gl_FragCoord.x);
          vec4 r = uRects[0];
          float lod = uLods.x;
          if (i == 1) { r = uRects[1]; lod = uLods.y; }
          else if (i == 2) { r = uRects[2]; lod = uLods.z; }
          else if (i == 3) { r = uRects[3]; lod = uLods.w; }
          float y = 0.5 * (r.y + r.w);
          float sum = 0.0;
          float mx = 0.0;
          float mn = 1e9;
          for (int k = 0; k < 5; k++) {
            float x = mix(r.x, r.z, 0.1 + 0.2 * float(k));
            float l = lumAt(vec2(x, y), lod);
            sum += l;
            mx = max(mx, l);
            mn = min(mn, l);
          }
          float L = sum / 5.0;
          gl_FragColor = vec4(sqrt(L / (1.0 + L)), sqrt(mn / (1.0 + mn)), sqrt(mx / (1.0 + mx)), 1.0);
        }
      `,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
    });
    this.scene.add(fullscreenMesh(this.material));
    this.pass = new ProbePass(this);
  }

  setRect(i: number, r: ProbeRect): void {
    if (i < 0 || i >= PROBE_MAX) return;
    this.rects[i].set(r.u0, r.v0, r.u1, r.v1);
    this.lods.setComponent(i, r.lod);
  }

  /** Called from the post pass, after core rendered this frame's bg target. */
  run(): void {
    if (!this.ok) return;
    const r = this.renderer;
    const prev = r.getRenderTarget();
    r.setRenderTarget(this.target);
    r.render(this.scene, this.camera);
    r.setRenderTarget(prev);
    if (this.sync) {
      try {
        r.readRenderTargetPixels(this.target, 0, 0, PROBE_MAX, 1, this.buffer);
        this.decode();
        this.onSample();
      } catch {
        this.ok = false;
      }
      return;
    }
    if (this.pending) return;
    this.pending = true;
    r.readRenderTargetPixelsAsync(this.target, 0, 0, PROBE_MAX, 1, this.buffer)
      .then(() => {
        this.pending = false;
        this.decode();
      })
      .catch(() => {
        this.pending = false;
        this.ok = false;
      });
  }

  /** Forget old readings (a new transition starts): callers use the math until a fresh sample lands. */
  invalidate(): void {
    this.values.fill(-1);
    this.mins.fill(-1);
    this.maxs.fill(-1);
    this.reads = 0;
  }

  private decode(): void {
    for (let i = 0; i < PROBE_MAX; i++) {
      this.values[i] = this.buffer[i * 4] / 255;
      this.mins[i] = this.buffer[i * 4 + 1] / 255;
      this.maxs[i] = this.buffer[i * 4 + 2] / 255;
    }
    this.reads++;
  }

  dispose(): void {
    this.target.dispose();
    this.material.dispose();
  }
}

/** Composer pass that draws nothing into the chain: it only triggers the probe at the right moment of the frame. */
export class ProbePass extends Pass {
  constructor(private readonly probe: LumaProbe) {
    super();
    this.needsSwap = false;
    this.clear = false;
    this.enabled = false;
  }
  render(): void {
    this.probe.run();
  }
}
