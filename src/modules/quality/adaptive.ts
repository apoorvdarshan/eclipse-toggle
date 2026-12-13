/**
 * Adaptive quality: the ladder of quality rungs and the controller that walks it.
 * Pure logic (no DOM / WebGL) so test.mjs can drive it with synthetic frame timings.
 *
 * Signals, one sample per rendered frame:
 *   intervalMs  time between rendered frames (what the user sees; vsync-quantised by the browser)
 *   gpuMs       GPU time of a recent frame (EXT_disjoint_timer_query_webgl2), when the browser exposes it
 * plus on-demand "sync probes" requested by the controller: the module ends a handful of frames with a 1×1
 * readPixels stall and reports the real per-frame work. Work-time evidence separates "the GPU is overloaded"
 * (step down) from "frames are cheap but rAF is rate-limited" (Chrome energy saver / iOS low-power 30 fps,
 * 30/48/50 Hz displays, throttled frames): degrading quality would not help there, so we don't.
 *
 * Rules (spec): EMA of the frame interval; sustained > 18 ms for 2 s → step down (DPR −0.25 to 1, then bg 0.75,
 * then bloom off); sustained < 11 ms for 5 s and below the cap → step up. Hysteresis: the 18/11 gap, a cooldown
 * after every change, a probation window after every step up, and failure memory with exponential back-off
 * (a rung that failed 3 times is never retried) — the number of changes is bounded, so it cannot oscillate.
 */

export interface Rung {
  dpr: number;
  bgScale: number;
  bloom: boolean;
}

interface FxStep {
  name: string;
  /** Approximate frame-cost multiplier of taking this step. */
  saving: number;
  apply(r: Rung): void;
}

export const DPR_STEP = 0.25;
/** Share of the frame cost that scales with drawing-buffer pixels (the rest is fixed per-frame work). */
const PIXEL_SHARE = 0.85;

const fmt = (x: number): string => String(Math.round(x * 100) / 100);
const round2 = (x: number): number => Math.round(x * 100) / 100;

/**
 * Quality rungs from best to worst: DPR in 0.25 steps from the cap down to 1, then bg (silk) target 0.75,
 * then bloom off, then bg 0.5 as a last resort. Steps already implied by the tier preset are skipped.
 */
export class Ladder {
  cap = 1;
  minDpr = 1;
  baseBg = 1;
  baseBloom = true;
  dprLevel = 0;
  fxLevel = 0;
  private fx: FxStep[] = [];

  configure(cap: number, native: number, bgScale: number, bloom: boolean): void {
    this.cap = cap;
    this.minDpr = Math.min(1, native, cap);
    this.baseBg = bgScale;
    this.baseBloom = bloom;
    const fx: FxStep[] = [];
    if (bgScale > 0.75) fx.push({ name: 'bg 0.75', saving: 0.88, apply: (r) => void (r.bgScale = Math.min(r.bgScale, 0.75)) });
    if (bloom) fx.push({ name: 'bloom off', saving: 0.86, apply: (r) => void (r.bloom = false) });
    if (bgScale > 0.5) fx.push({ name: 'bg 0.5', saving: 0.9, apply: (r) => void (r.bgScale = 0.5) });
    this.fx = fx;
    this.fxLevel = Math.min(this.fxLevel, fx.length);
    // Effects are only degraded once DPR is at its floor; keep that invariant when the cap moves.
    this.dprLevel = this.fxLevel > 0 ? this.dprSteps : Math.min(this.dprLevel, this.dprSteps);
  }

