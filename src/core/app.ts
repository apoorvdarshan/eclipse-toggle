import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { Pass } from 'three/addons/postprocessing/Pass.js';
import type { AppContext, AppEvents, FrameInfo, LoopControl, Module, Quality, Theme, ToggleAPI, ToggleState } from './types';
import { Emitter } from './emitter';
import { createSharedUniforms, syncSharedUniforms } from './uniforms';
import { computeChannels, createChannels, knobPose } from './choreo';
import { computeLighting, createLighting, PALETTE } from './palette';
import { CAMERA, createLayout, updateLayout } from './layout';
import { DEFAULT_ORDER, MODULES } from './modules';
import { FallbackDriver } from './fallback-driver';
import { createCopyMaterial, fullscreenMesh } from './util/fullscreen';
import { createTweaks } from './tweaks';
import { clamp } from './util/math';

type CaptureOverride = {
  p?: number;
  knob?: number;
  knobVel?: number;
  press?: number;
  hover?: number;
  focus?: number;
  pointerActive?: number;
  pointer?: [number, number];
};

interface AppHooks {
  ready: boolean;
  errors: string[];
  app?: EclipseApp;
  ctx?: AppContext;
  info(): Record<string, unknown>;
  /** Capture: set a pose (and time) deterministically, settle smoothers without advancing time, render once. */
  render(o?: CaptureOverride & { t?: number; settle?: number }): Promise<void>;
  /** Advance the live simulation by n fixed steps and render the last one. */
  step(dt?: number, n?: number): Promise<void>;
  toggle(source?: string): void;
  release(): void;
  reset(theme: Theme): void;
  setTime(t: number): void;
}

const nextFrame = (): Promise<void> => new Promise((resolve) => requestAnimationFrame(() => resolve()));

/** First pass of the composer: renders bg → backdrop → glass/overlay into the composer's read buffer. */
class LayersPass extends Pass {
  private readonly app: EclipseApp;
  constructor(app: EclipseApp) {
    super();
    this.app = app;
    this.needsSwap = false;
  }
  render(_renderer: THREE.WebGLRenderer, _writeBuffer: THREE.WebGLRenderTarget, readBuffer: THREE.WebGLRenderTarget): void {
    this.app.renderLayers(readBuffer);
  }
}

export class EclipseApp {
  readonly params = new URLSearchParams(location.search);
  readonly capture = this.params.has('capture');
  readonly errors: string[] = [];
  ctx!: AppContext;
  private clock = 0;
  private frameNo = 0;
  private lastNow = 0;
  private raf = 0;
  private running = false;
  private firstFrameDone = false;
  private readonly pauseReasons = new Set<string>();
  private readonly inputMods: Module[] = [];
  private readonly visualMods: Module[] = [];
  private readonly outputMods: Module[] = [];
  private driver!: FallbackDriver;
  private hasStateProvider = false;
  private override: CaptureOverride | null = null;
  private frameInfo!: FrameInfo;
  private skipCounter = 0;
  private readonly clearColor = new THREE.Color();
  private readonly bufSize = new THREE.Vector2();

  constructor(readonly container: HTMLElement) {}

  async init(): Promise<this> {
    const params = this.params;
    if (params.has('nowebgl')) {
      await this.startFallback();
      return this;
    }
    const canvas = document.createElement('canvas');
    canvas.setAttribute('aria-hidden', 'true');
    this.container.appendChild(canvas);
    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({
        canvas,
        antialias: false,
        alpha: false,
        depth: true,
        stencil: false,
        powerPreference: 'high-performance',
        preserveDrawingBuffer: this.capture,
      });
    } catch (err) {
      console.warn('[eclipse] WebGL2 unavailable, using fallback', err);
      canvas.remove();
      await this.startFallback();
      return this;
    }
    renderer.autoClear = false;
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.AgXToneMapping;
    renderer.toneMappingExposure = 1;
    renderer.setClearColor(0x000000, 1);

