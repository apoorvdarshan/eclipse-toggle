import type { AppContext, ScrubPose, Theme } from './types';
import { TIMING, knobPose, stepStory } from './choreo';
import { clamp } from './util/math';

/**
 * Minimal state driver used when no module provides state (e.g. ?solo=silk). The controller module replaces it.
 * ?demo loops dark ⇄ light like the reference video.
 */
export class FallbackDriver {
  private scrubPose: ScrubPose | null = null;
  private hold = 0;
  private readonly st = { p: 0, v: 0, k: 0, kv: 0 };

  constructor(
    private readonly ctx: AppContext,
    private readonly demo: boolean,
  ) {}

  toggle(source = 'api'): void {
    this.setTarget(this.ctx.state.target === 1 ? 0 : 1, { source });
  }

  setTarget(t: Theme, opts: { instant?: boolean; source?: string } = {}): void {
    const s = this.ctx.state;
    const changed = s.target !== t;
    s.target = t;
    this.hold = 0;
    if (opts.instant) {
      s.p = t;
      s.pVel = 0;
      s.knob = knobPose(t);
      s.knobVel = 0;
    }
    if (changed) this.ctx.events.emit('toggle', { target: t, source: opts.source ?? 'api' });
  }

  scrub(pose: ScrubPose | null): void {
    this.scrubPose = pose;
  }

  update(dt: number): void {
    const s = this.ctx.state;
    if (this.scrubPose) {
      s.p = clamp(this.scrubPose.p);
      s.pVel = 0;
      s.knob = this.scrubPose.knob ?? knobPose(s.p);
      s.knobVel = 0;
      return;
    }
    if (this.demo && Math.abs(s.p - s.target) < 0.002) {
      this.hold += dt;
      if (this.hold > TIMING.demoHold) this.toggle('demo');
    }
    const wasMoving = s.p !== s.target;
    // The same story-paced timeline + knob spring as the controller (held ring, sunrise pace, liquid docking).
    const st = this.st;
    st.p = s.p;
    st.v = s.pVel;
    st.k = s.knob;
    st.kv = s.knobVel;
    stepStory(st, s.target, dt, s.reducedMotion);
    s.p = clamp(st.p);
    s.pVel = st.v;
    s.knob = st.k;
    s.knobVel = st.kv;
    if (Math.abs(s.p - s.target) < 1e-3 && Math.abs(s.pVel) < 5e-3) {
      s.p = s.target;
      s.pVel = 0;
      if (wasMoving) this.ctx.events.emit('settle', { theme: s.target });
    }
  }
}