  get dprSteps(): number {
    return Math.max(0, Math.ceil((this.cap - this.minDpr) / DPR_STEP - 1e-6));
  }
  get fxSteps(): number {
    return this.fx.length;
  }
  /** 0 = best rung. */
  get index(): number {
    return this.dprLevel + this.fxLevel;
  }
  /** Index of the worst rung. */
  get depth(): number {
    return this.dprSteps + this.fx.length;
  }
  canDown(): boolean {
    return this.index < this.depth;
  }
  canUp(): boolean {
    return this.index > 0;
  }
  down(): boolean {
    if (this.dprLevel < this.dprSteps) this.dprLevel++;
    else if (this.fxLevel < this.fx.length) this.fxLevel++;
    else return false;
    return true;
  }
  up(): boolean {
    if (this.fxLevel > 0) this.fxLevel--;
    else if (this.dprLevel > 0) this.dprLevel--;
    else return false;
    return true;
  }
  reset(): void {
    this.dprLevel = 0;
    this.fxLevel = 0;
  }
  key(): string {
    return `${this.dprLevel}.${this.fxLevel}`;
  }
  keyAbove(): string {
    return this.fxLevel > 0 ? `${this.dprLevel}.${this.fxLevel - 1}` : `${Math.max(0, this.dprLevel - 1)}.0`;
  }
  dprAt(level: number): number {
    return Math.max(this.minDpr, this.cap - DPR_STEP * level);
  }
  rung(out: Rung = { dpr: 1, bgScale: 1, bloom: true }): Rung {
    out.dpr = Math.round(this.dprAt(this.dprLevel) * 1000) / 1000;
    out.bgScale = this.baseBg;
    out.bloom = this.baseBloom;
    for (let i = 0; i < this.fxLevel; i++) this.fx[i].apply(out);
    return out;
  }
  label(): string {
    const r = this.rung();
    let s = `dpr ${fmt(r.dpr)}`;
    if (r.bgScale < 1) s += ` · bg ${fmt(r.bgScale)}`;
    if (!r.bloom && this.baseBloom) s += ' · no bloom';
    return s;
  }
  /** Predicted frame-cost multiplier `steps` rungs below the current one. */
  predict(steps: number): number {
    const d0 = this.dprAt(this.dprLevel);
    let dl = this.dprLevel;
    let fl = this.fxLevel;
    let fxF = 1;
    for (let i = 0; i < steps; i++) {
      if (dl < this.dprSteps) dl++;
      else if (fl < this.fx.length) fxF *= this.fx[fl++].saving;
      else break;
    }
    const d = this.dprAt(dl);
    return (1 - PIXEL_SHARE + (PIXEL_SHARE * d * d) / (d0 * d0)) * fxF;
  }
}

export interface AdaptiveConfig {
  /** Sustained frame interval above this (ms) is too slow (spec: 18). */
  slowMs: number;
  /** Sustained work below this (ms) is headroom to step up (spec: 11). */
  fastMs: number;
  /** Seconds of slowness before stepping down (spec: 2). */
  slowHold: number;
  /** Seconds of headroom before stepping up (spec: 5). */
  fastHold: number;
  /** Extra hold when the only evidence is "keeping up at 60 Hz" and a probe must confirm the headroom. */
  probeFactor: number;
  /** Seconds after a step up during which slowness reverts it quickly. */
  probationWindow: number;
  /** Seconds of slowness within probation → revert and remember the failure. */
  probationHold: number;
  /** Ignore the first frames (spec: 60) … */
  warmupFrames: number;
  /** … but at least this long (s) … */
  warmupMin: number;
  /** … and at most this long (s) on very slow devices. */
  warmupMax: number;
  /** Seconds ignored after any quality change / resize (render-target reallocation spikes). */
  cooldown: number;
  /** A rung that failed this often is never retried. */
  maxFailures: number;
  /** Up-step hold multiplier per failure of the target rung. */
  backoff: number;
  /** Frame-interval EMA time constant (s). */
  emaTau: number;
  /** GPU-time EMA time constant (s). */
  gpuTau: number;
  /** An isolated frame longer than this (ms) is a hitch (GC, shader compile), not load. */
  spikeMs: number;
  /** Sample clamp (ms); matches core's dt clamp. */
  clampMs: number;
  /** Frame interval during a transition that counts as stutter (ms). */
  transitionSlowMs: number;
  /** Consecutive stuttering transitions that trigger a step down. */
  transitionStutters: number;
  /** work > slowMs × this ⇒ the frame really is too heavy. */
  heavyFactor: number;
  /** work < interval × this ⇒ frames are cheap but rate-limited. */
  rateLimitedFactor: number;
  /** When stepping down several rungs at once, aim for this much work (ms). */
  targetMs: number;
  maxStepsPerDecision: number;
  /** Frames per sync probe (the first two only drain the pipeline). */
  probeFrames: number;
  /** A probe result stays valid this long (s) for the rung it measured. */
  probeTtl: number;
  /** Seconds without a timer-query result after which GPU evidence is stale. */
  gpuStale: number;
}

