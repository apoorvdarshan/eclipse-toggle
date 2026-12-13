import * as THREE from 'three';
import type { AppContext, FrameInfo, Module, ModuleFactory, ScrubPose, Theme, ToggleState } from '../../core/types';
import { RUSH_DECAY, TIMING, knobPose, knobTarget, rushOnToggle, timelineSubstep } from '../../core/choreo';
import { knobLocalX } from '../../core/layout';
import { clamp, damp } from '../../core/util/math';
import { SUBSTEP, critStep, ease01, flickVelocity, knobPoseSlope, knobToP, rubberBand, sdRoundBox, type Sample } from './physics';
import { createSwitch, type SwitchCursor, type SwitchHandle } from './switch';
import { STORAGE_KEY, media, readStoredTheme, storeTheme, systemTheme } from './prefs';
import { haptic } from './haptics';
import type { Viz } from './viz';

/**
 * controller — input, physics, timeline, accessibility.
 *
 * Owns ToggleState: `p` follows `target` on the story-paced timeline (choreo `timelineSubstep`: a velocity servo
 * chasing the choreographed pace — glide, a held breath across the full ring, sunrise — and a critically damped
 * landing), the knob follows knobTarget(p, pVel) on an under-damped spring (liquid lag + overshoot), dragging the knob
 * scrubs the eclipse, and a real <button role="switch"> over the track provides focus, keyboard, screen-reader and
 * pointer input.
 */

/** Sources that come from a person (haptics; persistence; they also release a held debug scrub). */
const USER_SOURCES = new Set(['pointer', 'keyboard', 'drag', 'shortcut']);
/** Sources whose result is the user's explicit choice → localStorage. */
const PERSIST_SOURCES = new Set(['pointer', 'keyboard', 'drag', 'shortcut', 'api']);
/**
 * Sources that may lack a visible physical press (keyboard, programmatic, or a tap shorter than a frame): add a short
 * press pulse so the knob still anticipates (squash) on launch. Skipped when the knob is already pressed.
 */
const PULSE_SOURCES = new Set(['pointer', 'keyboard', 'shortcut', 'api', 'capture', 'demo', 'debug']);

/** Hit-test paddings in toggle-local units. */
const PAD = { hover: 0.04, click: 0.12, release: 0.5, knob: 0.1 } as const;
const PULSE_S = 0.075;
/** p is snapped to the target (and 'settle' emitted) inside this band: all channels are saturated there. */
const SETTLE_EPS = 1e-3;
const SETTLE_VEL = 5e-3;
/** Release velocity cap for p (1/s) so a wild flick still plays a legible eclipse. */
const MAX_RELEASE_PVEL = 3.5;

const MODIFIER_KEYS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'Fn', 'AltGraph', 'OS']);
const NON_TEXT_INPUTS = new Set(['button', 'checkbox', 'radio', 'range', 'submit', 'reset', 'color', 'file', 'image', 'hidden']);

/** Tunables (exposed in the ?debug panel). */
const settings = {
  /** Knob spring while dragging (stiff, slightly under-damped: liquid but attached to the finger). */
  dragOmega: 50,
  dragZeta: 0.82,
  /** Max rubber-band excursion beyond the ends (knob units; 1 = full travel). */
  rubberLimit: 0.085,
  /** |release velocity| (knob units/s) above which the flick direction wins (1 unit = full travel ≈ 0.45 track width). */
  flickVelocity: 1.6,
  /** Otherwise commit to the nearest end of knob + v·projection. */
  flickProjection: 0.12,
  dragSlopPx: 3,
  pressInOmega: 70,
  pressOutOmega: 26,
  hoverOmega: 12,
  focusOmega: 14,
  pointerLambda: 6,
  pointerReturnLambda: 2.2,
  activeLambda: 4,
  /** Magnetic lean at rest toward the pointer over the pill (knob units; 0.016 ≈ 4 px at 1440 px). */
  hoverLean: 0.016,
  /** …and while pressed (toward the press point, e.g. the destination slot). */
  pressLean: 0.036,
  leanOmega: 9,
};

type DragEnd = 'release' | 'nearest' | 'revert';

interface Interaction {
  id: number;
  type: string;
  downX: number;
  downY: number;
  /** pointerdown event.timeStamp (ms). */
  downT: number;
  lastX: number;
  lastY: number;
  /** Pressed on the knob (drag candidate). */
  onKnob: boolean;
  dragging: boolean;
  /** knob centre x − pointer x at drag start (toggle-local units). */
  grabOffset: number;
  /** Raw knob position from the pointer (knob units, may exceed 0..1). */
  raw: number;
  startTarget: Theme;
  samples: Sample[];
}

