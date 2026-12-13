import type { Channels, FrameInfo } from '../../core/types';
import { CURVES, TIMING, computeChannels, createChannels, knobPose } from '../../core/choreo';
import { CHANNEL_STYLE, type ChannelStyle } from './style';
import { predictBeats, type Beat } from './sim';

const CSS_W = 488;
const CSS_H = 314;
/** Plot rect (channels vs p). */
const PX = 34;
const PY = 32;
const PW = 306;
const PH = 150;
/** Legend column. */
const LX = 356;
/** History strip (channels vs time, live) / predicted beats table. */
const HY = 236;
const HH = 42;
const HIST_SECONDS = 3;
const HIST_N = 400;
const HIST_STRIDE = 7; // t, p, knob, wave, eclipse, flare, theme
const FONT = "ui-monospace, 'SF Mono', Menlo, monospace";
const SANS = "-apple-system, BlinkMacSystemFont, 'Helvetica Neue', Arial, sans-serif";
const MUTED = '#8b8278';
const INK = '#e6ddcf';

const xOf = (p: number): number => PX + p * PW;
const yOf = (v: number): number => PY + PH - Math.max(-0.04, Math.min(1.04, v)) * PH;

function strokeStyle(g: CanvasRenderingContext2D, st: ChannelStyle, scale = 1): void {
  g.strokeStyle = st.color;
  g.lineWidth = 1.3 * (st.weight ?? 1) * scale;
  g.setLineDash(st.dash ? [3.5, 3] : []);
  g.globalAlpha = st.key === 'energy' ? 0.75 : 1;
}

/**
 * The "small canvas overlay plotting every channel curve over p with the current-p marker" (bottom-left), plus a
 * live 3 s history strip and the predicted beats. Drag on the plot to scrub p; double-click releases the hold.
 */
export class CurvePlot {
  readonly el: HTMLDivElement;
  /** Panel-owned: whether a scrub pose is currently held (shown as a badge). */
  holding = false;
  onScrub: (p: number) => void = () => undefined;
  onRelease: () => void = () => undefined;

  private readonly canvas: HTMLCanvasElement;
  private readonly g: CanvasRenderingContext2D;
  private readonly layer: HTMLCanvasElement;
  private readonly lg: CanvasRenderingContext2D;
  private dpr = 0;
  private paramsKey = '';
  private readonly hist = new Float32Array(HIST_N * HIST_STRIDE);
  private head = 0;
  private count = 0;
  private lastT = -Infinity;
  private lastMotionT = -Infinity;
  private dragging = false;
  private predicted: { light: Beat[]; dark: Beat[] } = { light: [], dark: [] };
  private readonly tmp: Channels = createChannels();
  private readonly offs: Array<() => void> = [];

  constructor(host: HTMLElement) {
    this.el = document.createElement('div');
    this.el.className = 'eclipse-debug-plot';
    this.el.setAttribute('aria-hidden', 'true');
    this.canvas = document.createElement('canvas');
    this.canvas.style.width = `${CSS_W}px`;
    this.canvas.style.height = `${CSS_H}px`;
    this.el.appendChild(this.canvas);
    host.appendChild(this.el);
    const g = this.canvas.getContext('2d');
    this.layer = document.createElement('canvas');
    const lg = this.layer.getContext('2d');
    if (!g || !lg) throw new Error('2D canvas unavailable');
    this.g = g;
    this.lg = lg;

    const toP = (e: PointerEvent): number => {
      const r = this.canvas.getBoundingClientRect();
      return Math.min(1, Math.max(0, (e.clientX - r.left - PX) / PW));
    };
    const inPlot = (e: PointerEvent): boolean => {
      const r = this.canvas.getBoundingClientRect();
      const x = e.clientX - r.left;
      const y = e.clientY - r.top;
      return x >= PX - 8 && x <= PX + PW + 8 && y >= PY - 10 && y <= PY + PH + 14;
    };
    const down = (e: PointerEvent) => {
      if (e.button !== 0 || !inPlot(e)) return;
      e.preventDefault();
      e.stopPropagation();
      this.dragging = true;
      this.canvas.setPointerCapture(e.pointerId);
      this.onScrub(toP(e));
    };
    const move = (e: PointerEvent) => {
      if (!this.dragging) return;
      e.preventDefault();
      this.onScrub(toP(e));
    };
    const up = (e: PointerEvent) => {
      if (!this.dragging) return;
      this.dragging = false;
      if (this.canvas.hasPointerCapture(e.pointerId)) this.canvas.releasePointerCapture(e.pointerId);
    };
    const dbl = (e: MouseEvent) => {
      e.preventDefault();
      this.onRelease();
    };
    this.canvas.addEventListener('pointerdown', down);
    this.canvas.addEventListener('pointermove', move);
    this.canvas.addEventListener('pointerup', up);
    this.canvas.addEventListener('pointercancel', up);
    this.canvas.addEventListener('dblclick', dbl);
    this.offs.push(() => {
      this.canvas.removeEventListener('pointerdown', down);
      this.canvas.removeEventListener('pointermove', move);
      this.canvas.removeEventListener('pointerup', up);
      this.canvas.removeEventListener('pointercancel', up);
      this.canvas.removeEventListener('dblclick', dbl);
    });
  }