export const ADAPTIVE_DEFAULTS: Readonly<AdaptiveConfig> = {
  slowMs: 18,
  fastMs: 11,
  slowHold: 2,
  fastHold: 5,
  probeFactor: 1.2,
  probationWindow: 4,
  probationHold: 0.75,
  warmupFrames: 60,
  warmupMin: 1.5,
  warmupMax: 4,
  cooldown: 0.6,
  maxFailures: 3,
  backoff: 2,
  emaTau: 0.3,
  gpuTau: 0.5,
  spikeMs: 120,
  clampMs: 50,
  transitionSlowMs: 24,
  transitionStutters: 2,
  heavyFactor: 0.85,
  rateLimitedFactor: 0.7,
  targetMs: 13.5,
  maxStepsPerDecision: 2,
  probeFrames: 8,
  probeTtl: 8,
  gpuStale: 1,
};

export interface FrameSample {
  /** Time since the previous rendered frame (ms), normalised for frame skipping. */
  intervalMs: number;
  /** GPU time of a recent frame (ms), if a timer-query result arrived this frame. */
  gpuMs?: number;
  /** A transition or drag is in progress (heavier frames: never step up, defer step-downs). */
  busy?: boolean;
}

export interface ProbeResult {
  /** Median frame-start → GPU-idle time (ms): CPU submit + GPU execution. */
  workMs: number;
  /** Median CPU part (ms). */
  cpuMs: number;
}

export interface Decision {
  kind: 'down' | 'up';
  steps: number;
  reason: string;
  /** Controller time (s). */
  t: number;
  from: string;
  to: string;
  /** Frame-interval EMA (ms) at the decision. */
  ema: number;
  /** Work evidence (ms): GPU timer EMA or sync probe; -1 if none. */
  work: number;
}

export type Phase = 'warmup' | 'cooldown' | 'probe' | 'run';

function percentile(src: Float64Array, n: number, q: number): number {
  const a = Array.from(src.subarray(0, n)).sort((x, y) => x - y);
  return a[Math.min(a.length - 1, Math.max(0, Math.floor(q * (a.length - 1))))];
}

export class AdaptiveController {
  readonly cfg: AdaptiveConfig;
  readonly ladder: Ladder;
  /** When false the controller only tracks timings (EMA, vsync estimate) and never decides. */
  enabled = true;
  phase: Phase = 'warmup';
  /** Controller clock (s): sum of accepted frame intervals. */
  t = 0;
  ema = 0;
  gpuEma = -1;
  /** Estimated display frame interval (10th percentile of recent intervals). */
  vsyncMs = 1000 / 60;
  slowAccum = 0;
  fastAccum = 0;
  /** Learned: frames are cheap but arrive at this interval (energy saver, low-refresh display). 0 = none. */
  rateLimitMs = 0;
  /** Set when the controller wants a sync probe; the owner runs it and calls probeResult() / cancelProbe(). */
  probeRequest: 'down' | 'up' | null = null;
  lastProbe: { workMs: number; cpuMs: number; t: number; key: string } | null = null;
  changes = 0;
  readonly log: Decision[] = [];
  readonly notes: string[] = [];

  private seeded = false;
  private gpuSeeded = false;
  private gpuAge = Infinity;
  private warm = { frames: 0, time: 0, need: 60, min: 0.75, max: 3 };
  private cooldownLeft = 0;
  private lastSpike = false;
  private readonly ring = new Float64Array(120);
  private ringCount = 0;
  private ringPos = 0;
  private sinceVsync = 0;
  private readonly failures = new Map<string, number>();
  private probation: { key: string; until: number } | null = null;
  private nextUpCheck = 0;
  private upWait = 0;
  private nextDownProbe = 0;
  private downWait = 0;
  private rateDecay = 0;
  private readonly trans = { time: 0, slow: 0, stutters: 0, was: false };

