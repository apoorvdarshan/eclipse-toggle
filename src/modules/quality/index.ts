/**
 * quality — performance and robustness (phase 'input').
 *
 *  - Initial tier from device hints (renderer string, deviceMemory, cores, mobile) + a per-tier drawing-buffer
 *    pixel budget (so 5K screens start below 2× and zoomed pages stay crisp). `?q=` forces a tier (no adaptation);
 *    capture mode keeps core's deterministic defaults unless `?q=` is given.
 *  - Adaptive ladder (see adaptive.ts): EMA of the frame interval, hysteresis, work-time evidence from
 *    EXT_disjoint_timer_query_webgl2 or short readPixels "sync probes", so a rate-limited rAF (energy saver,
 *    30/48/50 Hz displays) never degrades quality for nothing.
 *  - Never stutters: a quality change reallocates render targets, so decisions are only *applied* at rest (no
 *    transition, drag or press for a moment); meanwhile the controller is paused so it can't double-step. Sync probes
 *    (which serialise CPU and GPU for a few frames) only start at rest and abort the moment motion begins.
 *  - Idle: after 8 s at rest render every other frame (~30 fps); any input or transition restores 60 fps instantly.
 *  - Survives WEBGL_lose_context (queries dropped / re-acquired, warm-up after restore), resizes don't leak.
 *  - `?stats` HUD (hud.ts). Test hooks: `?qstart=tier` (initial tier, adaptation on), `?qidle=s` (idle delay,
 *    0 = off), `?qnotimer` (force sync probes), `?qload=N` (synthetic GPU load fixture, see load.ts).
 * Writes ctx.quality and emits 'quality' on every change (core re-applies DPR / target sizes).
 */
import type { AppContext, FrameInfo, Module, ModuleFactory, Quality } from '../../core/types';
import { detectTier, dprCap, parseTier, TIER_PRESETS, type DeviceHints, type Tier } from './tiers';
import { AdaptiveController, Ladder, type Decision, type ProbeResult } from './adaptive';
import { GpuTimer, gpuSync } from './gpuTimer';
import type { StatsHud } from './hud';
import { smoothstep } from '../../core/util/math';

type HudModule = typeof import('./hud');

export interface QualityStats {
  tier: Tier;
  detected: Tier;
  gpuClass: string;
  reasons: string[];
  renderer: string;
  mobile: boolean;
  managed: boolean;
  adaptive: boolean;
  manual: boolean;
  native: number;
  cap: number;
  level: string;
  index: number;
  depth: number;
  label: string;
  quality: Quality;
  controller: Record<string, unknown>;
  decisions: Decision[];
  notes: string[];
  gpuTimer: boolean;
  /** 'trusted' only after a sync probe agreed with it and it stays physically plausible (≤ frame interval). */
  timerTrust: 'unknown' | 'trusted' | 'untrusted';
  gpuMs: number;
  lastProbe: ProbeResult | null;
  probes: number;
  cpuMs: number;
  frameSkip: number;
  idle: boolean;
  idleAfter: number;
  emits: number;
  contextLost: boolean;
  hud: boolean;
  calls: number;
  triangles: number;
}

export type QualityModule = Module & {
  stats(): QualityStats;
  /** Measure real per-frame work now with a sync probe (diagnostics/tests; doesn't drive adaptation). */
  probeNow(): Promise<ProbeResult | null>;
};

const WAKE_EVENTS = ['pointermove', 'pointerdown', 'pointerup', 'wheel', 'keydown', 'touchstart', 'focusin'] as const;

const near = (a: number, b: number): boolean => Math.abs(a - b) < 1e-3;
const nativeDpr = (): number => window.devicePixelRatio || 1;
const median = (a: number[]): number => {
  const s = [...a].sort((x, y) => x - y);
  return s.length ? s[Math.floor((s.length - 1) / 2)] : -1;
};
function numParam(v: string | null, fallback: number): number {
  if (v === null || v.trim() === '') return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(0, n) : fallback;
}
/** rAF-aligned frame time (document.timeline is the animation-frame clock); falls back to performance.now(). */
function frameStamp(fallback: number): number {
  const t = document.timeline?.currentTime;
  return typeof t === 'number' && t > 0 ? t : fallback;
}