  /** Cheap fingerprint of every tunable that shapes the curves. */
  private key(): string {
    let s = '';
    for (const v of Object.values(CURVES)) s += `${v},`;
    for (const v of Object.values(TIMING)) s += `${v},`;
    return s;
  }

  private ensureSize(): boolean {
    const dpr = Math.min(3, Math.max(1, window.devicePixelRatio || 1));
    if (dpr === this.dpr) return false;
    this.dpr = dpr;
    for (const c of [this.canvas, this.layer]) {
      c.width = Math.round(CSS_W * dpr);
      c.height = Math.round(CSS_H * dpr);
    }
    return true;
  }

  /** Static layer: grid, totality band, landmarks and every curve vs p. Rebuilt only when tuning changes. */
  private drawLayer(): void {
    const g = this.lg;
    g.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    g.clearRect(0, 0, CSS_W, CSS_H);
    g.textBaseline = 'alphabetic';

    // Header.
    g.font = `600 9px ${SANS}`;
    g.fillStyle = MUTED;
    g.letterSpacing = '1.6px';
    g.fillText('CHANNELS  ·  P', 12, 18);
    g.letterSpacing = '0px';

    // Plot background + held window (paced timeline) + totality band.
    g.fillStyle = 'rgba(255,244,228,0.025)';
    g.fillRect(PX, PY, PW, PH);
    g.fillStyle = 'rgba(233,192,122,0.07)';
    g.fillRect(xOf(CURVES.holdFrom), PY, (CURVES.holdTo - CURVES.holdFrom) * PW, PH);
    g.fillStyle = 'rgba(127,200,184,0.09)';
    g.fillRect(xOf(CURVES.totalityStart), PY, (CURVES.totalityEnd - CURVES.totalityStart) * PW, PH);

    // Grid.
    g.lineWidth = 1;
    g.setLineDash([]);
    for (const v of [0, 0.25, 0.5, 0.75, 1]) {
      g.strokeStyle = v === 0 || v === 1 || v === 0.5 ? 'rgba(255,244,228,0.10)' : 'rgba(255,244,228,0.05)';
      g.beginPath();
      g.moveTo(PX, Math.round(yOf(v)) + 0.5);
      g.lineTo(PX + PW, Math.round(yOf(v)) + 0.5);
      g.stroke();
      g.beginPath();
      g.moveTo(Math.round(xOf(v)) + 0.5, PY);
      g.lineTo(Math.round(xOf(v)) + 0.5, PY + PH);
      g.stroke();
    }
    g.font = `9px ${FONT}`;
    g.fillStyle = MUTED;
    g.textAlign = 'right';
    for (const [v, s] of [[1, '1'], [0.5, '.5'], [0, '0']] as const) g.fillText(s, PX - 5, yOf(v) + 3);
    g.textAlign = 'center';
    for (const [v, s] of [[0, '0'], [0.25, '.25'], [0.5, '.5'], [0.75, '.75'], [1, '1']] as const) g.fillText(s, xOf(v), PY + PH + 12);
    g.textAlign = 'left';
    g.fillText('dark', PX, PY + PH + 24);
    g.textAlign = 'right';
    g.fillText('light', PX + PW, PY + PH + 24);
    g.textAlign = 'center';
    g.fillStyle = 'rgba(233,192,122,0.85)';
    g.fillText('hold', xOf((CURVES.holdFrom + CURVES.holdTo) / 2), PY + PH + 24);

    // Landmarks: knob centre + diamond ring.
    g.setLineDash([2, 3]);
    g.strokeStyle = 'rgba(201,195,186,0.45)';
    g.beginPath();
    g.moveTo(Math.round(xOf(CURVES.knobCentre)) + 0.5, PY);
    g.lineTo(Math.round(xOf(CURVES.knobCentre)) + 0.5, PY + PH);
    g.stroke();
    g.setLineDash([]);
    g.fillStyle = '#ffffff';
    const fx = xOf(CURVES.flareP);
    g.beginPath();
    g.moveTo(fx - 3.5, PY - 7);
    g.lineTo(fx + 3.5, PY - 7);
    g.lineTo(fx, PY - 2);
    g.closePath();
    g.fill();

    // Curves.
    const N = 300;
    const st = { p: 0, reducedMotion: false } as Parameters<typeof computeChannels>[0];
    const samples: Channels[] = [];
    const poses: number[] = [];
    for (let i = 0; i <= N; i++) {
      st.p = i / N;
      samples.push({ ...computeChannels(st, this.tmp) });
      poses.push(knobPose(i / N));
    }
    g.lineJoin = 'round';
    g.lineCap = 'round';
    for (const sty of [...CHANNEL_STYLE].reverse()) {
      strokeStyle(g, sty);
      g.beginPath();
      for (let i = 0; i <= N; i++) {
        const v = sty.key === 'knob' ? poses[i] : samples[i][sty.key];
        const x = xOf(i / N);
        const y = yOf(v);
        if (i === 0) g.moveTo(x, y);
        else g.lineTo(x, y);
      }
      g.stroke();
    }
    g.globalAlpha = 1;
    g.setLineDash([]);

    // Legend swatches + labels (values are dynamic).
    g.font = `10px ${FONT}`;
    g.textAlign = 'left';
    CHANNEL_STYLE.forEach((sty, i) => {
      const y = PY + 6 + i * 15.5;
      strokeStyle(g, sty, 1.3);
      g.beginPath();
      g.moveTo(LX, y - 3.5);
      g.lineTo(LX + 14, y - 3.5);
      g.stroke();
      g.globalAlpha = 1;
      g.setLineDash([]);
      g.fillStyle = '#a39a8f';
      g.fillText(sty.label, LX + 20, y);
    });

    // Footer hint.
    g.font = `9.5px ${FONT}`;
    g.fillStyle = '#6f675e';
    g.textAlign = 'left';
    g.fillText('drag the plot to scrub · double-click releases · ` hides the debug UI', 12, CSS_H - 9);

    this.predicted = { light: predictBeats(true), dark: predictBeats(false) };
  }