  constructor(ladder: Ladder, cfg: Partial<AdaptiveConfig> = {}) {
    this.ladder = ladder;
    this.cfg = { ...ADAPTIVE_DEFAULTS, ...cfg };
    this.warmup();
  }

  /** Ignore the next frames: startup, tab visible again, context restored, frame-skip change. */
  warmup(frames = this.cfg.warmupFrames, min = this.cfg.warmupMin, max = this.cfg.warmupMax): void {
    this.cancelProbe();
    this.resetAccumulators();
    this.warm = { frames: 0, time: 0, need: frames, min, max };
    this.lastSpike = false;
    this.seeded = false;
    this.cooldownLeft = 0;
    this.phase = 'warmup';
  }

  /** Ignore a short window: resize / quality change → render-target reallocation spikes. */
  cooldownFor(sec = this.cfg.cooldown): void {
    this.cancelProbe();
    this.resetAccumulators();
    if (this.phase === 'warmup') return;
    this.cooldownLeft = Math.max(this.cooldownLeft, sec);
    this.phase = 'cooldown';
  }

  /** Forget failure memory and learned limits (display / viewport changed, so rungs mean something else). */
  resetHistory(): void {
    this.failures.clear();
    this.probation = null;
    this.rateLimitMs = 0;
    this.lastProbe = null;
    this.upWait = 0;
    this.nextUpCheck = 0;
    this.downWait = 0;
    this.nextDownProbe = 0;
  }

  cancelProbe(): void {
    this.probeRequest = null;
    if (this.phase === 'probe') this.phase = 'run';
  }

  gpuValid(): boolean {
    return this.gpuSeeded && this.gpuAge < this.cfg.gpuStale;
  }

  /** Best per-frame work estimate (ms) for the current rung, or -1. */
  workMs(): number {
    if (this.gpuValid()) return this.gpuEma;
    const p = this.lastProbe;
    if (p && p.key === this.ladder.key() && this.t - p.t < this.cfg.probeTtl) return p.workMs;
    return -1;
  }

  slowThreshold(): number {
    return Math.max(this.cfg.slowMs, this.rateLimitMs * 1.15);
  }

  failuresOf(key: string): number {
    return this.failures.get(key) ?? 0;
  }

  sample(s: FrameSample): Decision | null {
    const raw = s.intervalMs;
    if (!(raw > 0) || !Number.isFinite(raw)) return null;
    const cfg = this.cfg;
    const step = Math.min(raw, cfg.clampMs) / 1000;
    if (s.gpuMs !== undefined && s.gpuMs >= 0 && s.gpuMs < 1000) {
      if (!this.gpuSeeded) {
        this.gpuEma = s.gpuMs;
        this.gpuSeeded = true;
      } else this.gpuEma += (s.gpuMs - this.gpuEma) * (1 - Math.exp(-step / cfg.gpuTau));
      this.gpuAge = 0;
    } else this.gpuAge += step;

    if (this.phase === 'warmup') {
      const w = this.warm;
      w.frames++;
      w.time += Math.min(raw, 250) / 1000;
      if ((w.frames >= w.need && w.time >= w.min) || w.time >= w.max) this.phase = 'run';
      return null;
    }
    if (this.phase === 'probe') return null; // the owner is running a sync probe: intervals are distorted
    if (raw > cfg.spikeMs && !this.lastSpike) {
      this.lastSpike = true; // isolated hitch: GC, shader compile, tab switch
      return null;
    }
    this.lastSpike = raw > cfg.spikeMs;
    const x = Math.min(raw, cfg.clampMs);
    const dt = x / 1000;
    this.t += dt;
    if (!this.seeded) {
      this.ema = x;
      this.seeded = true;
    } else this.ema += (x - this.ema) * (1 - Math.exp(-dt / cfg.emaTau));
    this.pushRing(x);
    this.decayRateLimit(dt);
    if (this.phase === 'cooldown') {
      this.cooldownLeft -= dt;
      if (this.cooldownLeft > 0) return null;
      this.phase = 'run';
    }
    if (!this.enabled) return null;
    return this.decide(dt, !!s.busy);
  }