    const forced = params.get('q');
    const tier: Quality['tier'] = forced === 'low' || forced === 'medium' || forced === 'high' ? forced : 'high';
    const quality: Quality = {
      tier,
      maxDpr: tier === 'low' ? 1 : tier === 'medium' ? 1.5 : 2,
      dpr: 1,
      bgScale: 1,
      bloom: tier !== 'low',
      adaptive: !forced && !this.capture,
    };
    quality.dpr = Math.min(window.devicePixelRatio || 1, quality.maxDpr);

    const main = new THREE.PerspectiveCamera(CAMERA.fov, 1, 0.1, 100);
    main.position.set(0, 0, CAMERA.z);
    main.lookAt(0, 0, 0);
    main.updateMatrixWorld();
    const screen = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

    const scenes = {
      bgScreen: new THREE.Scene(),
      bgWorld: new THREE.Scene(),
      backdrop: new THREE.Scene(),
      glass: new THREE.Scene(),
      overlay: new THREE.Scene(),
    };
    const roots = { backdrop: new THREE.Group(), glass: new THREE.Group(), overlay: new THREE.Group() };
    for (const [name, root] of Object.entries(roots)) {
      root.name = `toggle-root:${name}`;
      root.matrixAutoUpdate = false;
    }
    scenes.backdrop.add(roots.backdrop);
    scenes.glass.add(roots.glass);
    scenes.overlay.add(roots.overlay);

    const rtOpts: THREE.RenderTargetOptions = {
      type: THREE.HalfFloatType,
      generateMipmaps: true,
      minFilter: THREE.LinearMipmapLinearFilter,
      magFilter: THREE.LinearFilter,
      depthBuffer: false,
      stencilBuffer: false,
    };
    const bg = new THREE.WebGLRenderTarget(1, 1, { ...rtOpts, depthBuffer: true });
    bg.texture.name = 'eclipse.bg';
    const backdrop = new THREE.WebGLRenderTarget(1, 1, { ...rtOpts, depthBuffer: true });
    backdrop.texture.name = 'eclipse.backdrop';

    const uniforms = createSharedUniforms();
    uniforms.tBackground.value = bg.texture;
    uniforms.tBackdrop.value = backdrop.texture;

    // Each layer starts from a copy of the layer below it.
    const underlayBackdrop = fullscreenMesh(createCopyMaterial(uniforms.tBackground));
    underlayBackdrop.renderOrder = -1000;
    underlayBackdrop.name = 'underlay:bg';
    scenes.backdrop.add(underlayBackdrop);
    const underlayGlass = fullscreenMesh(createCopyMaterial(uniforms.tBackdrop));
    underlayGlass.renderOrder = -1000;
    underlayGlass.name = 'underlay:backdrop';
    scenes.glass.add(underlayGlass);

