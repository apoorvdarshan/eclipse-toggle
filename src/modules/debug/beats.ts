import type { AppContext, FrameInfo, Theme } from '../../core/types';
import { FRONT_MARKS as FM } from './style';
import type { Beat } from './sim';

/**
 * Measures the beats of the last live transition (scene seconds after the 'toggle' event, so slow motion still
 * reports real-speed timings): knob departure, totality, diamond-ring peak, knob at centre, light front leaving the
 * knob, screen lit / light gone, knob landing, settle.
 */
export class BeatTracker {
  dir: 1 | -1 | 0 = 0;
  reversal = false;
  beats: Beat[] = [];
  private t0 = 0;
  private k0 = 0;
  private readonly seen = new Set<string>();
  private flareMax = 0;
  private flareT = 0;
  private flareDone = false;
  private readonly offs: Array<() => void> = [];

  constructor(private readonly ctx: AppContext) {
    this.offs.push(
      ctx.events.on('toggle', (e) => this.start(e.target)),
      ctx.events.on('settle', () => this.mark('settle', ctx.time())),
    );
  }

  private start(target: Theme): void {
    const s = this.ctx.state;
    this.dir = target === 1 ? 1 : -1;
    this.reversal = Math.abs(s.p - (target === 1 ? 0 : 1)) > 0.01;
    this.t0 = this.ctx.time();
    this.k0 = s.knob;
    this.beats = [];
    this.seen.clear();
    this.flareMax = 0;
    this.flareDone = false;
  }

  private mark(label: string, time: number): void {
    if (this.dir === 0 || this.seen.has(label)) return;
    this.seen.add(label);
    this.beats.push({ label, t: Math.max(0, time - this.t0) });
    this.beats.sort((a, b) => a.t - b.t);
  }

  update(f: FrameInfo): void {
    if (this.dir === 0) return;
    const { state: s, ch, time } = f;
    const L = this.dir > 0;
    if (Math.abs(s.knob - this.k0) > 0.01) this.mark('knob', time);
    if (Math.abs(ch.eclipse - 0.5) < 0.004) this.mark('totality', time);
    if (!this.flareDone) {
      if (ch.flare > this.flareMax) {
        this.flareMax = ch.flare;
        this.flareT = time;
      } else if (this.flareMax > 0.5 && ch.flare < this.flareMax * 0.8) {
        this.flareDone = true;
        this.mark('diamond', this.flareT);
      }
    }
    if (L ? s.knob >= 0.5 : s.knob <= 0.5) this.mark('centre', time);
    if (L ? ch.wave >= FM.leavesKnob : ch.wave <= FM.leavesKnob) this.mark(L ? 'front out' : 'dusk at knob', time);
    if (L ? ch.wave >= FM.fullScreen : ch.wave <= 1e-4) this.mark(L ? 'screen lit' : 'light gone', time);
    if (L ? s.knob >= 0.99 : s.knob <= 0.01) this.mark('lands', time);
  }

  dispose(): void {
    for (const off of this.offs) off();
  }
}