  probeResult(r: ProbeResult): Decision | null {
    const kind = this.probeRequest;
    this.probeRequest = null;
    if (this.phase !== 'probe' || !kind) return null;
    this.phase = 'run';
    this.lastProbe = { workMs: r.workMs, cpuMs: r.cpuMs, t: this.t, key: this.ladder.key() };
    if (!this.enabled) return null;
    if (kind === 'down') return this.judgeSlow(r.workMs);
    if (r.workMs < this.cfg.fastMs) return this.stepUp('probe headroom', r.workMs);
    this.deferUp();
    return null;
  }

  snapshot(): Record<string, unknown> {
    return {
      phase: this.phase,
      enabled: this.enabled,
      t: round2(this.t),
      ema: round2(this.ema),
      gpuEma: round2(this.gpuEma),
      gpuValid: this.gpuValid(),
      vsyncMs: round2(this.vsyncMs),
      slowAccum: round2(this.slowAccum),
      fastAccum: round2(this.fastAccum),
      rateLimitMs: round2(this.rateLimitMs),
      work: round2(this.workMs()),
      level: this.ladder.key(),
      label: this.ladder.label(),
      failures: Object.fromEntries(this.failures),
      probation: this.probation,
      probeRequest: this.probeRequest,
      changes: this.changes,
    };
  }

  private decide(dt: number, busy: boolean): Decision | null {
    const cfg = this.cfg;
    const L = this.ladder;
    const slow = this.ema > this.slowThreshold();
    const gpu = this.gpuValid();
    const work = this.workMs();
    let fast: boolean;
    let needProbe = false;
    if (gpu) fast = !slow && this.gpuEma < cfg.fastMs;
    else if (this.vsyncMs < cfg.fastMs) fast = this.ema < cfg.fastMs; // ≥ 90 Hz display: intervals are direct evidence
    else {
      fast = !slow && this.ema <= this.vsyncMs * 1.06 + 0.25; // keeping up at 60 Hz: headroom unknown → probe
      needProbe = true;
    }
    this.slowAccum = slow ? this.slowAccum + dt : Math.max(0, this.slowAccum - dt);
    this.fastAccum = fast ? this.fastAccum + (busy ? 0 : dt) : 0;

    // Transitions: the magic happens in motion, so repeated stutter there counts even if rest is fine.
    const tr = this.trans;
    if (busy) {
      tr.time += dt;
      if (this.ema > Math.max(cfg.transitionSlowMs, this.rateLimitMs * 1.15)) tr.slow += dt;
    } else if (tr.was) {
      if (tr.time >= 0.4) tr.stutters = tr.slow >= Math.max(0.3, 0.35 * tr.time) ? tr.stutters + 1 : 0;
      tr.time = 0;
      tr.slow = 0;
    }
    tr.was = busy;

    // 1. Probation after a step up: revert quickly and remember that the rung failed.
    if (this.probation) {
      if (this.t > this.probation.until) this.probation = null;
      else if (this.slowAccum >= cfg.probationHold && L.canDown()) {
        this.fail(this.probation.key);
        return this.commit('down', 1, 'probation failed', work);
      }
    }
    // 2. Sustained slowness (deferred while a transition plays, unless it drags on).
    if (this.slowAccum >= cfg.slowHold && L.canDown() && (!busy || this.slowAccum >= cfg.slowHold * 3)) {
      if (work >= 0) return this.judgeSlow(work);
      if (!busy) this.requestProbe('down');
      return null;
    }
    // 3. Repeated transition stutter.
    if (tr.stutters >= cfg.transitionStutters && !busy && L.canDown()) {
      this.fail(L.key());
      return this.commit('down', 1, 'transition stutter', work);
    }
    // 4. Headroom → one rung up (probation follows).
    if (fast && !busy && L.canUp() && this.t >= this.nextUpCheck) {
      const fails = this.failuresOf(L.keyAbove());
      if (fails < cfg.maxFailures) {
        const hold = cfg.fastHold * Math.pow(cfg.backoff, fails) * (needProbe ? cfg.probeFactor : 1);
        if (this.fastAccum >= hold) {
          if (!needProbe) return this.stepUp(gpu ? 'gpu headroom' : 'fast frames', work);
          if (work >= 0) {
            if (work < cfg.fastMs) return this.stepUp('probe headroom', work);
            this.deferUp();
            return null;
          }
          this.requestProbe('up');
          return null;
        }
      }
    }
    return null;
  }

