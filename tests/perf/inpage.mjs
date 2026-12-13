// @ts-check
/* global window, performance, setTimeout */
/**
 * In-page instrumentation for the Eclipse perf harness.
 *
 * `installPerf` is serialised by playwright (`page.evaluate(installPerf)`), so it must stay self-contained: no imports
 * and no references to Node-side variables. It installs `window.__perf` on a page whose `window.__app` is ready and
 * returns a description of the page (renderer string, timer-query support, scenes, targets, passes).
 *
 * Measurement model (see tests/perf/README.md):
 *  - "whole" sync frames: the app's own rAF loop is paused; the harness calls `app.frame()` itself, wraps it in one
 *    EXT_disjoint_timer_query_webgl2 TIME_ELAPSED query and then blocks on a 1×1 readPixels, so frames never overlap
 *    on the GPU (ANGLE-Metal times whole command buffers; overlapping frames would be double counted).
 *  - "stages" sync frames: one query per render-target switch (a render-pass boundary anyway, so splitting there adds
 *    no tile store/load) and one per mip-chain generation, which three otherwise runs silently at the end of every
 *    `renderer.render()` into a mipmapped target.
 *  - "live" frames: the app runs its own rAF loop; we record rAF intervals, main-thread CPU per frame and (optionally)
 *    pipelined timer queries around `composer.render()`.
 */