function readHints(ctx: AppContext, gl: WebGL2RenderingContext): DeviceHints {
  const nav = navigator as Navigator & { deviceMemory?: number; userAgentData?: { mobile?: boolean } };
  let renderer = '';
  try {
    // Firefox returns a sanitised but specific RENDERER (and deprecates the debug extension); Chrome/Safari
    // return "WebKit WebGL", so only then ask WEBGL_debug_renderer_info.
    const basic = String(gl.getParameter(gl.RENDERER) ?? '').trim();
    if (basic && !/^(webkit webgl|mozilla)$/i.test(basic)) renderer = basic;
    else {
      const ext = gl.getExtension('WEBGL_debug_renderer_info');
      renderer = ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) ?? '') : basic;
    }
  } catch {
    renderer = '';
  }
  const ua = nav.userAgent || '';
  const mobile =
    nav.userAgentData?.mobile === true ||
    /Android|iPhone|iPad|iPod|Mobile|Silk|Kindle/i.test(ua) ||
    (/Macintosh/.test(ua) && (nav.maxTouchPoints || 0) > 1);
  return {
    renderer,
    dpr: nativeDpr(),
    cssWidth: ctx.size.width,
    cssHeight: ctx.size.height,
    screenWidth: window.screen?.width ?? ctx.size.width,
    screenHeight: window.screen?.height ?? ctx.size.height,
    cores: typeof nav.hardwareConcurrency === 'number' && nav.hardwareConcurrency > 0 ? nav.hardwareConcurrency : null,
    memoryGB: typeof nav.deviceMemory === 'number' ? nav.deviceMemory : null,
    mobile,
  };
}

