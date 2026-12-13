/**
 * `?stats` HUD: a small monospace glass panel in the bottom-left corner (the page chrome uses the other corners),
 * inset like the page chrome. `.eq-hud` is a transparent wrapper anchored to the viewport edge whose height includes
 * the inset (the debug module stacks its plot above `.eq-hud`'s height); the glass is `.eq-panel` inside it.
 * Theme-aware (smoked glass on dark, pearl glass on light), tabular numerals, a frame-time sparkline with the
 * 60 fps budget line and the GPU time as a faint area. pointer-events: none, aria-hidden: it never gets in the way.
 */

export interface HudData {
  /** Rendered frames per second; -1 = n/a. */
  fps: number;
  /** Mean frame interval (ms, normalised for frame skipping); -1 = n/a. */
  frameMs: number;
  cpuMs: number;
  gpuMs: number;
  gpuSource: 'timer' | 'probe' | 'none';
  /** Timer value validated against a sync probe (unverified values are shown dimmed). */
  gpuTrusted: boolean;
  /** Last sync probe: frame start → GPU idle (ms); -1 = none yet. */
  workMs: number;
  /** Estimated display refresh rate; -1 = unknown. */
  hz: number;
  dpr: number;
  cap: number;
  bgScale: number;
  bloom: boolean;
  tier: string;
  calls: number;
  triangles: number;
  programs: number;
  geometries: number;
  textures: number;
  /** JS heap (MB); -1 = n/a. */
  heapMB: number;
  mode: string;
  status: string;
  /** 0 ok, 1 warn, 2 slow: colours the frame time. */
  level: 0 | 1 | 2;
  light: boolean;
}

const CSS = /* css */ `
.eq-hud{--eq-px:clamp(20px,2.6vw,40px);--eq-py:clamp(18px,2.3vw,34px);position:absolute;left:0;bottom:0;z-index:40;
padding:0 0 calc(var(--eq-py) + env(safe-area-inset-bottom,0px)) calc(var(--eq-px) + env(safe-area-inset-left,0px));
pointer-events:none;user-select:none;-webkit-user-select:none;
--eq-fg:rgba(243,236,224,.92);--eq-mute:rgba(243,236,224,.46);--eq-acc:#e7cc9e;--eq-warn:#eaa96a;--eq-bad:#ef8063;
--eq-bg:rgba(15,12,10,.58);--eq-line:rgba(243,226,194,.13);--eq-hi:rgba(255,255,255,.05);--eq-shadow:rgba(0,0,0,.6)}
.eq-hud[data-light]{--eq-fg:rgba(31,27,22,.9);--eq-mute:rgba(31,27,22,.5);--eq-acc:#8a6738;--eq-warn:#a95f22;--eq-bad:#b1442b;
--eq-bg:rgba(252,249,244,.64);--eq-line:rgba(31,27,22,.1);--eq-hi:rgba(255,255,255,.7);--eq-shadow:rgba(60,45,25,.28)}
.eq-panel{box-sizing:border-box;width:226px;padding:9px 12px 8px;border-radius:12px;
font:500 11px/1.5 ui-monospace,"SF Mono",SFMono-Regular,Menlo,Consolas,"Liberation Mono",monospace;
font-variant-numeric:tabular-nums;letter-spacing:.01em;color:var(--eq-fg);background:var(--eq-bg);
border:1px solid var(--eq-line);box-shadow:0 12px 32px -14px var(--eq-shadow),inset 0 1px 0 var(--eq-hi);
-webkit-backdrop-filter:blur(14px) saturate(1.25);backdrop-filter:blur(14px) saturate(1.25);contain:layout paint;
transition:color .45s ease,background-color .45s ease,border-color .45s ease,box-shadow .45s ease}
.eq-static .eq-panel{transition:none}
.eq-head{display:flex;align-items:baseline;gap:9px;margin:0 0 5px}
.eq-head b{font-weight:600}
.eq-fps b{font-size:16px;letter-spacing:-.01em;color:var(--eq-acc)}
.eq-ms b{font-size:12px}
.eq-head i{font-style:normal;font-size:9px;letter-spacing:.1em;text-transform:uppercase;color:var(--eq-mute);margin-left:3px}
.eq-ms.eq-warn b{color:var(--eq-warn)}
.eq-ms.eq-bad b{color:var(--eq-bad)}
.eq-spark{margin-left:auto;align-self:center;width:84px;height:22px;display:block}
.eq-grid{display:grid;grid-template-columns:auto 1fr auto 1fr;align-items:baseline;column-gap:7px;margin:0}
.eq-grid dt{font-size:9px;letter-spacing:.1em;text-transform:uppercase;color:var(--eq-mute);line-height:1.8}
.eq-grid dd{margin:0;white-space:nowrap;line-height:1.8}
.eq-grid dd.eq-dim{color:var(--eq-mute)}
.eq-foot{margin-top:5px;padding-top:5px;border-top:1px solid var(--eq-line);color:var(--eq-mute);font-size:10px;
white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
@media (max-width:640px){.eq-hud{bottom:auto;top:0;padding:calc(var(--eq-py) + env(safe-area-inset-top,0px) + 42px) 0 0 calc(var(--eq-px) + env(safe-area-inset-left,0px))}
.eq-panel{width:212px;padding:8px 10px 7px}}
@media (forced-colors:active){.eq-panel{background:Canvas;color:CanvasText;border-color:CanvasText}}
@media print{.eq-hud{display:none}}
`;