function isEditable(t: EventTarget | null): boolean {
  if (!(t instanceof HTMLElement)) return false;
  if (t.isContentEditable) return true;
  if (t instanceof HTMLTextAreaElement || t instanceof HTMLSelectElement) return true;
  if (t instanceof HTMLInputElement) return !NON_TEXT_INPUTS.has(t.type);
  return false;
}

function isShortcut(e: KeyboardEvent): boolean {
  if (e.key === 'd' || e.key === 'D') return true;
  // Non-Latin layouts: fall back to the physical key.
  return e.code === 'KeyD' && e.key.length === 1 && !/[a-z]/i.test(e.key);
}

function matchesFocusVisible(el: Element): boolean {
  try {
    return el.matches(':focus-visible');
  } catch {
    return true;
  }
}

class Controller implements Module {
  readonly name = 'controller';
  readonly phase = 'input' as const;
  readonly providesState = true;
  viz: Viz | null = null;
  /** Diagnostics of the last drag release (tests / debug panel). */
  lastRelease: { mode: DragEnd; raw: number; velocity: number; target: Theme; samples: number; restMs: number } | null = null;

  private readonly ctx: AppContext;
  private readonly s: ToggleState;
  private readonly sw: SwitchHandle;
  private readonly ac = new AbortController();
  private scrubPose: ScrubPose | null = null;
  /** A transition (or drag) is in progress → 'settle' is due when p lands. */
  private moving = false;
  private demo: boolean;
  private demoHold = 0;
  private pulseUntil = -Infinity;
  private spaceDown = false;
  private keyboardModality = false;
  private lastPointerUpTs = -Infinity;
  private it: Interaction | null = null;
  private readonly ptr = { inside: false, has: false, x: 0, y: 0 };
  private readonly vel = { press: 0, hover: 0, focus: 0 };
  /** Scratch timeline state (p, pVel) for the sub-stepped integration. */
  private readonly tl = { p: 0, v: 0 };
  /** 0..1: set when the user reverses a transition in flight (lifts the held pace so the way back is brisk), decays. */
  private rush = 0;
  /** Magnetic lean offset added to the knob's rest pose (knob units) and its velocity. */
  private lean = 0;
  private leanVel = 0;
  private rect = { left: 0, top: 0, width: 1, height: 1 };
  private readonly hit = { x: 0, y: 0 };
  private readonly ro = new THREE.Vector3();
  private readonly rd = new THREE.Vector3();
  private readonly inv = new THREE.Matrix4();
  private focusFallbackChecked = false;

  constructor(ctx: AppContext) {
    this.ctx = ctx;
    this.s = ctx.state;
    this.demo = ctx.params.has('demo');
    this.initTheme();
    this.moving = this.s.p !== this.s.target; // e.g. a live ?p= start animates home and still emits 'settle'
    this.sw = createSwitch(ctx.container);
    this.syncAria();
    this.refreshRect();
    this.bind();
    Object.assign(ctx.api, {
      toggle: (source?: string) => this.toggle(source),
      setTarget: (t: Theme, opts?: { instant?: boolean; source?: string }) => this.setTarget(t, opts),
      scrub: (pose: ScrubPose | null) => this.scrub(pose),
    });
    this.registerTweaks();
  }

  // ───────────────────────────── public API ─────────────────────────────

  toggle(source = 'api'): void {
    this.setTarget(this.s.target === 1 ? 0 : 1, { source });
  }