  /** Slow frames + work evidence → step down (possibly several rungs), or learn that rAF is rate-limited. */
  private judgeSlow(work: number): Decision | null {
    const cfg = this.cfg;
    const L = this.ladder;
    if (work > cfg.slowMs * cfg.heavyFactor && L.canDown()) {
      const room = L.depth - L.index;
      let steps = 1;
      while (steps < Math.min(cfg.maxStepsPerDecision, room) && work * L.predict(steps) > cfg.targetMs) steps++;
      this.fail(L.key());
      this.downWait = 0;
      return this.commit('down', steps, 'slow frames', work);
    }
    this.slowAccum = 0;
    if (work < this.ema * cfg.rateLimitedFactor) {
      this.rateLimitMs = this.ema;
      this.note(`rate-limited at ${fmt(this.ema)} ms (work ${fmt(work)} ms) — not degrading`);
    } else {
      this.note(`slow but not GPU-bound (interval ${fmt(this.ema)} ms, work ${fmt(work)} ms)`);
      this.downWait = Math.min(32, Math.max(4, this.downWait * 2));
      this.nextDownProbe = this.t + this.downWait;
    }
    return null;
  }

  private stepUp(reason: string, work: number): Decision {
    const d = this.commit('up', 1, reason, work);
    this.probation = { key: this.ladder.key(), until: this.t + this.cfg.cooldown + this.cfg.probationWindow };
    return d;
  }

  private deferUp(): void {
    this.upWait = Math.min(64, Math.max(this.cfg.fastHold, this.upWait * 2));
    this.nextUpCheck = this.t + this.upWait;
    this.fastAccum = 0;
  }

  private requestProbe(kind: 'down' | 'up'): void {
    if (this.probeRequest) return;
    if (kind === 'down' && this.t < this.nextDownProbe) return;
    this.probeRequest = kind;
    this.phase = 'probe';
  }

  private commit(kind: 'down' | 'up', steps: number, reason: string, work: number): Decision {
    const from = this.ladder.label();
    let n = 0;
    for (let i = 0; i < steps; i++) if (kind === 'down' ? this.ladder.down() : this.ladder.up()) n++;
    const d: Decision = { kind, steps: n, reason, t: round2(this.t), from, to: this.ladder.label(), ema: round2(this.ema), work: round2(work) };
    this.log.push(d);
    if (this.log.length > 40) this.log.shift();
    this.changes++;
    this.resetAccumulators();
    this.trans.stutters = 0;
    this.probation = null;
    this.lastProbe = null;
    this.cooldownLeft = this.cfg.cooldown;
    this.phase = 'cooldown';
    return d;
  }

  private fail(key: string): void {
    this.failures.set(key, this.failuresOf(key) + 1);
  }

  private resetAccumulators(): void {
    this.slowAccum = 0;
    this.fastAccum = 0;
  }

  private pushRing(x: number): void {
    this.ring[this.ringPos] = x;
    this.ringPos = (this.ringPos + 1) % this.ring.length;
    if (this.ringCount < this.ring.length) this.ringCount++;
    if (++this.sinceVsync >= 30 && this.ringCount >= 30) {
      this.sinceVsync = 0;
      this.vsyncMs = percentile(this.ring, this.ringCount, 0.1);
    }
  }

  private decayRateLimit(dt: number): void {
    if (this.rateLimitMs <= 0) return;
    if (this.ema < this.rateLimitMs * 0.7) {
      this.rateDecay += dt;
      if (this.rateDecay > 5) {
        this.rateLimitMs = 0;
        this.rateDecay = 0;
        this.note('rate limit lifted');
      }
    } else this.rateDecay = 0;
  }

  private note(msg: string): void {
    this.notes.push(`${fmt(this.t)}s ${msg}`);
    if (this.notes.length > 20) this.notes.shift();
  }
}