const MARKUP = `<div class="eq-panel">
<div class="eq-head">
  <span class="eq-fps"><b data-k="fps">--</b><i>fps</i></span>
  <span class="eq-ms" data-k="msbox"><b data-k="ms">--</b><i>ms</i></span>
  <canvas class="eq-spark" width="84" height="22"></canvas>
</div>
<dl class="eq-grid">
  <dt>gpu</dt><dd data-k="gpu">–</dd><dt>cpu</dt><dd data-k="cpu">–</dd>
  <dt>work</dt><dd data-k="work">–</dd><dt>hz</dt><dd data-k="hz">–</dd>
  <dt>dpr</dt><dd data-k="dpr">–</dd><dt>bg</dt><dd data-k="bg">–</dd>
  <dt>tier</dt><dd data-k="tier">–</dd><dt>bloom</dt><dd data-k="bloom">–</dd>
  <dt>calls</dt><dd data-k="calls">–</dd><dt>tris</dt><dd data-k="tris">–</dd>
  <dt>tex</dt><dd data-k="tex">–</dd><dt>geo</dt><dd data-k="geo">–</dd>
  <dt>prog</dt><dd data-k="prog">–</dd><dt>heap</dt><dd data-k="heap">–</dd>
</dl>
<div class="eq-foot" data-k="foot">–</div>
</div>`;

const SPARK_N = 96;
const SPARK_TOP_MS = 40;
const COLORS = {
  dark: { line: 'rgba(243,236,224,0.85)', budget: 'rgba(243,236,224,0.24)', gpu: 'rgba(231,204,158,0.62)', warn: '#eaa96a' },
  light: { line: 'rgba(31,27,22,0.8)', budget: 'rgba(31,27,22,0.22)', gpu: 'rgba(138,103,56,0.6)', warn: '#a95f22' },
};

const fmtDpr = (x: number): string => String(Math.round(x * 100) / 100);
const compact = (n: number): string =>
  n >= 1e6 ? `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1)}k` : String(Math.round(n));

export class StatsHud {
  readonly el: HTMLDivElement;
  private readonly style: HTMLStyleElement;
  private readonly spark: HTMLCanvasElement | null;
  private readonly g: CanvasRenderingContext2D | null;
  private readonly fields = new Map<string, HTMLElement>();
  private readonly last = new Map<string, string>();
  private readonly frames = new Float32Array(SPARK_N);
  private readonly gpu = new Float32Array(SPARK_N).fill(-1);
  private head = 0;
  private count = 0;
  private light = false;
  private sparkDpr = 0;

  /** `still`: no colour transitions (capture mode screenshots must be deterministic). */
  constructor(parent: HTMLElement, opts: { still?: boolean } = {}) {
    this.style = document.createElement('style');
    this.style.dataset.eclipse = 'quality-hud';
    this.style.textContent = CSS;
    document.head.appendChild(this.style);
    const el = document.createElement('div');
    el.className = opts.still ? 'eq-hud eq-static' : 'eq-hud';
    el.setAttribute('aria-hidden', 'true');
    el.innerHTML = MARKUP;
    parent.appendChild(el);
    this.el = el;
    for (const n of Array.from(el.querySelectorAll<HTMLElement>('[data-k]'))) {
      const k = n.dataset.k;
      if (k) this.fields.set(k, n);
    }
    this.spark = el.querySelector('canvas');
    this.g = this.spark?.getContext('2d') ?? null;
  }

  push(frameMs: number, gpuMs: number): void {
    this.frames[this.head] = frameMs;
    this.gpu[this.head] = gpuMs;
    this.head = (this.head + 1) % SPARK_N;
    this.count = Math.min(this.count + 1, SPARK_N);
  }

  /** Switch the glass between dark and light (called every frame from the local light-front value). */
  setLight(light: boolean): void {
    if (light === this.light) return;
    this.light = light;
    this.el.toggleAttribute('data-light', light);
  }

  /** Panel centre in CSS px (viewport), or null if not laid out. */
  center(): { x: number; y: number } | null {
    const p = this.el.firstElementChild;
    if (!p) return null;
    const r = p.getBoundingClientRect();
    return r.width > 0 ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null;
  }