  setTarget(t: Theme, opts: { instant?: boolean; source?: string } = {}): void {
    const s = this.s;
    const target: Theme = t === 1 ? 1 : 0;
    const source = opts.source ?? 'api';
    if (this.it && source !== 'drag') this.abortInteraction();
    if (USER_SOURCES.has(source) && !this.ctx.capture) this.scrubPose = null; // a person outranks a held debug pose
    const changed = s.target !== target;
    s.target = target;
    this.demoHold = 0;
    if (opts.instant) {
      s.p = target;
      s.pVel = 0;
      s.knob = knobPose(target);
      s.knobVel = 0;
      this.rush = 0;
      this.moving = false;
      this.pulseUntil = -Infinity;
      this.lean = 0;
      this.leanVel = 0;
      if (!this.it && !this.spaceDown) {
        s.press = 0;
        this.vel.press = 0;
      }
    } else if (s.p !== target) this.moving = true;
    if (!changed) return;
    if (!opts.instant) this.rush = Math.max(this.rush, rushOnToggle(s.p, s.pVel, target));
    this.syncAria();
    if (PERSIST_SOURCES.has(source) && !this.ctx.capture) storeTheme(target);
    if (USER_SOURCES.has(source)) haptic(8);
    if (!opts.instant && PULSE_SOURCES.has(source) && s.press < 0.5) this.pulseUntil = this.ctx.time() + PULSE_S;
    this.ctx.events.emit('toggle', { target, source });
  }

  scrub(pose: ScrubPose | null): void {
    if (pose) {
      if (this.it) this.abortInteraction();
      const p = Number(pose.p);
      const knob = pose.knob;
      this.scrubPose = {
        p: Number.isFinite(p) ? p : this.s.p,
        knob: knob !== undefined && Number.isFinite(knob) ? knob : undefined,
      };
    } else {
      this.scrubPose = null;
      if (this.s.p !== this.s.target) this.moving = true;
    }
  }

  // ───────────────────────────── frame ─────────────────────────────

  update(f: FrameInfo): void {
    this.easeInputs(f);
    if (this.scrubPose) this.stepScrub(f.dt);
    else if (this.it?.dragging) this.stepDrag(f.dt);
    else this.stepFree(f.dt);
    this.stepDemo(f.dt);
    this.sanitize();
    this.placeSwitch();
    if (!this.focusFallbackChecked) {
      // Modules are all constructed before the first frame: no track module → CSS focus ring fallback.
      this.focusFallbackChecked = true;
      this.sw.setCssFocusFallback(!this.ctx.modules.has('track'));
    }
    this.viz?.schedule();
  }

  resize(): void {
    this.refreshRect();
    this.viz?.resize();
  }

  dispose(): void {
    this.ac.abort();
    this.abortInteraction();
    this.sw.dispose();
    this.viz?.dispose();
    this.viz = null;
  }

  /**
   * p → target on the paced timeline (reduced motion: a quick critically damped spring), knob → knobTarget(p, pVel)
   * (under-damped), integrated together in sub-steps so the knob sees p move within the frame.
   */
  private stepFree(dt: number): void {
    const s = this.s;
    const reduced = s.reducedMotion;
    if (dt > 0) {
      const kw = TIMING.knobOmega;
      const kz = TIMING.knobZeta;
      const target = s.target;
      const lean = reduced ? 0 : this.lean;
      const n = Math.max(1, Math.ceil(dt / SUBSTEP));
      const h = dt / n;
      const tl = this.tl;
      tl.p = s.p;
      tl.v = s.pVel;
      let k = s.knob;
      let kv = s.knobVel;
      const rush = this.rush;
      for (let i = 0; i < n; i++) {
        timelineSubstep(tl, target, h, reduced, rush);
        if (!reduced) {
          kv += (-2 * kz * kw * kv - kw * kw * (k - knobTarget(tl.p, tl.v) - lean)) * h;
          k += kv * h;
        }
      }
      if (reduced) {
        // Reduced motion: no lag, no overshoot — the knob is exactly on its pose.
        k = knobPose(tl.p);
        kv = knobPoseSlope(tl.p) * tl.v;
      }
      s.p = tl.p;
      s.pVel = tl.v;
      s.knob = k;
      s.knobVel = kv;
      this.rush *= Math.exp(-RUSH_DECAY * dt);
    }
    if (Math.abs(s.p - s.target) < SETTLE_EPS && Math.abs(s.pVel) < SETTLE_VEL) {
      s.p = s.target;
      s.pVel = 0;
      const kp = knobPose(s.p) + (s.reducedMotion ? 0 : this.lean);
      if (Math.abs(s.knob - kp) < 1e-4 && Math.abs(s.knobVel) < 1e-3 && Math.abs(this.leanVel) < 1e-4) {
        s.knob = kp;
        s.knobVel = 0;
      }
      this.rush = 0;
      if (this.moving) {
        this.moving = false;
        this.ctx.events.emit('settle', { theme: s.target });
      }
    }
  }

