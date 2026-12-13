/**
 * GPU frame timing.
 *  - GpuTimer: EXT_disjoint_timer_query_webgl2 (continuous; results arrive a few frames late) when exposed.
 *  - gpuSync(): a 1×1 readPixels that blocks until the GPU has finished everything submitted so far. The module
 *    runs short "sync probes" (a handful of frames) with it to measure real per-frame work when no timer exists.
 * Context loss: call lose() on 'webglcontextlost' (query objects die with the context) and acquire() on restore.
 */
import type * as THREE from 'three';

interface TimerQueryExt {
  readonly TIME_ELAPSED_EXT: number;
  readonly GPU_DISJOINT_EXT: number;
}

const MAX_PENDING = 6;

export class GpuTimer {
  private readonly gl: WebGL2RenderingContext;
  private ext: TimerQueryExt | null = null;
  private readonly pending: WebGLQuery[] = [];
  private active: WebGLQuery | null = null;
  /** Last completed GPU frame time (ms); -1 if none yet. */
  lastMs = -1;

  constructor(gl: WebGL2RenderingContext) {
    this.gl = gl;
    this.acquire();
  }

  get supported(): boolean {
    return this.ext !== null;
  }

  acquire(): void {
    this.pending.length = 0;
    this.active = null;
    this.ext = null;
    if (this.gl.isContextLost()) return;
    try {
      this.ext = (this.gl.getExtension('EXT_disjoint_timer_query_webgl2') as TimerQueryExt | null) ?? null;
    } catch {
      this.ext = null;
    }
  }

  /** The context is gone, and every query object with it: forget them, never touch GL until acquire(). */
  lose(): void {
    this.pending.length = 0;
    this.active = null;
    this.ext = null;
  }

  begin(): void {
    const { gl, ext } = this;
    if (!ext || gl.isContextLost()) return;
    if (this.active) this.end();
    while (this.pending.length >= MAX_PENDING) {
      const old = this.pending.shift();
      if (old) gl.deleteQuery(old);
    }
    const q = gl.createQuery();
    if (!q) return;
    gl.beginQuery(ext.TIME_ELAPSED_EXT, q);
    this.active = q;
  }

  end(): void {
    const { gl, ext } = this;
    const q = this.active;
    this.active = null;
    if (!ext || !q || gl.isContextLost()) return;
    gl.endQuery(ext.TIME_ELAPSED_EXT);
    this.pending.push(q);
  }

  /** Newest completed GPU time (ms) since the last poll, or undefined. */
  poll(): number | undefined {
    const { gl, ext } = this;
    if (!ext || this.pending.length === 0 || gl.isContextLost()) return undefined;
    if (gl.getParameter(ext.GPU_DISJOINT_EXT)) {
      for (const q of this.pending) gl.deleteQuery(q);
      this.pending.length = 0;
      return undefined;
    }
    let ms: number | undefined;
    while (this.pending.length > 0) {
      const q = this.pending[0];
      if (!gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE)) break;
      ms = Number(gl.getQueryParameter(q, gl.QUERY_RESULT)) / 1e6;
      gl.deleteQuery(q);
      this.pending.shift();
    }
    if (ms !== undefined) this.lastMs = ms;
    return ms;
  }

  dispose(): void {
    const { gl, ext } = this;
    if (!gl.isContextLost()) {
      if (this.active && ext) gl.endQuery(ext.TIME_ELAPSED_EXT);
      if (this.active) gl.deleteQuery(this.active);
      for (const q of this.pending) gl.deleteQuery(q);
    }
    this.lose();
  }
}

/** Block until the GPU has finished all submitted work: 1×1 readPixels from the default framebuffer. */
export function gpuSync(renderer: THREE.WebGLRenderer, px: Uint8Array): void {
  const gl = renderer.getContext();
  if (gl.isContextLost()) return;
  renderer.setRenderTarget(null);
  gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
}