const create: ModuleFactory = async (ctx) => {
  const P = ctx.params;
  const live = !ctx.capture;
  const forced = parseTier(P.get('q'));
  const startTier = parseTier(P.get('qstart'));
  const idleAfter = numParam(P.get('qidle'), 8);
  const verbose = ctx.debug || P.has('stats');
  const gl = ctx.renderer.getContext() as WebGL2RenderingContext; // three ≥ r163 is WebGL2-only
  const hints = readHints(ctx, gl);
  const detection = detectTier(hints);
  const tier: Tier = forced ?? (ctx.capture ? ctx.quality.tier : (startTier ?? detection.tier));
  /** Capture mode without ?q keeps core's deterministic defaults: screenshots must not depend on the machine. */
  const managed = live || forced !== null;
  const settings = {
    adaptive: live && forced === null && ctx.quality.adaptive,
    idle: live && idleAfter > 0,
    hud: P.has('stats') && P.get('stats') !== '0',
  };
  let manual = false;
  let emits = 0;

  // ---- ladder / tier → ctx.quality ---------------------------------------------------------------------------
  const ladder = new Ladder();
  const ctl = new AdaptiveController(ladder);
  ctl.enabled = settings.adaptive;
  let native = nativeDpr();
  let cssW = ctx.size.width;
  let cssH = ctx.size.height;

  const configure = (): void => {
    const p = TIER_PRESETS[tier];
    ladder.configure(dprCap(tier, native, cssW, cssH, hints.mobile), native, p.bgScale, p.bloom);
  };

  const apply = (reason: string): boolean => {
    if (!managed || manual) return false;
    const r = ladder.rung();
    const q = ctx.quality;
    const cap = Math.max(ladder.cap, r.dpr);
    const same =
      q.tier === tier && near(q.dpr, r.dpr) && near(q.maxDpr, cap) && near(q.bgScale, r.bgScale) && q.bloom === r.bloom && q.adaptive === settings.adaptive;
    if (same) return false;
    q.tier = tier;
    q.dpr = r.dpr;
    q.maxDpr = cap;
    q.bgScale = r.bgScale;
    q.bloom = r.bloom;
    q.adaptive = settings.adaptive;
    emits++;
    ctx.events.emit('quality', q);
    if (verbose) console.info(`[eclipse:quality] ${reason}: dpr ${q.dpr} (cap ${fmt(cap)}) · bg ${q.bgScale} · bloom ${q.bloom ? 'on' : 'off'} · ${q.tier}`);
    return true;
  };

  if (managed) {
    configure();
    apply(forced ? `forced q=${forced}` : `tier ${tier} (${detection.reasons.join(', ')})`);
  }

  /** Viewport or display (devicePixelRatio) changed → new cap; re-entrant-safe (second pass sees no change). */
  const checkEnvironment = (): void => {
    if (!managed) return;
    const n = nativeDpr();
    const w = ctx.size.width;
    const h = ctx.size.height;
    const display = !near(n, native);
    if (!display && w === cssW && h === cssH) return;
    native = n;
    cssW = w;
    cssH = h;
    const oldCap = ladder.cap;
    configure();
    if (display || !near(oldCap, ladder.cap)) ctl.resetHistory();
    if (apply(display ? 'display changed' : 'viewport changed')) cancelProbe();
  };

  // ---- timing ----------------------------------------------------------------------------------------------
  const timer = live && !P.has('qnotimer') ? new GpuTimer(gl) : null;
  const px = new Uint8Array(4);
  /**
   * Timer queries are not trustworthy everywhere: on Chrome/ANGLE-Metal they report overlapped work (19–37 ms while
   * frames arrive every 16.7 ms). Feed the controller only once a sync probe agreed with the timer, and drop trust
   * as soon as the timer claims more GPU time per frame than frames take to arrive.
   */
  let timerTrust: 'unknown' | 'trusted' | 'untrusted' = 'unknown';
  let timerEma = -1;
  let timerAt = 0;
  let implausible = 0;
  let validated = false;
  const validateTimer = (r: ProbeResult): void => {
    if (!timer?.supported || timerEma < 0 || performance.now() - timerAt > 1000) return;
    const ratio = timerEma / Math.max(0.5, r.workMs);
    timerTrust = ratio >= 0.6 && ratio <= 1.4 ? 'trusted' : 'untrusted';
  };
  const probe = {
    active: false,
    frames: 0,
    work: [] as number[],
    cpu: [] as number[],
    count: 0,
    /** Diagnostics probe (probeNow): resolved instead of feeding the controller. */
    manual: null as ((r: ProbeResult | null) => void) | null,
  };
  let lastProbe: ProbeResult | null = null;
  let frameStart = 0;
  let lastStamp = 0;
  let lastSkip = 0;
  /** Intervals to ignore (after a sync stall the pipeline needs a couple of frames to refill). */
  let dropSamples = 0;
  let eofQueued = false;
  let timing = false;
  let syncFrame = false;
  let contextLost = false;
  let busy = false;
  let lastCpu = -1;
  let status = '';
  let statusUntil = 0;
  const sampleIn: { intervalMs: number; gpuMs: number | undefined; busy: boolean } = { intervalMs: 0, gpuMs: undefined, busy: false };

  const setStatus = (s: string, ms: number): void => {
    status = s;
    statusUntil = ms > 0 ? performance.now() + ms : Infinity;
  };

  /**
   * Calm gate. A decision moves the ladder at once, but the matching ctx.quality change (DPR / target reallocation:
   * a one-frame hitch plus a visible sharpness change) waits for a calm moment: no transition, drag or press for
   * CALM_MS, and no pointer/keyboard input for INPUT_QUIET_MS (after PENDING_MAX_MS of waiting, pointer motion alone
   * no longer blocks it). The controller is not fed while a change is pending — its samples would describe the old rung.
   */
  const CALM_MS = 300;
  const INPUT_QUIET_MS = 350;
  const PENDING_MAX_MS = 4000;
  let pending: string | null = null;
  let pendingSince = 0;
  let calmSince = performance.now();
  let lastInput = 0;
  let calm = true;
  const calmFor = (now: number): number => (calm ? now - calmSince : 0);
  const requestApply = (reason: string): void => {
    if (!pending) pendingSince = performance.now();
    pending = reason;
  };
  const flushPending = (now: number): void => {
    if (!pending) return;
    if (calmFor(now) < CALM_MS) return;
    if (now - lastInput < INPUT_QUIET_MS && now - pendingSince < PENDING_MAX_MS) return;
    const reason = pending;
    pending = null;
    if (apply(reason)) ctl.cooldownFor(); // ignore the reallocation spike
  };

  const onDecision = (d: Decision): void => {
    requestApply(`${d.kind === 'down' ? 'step down' : 'step up'} (${d.reason})`);
    setStatus(`${d.kind === 'down' ? '↓' : '↑'} ${d.to} · ${d.reason}`, 6000);
    if (verbose) {
      const work = d.work >= 0 ? `${d.work} ms` : 'n/a';
      console.info(`[eclipse:quality] ${d.from} → ${d.to} (${d.reason}; interval ${d.ema} ms, work ${work})`);
    }
  };

  const startProbe = (): void => {
    probe.active = true;
    probe.frames = 0;
    probe.work.length = 0;
    probe.cpu.length = 0;
    probe.count++;
  };
  /** Stop an in-flight sync probe (module side); a pending probeNow() resolves with null. */
  const abortProbe = (): void => {
    probe.active = false;
    syncFrame = false;
    if (probe.manual) {
      probe.manual(null);
      probe.manual = null;
    }
  };
  const cancelProbe = (): void => {
    abortProbe();
    ctl.cancelProbe();
  };
  const probeFrame = (work: number, cpu: number): void => {
    if (!probe.active) return;
    probe.frames++;
    if (probe.frames <= 2) return; // the first stalls only drain the pipeline
    probe.work.push(work);
    probe.cpu.push(cpu);
    if (probe.work.length < ctl.cfg.probeFrames - 2) return;
    probe.active = false;
    lastProbe = { workMs: median(probe.work), cpuMs: median(probe.cpu) };
    validateTimer(lastProbe);
    if (probe.manual) {
      probe.manual(lastProbe);
      probe.manual = null;
      return;
    }
    const d = ctl.probeResult(lastProbe);
    if (d) onDecision(d);
  };

  // ---- load fixture (tests only; lazy so production never ships it in the module chunk) ---------------------
  const loadIter = numParam(P.get('qload'), 0);
  const load = loadIter > 0 ? (await import('./load')).createLoadFixture(loadIter) : null;
  if (load) ctx.scenes.overlay.add(load.mesh);

  // ---- idle frame skipping ---------------------------------------------------------------------------------
  let lastActive = performance.now();
  let appliedSkip = 0;
  const lastPointer = { x: ctx.state.pointer.x, y: ctx.state.pointer.y };
  let lastFocus = ctx.state.focus;

  const setSkip = (n: number): void => {
    if (n === appliedSkip) return;
    if (ctx.loop.frameSkip !== appliedSkip) {
      appliedSkip = 0; // someone else owns frameSkip now: hands off
      return;
    }
    ctx.loop.frameSkip = n;
    appliedSkip = n;
  };
  /** Any input: back to full rate before the next animation frame. */
  const wake = (): void => {
    lastActive = performance.now();
    lastInput = lastActive;
    if (appliedSkip !== 0) {
      if (ctx.loop.frameSkip === appliedSkip) ctx.loop.frameSkip = 0;
      appliedSkip = 0;
    }
  };
  /** ~30 fps whatever the refresh rate; never throttle displays below 55 Hz. */
  const idleSkip = (): number => {
    const hz = 1000 / Math.max(1, ctl.vsyncMs);
    return hz < 55 ? 0 : Math.max(1, Math.round(hz / 30) - 1);
  };
  const updateIdle = (f: FrameInfo, now: number): void => {
    const s = f.state;
    const dp = Math.abs(s.pointer.x - lastPointer.x) + Math.abs(s.pointer.y - lastPointer.y);
    lastPointer.x = s.pointer.x;
    lastPointer.y = s.pointer.y;
    const df = Math.abs(s.focus - lastFocus);
    lastFocus = s.focus;
    const active =
      busy ||
      Math.abs(s.p - s.target) > 1e-3 ||
      Math.abs(s.pVel) > 1e-3 ||
      Math.abs(s.knobVel) > 2e-3 ||
      s.hover > 0.01 ||
      s.press > 0.01 ||
      s.dragging ||
      f.ch.energy > 0.002 ||
      dp > 2e-4 ||
      df > 1e-3;
    if (active) lastActive = now;
    if (probe.active) return; // never change the frame rate in the middle of a sync probe
    setSkip(settings.idle && now - lastActive > idleAfter * 1000 ? idleSkip() : 0);
  };

  // ---- HUD (lazy: only ?stats or the debug tweak loads it) ----------------------------------------------------
  let hudLib: HudModule | null = settings.hud ? await import('./hud') : null;
  let hudWanted = false;
  let hud: StatsHud | null = null;
  let calls = 0;
  let tris = 0;
  let lastText = 0;
  let lastSpark = 0;
  /** With the HUD on, re-measure real frame work every 10 s at rest (timer queries can't always be believed). */
  let lastHudProbe = 0;
  /** HUD centre in screen uv (origin bottom-left), refreshed on resize. */
  const hudUV = { x: 0.1, y: 0.15, stale: true };
  /**
   * Theme at the HUD: the shared radial light front (an exact mirror of themeField in glsl/common.ts), so the panel
   * turns pearl when daylight actually reaches the corner and smoky when dusk closes in from the edges.
   */
  const hudTheme = (): number => {
    if (hud && hudUV.stale) {
      const c = hud.center();
      if (c) {
        hudUV.x = c.x / Math.max(1, ctx.size.width);
        hudUV.y = 1 - c.y / Math.max(1, ctx.size.height);
        hudUV.stale = false;
      }
    }
    const k = ctx.layout.knobUV;
    const a = ctx.size.aspect;
    const d = Math.hypot((hudUV.x - k.x) * a, hudUV.y - k.y);
    const far = Math.hypot(Math.max(k.x, 1 - k.x) * a, Math.max(k.y, 1 - k.y));
    const dn = d / Math.max(far, 1e-3);
    const soft = 0.32;
    const R = -0.02 + (1 + soft + 0.05 + 0.02) * ctx.ch.wave; // = mix(-0.02, 1 + soft + 0.05, wave)
    return 1 - smoothstep(R - soft, R, dn);
  };
  const win = { t0: 0, frames: 0, sum: 0, cpu: 0, cpuN: 0, fps: -1, ms: -1, cpuMs: -1 };

  const setHud = (on: boolean): void => {
    hudWanted = on;
    if (on && !hud) {
      if (!hudLib) {
        import('./hud')
          .then((m) => {
            hudLib = m;
            if (hudWanted) setHud(true);
          })
          .catch((err: unknown) => console.warn('[eclipse:quality] HUD failed to load', err));
        return;
      }
      hud = new hudLib.StatsHud(ctx.container, { still: ctx.capture });
      ctx.renderer.info.autoReset = false; // core renders several passes per frame: count the whole frame
    } else if (!on && hud) {
      hud.dispose();
      hud = null;
      ctx.renderer.info.autoReset = true;
    }
  };

  const gpuReadout = (): { ms: number; src: 'timer' | 'probe' | 'none' } => {
    if (timer?.supported && timerEma >= 0) return { ms: timerEma, src: 'timer' };
    if (lastProbe) return { ms: lastProbe.workMs, src: 'probe' };
    return { ms: -1, src: 'none' };
  };

  const modeLabel = (): string => {
    if (!managed) return 'capture · core defaults';
    if (manual) return 'manual';
    if (forced) return `forced q=${forced}`;
    if (!settings.adaptive) return ctx.capture ? 'capture' : 'fixed';
    return `auto L${ladder.index}/${ladder.depth} · ${ctl.phase}`;
  };

  const renderHud = (): void => {
    if (!hud) return;
    const info = ctx.renderer.info;
    const q = ctx.quality;
    const mem = (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory;
    const g = gpuReadout();
    const now = performance.now();
    if (status && now > statusUntil) status = '';
    const st = contextLost ? 'context lost' : appliedSkip > 0 ? `idle · ${Math.round(1000 / (ctl.vsyncMs * (appliedSkip + 1)))} fps` : status;
    const ms = ctx.capture ? -1 : win.ms;
    hud.render({
      fps: ctx.capture ? -1 : win.fps,
      frameMs: ms,
      cpuMs: win.cpuMs >= 0 ? win.cpuMs : lastCpu,
      gpuMs: g.ms,
      gpuSource: g.src,
      gpuTrusted: timerTrust === 'trusted',
      workMs: lastProbe ? lastProbe.workMs : -1,
      hz: ctx.capture ? -1 : 1000 / Math.max(1, ctl.vsyncMs),
      dpr: ctx.size.dpr,
      cap: q.maxDpr,
      bgScale: q.bgScale,
      bloom: q.bloom,
      tier: q.tier,
      calls,
      triangles: tris,
      programs: info.programs?.length ?? 0,
      geometries: info.memory.geometries,
      textures: info.memory.textures,
      heapMB: mem ? mem.usedJSHeapSize / 1048576 : -1,
      mode: modeLabel(),
      status: st,
      level: ms > 18 ? 2 : ms > 17.5 ? 1 : 0,
      light: hudTheme() > 0.5,
    });
  };

  const hudSample = (ms: number, gpu: number | undefined): void => {
    if (!hud) return;
    hud.push(ms, timerTrust === 'trusted' ? (gpu ?? timerEma) : -1);
    win.frames++;
    win.sum += ms;
  };

  const hudFrame = (cpu: number): void => {
    if (!hud) return;
    hud.setLight(hudTheme() > 0.5);
    const info = ctx.renderer.info;
    calls = info.render.calls;
    tris = info.render.triangles;
    win.cpu += cpu;
    win.cpuN++;
    const now = performance.now();
    if (!win.t0) win.t0 = now;
    if (now - win.t0 >= 500) {
      const span = now - win.t0;
      win.fps = win.frames > 0 ? (win.frames * 1000) / span : -1; // rendered frames per second
      win.ms = win.frames > 0 ? win.sum / win.frames : -1;
      win.cpuMs = win.cpuN > 0 ? win.cpu / win.cpuN : -1;
      win.t0 = now;
      win.frames = 0;
      win.sum = 0;
      win.cpu = 0;
      win.cpuN = 0;
    }
    if (ctx.capture || now - lastText >= 250) {
      lastText = now;
      renderHud();
    }
    if (now - lastSpark >= 32) {
      lastSpark = now;
      hud.draw(Math.max(ctl.vsyncMs, 1000 / 60));
    }
  };

  setHud(settings.hud);

  // ---- end of frame (microtask after the rAF callback, i.e. after composer.render) --------------------------
  const endOfFrame = (): void => {
    eofQueued = false;
    const cpu = performance.now() - frameStart;
    if (timing) {
      timing = false;
      timer?.end();
    }
    if (syncFrame) {
      syncFrame = false;
      if (!contextLost && !gl.isContextLost()) {
        gpuSync(ctx.renderer, px);
        probeFrame(performance.now() - frameStart, cpu);
      } else cancelProbe();
      dropSamples = 2; // the stall distorts the next intervals
    }
    lastCpu = cpu;
    hudFrame(cpu);
  };

  // ---- listeners ---------------------------------------------------------------------------------------------
  const wakeOpts: AddEventListenerOptions = { passive: true, capture: true };
  for (const t of WAKE_EVENTS) window.addEventListener(t, wake, wakeOpts);
  const offToggle = ctx.events.on('toggle', () => wake());
  const onVisibility = (): void => {
    if (document.hidden) return;
    lastStamp = 0;
    abortProbe();
    ctl.warmup(30, 0.5, 2); // post-visibility frames are spiky
    wake();
  };
  document.addEventListener('visibilitychange', onVisibility);
  const onLost = (): void => {
    contextLost = true;
    timing = false;
    timer?.lose();
    cancelProbe();
    renderHud();
  };
  const onRestored = (): void => {
    contextLost = false;
    timer?.acquire();
    timerEma = -1;
    timerTrust = 'unknown';
    validated = false;
    lastStamp = 0;
    ctl.warmup(30, 0.5, 2);
    wake();
    setStatus('context restored', 4000);
  };
  ctx.canvas.addEventListener('webglcontextlost', onLost);
  ctx.canvas.addEventListener('webglcontextrestored', onRestored);

  // ---- tweaks (debug panel) ----------------------------------------------------------------------------------
  const manualVals = { dpr: ctx.quality.dpr, bgScale: ctx.quality.bgScale, bloom: ctx.quality.bloom };
  const manualApply = (): void => {
    manual = true;
    settings.adaptive = false;
    ctl.enabled = false;
    cancelProbe();
    const q = ctx.quality;
    q.dpr = manualVals.dpr;
    q.maxDpr = Math.max(q.maxDpr, manualVals.dpr);
    q.bgScale = manualVals.bgScale;
    q.bloom = manualVals.bloom;
    q.adaptive = false;
    emits++;
    ctx.events.emit('quality', q);
  };
  ctx.tweaks.add({
    folder: 'quality',
    target: settings,
    key: 'adaptive',
    label: 'adaptive',
    onChange: (v) => {
      const on = Boolean(v) && live && forced === null;
      settings.adaptive = on;
      ctl.enabled = on;
      if (on) {
        manual = false;
        ctl.warmup(20, 0.3, 1);
      } else cancelProbe();
      apply('tweak');
    },
  });
  ctx.tweaks.add({ folder: 'quality', target: settings, key: 'idle', label: 'idle ~30 fps', onChange: (v) => void (v || wake()) });
  ctx.tweaks.add({ folder: 'quality', target: settings, key: 'hud', label: 'stats HUD', onChange: (v) => setHud(Boolean(v)) });
  ctx.tweaks.add({ folder: 'quality', target: manualVals, key: 'dpr', label: 'dpr (manual)', min: 0.5, max: 3, step: 0.25, onChange: manualApply });
  ctx.tweaks.add({ folder: 'quality', target: manualVals, key: 'bgScale', label: 'bg scale (manual)', min: 0.5, max: 1, step: 0.05, onChange: manualApply });
  ctx.tweaks.add({ folder: 'quality', target: manualVals, key: 'bloom', label: 'bloom (manual)', onChange: manualApply });

  const mod: QualityModule = {
    name: 'quality',
    phase: 'input',

    update(f: FrameInfo): void {
      const now = performance.now();
      frameStart = now;
      if (!eofQueued) {
        eofQueued = true;
        queueMicrotask(endOfFrame);
      }
      if (hud) ctx.renderer.info.reset();
      if (!live || contextLost) return;
      checkEnvironment();

      const stamp = frameStamp(now);
      let interval = lastStamp > 0 ? stamp - lastStamp : 0;
      lastStamp = stamp;
      const skip = Math.max(0, ctx.loop.frameSkip | 0);
      if (skip !== lastSkip) {
        lastSkip = skip;
        dropSamples = Math.max(dropSamples, 1);
        ctl.warmup(8, 0.1, 0.5);
      }
      if (interval > 1000) {
        ctl.warmup(20, 0.25, 1.5); // resumed after a pause the visibility API didn't report
        interval = 0;
      }
      busy = f.ch.energy > 0.08 || f.state.dragging || Math.abs(f.state.pVel) > 0.05;
      const st = f.state;
      const still =
        !st.dragging &&
        st.press < 0.01 &&
        Math.abs(st.p - st.target) < 1e-3 &&
        Math.abs(st.pVel) < 1e-3 &&
        Math.abs(st.knobVel) < 2e-3 &&
        f.ch.energy < 0.002;
      if (still !== calm) {
        calm = still;
        calmSince = now;
      }
      // Motion started: a sync probe would serialise CPU and GPU right when frames matter most.
      if (!calm && probe.active && !probe.manual) cancelProbe();
      const raw = timer ? timer.poll() : undefined;
      if (raw !== undefined) {
        timerEma = timerEma < 0 ? raw : timerEma + (raw - timerEma) * 0.12;
        timerAt = now;
      }
      if (interval > 0 && dropSamples === 0) {
        const norm = interval / (skip + 1);
        // Exclusive GPU time per frame cannot exceed the frame interval in steady state.
        if (timerTrust === 'trusted' && skip === 0 && !busy && timerEma > ctl.ema * 1.3 && ctl.ema > 0 && ctl.ema < ctl.vsyncMs * 1.15) {
          implausible += norm;
          if (implausible > 1500) timerTrust = 'untrusted';
        } else implausible = 0;
        hudSample(norm, raw);
        if (!probe.active && !pending) {
          sampleIn.intervalMs = norm;
          sampleIn.gpuMs = timerTrust === 'trusted' ? raw : undefined;
          sampleIn.busy = busy;
          const d = ctl.sample(sampleIn);
          if (d) onDecision(d);
        }
      }
      else if (dropSamples > 0) dropSamples--;
      const restful = calmFor(now) >= CALM_MS;
      if (!validated && timer?.supported && (ctl.enabled || hud) && ctl.phase !== 'warmup' && restful && !probe.active && timerEma >= 0) {
        validated = true; // one sync probe after warm-up decides whether the timer can be believed
        startProbe();
      }
      if (!probe.active && ctl.probeRequest && restful) startProbe();
      if (hud && !probe.active && restful && ctl.phase !== 'warmup' && now - lastHudProbe > 10000) {
        lastHudProbe = now;
        startProbe();
      }
      flushPending(now);
      syncFrame = probe.active;
      updateIdle(f, now);
      // Timer queries cost a little each frame: run them only while they can still be believed or the HUD shows them.
      if (timer && timer.supported && !syncFrame && (hud || (ctl.enabled && timerTrust !== 'untrusted'))) {
        timer.begin();
        timing = true;
      }
    },

    resize(): void {
      hudUV.stale = true;
      if (probe.active && !probe.manual) abortProbe(); // its numbers would describe the old size
      ctl.cooldownFor();
      wake();
      checkEnvironment();
    },

    dispose(): void {
      for (const t of WAKE_EVENTS) window.removeEventListener(t, wake, wakeOpts);
      offToggle();
      document.removeEventListener('visibilitychange', onVisibility);
      ctx.canvas.removeEventListener('webglcontextlost', onLost);
      ctx.canvas.removeEventListener('webglcontextrestored', onRestored);
      if (appliedSkip !== 0 && ctx.loop.frameSkip === appliedSkip) ctx.loop.frameSkip = 0;
      appliedSkip = 0;
      timer?.dispose();
      setHud(false);
      if (load) {
        load.mesh.removeFromParent();
        load.dispose();
      }
    },

    probeNow(): Promise<ProbeResult | null> {
      if (!live || contextLost || probe.active) return Promise.resolve(null);
      return new Promise((resolve) => {
        startProbe();
        probe.manual = resolve;
      });
    },

    stats(): QualityStats {
      const g = gpuReadout();
      return {
        tier,
        detected: detection.tier,
        gpuClass: detection.gpuClass,
        reasons: [...detection.reasons],
        renderer: hints.renderer,
        mobile: hints.mobile,
        managed,
        adaptive: settings.adaptive,
        manual,
        native,
        cap: ladder.cap,
        level: ladder.key(),
        index: ladder.index,
        depth: ladder.depth,
        label: ladder.label(),
        quality: { ...ctx.quality },
        controller: ctl.snapshot(),
        decisions: ctl.log.slice(),
        notes: ctl.notes.slice(),
        gpuTimer: timer?.supported ?? false,
        timerTrust,
        gpuMs: g.ms,
        lastProbe,
        probes: probe.count,
        cpuMs: lastCpu,
        frameSkip: ctx.loop.frameSkip,
        idle: appliedSkip > 0,
        idleAfter,
        emits,
        contextLost,
        hud: hud !== null,
        calls,
        triangles: tris,
      };
    },
  };
  return mod;
};

function fmt(x: number): string {
  return String(Math.round(x * 100) / 100);
}

export default create;