export function installPerf() {
  /** @type {any} */
  const W = window;
  if (W.__perf) return W.__perf.describe();
  const hooks = W.__app;
  if (!hooks || !hooks.ctx || !hooks.app) throw new Error('perf: window.__app is not ready (no WebGL?)');
  const app = hooks.app;
  const ctx = hooks.ctx;
  const r = ctx.renderer;
  /** @type {WebGL2RenderingContext} */
  const gl = r.getContext();
  const ext = gl.getExtension('EXT_disjoint_timer_query_webgl2');
  const dbg = gl.getExtension('WEBGL_debug_renderer_info');
  const pix = new Uint8Array(4);
  const now = () => performance.now();
  const task = () => new Promise((res) => setTimeout(res, 0));
  const MIPMAP_FILTERS = new Set([1004, 1005, 1007, 1008]); // three's *Mipmap*Filter constants

  // ------------------------------------------------------------------------------------------ timer queries
  /** @type {{ q: WebGLQuery, label: string, frame: number } | null} */
  let active = null;
  /** @type {{ q: WebGLQuery, label: string, frame: number }[]} */
  let done = [];
  const qEnd = () => {
    if (!ext || !active) return;
    gl.endQuery(ext.TIME_ELAPSED_EXT);
    done.push(active);
    active = null;
  };
  const qBegin = (/** @type {string} */ label, /** @type {number} */ frame) => {
    if (!ext) return;
    if (active) qEnd();
    const q = gl.createQuery();
    if (!q) return;
    gl.beginQuery(ext.TIME_ELAPSED_EXT, q);
    active = { q, label, frame };
  };
  /** Collect finished queries; `force` drops unavailable ones (NaN). Results only appear in a later task. */
  const qCollect = (/** @type {boolean} */ force) => {
    /** @type {{ label: string, frame: number, ms: number }[]} */
    const out = [];
    if (!ext) return out;
    const disjoint = gl.getParameter(ext.GPU_DISJOINT_EXT);
    const keep = [];
    for (const e of done) {
      const avail = gl.getQueryParameter(e.q, gl.QUERY_RESULT_AVAILABLE);
      if (!avail && !force) {
        keep.push(e);
        continue;
      }
      const ms = avail && !disjoint ? Number(gl.getQueryParameter(e.q, gl.QUERY_RESULT)) / 1e6 : NaN;
      out.push({ label: e.label, frame: e.frame, ms });
      gl.deleteQuery(e.q);
    }
    done = keep;
    return out;
  };
  const qCollectWait = async () => {
    for (let i = 0; i < 400 && done.length > 0; i++) {
      await task();
      if (done.every((e) => gl.getQueryParameter(e.q, gl.QUERY_RESULT_AVAILABLE))) break;
    }
    return qCollect(true);
  };

  // ------------------------------------------------------------------------------------------ stage mode
  const origSetRT = r.setRenderTarget.bind(r);
  const origRender = r.render.bind(r);
  let stageMode = false;
  let frameId = 0;
  /** Mip generations per target in the current stages frame (a second one in a frame is labelled "#2"). */
  /** @type {Record<string, number>} */
  let mipCount = {};
  /** @type {any} */
  let curTarget;
  const labelOf = (/** @type {any} */ t) => {
    if (!t) return 'screen';
    // the composer ping-pongs between its two targets every frame: one stage (bg+backdrop copy, glass, overlay)
    if (t === ctx.composer.renderTarget1 || t === ctx.composer.renderTarget2) return 'composer.out';
    return (t.texture && t.texture.name) || 'rt';
  };
  /**
   * A real GPU drain. Chrome turns WebGL finish() into a flush, and ANGLE-Metal's readPixels only waits for the
   * command buffers that use *that* framebuffer's texture — reading the canvas does not wait for offscreen passes.
   * So drain a stage by reading one texel of the target it rendered into (float targets: RGBA/FLOAT).
   */
  const fpx = new Float32Array(4);
  const drain = (/** @type {any} */ t) => {
    if (!t) {
      origSetRT(null);
      gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pix);
      return;
    }
    origSetRT(t);
    if (t.texture.type === 1009) gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pix);
    else gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.FLOAT, fpx);
  };
  /** Drain everything: the canvas (whose last pass depends on the whole frame). */
  const hardSync = () => drain(null);
  /** @type {any} */
  let stageTarget = null;
  /** @type {string | null} */
  let stageLabel = null;
  let stageT0 = 0;
  let stageCalls0 = 0;
  /** @type {Record<string, number>} */
  let stageWallFrame = {};
  /** @type {Record<string, number>} */
  let stageCallsFrame = {};
  /**
   * Start a new stage (null = close the last one). ANGLE-Metal's TIME_ELAPSED sums GPUStart..GPUEnd of every command
   * buffer committed inside the query, and with several buffers in flight those spans overlap (a buffer "starts"
   * while it still waits for its predecessors), so every stage is drained with a readPixels before the next one
   * starts. Each stage then runs alone: its wall time (minus the calibrated sync round trip) and its timer query both
   * time only its own work. Stage boundaries are render-pass boundaries already, so no extra tile store/load.
   */
  const stageSwitch = (/** @type {string | null} */ label, /** @type {any} */ restore, /** @type {any} */ nextTarget) => {
    const hadQuery = !!active;
    qEnd();
    drain(stageTarget);
    const t = now();
    if (stageLabel !== null) {
      const calls = r.info.render.calls - stageCalls0;
      const lbl = calls > 0 || stageLabel.startsWith('mips:') ? stageLabel : '(empty)';
      if (hadQuery && done.length) done[done.length - 1].label = lbl;
      stageWallFrame[lbl] = (stageWallFrame[lbl] ?? 0) + (t - stageT0);
      stageCallsFrame[lbl] = (stageCallsFrame[lbl] ?? 0) + calls;
    }
    if (restore !== undefined) origSetRT(restore);
    stageTarget = nextTarget ?? null;
    stageLabel = label;
    if (label !== null) {
      stageCalls0 = r.info.render.calls;
      stageT0 = now();
      qBegin(label, frameId);
    }
  };
  /** Generate a render target's mip chain exactly like three does (through its state cache). */
  const genMips = (/** @type {any} */ t) => {
    const webglTexture = r.properties.get(t.texture).__webglTexture;
    if (!webglTexture) return;
    r.state.bindTexture(gl.TEXTURE_2D, webglTexture);
    gl.generateMipmap(gl.TEXTURE_2D);
    r.state.unbindTexture();
  };
  r.setRenderTarget = function (/** @type {any} */ target, /** @type {number} */ face, /** @type {number} */ mip) {
    if (stageMode && target !== curTarget) {
      stageSwitch('pass:' + labelOf(target), undefined, target);
      curTarget = target;
    }
    return origSetRT(target, face, mip);
  };
  r.render = function (/** @type {any} */ scene, /** @type {any} */ camera) {
    if (!stageMode) return origRender(scene, camera);
    const t = r.getRenderTarget();
    const tex = t && t.texture;
    const mips = !!(tex && tex.generateMipmaps && tex.mipmapsAutoUpdate !== false && MIPMAP_FILTERS.has(tex.minFilter) && r.getActiveMipmapLevel() === 0);
    if (!mips) return origRender(scene, camera);
    tex.mipmapsAutoUpdate = false;
    try {
      origRender(scene, camera);
    } finally {
      tex.mipmapsAutoUpdate = true;
    }
    // three regenerates the chain after *every* render() into a mipmapped target: time it on its own.
    const lbl = labelOf(t);
    mipCount[lbl] = (mipCount[lbl] ?? 0) + 1;
    stageSwitch('mips:' + lbl + (mipCount[lbl] > 1 ? '#' + mipCount[lbl] : ''), undefined, t);
    genMips(t);
    stageSwitch('pass:' + lbl, t, t); // anything else drawn into this target afterwards (re-binds it)
  };

  // ------------------------------------------------------------------------------------------ per-module CPU
  /** @type {Record<string, number>} */
  const modCpuFrame = {};
  for (const [name, m] of ctx.modules) {
    if (typeof m.update !== 'function') continue;
    const orig = m.update;
    modCpuFrame[name] = 0;
    m.update = function (/** @type {any} */ f) {
      const t0 = now();
      try {
        return orig.call(m, f);
      } finally {
        modCpuFrame[name] = (modCpuFrame[name] ?? 0) + (now() - t0);
      }
    };
  }
  let composerCpu = 0;
  const origComposerRender = ctx.composer.render.bind(ctx.composer);
  const liveState = { on: false, timer: false, id: 0 };
  ctx.composer.render = function (/** @type {number} */ dt) {
    const t0 = now();
    const timed = liveState.on && liveState.timer;
    if (timed) qBegin('live', liveState.id);
    try {
      return origComposerRender(dt);
    } finally {
      if (timed) qEnd();
      composerCpu += now() - t0;
    }
  };
  const takeModCpu = () => {
    /** @type {Record<string, number>} */
    const o = { 'three:composer': composerCpu };
    composerCpu = 0;
    for (const k of Object.keys(modCpuFrame)) {
      o[k] = modCpuFrame[k];
      modCpuFrame[k] = 0;
    }
    return o;
  };

  // ------------------------------------------------------------------------------------------ helpers
  const sceneList = () => {
    /** @type {Record<string, { name: string, type: string, material: string, order: number, visible: boolean }[]>} */
    const o = {};
    for (const [k, sc] of Object.entries(ctx.scenes)) {
      /** @type {{ name: string, type: string, material: string, order: number, visible: boolean }[]} */
      const list = [];
      /** @type {any} */ (sc).traverse((/** @type {any} */ obj) => {
        if (!obj.isMesh && !obj.isPoints && !obj.isLine && !obj.isSprite) return;
        const mat = Array.isArray(obj.material) ? obj.material[0] : obj.material;
        list.push({ name: obj.name || obj.type, type: obj.type, material: (mat && (mat.name || mat.type)) || '', order: obj.renderOrder, visible: obj.visible });
      });
      o[k] = list;
    }
    return o;
  };
  const findObject = (/** @type {string} */ name) => {
    /** @type {any} */
    let found = null;
    for (const sc of Object.values(ctx.scenes)) {
      /** @type {any} */ (sc).traverse((/** @type {any} */ obj) => {
        if (!found && obj.name === name) found = obj;
      });
    }
    return found;
  };
  const findMaterial = (/** @type {string} */ name) => {
    /** @type {any} */
    let found = null;
    for (const sc of Object.values(ctx.scenes)) {
      /** @type {any} */ (sc).traverse((/** @type {any} */ obj) => {
        const mat = obj.material;
        if (!found && mat && !Array.isArray(mat) && mat.name === name) found = mat;
      });
    }
    if (!found) {
      for (const pass of ctx.composer.passes) {
        for (const v of Object.values(pass)) {
          if (!found && v && typeof v === 'object' && /** @type {any} */ (v).isShaderMaterial && /** @type {any} */ (v).name === name) found = v;
        }
      }
    }
    return found;
  };
  const postPass = () => ctx.composer.passes.find((/** @type {any} */ p) => p && p.s && typeof p.s === 'object' && 'bloom' in p.s) ?? null;
  const targetInfo = (/** @type {any} */ t) => ({
    w: t.width,
    h: t.height,
    type: t.texture.type,
    format: t.texture.format,
    mips: !!t.texture.generateMipmaps,
    minFilter: t.texture.minFilter,
    depth: !!t.depthBuffer,
    name: t.texture.name,
  });

  /** Original shader sources of patched materials (restoreShaders puts them back). */
  /** @type {Map<any, { fs: string }>} */
  const patched = new Map();

  const perf = {
    describe() {
      const post = postPass();
      return {
        renderer: dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER),
        vendor: dbg ? gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR),
        timerQuery: !!ext,
        capture: !!ctx.capture,
        size: { ...ctx.size },
        quality: { ...ctx.quality },
        modules: [...ctx.modules.keys()],
        errors: hooks.errors.length,
        scenes: sceneList(),
        targets: {
          bg: targetInfo(ctx.targets.bg),
          backdrop: targetInfo(ctx.targets.backdrop),
          composer1: targetInfo(ctx.composer.renderTarget1),
          composer2: targetInfo(ctx.composer.renderTarget2),
        },
        passes: ctx.composer.passes.map((/** @type {any} */ p) => `${p.constructor && p.constructor.name}${p.enabled ? '' : ' (off)'}`),
        post: post && typeof post.info === 'function' ? post.info() : null,
        frameSkip: ctx.loop.frameSkip,
      };
    },
    errors: () => hooks.errors.slice(),
    pause() {
      app.pause('perf');
    },
    resume() {
      app.resume('perf');
    },
    /** Hold a pose (p) at scene time t: settles smoothers and renders once (like shot.mjs). */
    async pose(/** @type {number} */ p, /** @type {number} */ t = 4, /** @type {number | null} */ knob = null) {
      await hooks.render(knob === null || knob === undefined ? { p, t } : { p, t, knob });
    },
    release() {
      hooks.release();
    },
    channels() {
      return { ...ctx.ch, p: ctx.state.p, knob: ctx.state.knob };
    },
    /**
     * Measure frames at the current pose.
     *  mode 'throughput': blocks of `frames` back-to-back frames (flushed, never drained in between) and one drain:
     *    ms/frame = block wall time / frames. The GPU stays busy, so this is the sustained GPU cost per frame
     *    (CPU per frame is ~0.2 ms, far below it). The most robust number; used for all A/B deltas.
     *  mode 'whole': per frame one TIME_ELAPSED query + drain; also the wall time from submit to drained (latency).
     *  mode 'stages': per frame every render pass and mip-chain generation isolated by drains (see stageSwitch).
     */
    async measure(/** @type {any} */ o = {}) {
      const frames = o.frames ?? 60;
      const mode = o.mode ?? 'throughput';
      const dt = o.dt ?? 1 / 60;
      const advance = o.advance ?? true;
      const batch = o.batch ?? 6;
      const warmup = o.warmup ?? 0;
      const blocks = o.blocks ?? 1;
      const trace = !!o.trace;
      for (let i = 0; i < warmup; i++) {
        app.frame(dt, { advance });
        gl.flush();
        if (i % 8 === 7) {
          hardSync();
          await task();
        }
      }
      hardSync();
      takeModCpu();
      const autoReset = r.info.autoReset;
      r.info.autoReset = false;
      /** @type {number[]} */ const calls = [];
      /** @type {number[]} */ const gpu = [];
      /** @type {number[]} */ const cpu = [];
      /** @type {number[]} */ const wall = [];
      /** @type {number[]} */ const syncOverhead = [];
      /** @type {Record<string, number>[]} */ const stages = [];
      /** @type {Record<string, number>[]} */ const stagesWall = [];
      /** @type {Record<string, number>[]} */ const stageCalls = [];
      /** @type {Record<string, number>[]} */ const mods = [];
      /** @type {any[]} */ const chans = [];
      try {
        if (mode === 'throughput') {
          for (let b = 0; b < blocks; b++) {
            hardSync();
            await task();
            const t0 = now();
            let c = 0;
            for (let i = 0; i < frames; i++) {
              r.info.reset();
              const a = now();
              app.frame(dt, { advance });
              c += now() - a;
              gl.flush();
              calls.push(r.info.render.calls);
              mods.push(takeModCpu());
            }
            hardSync();
            const t1 = now();
            wall.push((t1 - t0) / frames);
            cpu.push(c / frames);
          }
          return { mode, msPerFrame: wall, cpu, calls, mods };
        }
        let f = 0;
        while (f < frames) {
          const n = Math.min(batch, frames - f);
          /** @type {Map<number, number>} */
          const index = new Map();
          for (let i = 0; i < n; i++, f++) {
            frameId++;
            index.set(frameId, f);
            r.info.reset();
            if (mode === 'stages') {
              // calibrate the drain round trip on an idle GPU (subtracted from each stage's wall time)
              const a = now();
              hardSync();
              syncOverhead.push(now() - a);
              stageWallFrame = {};
              stageCallsFrame = {};
              stageLabel = null;
              stageTarget = null;
              stageMode = true;
              curTarget = undefined;
              mipCount = {};
            }
            const t0 = now();
            if (mode !== 'stages') qBegin('frame', frameId);
            app.frame(dt, { advance });
            const t1 = now();
            if (mode === 'stages') {
              stageSwitch(null, undefined, null);
              stageMode = false;
              hardSync();
            } else {
              qEnd();
              hardSync();
            }
            const t2 = now();
            cpu.push(t1 - t0);
            wall.push(t2 - t0);
            calls.push(r.info.render.calls);
            gpu.push(NaN);
            stages.push({});
            stagesWall.push(stageWallFrame);
            stageCalls.push(stageCallsFrame);
            mods.push(takeModCpu());
            if (trace) chans.push({ p: ctx.state.p, knob: ctx.state.knob, e: ctx.ch.energy, fl: ctx.ch.flare, w: ctx.ch.wave, th: ctx.ch.theme });
          }
          const res = await qCollectWait();
          for (const q of res) {
            const k = index.get(q.frame);
            if (k === undefined) continue;
            if (mode === 'stages') {
              const st = stages[k];
              st[q.label] = (st[q.label] ?? 0) + q.ms;
              gpu[k] = (Number.isNaN(gpu[k]) ? 0 : gpu[k]) + q.ms;
            } else gpu[k] = q.ms;
          }
        }
        return {
          mode,
          gpu,
          cpu,
          wall,
          calls,
          syncOverhead: mode === 'stages' ? syncOverhead : undefined,
          stages: mode === 'stages' ? stages : undefined,
          stagesWall: mode === 'stages' ? stagesWall : undefined,
          stageCalls: mode === 'stages' ? stageCalls : undefined,
          mods,
          chans: trace ? chans : undefined,
        };
      } finally {
        stageMode = false;
        stageLabel = null;
        r.info.autoReset = autoReset;
      }
    },
    /** A real toggle driven by the controller's spring, stepped at dt in sync mode (a deterministic live transition). */
    async sweep(/** @type {any} */ o = {}) {
      const from = o.from ?? 0;
      hooks.reset(from);
      for (let i = 0; i < 30; i++) app.frame(1 / 60, { advance: true, render: false });
      ctx.api.toggle('perf');
      return perf.measure({ frames: o.frames ?? 150, mode: o.mode ?? 'whole', dt: o.dt ?? 1 / 60, advance: true, batch: 5, trace: true });
    },
    /**
     * Live mode: the app's own rAF loop. Records per-frame rAF interval, main-thread CPU of app.frame(), channels and
     * (timer: true) the pipelined GPU time of composer.render(). `toggles` = frame indices at which to toggle.
     */
    async live(/** @type {any} */ o = {}) {
      const frames = o.frames ?? 300;
      const toggles = new Set(o.toggles ?? []);
      const timer = !!o.timer && !!ext;
      /** @type {{ t: number, cpu: number, p: number, e: number, gpu: number }[]} */
      const rec = [];
      const origFrame = app.frame;
      let k = 0;
      /** @type {(v: unknown) => void} */
      let resolveDone = () => {};
      const finished = new Promise((res) => (resolveDone = res));
      liveState.on = true;
      liveState.timer = timer;
      /** @type {Map<number, number>} */
      const index = new Map();
      app.frame = function (/** @type {number} */ dt, /** @type {any} */ opts) {
        if (k >= frames) return origFrame.call(app, dt, opts);
        if (toggles.has(k)) ctx.api.toggle('perf');
        liveState.id = ++frameId;
        index.set(liveState.id, k);
        const t0 = now();
        const ret = origFrame.call(app, dt, opts);
        const t1 = now();
        rec.push({ t: t0, cpu: t1 - t0, p: ctx.state.p, e: ctx.ch.energy, gpu: NaN });
        if (timer) {
          for (const q of qCollect(false)) {
            const i = index.get(q.frame);
            if (i !== undefined && rec[i]) rec[i].gpu = q.ms;
          }
        }
        k++;
        if (k >= frames) resolveDone(null);
        return ret;
      };
      takeModCpu();
      app.resume('perf');
      await finished;
      app.pause('perf');
      app.frame = origFrame;
      liveState.on = false;
      if (timer) {
        for (const q of await qCollectWait()) {
          const i = index.get(q.frame);
          if (i !== undefined && rec[i]) rec[i].gpu = q.ms;
        }
      }
      const mods = takeModCpu();
      return { rec, modsTotal: mods, frameSkip: ctx.loop.frameSkip };
    },
    /** Visibility of a scene object by name; returns the previous value (null if not found). */
    setVisible(/** @type {string} */ name, /** @type {boolean} */ v) {
      const obj = findObject(name);
      if (!obj) return null;
      const prev = obj.visible;
      obj.visible = v;
      return prev;
    },
    /** Patch a ShaderMaterial's fragment shader with [search, replace] pairs. Returns how many pairs matched. */
    patchShader(/** @type {string} */ materialName, /** @type {[string, string][]} */ pairs) {
      const mat = findMaterial(materialName);
      if (!mat) return -1;
      if (!patched.has(mat)) patched.set(mat, { fs: mat.fragmentShader });
      let fs = mat.fragmentShader;
      let hits = 0;
      for (const [a, b] of pairs) {
        if (fs.includes(a)) {
          fs = fs.split(a).join(b);
          hits++;
        }
      }
      mat.fragmentShader = fs;
      mat.needsUpdate = true;
      return hits;
    },
    restoreShaders() {
      for (const [mat, src] of patched) {
        mat.fragmentShader = src.fs;
        mat.needsUpdate = true;
      }
      patched.clear();
    },
    /** Set a field on the post module's settings (EclipsePostPass.s); returns the previous value. */
    setPost(/** @type {string} */ key, /** @type {any} */ v) {
      const p = postPass();
      if (!p) return null;
      const prev = p.s[key];
      p.s[key] = v;
      return prev;
    },
    /** Change quality (dpr / bgScale / bloom) and let core re-apply sizes; returns the previous values. */
    setQuality(/** @type {any} */ q) {
      const prev = { dpr: ctx.quality.dpr, bgScale: ctx.quality.bgScale, bloom: ctx.quality.bloom, maxDpr: ctx.quality.maxDpr };
      Object.assign(ctx.quality, q);
      ctx.events.emit('quality', ctx.quality);
      return prev;
    },
    /** Set a uniform of a named ShaderMaterial; returns the previous value (undefined if not found). */
    setUniform(/** @type {string} */ materialName, /** @type {string} */ uniform, /** @type {any} */ v) {
      const mat = findMaterial(materialName);
      if (!mat || !mat.uniforms || !mat.uniforms[uniform]) return undefined;
      const prev = mat.uniforms[uniform].value;
      mat.uniforms[uniform].value = v;
      return prev;
    },
    /** Re-run the post pass configure() (after changing levels / prefilterTaps via setPost). */
    postConfigure() {
      const p = postPass();
      if (!p || typeof p.configure !== 'function') return false;
      p.configure(ctx.quality);
      return true;
    },
    /** Toggle three's automatic mip generation for a core target ('bg' | 'backdrop'); returns the previous value. */
    setAutoMips(/** @type {'bg' | 'backdrop'} */ which, /** @type {boolean} */ on) {
      const t = ctx.targets[which];
      const prev = t.texture.mipmapsAutoUpdate;
      t.texture.mipmapsAutoUpdate = on;
      return prev;
    },
    info: () => ({ calls: r.info.render.calls, triangles: r.info.render.triangles, programs: r.info.programs ? r.info.programs.length : 0, memory: { ...r.info.memory } }),
  };
  W.__perf = perf;
  return perf.describe();
}