  update(f: FrameInfo): void {
    const resized = this.ensureSize();
    const key = this.key();
    if (resized || key !== this.paramsKey) {
      this.paramsKey = key;
      this.drawLayer();
    }
    const { state: s, ch } = f;

    // History (scene time; only when time advances).
    if (f.time > this.lastT + 1e-6) {
      if (f.time < this.lastT - 1) this.count = 0; // time jumped back (reset)
      this.lastT = f.time;
      const o = this.head * HIST_STRIDE;
      this.hist[o] = f.time;
      this.hist[o + 1] = s.p;
      this.hist[o + 2] = s.knob;
      this.hist[o + 3] = ch.wave;
      this.hist[o + 4] = ch.eclipse;
      this.hist[o + 5] = ch.flare;
      this.hist[o + 6] = ch.theme;
      this.head = (this.head + 1) % HIST_N;
      this.count = Math.min(HIST_N, this.count + 1);
      if (Math.abs(s.pVel) > 1e-3 || Math.abs(s.knobVel) > 1e-3) this.lastMotionT = f.time;
    }

    const g = this.g;
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, this.canvas.width, this.canvas.height);
    g.drawImage(this.layer, 0, 0);
    g.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);

    // Header readout.
    g.font = `10px ${FONT}`;
    g.textAlign = 'right';
    g.fillStyle = INK;
    const head = `p ${s.p.toFixed(4)}   t ${f.time.toFixed(2)}s`;
    g.fillText(head, CSS_W - 12, 18);
    if (this.holding) {
      const w = g.measureText(head).width;
      const bx = CSS_W - 12 - w - 44;
      g.fillStyle = 'rgba(233,192,122,0.22)';
      g.beginPath();
      if (typeof g.roundRect === 'function') g.roundRect(bx, 8, 36, 14, 3);
      else g.rect(bx, 8, 36, 14);
      g.fill();
      g.fillStyle = '#f3d6a0';
      g.font = `600 8.5px ${SANS}`;
      g.textAlign = 'center';
      g.fillText('HOLD', bx + 18, 18);
    }

    // Current p marker + dots.
    const x = xOf(s.p);
    g.strokeStyle = 'rgba(255,255,255,0.75)';
    g.lineWidth = 1;
    g.setLineDash([]);
    g.beginPath();
    g.moveTo(Math.round(x) + 0.5, PY - 2);
    g.lineTo(Math.round(x) + 0.5, PY + PH + 2);
    g.stroke();
    for (const sty of CHANNEL_STYLE) {
      const v = sty.key === 'knob' ? s.knob : ch[sty.key];
      g.beginPath();
      g.arc(x, yOf(v), sty.key === 'knob' ? 2.6 : 2.4, 0, Math.PI * 2);
      g.fillStyle = sty.color;
      g.strokeStyle = 'rgba(10,9,12,0.9)';
      g.lineWidth = 1.2;
      g.stroke();
      g.fill();
    }

    // Legend values.
    g.font = `10px ${FONT}`;
    g.textAlign = 'right';
    g.fillStyle = INK;
    CHANNEL_STYLE.forEach((sty, i) => {
      const v = sty.key === 'knob' ? s.knob : ch[sty.key];
      g.fillText(v.toFixed(3), CSS_W - 12, PY + 6 + i * 15.5);
    });

    // History strip (live), or predicted beats when nothing moved recently (e.g. capture mode).
    const live = this.count > 8 && f.time - this.lastMotionT < HIST_SECONDS;
    g.font = `600 9px ${SANS}`;
    g.fillStyle = MUTED;
    g.textAlign = 'left';
    g.letterSpacing = '1.6px';
    g.fillText(live ? 'LIVE  ·  LAST 3 S' : 'PREDICTED BEATS  ·  S AFTER THE CLICK, FROM REST', 12, HY - 9);
    g.letterSpacing = '0px';
    if (live) this.drawHistory(f.time);
    else this.drawPredicted();
  }

  private drawHistory(now: number): void {
    const g = this.g;
    const t0 = now - HIST_SECONDS;
    g.fillStyle = 'rgba(255,244,228,0.025)';
    g.fillRect(PX, HY, PW, HH);
    const series: Array<{ i: number; color: string; dash?: boolean; w?: number }> = [
      { i: 6, color: '#f3e9d9', w: 1 },
      { i: 3, color: '#e9c07a', w: 1.2 },
      { i: 4, color: '#7fc8b8', w: 1.2 },
      { i: 5, color: '#ffffff', w: 1.1 },
      { i: 2, color: '#c9c3ba', dash: true, w: 1 },
      { i: 1, color: 'rgba(255,255,255,0.55)', w: 0.9 },
    ];
    g.save();
    g.beginPath();
    g.rect(PX, HY - 1, PW, HH + 2);
    g.clip();
    for (const sr of series) {
      g.strokeStyle = sr.color;
      g.lineWidth = sr.w ?? 1;
      g.setLineDash(sr.dash ? [3, 3] : []);
      g.beginPath();
      let started = false;
      for (let k = 0; k < this.count; k++) {
        const idx = (this.head - this.count + k + HIST_N) % HIST_N;
        const o = idx * HIST_STRIDE;
        const t = this.hist[o];
        if (t < t0) continue;
        const x = PX + ((t - t0) / HIST_SECONDS) * PW;
        const y = HY + HH - Math.max(0, Math.min(1, this.hist[o + sr.i])) * HH;
        if (!started) {
          g.moveTo(x, y);
          started = true;
        } else g.lineTo(x, y);
      }
      g.stroke();
    }
    g.restore();
    g.setLineDash([]);
    g.font = `9px ${FONT}`;
    g.fillStyle = MUTED;
    g.textAlign = 'right';
    g.fillText('now', PX + PW, HY + HH + 11);
    g.textAlign = 'left';
    g.fillText('−3 s', PX, HY + HH + 11);
    const keys: Array<[string, string, boolean?]> = [
      ['p', 'rgba(255,255,255,0.6)'],
      ['wave', '#e9c07a'],
      ['knob', '#c9c3ba', true],
      ['flare', '#ffffff'],
      ['eclipse', '#7fc8b8'],
      ['theme', '#f3e9d9'],
    ];
    g.font = `9.5px ${FONT}`;
    keys.forEach(([label, color, dash], i) => {
      const x = LX + (i % 2) * 64;
      const y = HY + 9 + Math.floor(i / 2) * 14;
      g.strokeStyle = color;
      g.lineWidth = 1.4;
      g.setLineDash(dash ? [3, 2.5] : []);
      g.beginPath();
      g.moveTo(x, y - 3.5);
      g.lineTo(x + 11, y - 3.5);
      g.stroke();
      g.setLineDash([]);
      g.fillStyle = '#a39a8f';
      g.textAlign = 'left';
      g.fillText(label, x + 15, y);
    });
  }

  private drawPredicted(): void {
    const g = this.g;
    const cols: Array<[string, string, string]> = [
      ['totality', 'totality', 'totality'],
      ['diamond', 'diamond', 'diamond'],
      ['knob centre', 'centre', 'centre'],
      ['front @ knob', 'front out', 'dusk at knob'],
      ['screen', 'screen lit', 'light gone'],
      ['knob lands', 'lands', 'lands'],
    ];
    const x0 = 66;
    const cw = (CSS_W - 12 - x0) / cols.length;
    g.font = `9px ${SANS}`;
    g.fillStyle = MUTED;
    g.textAlign = 'right';
    cols.forEach(([head], i) => g.fillText(head, x0 + (i + 1) * cw - 4, HY + 6));
    const row = (label: string, beats: Beat[], y: number, idx: 1 | 2) => {
      g.font = `9.5px ${FONT}`;
      g.textAlign = 'left';
      g.fillStyle = '#e9c07a';
      g.fillText(label, 12, y);
      g.textAlign = 'right';
      g.fillStyle = INK;
      cols.forEach((c, i) => {
        const b = beats.find((bb) => bb.label === c[idx]);
        g.fillText(b ? b.t.toFixed(2) : '—', x0 + (i + 1) * cw - 4, y);
      });
    };
    g.strokeStyle = 'rgba(255,244,228,0.08)';
    g.lineWidth = 1;
    g.beginPath();
    g.moveTo(12, HY + 11.5);
    g.lineTo(CSS_W - 12, HY + 11.5);
    g.stroke();
    row('→ light', this.predicted.light, HY + 25, 1);
    row('→ dark', this.predicted.dark, HY + 40, 2);
  }

  setVisible(v: boolean): void {
    this.el.hidden = !v;
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.el.remove();
  }
}