    const composer = new EffectComposer(renderer, new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, depthBuffer: true }));
    composer.addPass(new LayersPass(this));
    const outputPass = new OutputPass();
    composer.addPass(outputPass);

    const prefersLight = window.matchMedia?.('(prefers-color-scheme: light)').matches ?? false;
    const pParam = params.get('p');
    const p0 = pParam !== null && pParam !== '' && Number.isFinite(Number(pParam)) ? clamp(Number(pParam)) : prefersLight ? 1 : 0;
    const knobParam = params.get('knob');
    const state: ToggleState = {
      target: p0 >= 0.5 ? 1 : 0,
      p: p0,
      pVel: 0,
      knob: knobParam !== null && knobParam !== '' && Number.isFinite(Number(knobParam)) ? Number(knobParam) : knobPose(p0),
      knobVel: 0,
      press: 0,
      hover: 0,
      focus: 0,
      dragging: false,
      pointer: { x: 0, y: 0 },
      pointerActive: 0,
      reducedMotion: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false,
      muted: false,
    };
    const tParam = params.get('t');
    if (tParam !== null && Number.isFinite(Number(tParam))) this.clock = Number(tParam);

    const loop: LoopControl = { pause: (r) => this.pause(r), resume: (r) => this.resume(r), frameSkip: 0 };
    const api: ToggleAPI = {
      toggle: (source) => this.driver.toggle(source),
      setTarget: (t, opts) => this.driver.setTarget(t, opts),
      scrub: (pose) => this.driver.scrub(pose),
    };
    const events = new Emitter<AppEvents>();

    this.ctx = {
      container: this.container,
      canvas,
      renderer,
      cameras: { main, screen },
      scenes,
      roots,
      targets: { bg, backdrop },
      composer,
      outputPass,
      addPostPass: (pass) => {
        const i = composer.passes.indexOf(outputPass);
        composer.insertPass(pass, i < 0 ? composer.passes.length : i);
      },
      uniforms,
      state,
      ch: createChannels(),
      layout: createLayout(),
      light: createLighting(),
      size: { width: 1, height: 1, dpr: 1, pixelWidth: 1, pixelHeight: 1, aspect: 1 },
      quality,
      api,
      events,
      tweaks: createTweaks(),
      loop,
      params,
      capture: this.capture,
      debug: params.has('debug'),
      modules: new Map(),
      time: () => this.clock,
    };
    this.driver = new FallbackDriver(this.ctx, params.has('demo'));
    this.frameInfo = {
      time: this.clock,
      dt: 0,
      frame: 0,
      state,
      ch: this.ctx.ch,
      layout: this.ctx.layout,
      light: this.ctx.light,
      size: this.ctx.size,
      capture: this.capture,
    };

    events.on('quality', () => this.resize());
    this.resize();
    new ResizeObserver(() => this.resize()).observe(this.container);
    document.addEventListener('visibilitychange', () => (document.hidden ? this.pause('hidden') : this.resume('hidden')));
    canvas.addEventListener('webglcontextlost', (e) => {
      e.preventDefault();
      this.pause('context');
    });
    canvas.addEventListener('webglcontextrestored', () => {
      this.resize();
      this.resume('context');
    });

    this.exposeHooks();
    await this.loadModules();
    this.frame(0, { advance: false });
    this.hooks().ready = true;
    if (!this.capture) this.start();
    return this;
  }

  /** One simulation + render step. */
  frame(dt: number, opts: { advance?: boolean; render?: boolean } = {}): void {
    const ctx = this.ctx;
    if (opts.advance !== false) this.clock += dt;
    this.frameNo++;
    const f = this.frameInfo;
    f.time = this.clock;
    f.dt = dt;
    f.frame = this.frameNo;
    for (const m of this.inputMods) this.safeUpdate(m, f);
    if (!this.hasStateProvider) this.driver.update(dt);
    if (this.override) this.applyOverride(this.override);
    computeChannels(ctx.state, ctx.ch);
    updateLayout(ctx.layout, ctx.state, ctx.size, ctx.cameras.main, dt);
    computeLighting(ctx.ch.theme, ctx.state.pointer, this.clock, ctx.light);
    for (const root of [ctx.roots.backdrop, ctx.roots.glass, ctx.roots.overlay]) {
      root.matrix.copy(ctx.layout.matrix);
      root.matrixWorldNeedsUpdate = true;
    }
    syncSharedUniforms(ctx.uniforms, ctx, this.clock, dt);
    for (const m of this.visualMods) this.safeUpdate(m, f);
    for (const m of this.outputMods) this.safeUpdate(m, f);
    if (opts.render !== false) {
      ctx.composer.render(dt);
      if (!this.firstFrameDone) {
        this.firstFrameDone = true;
        ctx.events.emit('firstframe', {});
      }
    }
  }

  /** bg target ← silk; backdrop target ← bg + track/shadows/celestial; out ← backdrop + glass + overlay. */
  renderLayers(out: THREE.WebGLRenderTarget): void {
    const { renderer: r, scenes, cameras, targets, ch } = this.ctx;
    this.clearColor.copy(PALETTE.dark.base).lerp(PALETTE.light.base, ch.theme);
    // Bind the (linear) bg target first: three converts the clear colour for the render target that is current when
    // setClearColor is called (the screen would get the sRGB-encoded value, ≈10× too bright in the linear target).
    r.setRenderTarget(targets.bg);
    r.setClearColor(this.clearColor, 1);
    r.clear(true, true, false);
    r.render(scenes.bgScreen, cameras.screen);
    if (scenes.bgWorld.children.length > 0) r.render(scenes.bgWorld, cameras.main);
    r.setRenderTarget(targets.backdrop);
    r.setClearColor(0x000000, 1);
    r.clear(true, true, false);
    r.render(scenes.backdrop, cameras.main);
    r.setRenderTarget(out);
    r.clear(true, true, false);
    r.render(scenes.glass, cameras.main);
    r.render(scenes.overlay, cameras.main);
  }

  resize(): void {
    const ctx = this.ctx;
    if (!ctx) return;
    const w = Math.max(1, Math.round(this.container.clientWidth));
    const h = Math.max(1, Math.round(this.container.clientHeight));
    const dpr = clamp(Math.min(ctx.quality.dpr, ctx.quality.maxDpr), 0.5, 4);
    ctx.renderer.setPixelRatio(dpr);
    ctx.renderer.setSize(w, h, false);
    const buf = ctx.renderer.getDrawingBufferSize(this.bufSize);
    const s = ctx.size;
    s.width = w;
    s.height = h;
    s.dpr = dpr;
    s.pixelWidth = buf.x;
    s.pixelHeight = buf.y;
    s.aspect = w / h;
    const bs = clamp(ctx.quality.bgScale, 0.25, 1);
    ctx.targets.bg.setSize(Math.max(1, Math.round(buf.x * bs)), Math.max(1, Math.round(buf.y * bs)));
    ctx.targets.backdrop.setSize(buf.x, buf.y);
    ctx.composer.setPixelRatio(dpr);
    ctx.composer.setSize(w, h);
    ctx.cameras.main.aspect = w / h;
    ctx.cameras.main.updateProjectionMatrix();
    for (const m of this.allModules()) {
      try {
        m.resize?.(s);
      } catch (err) {
        this.reportError(m.name, err);
      }
    }
  }

  pause(reason: string): void {
    this.pauseReasons.add(reason);
    this.stop();
  }

  resume(reason: string): void {
    this.pauseReasons.delete(reason);
    if (this.pauseReasons.size === 0) this.start();
  }

  private start(): void {
    if (this.running || this.capture || this.pauseReasons.size > 0) return;
    this.running = true;
    this.lastNow = 0;
    this.raf = requestAnimationFrame(this.tick);
  }

  private stop(): void {
    this.running = false;
    cancelAnimationFrame(this.raf);
  }

  private readonly tick = (now: number): void => {
    if (!this.running) return;
    this.raf = requestAnimationFrame(this.tick);
    const skip = Math.max(0, this.ctx.loop.frameSkip | 0);
    if (skip > 0 && this.skipCounter++ % (skip + 1) !== 0) return;
    const dt = this.lastNow ? clamp((now - this.lastNow) / 1000, 0, 1 / 20) : 1 / 60;
    this.lastNow = now;
    this.frame(dt);
  };

  private allModules(): Module[] {
    return [...this.inputMods, ...this.visualMods, ...this.outputMods];
  }

  private async loadModules(): Promise<void> {
    const list = (key: string): string[] =>
      (this.params.get(key) ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    const solo = list('solo');
    const without = new Set(list('without'));
    let names = solo.length
      ? DEFAULT_ORDER.filter((n) => solo.includes(n)).concat(solo.filter((n) => !DEFAULT_ORDER.includes(n)))
      : [...DEFAULT_ORDER];
    // ?use=silk-b swaps a variant in for its base module (silk-b replaces silk).
    for (const v of list('use')) {
      const base = v.split('-')[0];
      names = names.includes(base) ? names.map((n) => (n === base ? v : n)) : names.includes(v) ? names : [...names, v];
    }
    for (const n of names) if (!MODULES[n]) this.reportError(n, new Error(`unknown module "${n}"`));
    names = names.filter((n) => MODULES[n] && !without.has(n));
    const loaded = await Promise.allSettled(names.map(async (n) => MODULES[n]()));
    for (let i = 0; i < names.length; i++) {
      const name = names[i];
      const res = loaded[i];
      if (res.status === 'rejected') {
        this.reportError(name, res.reason);
        continue;
      }
      try {
        const mod = await res.value.default(this.ctx);
        if (!mod) continue;
        this.ctx.modules.set(name, mod);
        const phase = mod.phase ?? 'visual';
        (phase === 'input' ? this.inputMods : phase === 'output' ? this.outputMods : this.visualMods).push(mod);
        if (mod.providesState) this.hasStateProvider = true;
        mod.resize?.(this.ctx.size);
      } catch (err) {
        this.reportError(name, err);
      }
    }
  }

  private safeUpdate(m: Module, f: FrameInfo): void {
    if (!m.update) return;
    try {
      m.update(f);
    } catch (err) {
      this.reportError(m.name, err);
      m.update = undefined; // disable the broken module, keep the app alive
    }
  }

  private reportError(name: string, err: unknown): void {
    const msg = `[eclipse:${name}] ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`;
    this.errors.push(msg);
    console.error(msg);
    this.ctx?.events.emit('error', { module: name, error: err });
  }

  private applyOverride(o: CaptureOverride): void {
    const s = this.ctx.state;
    if (o.p !== undefined) {
      s.p = clamp(o.p);
      s.pVel = 0;
      s.knob = o.knob ?? knobPose(s.p);
      s.knobVel = o.knobVel ?? 0;
    } else if (o.knob !== undefined) {
      s.knob = o.knob;
      s.knobVel = o.knobVel ?? 0;
    }
    if (o.press !== undefined) s.press = o.press;
    if (o.hover !== undefined) s.hover = o.hover;
    if (o.focus !== undefined) s.focus = o.focus;
    if (o.pointer) {
      s.pointer.x = o.pointer[0];
      s.pointer.y = o.pointer[1];
      s.pointerActive = o.pointerActive ?? 1;
    } else if (o.pointerActive !== undefined) s.pointerActive = o.pointerActive;
  }

  private hooks(): AppHooks {
    return (window as unknown as { __app: AppHooks }).__app;
  }

  private exposeHooks(): void {
    const hooks: AppHooks = {
      ready: false,
      errors: this.errors,
      app: this,
      ctx: this.ctx,
      info: () => {
        const gl = this.ctx.renderer.getContext();
        const ext = gl.getExtension('WEBGL_debug_renderer_info');
        return {
          gl: ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER),
          modules: [...this.ctx.modules.keys()],
          size: { ...this.ctx.size },
          quality: { ...this.ctx.quality },
          errors: this.errors.length,
        };
      },
      render: async (o = {}) => {
        const { t, settle, ...rest } = o;
        if (t !== undefined) this.clock = t;
        this.override = { ...(this.override ?? {}), ...rest };
        if (rest.p !== undefined) this.ctx.api.scrub({ p: rest.p, knob: rest.knob });
        const n = settle ?? 24;
        for (let i = 0; i < n; i++) this.frame(1 / 60, { advance: false, render: false });
        this.frame(1 / 60, { advance: false, render: true });
        await nextFrame();
      },
      step: async (dt = 1 / 60, n = 1) => {
        this.override = null;
        for (let i = 0; i < n; i++) this.frame(dt, { render: i === n - 1 });
        await nextFrame();
      },
      toggle: (source = 'capture') => this.ctx.api.toggle(source),
      release: () => {
        this.override = null;
        this.ctx.api.scrub(null);
      },
      reset: (theme) => {
        this.override = null;
        this.ctx.api.scrub(null);
        this.ctx.api.setTarget(theme, { instant: true, source: 'capture' });
        this.clock = 0;
      },
      setTime: (t) => {
        this.clock = t;
      },
    };
    (window as unknown as { __app: AppHooks }).__app = hooks;
  }

  private async startFallback(): Promise<void> {
    this.container.classList.add('eclipse--no-webgl');
    try {
      const m = await import('../modules/page/fallback');
      m.default(this.container);
    } catch (err) {
      console.error('[eclipse] fallback failed', err);
    }
    const hooks: AppHooks = {
      ready: true,
      errors: this.errors,
      info: () => ({ gl: 'none (fallback)', modules: [], errors: this.errors.length }),
      render: () => nextFrame(),
      step: () => nextFrame(),
      toggle: () => undefined,
      release: () => undefined,
      reset: () => undefined,
      setTime: () => undefined,
    };
    (window as unknown as { __app: AppHooks }).__app = hooks;
  }
}

export async function createEclipse(container: HTMLElement): Promise<EclipseApp> {
  return new EclipseApp(container).init();
}