  render(d: HudData): void {
    this.setLight(d.light);
    this.set('fps', d.fps >= 0 ? String(Math.round(d.fps)) : '--');
    this.set('ms', d.frameMs >= 0 ? d.frameMs.toFixed(1) : '--');
    const box = this.fields.get('msbox');
    const cls = 'eq-ms' + (d.level === 2 ? ' eq-bad' : d.level === 1 ? ' eq-warn' : '');
    if (box && box.className !== cls) box.className = cls;
    // Timer queries can double-count overlapping command buffers (ANGLE-Metal): shown as an upper bound (≤).
    this.set('gpu', d.gpuMs >= 0 ? `${d.gpuSource === 'probe' ? '~' : '≤'}${d.gpuMs.toFixed(1)} ms` : 'n/a');
    const gpuEl = this.fields.get('gpu');
    const dim = d.gpuSource === 'timer' && !d.gpuTrusted;
    if (gpuEl && gpuEl.classList.contains('eq-dim') !== dim) gpuEl.classList.toggle('eq-dim', dim);
    this.set('work', d.workMs >= 0 ? `${d.workMs.toFixed(1)} ms` : '--');
    this.set('hz', d.hz > 0 ? String(Math.round(d.hz)) : '--');
    this.set('cpu', d.cpuMs >= 0 ? `${d.cpuMs.toFixed(1)} ms` : '--');
    this.set('dpr', `${fmtDpr(d.dpr)}/${fmtDpr(d.cap)}`);
    this.set('bg', d.bgScale.toFixed(2));
    this.set('tier', d.tier);
    this.set('bloom', d.bloom ? 'on' : 'off');
    this.set('calls', String(d.calls));
    this.set('tris', compact(d.triangles));
    this.set('tex', String(d.textures));
    this.set('geo', String(d.geometries));
    this.set('prog', String(d.programs));
    this.set('heap', d.heapMB >= 0 ? `${Math.round(d.heapMB)} MB` : 'n/a');
    this.set('foot', d.status ? `${d.mode} · ${d.status}` : d.mode);
  }

  /** Frame-time sparkline (0–40 ms) with the display budget as a dotted line and validated GPU time as a thin line. */
  draw(budgetMs: number): void {
    const g = this.g;
    const c = this.spark;
    if (!g || !c) return;
    const dpr = Math.min(3, Math.max(1, Math.round((window.devicePixelRatio || 1) * 4) / 4));
    if (dpr !== this.sparkDpr) {
      this.sparkDpr = dpr;
      c.width = Math.round(84 * dpr);
      c.height = Math.round(22 * dpr);
    }
    const W = c.width;
    const H = c.height;
    const pal = this.light ? COLORS.light : COLORS.dark;
    const pad = dpr;
    const y = (ms: number): number => H - pad - (Math.min(Math.max(ms, 0), SPARK_TOP_MS) / SPARK_TOP_MS) * (H - 2 * pad);
    const x = (i: number): number => (i / (SPARK_N - 1)) * (W - 1) + 0.5;
    g.clearRect(0, 0, W, H);

    const by = Math.round(y(budgetMs)) + 0.5;
    g.lineWidth = dpr;
    g.strokeStyle = pal.budget;
    g.setLineDash([2 * dpr, 2 * dpr]);
    g.beginPath();
    g.moveTo(0, by);
    g.lineTo(W, by);
    g.stroke();
    g.setLineDash([]);

    const n = this.count;
    if (n < 2) return;
    const start = SPARK_N - n;
    const at = (i: number): number => (this.head - n + i + SPARK_N) % SPARK_N;

    // GPU time (validated timer values only): thin accent line under the frame line.
    g.strokeStyle = pal.gpu;
    g.lineWidth = dpr;
    g.beginPath();
    let pen = false;
    for (let i = 0; i < n; i++) {
      const v = this.gpu[at(i)];
      const px = x(start + i);
      if (v >= 0) {
        if (pen) g.lineTo(px, y(v));
        else g.moveTo(px, y(v));
        pen = true;
      } else pen = false;
    }
    g.stroke();

    // Frame interval: line.
    g.strokeStyle = pal.line;
    g.lineWidth = 1.25 * dpr;
    g.lineJoin = 'round';
    g.beginPath();
    for (let i = 0; i < n; i++) {
      const px = x(start + i);
      const py = y(this.frames[at(i)]);
      if (i === 0) g.moveTo(px, py);
      else g.lineTo(px, py);
    }
    g.stroke();

    // Slow frames (> 18 ms): small ticks.
    g.fillStyle = pal.warn;
    for (let i = 0; i < n; i++) {
      const v = this.frames[at(i)];
      if (v > 18) g.fillRect(x(start + i) - dpr, y(v) - dpr, 2 * dpr, 2 * dpr);
    }
  }

  dispose(): void {
    this.el.remove();
    this.style.remove();
  }

  private set(k: string, v: string): void {
    if (this.last.get(k) === v) return;
    this.last.set(k, v);
    const n = this.fields.get(k);
    if (n) n.textContent = v;
  }
}