  /** Knob follows the finger (rubber band beyond the ends); p is scrubbed from the knob position. */
  private stepDrag(dt: number): void {
    const s = this.s;
    const it = this.it as Interaction;
    if (this.clientToLocal(it.lastX, it.lastY, this.hit)) it.raw = this.knobFromX(this.hit.x + it.grabOffset);
    this.moving = true;
    if (!(dt > 0)) return;
    if (s.reducedMotion) {
      const target = clamp(it.raw);
      s.knobVel = (target - s.knob) / dt;
      s.knob = target;
    } else {
      const target = rubberBand(it.raw, settings.rubberLimit);
      const w = settings.dragOmega;
      const z = settings.dragZeta;
      const n = Math.max(1, Math.ceil(dt / SUBSTEP));
      const h = dt / n;
      let k = s.knob;
      let kv = s.knobVel;
      for (let i = 0; i < n; i++) {
        kv += (-2 * z * w * kv - w * w * (k - target)) * h;
        k += kv * h;
      }
      s.knob = k;
      s.knobVel = kv;
    }
    const p = knobToP(s.knob);
    s.pVel = damp(s.pVel, (p - s.p) / dt, 30, dt);
    s.p = p;
  }

  private stepScrub(dt: number): void {
    const s = this.s;
    const pose = this.scrubPose as ScrubPose;
    s.p = clamp(pose.p);
    s.pVel = 0;
    if (pose.knob !== undefined || this.ctx.capture || s.reducedMotion) {
      s.knob = pose.knob ?? knobPose(s.p);
      s.knobVel = 0;
    } else if (dt > 0) {
      // Live scrubbing (debug timeline): the knob follows the pose with its liquid spring.
      const kw = TIMING.knobOmega;
      const kz = TIMING.knobZeta;
      const kp = knobPose(s.p);
      const n = Math.max(1, Math.ceil(dt / SUBSTEP));
      const h = dt / n;
      for (let i = 0; i < n; i++) {
        s.knobVel += (-2 * kz * kw * s.knobVel - kw * kw * (s.knob - kp)) * h;
        s.knob += s.knobVel * h;
      }
    }
    this.moving = s.p !== s.target;
  }

  /** ?demo: loop dark ⇄ light like the reference video until the first real interaction. */
  private stepDemo(dt: number): void {
    if (!this.demo || this.it || this.scrubPose) return;
    const s = this.s;
    if (Math.abs(s.p - s.target) < 0.002 && Math.abs(s.pVel) < 0.01) {
      this.demoHold += dt;
      if (this.demoHold > TIMING.demoHold) {
        this.demoHold = 0;
        this.toggle('demo');
      }
    } else this.demoHold = 0;
  }

  private easeInputs(f: FrameInfo): void {
    const s = this.s;
    const dt = f.dt;
    const P = this.ptr;
    const it = this.it;

    // Pointer over the whole viewport (NDC, y up); drifts home when it leaves / a touch lifts.
    const active = P.inside && P.has;
    let tx = 0;
    let ty = 0;
    if (active) {
      tx = clamp(((P.x - this.rect.left) / this.rect.width) * 2 - 1, -1, 1);
      ty = clamp(1 - ((P.y - this.rect.top) / this.rect.height) * 2, -1, 1);
    }
    const lambda = active ? settings.pointerLambda : settings.pointerReturnLambda;
    s.pointer.x = damp(s.pointer.x, tx, lambda, dt);
    s.pointer.y = damp(s.pointer.y, ty, lambda, dt);
    s.pointerActive = damp(s.pointerActive, active ? 1 : 0, settings.activeLambda, dt);

    // Hover: pointer inside the (projected) stadium; a touch on the track or a drag counts too.
    const hitOk = P.has && this.clientToLocal(P.x, P.y, this.hit);
    const hx = this.hit.x;
    let over = false;
    if (active && hitOk) over = this.sdTrack(hx, this.hit.y) < PAD.hover;
    if (it && (it.dragging || it.type === 'touch')) over = true;
    const cursor: SwitchCursor = it?.dragging ? 'grabbing' : over || it ? 'pointer' : 'default';
    this.sw.setCursor(cursor);
    [s.hover, this.vel.hover] = ease01(s.hover, this.vel.hover, over ? 1 : 0, settings.hoverOmega, dt);

    // Keyboard focus-visible (the track draws the ring).
    const btn = this.sw.button;
    const focusVisible = document.activeElement === btn && (this.keyboardModality || matchesFocusVisible(btn));
    [s.focus, this.vel.focus] = ease01(s.focus, this.vel.focus, focusVisible ? 1 : 0, settings.focusOmega, dt);

    // Press: pointer down on the track, Space held, or a short pulse for press-less toggles.
    if (this.pulseUntil - f.time > PULSE_S * 2) this.pulseUntil = -Infinity; // clock was reset
    const pressing = !!it || this.spaceDown || f.time < this.pulseUntil;
    const target = pressing ? 1 : 0;
    const w = target > s.press ? settings.pressInOmega : settings.pressOutOmega;
    [s.press, this.vel.press] = ease01(s.press, this.vel.press, target, w, dt);

    // Magnetic lean: at rest the liquid knob leans a few px toward the pointer over the pill (more while pressed),
    // an affordance that it can be pulled. Inward leans only at full strength; never mid-transition or reduced.
    let lean = 0;
    const atRest = Math.abs(s.p - s.target) < 0.02 && !this.scrubPose;
    if (!s.reducedMotion && atRest && !it?.dragging && (over || it) && hitOk) {
      const dx = hx - this.ctx.layout.knobCenter.x;
      const dir = -Math.tanh(dx / 0.9); // + → toward the left (knob value up)
      const inward = s.knob < 0.5 ? dir > 0 : dir < 0;
      lean = dir * (it ? settings.pressLean : settings.hoverLean) * (inward ? 1 : 0.35);
    }
    [this.lean, this.leanVel] = critStep(this.lean, this.leanVel, lean, settings.leanOmega, dt);
  }

  private sanitize(): void {
    const s = this.s;
    if (!Number.isFinite(s.p)) {
      s.p = s.target;
      s.pVel = 0;
    }
    if (!Number.isFinite(s.pVel)) s.pVel = 0;
    if (!Number.isFinite(s.knob)) {
      s.knob = knobPose(s.p);
      s.knobVel = 0;
    }
    if (!Number.isFinite(s.knobVel)) s.knobVel = 0;
    s.p = clamp(s.p);
  }

  // ───────────────────────────── DOM / input ─────────────────────────────

  private bind(): void {
    const signal = this.ac.signal;
    const o = { signal };
    const passive = { signal, passive: true };
    const b = this.sw.button;
    b.addEventListener('pointerdown', (e) => this.onDown(e), o);
    b.addEventListener('pointermove', (e) => this.onMove(e), o);
    b.addEventListener('pointerup', (e) => this.onUp(e, false), o);
    b.addEventListener('pointercancel', (e) => this.onUp(e, true), o);
    b.addEventListener('lostpointercapture', (e) => {
      if (this.it && e.pointerId === this.it.id) this.onUp(e, true);
    }, o);
    b.addEventListener('click', (e) => this.onClick(e), o);
    b.addEventListener('keydown', (e) => this.onButtonKey(e, true), o);
    b.addEventListener('keyup', (e) => this.onButtonKey(e, false), o);
    b.addEventListener('blur', () => {
      this.spaceDown = false;
    }, o);
    b.addEventListener('contextmenu', (e) => e.preventDefault(), o);

    window.addEventListener('pointermove', (e) => this.trackPointer(e), passive);
    window.addEventListener('pointerdown', (e) => {
      this.keyboardModality = false;
      this.trackPointer(e);
    }, { signal, passive: true, capture: true });
    window.addEventListener('pointerup', (e) => this.onWindowUp(e), passive);
    window.addEventListener('pointercancel', (e) => this.onWindowUp(e), passive);
    document.addEventListener('pointerout', (e) => {
      if (!e.relatedTarget && e.pointerType !== 'touch') this.ptr.inside = false;
    }, passive);
    window.addEventListener('keydown', (e) => this.onWindowKey(e), o);
    window.addEventListener('blur', () => this.onBlur(), o);
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) this.onBlur();
    }, o);
    window.addEventListener('storage', (e) => this.onStorage(e), o);
    media('(prefers-color-scheme: light)')?.addEventListener('change', (e) => this.onSystemScheme(e.matches), o);
    media('(prefers-reduced-motion: reduce)')?.addEventListener('change', (e) => {
      this.s.reducedMotion = e.matches;
    }, o);
  }

  private trackPointer(e: PointerEvent): void {
    // Touch has no hover: it is "inside" only while down (pointermove for touch implies contact).
    this.ptr.inside = true;
    this.ptr.has = true;
    this.ptr.x = e.clientX;
    this.ptr.y = e.clientY;
  }

  private onWindowUp(e: PointerEvent): void {
    if (e.pointerType === 'touch') this.ptr.inside = false;
  }

  private onDown(e: PointerEvent): void {
    if (!e.isPrimary) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (this.it) this.abortInteraction();
    this.refreshRect();
    this.demo = false;
    if (!this.clientToLocal(e.clientX, e.clientY, this.hit)) return;
    const { x, y } = this.hit;
    if (this.sdTrack(x, y) > PAD.click) return; // bounding-box corners outside the pill
    const L = this.ctx.layout;
    const onKnob = sdRoundBox(x - L.knobCenter.x, y - L.knobCenter.y, L.knobSize.x / 2, L.knobSize.y / 2, L.knobRadius) < PAD.knob;
    this.it = {
      id: e.pointerId,
      type: e.pointerType,
      downX: e.clientX,
      downY: e.clientY,
      downT: e.timeStamp,
      lastX: e.clientX,
      lastY: e.clientY,
      onKnob,
      dragging: false,
      // The grab is anchored where the finger landed: once dragging, the knob stays exactly under it (no slip).
      grabOffset: knobLocalX(this.s.knob) - x,
      raw: this.s.knob,
      startTarget: this.s.target,
      samples: [],
    };
    try {
      this.sw.button.setPointerCapture(e.pointerId);
    } catch {
      /* synthetic events */
    }
  }

  private onMove(e: PointerEvent): void {
    const it = this.it;
    if (!it || e.pointerId !== it.id) return;
    it.lastX = e.clientX;
    it.lastY = e.clientY;
    if (!it.dragging) {
      if (!it.onKnob) return;
      if (Math.hypot(e.clientX - it.downX, e.clientY - it.downY) <= settings.dragSlopPx) return;
      this.beginDrag(it);
    }
    // Chrome dispatches pointermove once per frame; the coalesced events keep every raw sample for the flick estimate.
    const coalesced = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : [];
    for (const ce of coalesced.length ? coalesced : [e]) {
      if (!this.clientToLocal(ce.clientX, ce.clientY, this.hit)) continue;
      const k = this.knobFromX(this.hit.x + it.grabOffset);
      const last = it.samples[it.samples.length - 1];
      if (last && ce.timeStamp <= last.t) last.k = k;
      else it.samples.push({ t: ce.timeStamp, k });
    }
    if (this.clientToLocal(e.clientX, e.clientY, this.hit)) it.raw = this.knobFromX(this.hit.x + it.grabOffset);
    const cutoff = e.timeStamp - 250;
    while (it.samples.length > 2 && it.samples[0].t < cutoff) it.samples.shift();
  }

  private beginDrag(it: Interaction): void {
    const s = this.s;
    it.dragging = true;
    s.dragging = true;
    this.scrubPose = null;
    if (Math.abs(s.knobVel) > 0.25 && this.clientToLocal(it.lastX, it.lastY, this.hit)) {
      // Caught mid-flight: hold it where it is now (anchoring at pointerdown would yank it back).
      it.grabOffset = knobLocalX(s.knob) - this.hit.x;
      it.samples = [{ t: it.downT, k: s.knob }];
    } else {
      // At rest: keep the pointerdown anchor so the knob stays exactly under the finger (no slip by the slop).
      it.samples = this.clientToLocal(it.downX, it.downY, this.hit) ? [{ t: it.downT, k: this.knobFromX(this.hit.x + it.grabOffset) }] : [];
    }
    this.moving = true;
    this.sw.setDragging(true);
  }

  private onUp(e: PointerEvent, cancelled: boolean): void {
    if (!cancelled) this.lastPointerUpTs = e.timeStamp;
    const it = this.it;
    if (!it || e.pointerId !== it.id) return;
    this.it = null;
    this.releaseCapture(it.id);
    if (it.dragging) {
      this.finishDrag(it, cancelled ? 'nearest' : 'release', e.timeStamp);
      return;
    }
    if (cancelled) return;
    // Tap/click: toggle if released over the pill (moving off it cancels, like a native button).
    if (this.clientToLocal(e.clientX, e.clientY, this.hit) && this.sdTrack(this.hit.x, this.hit.y) < PAD.release) {
      this.toggle('pointer');
    }
  }

  private finishDrag(it: Interaction, mode: DragEnd, ts: number): void {
    const s = this.s;
    it.dragging = false;
    s.dragging = false;
    this.sw.setDragging(false);
    let target: Theme;
    if (mode === 'revert') target = it.startTarget;
    else {
      const v = mode === 'release' ? flickVelocity(it.samples, ts) : 0;
      const k = clamp(it.raw);
      if (Math.abs(v) >= settings.flickVelocity) target = v > 0 ? 1 : 0;
      else target = k + v * settings.flickProjection >= 0.5 ? 1 : 0;
      const last = it.samples[it.samples.length - 1];
      this.lastRelease = { mode, raw: it.raw, velocity: v, target, samples: it.samples.length, restMs: last ? ts - last.t : -1 };
    }
    if (s.reducedMotion) {
      s.pVel = 0;
      s.knobVel = 0;
    } else s.pVel = clamp(s.pVel, -MAX_RELEASE_PVEL, MAX_RELEASE_PVEL);
    this.moving = true;
    this.setTarget(target, { source: 'drag' });
  }

  /** End any pointer interaction without committing (the spring resumes toward the current target). */
  private abortInteraction(): void {
    const it = this.it;
    if (!it) return;
    this.it = null;
    this.releaseCapture(it.id);
    if (it.dragging) {
      it.dragging = false;
      this.s.dragging = false;
      this.sw.setDragging(false);
      this.moving = true;
    }
  }

  private releaseCapture(id: number): void {
    try {
      if (this.sw.button.hasPointerCapture(id)) this.sw.button.releasePointerCapture(id);
    } catch {
      /* already released */
    }
  }

  private onClick(e: MouseEvent): void {
    // Pointer clicks were handled on pointerup; keyboard (Space/Enter) and AT activation arrive with detail 0.
    if (e.detail > 0 && e.timeStamp - this.lastPointerUpTs < 1000) return;
    if (this.it) return;
    this.demo = false;
    this.toggle(e.detail === 0 ? 'keyboard' : 'pointer');
  }

  private onButtonKey(e: KeyboardEvent, down: boolean): void {
    if (e.key === ' ' || e.code === 'Space') {
      if (!down) this.spaceDown = false;
      else if (!e.repeat) this.spaceDown = true;
      return; // the native click (on keyup) toggles
    }
    if (!down) return;
    if (e.key === 'Enter') {
      if (e.repeat) e.preventDefault(); // one toggle per press
      return; // the native click toggles
    }
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      // The knob moves the way the arrow points: left = sun/light, right = moon/dark.
      e.preventDefault();
      if (e.repeat) return;
      this.demo = false;
      this.setTarget(e.key === 'ArrowLeft' ? 1 : 0, { source: 'keyboard' });
    }
  }

  private onWindowKey(e: KeyboardEvent): void {
    if (!MODIFIER_KEYS.has(e.key) && !e.metaKey && !e.ctrlKey && !e.altKey) this.keyboardModality = true;
    if (e.key === 'Escape' && this.it) {
      const it = this.it;
      this.it = null;
      this.releaseCapture(it.id);
      if (it.dragging) this.finishDrag(it, 'revert', e.timeStamp);
      return;
    }
    if (e.defaultPrevented || e.repeat || e.isComposing || e.metaKey || e.ctrlKey || e.altKey) return;
    if (!isShortcut(e)) return;
    // single-key shortcuts can be switched off (page chrome, WCAG 2.1.4): <html data-shortcuts="off">
    if (document.documentElement.dataset.shortcuts === 'off') return;
    if (isEditable(e.target) || isEditable(document.activeElement)) return;
    if (this.it) return;
    this.demo = false;
    this.toggle('shortcut');
  }

  private onBlur(): void {
    this.ptr.inside = false;
    this.spaceDown = false;
    const it = this.it;
    if (!it) return;
    this.it = null;
    this.releaseCapture(it.id);
    if (it.dragging) this.finishDrag(it, 'nearest', 0);
  }

  private onStorage(e: StorageEvent): void {
    if (this.ctx.capture) return;
    if (e.key !== null && e.key !== STORAGE_KEY) return;
    if (this.it?.dragging) return;
    // Another tab chose (or cleared the choice): follow it.
    this.setTarget(readStoredTheme() ?? systemTheme(), { source: 'storage' });
  }

  private onSystemScheme(light: boolean): void {
    if (this.ctx.capture || readStoredTheme() !== null) return; // the user's explicit choice wins
    if (this.it?.dragging) return;
    this.setTarget(light ? 1 : 0, { source: 'system' });
  }

  // ───────────────────────────── helpers ─────────────────────────────

  /** Initial theme: ?p (capture/explicit pose) wins; else the stored choice; else prefers-color-scheme. At rest. */
  private initTheme(): void {
    const s = this.s;
    const params = this.ctx.params;
    const num = (key: string): number | null => {
      const raw = params.get(key);
      return raw !== null && raw.trim() !== '' && Number.isFinite(Number(raw)) ? Number(raw) : null;
    };
    const reduced = media('(prefers-reduced-motion: reduce)');
    if (reduced) s.reducedMotion = reduced.matches;
    if (num('p') !== null || this.ctx.capture) return;
    const theme: Theme = readStoredTheme() ?? systemTheme();
    s.target = theme;
    s.p = theme;
    s.pVel = 0;
    s.knob = num('knob') ?? knobPose(theme);
    s.knobVel = 0;
  }

  private syncAria(): void {
    this.sw.setChecked(this.s.target === 0);
  }

  private placeSwitch(): void {
    const L = this.ctx.layout;
    const r = L.trackRectCss;
    if (!(r.w > 1 && r.h > 1)) return;
    const pad = clamp(PAD.click * L.cssPxPerUnit, 4, 24);
    this.sw.place(r.x - pad, r.y - pad, r.w + pad * 2, r.h + pad * 2);
  }

  private refreshRect(): void {
    const r = this.ctx.container.getBoundingClientRect();
    this.rect = { left: r.left, top: r.top, width: r.width || 1, height: r.height || 1 };
  }

  private sdTrack(x: number, y: number): number {
    const d = this.ctx.layout.dims;
    return sdRoundBox(x, y, d.trackW / 2, d.trackH / 2, d.trackR);
  }

  /** Knob position (0 = right … 1 = left) for a knob-centre x in toggle-local units. */
  private knobFromX(x: number): number {
    const T = this.ctx.layout.knobTravel;
    return (T - x) / (2 * T);
  }

  /** Client px → toggle-local point on the toggle plane (exact under tilt/lift/perspective). */
  private clientToLocal(cx: number, cy: number, out: { x: number; y: number }): boolean {
    const r = this.rect;
    const nx = ((cx - r.left) / r.width) * 2 - 1;
    const ny = 1 - ((cy - r.top) / r.height) * 2;
    const cam = this.ctx.cameras.main;
    const o = this.ro.setFromMatrixPosition(cam.matrixWorld);
    const d = this.rd.set(nx, ny, 0.5).unproject(cam);
    this.inv.copy(this.ctx.layout.matrix).invert();
    o.applyMatrix4(this.inv);
    d.applyMatrix4(this.inv).sub(o);
    if (Math.abs(d.z) < 1e-9) return false;
    const t = -o.z / d.z;
    if (!(t > 0)) return false;
    out.x = o.x + d.x * t;
    out.y = o.y + d.y * t;
    return Number.isFinite(out.x) && Number.isFinite(out.y);
  }

  private registerTweaks(): void {
    const add = (key: keyof typeof settings, min: number, max: number, step: number, label?: string): void => {
      this.ctx.tweaks.add({ folder: 'controller', target: settings, key, min, max, step, label });
    };
    add('dragOmega', 10, 90, 1, 'drag stiffness');
    add('dragZeta', 0.3, 1.2, 0.01, 'drag damping');
    add('rubberLimit', 0, 0.2, 0.005, 'rubber band');
    add('flickVelocity', 0.5, 6, 0.1, 'flick velocity');
    add('flickProjection', 0, 0.4, 0.01, 'flick projection');
    add('pressInOmega', 10, 140, 1, 'press in');
    add('pressOutOmega', 5, 80, 1, 'press out');
    add('hoverOmega', 2, 40, 1, 'hover ease');
    add('pointerLambda', 1, 20, 0.5, 'pointer smoothing');
    add('hoverLean', 0, 0.05, 0.001, 'hover lean');
    add('pressLean', 0, 0.08, 0.001, 'press lean');
  }
}

const create: ModuleFactory = async (ctx) => {
  const controller = new Controller(ctx);
  if (ctx.params.has('ctrlviz')) {
    try {
      const { createViz } = await import('./viz');
      controller.viz = createViz(ctx);
    } catch (err) {
      console.warn('[eclipse:controller] viz unavailable', err);
    }
  }
  return controller;
};

export default create;