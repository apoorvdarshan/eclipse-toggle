import type { AppContext, FrameInfo, Module, ModuleFactory } from '../../core/types';
import {
  DEFAULT_SETTINGS,
  EclipseAudioEngine,
  assetBuilder,
  type AudioFrame,
  type AudioSettings,
  type EngineAssets,
  type TriggerEvent,
} from './engine';

/**
 * Audio module (phase 'output'): quiet, premium glass-and-air sound design, fully synthesised with Web Audio.
 *
 * - The AudioContext is created/resumed lazily inside a real user gesture: a pointerdown on the switch, Space/Enter
 *   on it, the D shortcut, a 'toggle' from a gesture source, or unmuting. Nothing ever plays on load, in captures,
 *   or for 'capture' / 'system' / 'demo' / 'api' toggles unless a gesture already unlocked audio.
 * - Honours `state.muted` (≈50 ms ramp) and the hidden tab (duck + suspend); suspends after a quiet spell to save
 *   power and wakes again on the next transition or gesture.
 * - All triggers are derived from the shared choreography channels in `engine.ts`, so sound and picture agree.
 */

/** Toggle sources that carry a user gesture (allowed to create/resume the AudioContext). */
const GESTURE_SOURCES = new Set(['pointer', 'keyboard', 'drag', 'shortcut']);
/** Seconds of silence (after the reverb tail) before the context is suspended. */
const IDLE_SUSPEND_S = 5;
/** Most devices run at 48 kHz; assets are prebuilt for it in idle time (other rates build on unlock). */
const LIKELY_RATE = 48000;

type AudioContextCtor = typeof AudioContext;

/** Read-only snapshot for tests/debugging: `__app.ctx.modules.get('audio').inspect()`. */
export interface AudioInspect {
  created: boolean;
  state: string;
  muted: boolean;
  time: number;
  /** Main-thread time spent creating the context + engine inside the unlocking gesture (ms). */
  unlockMs: number;
  /** …of which constructing the AudioContext itself (browser/device cost). */
  contextMs: number;
  /** Whether idle-time prebuilt assets were ready at unlock. */
  prebuilt: boolean;
  triggers: TriggerEvent[];
}

function audioContextCtor(): AudioContextCtor | undefined {
  const w = window as unknown as { AudioContext?: AudioContextCtor; webkitAudioContext?: AudioContextCtor };
  return w.AudioContext ?? w.webkitAudioContext;
}

function isTextInput(el: EventTarget | null): boolean {
  if (!(el instanceof HTMLElement)) return false;
  return el.isContentEditable || el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement;
}

/** Safari: UI sounds should mix with the user's music and respect the silent switch. */
function preferAmbientSession(): void {
  const nav = navigator as Navigator & { audioSession?: { type: string } };
  try {
    if (nav.audioSession) nav.audioSession.type = 'ambient';
  } catch {
    /* not supported */
  }
}

const create: ModuleFactory = (ctx: AppContext): Module => {
  let ac: AudioContext | null = null;
  let engine: EclipseAudioEngine | null = null;
  let unlockMs = 0;
  let contextMs = 0;
  let usedPrebuilt = false;
  const triggers: TriggerEvent[] = [];
  const mod: Module & { inspect(): AudioInspect } = {
    name: 'audio',
    phase: 'output',
    inspect: () => ({
      created: !!ac,
      state: ac ? ac.state : 'none',
      muted: ctx.state.muted,
      time: ac ? ac.currentTime : 0,
      unlockMs,
      contextMs,
      prebuilt: usedPrebuilt,
      triggers: triggers.slice(),
    }),
  };
  // Captures are silent and deterministic: never touch Web Audio there.
  if (ctx.capture) return mod;
  const AC = audioContextCtor();
  if (!AC) return mod;

  const settings: AudioSettings = { ...DEFAULT_SETTINGS };
  let failed = false;
  let disposed = false;
  let prebuilt: EngineAssets | null = null;
  let resumePending = false;
  /** Scene time of the last resume request (a pending resume only counts as playable for a moment). */
  let resumeAt = -1e9;
  let suspendPending = false;
  let hideTimer = 0;
  let lastP = ctx.state.p;
  let lastPress = ctx.state.press;
  const frame: AudioFrame = {
    now: 0,
    dt: 0,
    p: 0,
    pan: 0,
    flare: 0,
    energy: 0,
    theme: 0,
    press: 0,
    dragging: false,
    reduced: false,
    canPlay: false,
  };

  /** Running, or a resume was just requested (sounds scheduled now play the moment it lands). Never queue sounds
   *  into a context that stays suspended — they would burst out later. */
  const canPlay = (): boolean => !!ac && (ac.state === 'running' || (resumePending && ctx.time() - resumeAt < 1));

  /** Resume. Inside a gesture always retry (iOS can leave an earlier, gesture-less attempt pending forever). */
  const resume = (fromGesture: boolean): void => {
    if (!ac || ac.state === 'running' || ac.state === 'closed' || document.hidden) return;
    if (resumePending && !fromGesture) return;
    resumePending = true;
    resumeAt = ctx.time();
    engine?.touch(ac.currentTime);
    ac.resume().then(
      () => {
        resumePending = false;
      },
      () => {
        resumePending = false;
      },
    );
  };

  /** Create (first time) and resume the context. Only call from a user gesture. */
  const unlock = (ignoreMute = false): boolean => {
    if (failed || (ctx.state.muted && !ignoreMute)) return false;
    if (!ac) {
      const t0 = performance.now();
      try {
        preferAmbientSession();
        ac = new AC({ latencyHint: 'interactive' });
        contextMs = performance.now() - t0;
        usedPrebuilt = !!prebuilt && prebuilt.sampleRate === ac.sampleRate;
        engine = new EclipseAudioEngine(ac, ac.destination, settings, { assets: prebuilt, deferReverb: true });
        engine.onTrigger = (e) => {
          triggers.push(e);
          if (triggers.length > 48) triggers.shift();
        };
        engine.touch(ac.currentTime);
        if (ctx.state.muted && !ignoreMute) engine.setMuted(true, ac.currentTime);
        unlockMs = performance.now() - t0;
      } catch (err) {
        failed = true;
        ac = null;
        engine = null;
        console.warn('[eclipse:audio] Web Audio unavailable; continuing silently.', err);
        return false;
      }
    }
    if (ac.state !== 'running') {
      resume(true);
      // Older WebKit only unlocks output once a source starts inside the gesture: one silent frame does it.
      try {
        const src = ac.createBufferSource();
        src.buffer = ac.createBuffer(1, 1, ac.sampleRate);
        src.connect(ac.destination);
        src.start();
      } catch {
        /* harmless */
      }
    }
    return true;
  };

  const onPointerDown = (e: PointerEvent): void => {
    if (!e.isPrimary) return;
    const el = e.target instanceof Element ? e.target : null;
    let hit = !!el?.closest('[role="switch"]');
    if (!hit) {
      const r = ctx.layout.trackRectCss;
      const box = ctx.container.getBoundingClientRect();
      const x = e.clientX - box.left;
      const y = e.clientY - box.top;
      hit = x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h;
    }
    if (hit) unlock();
  };

  const onKeyDown = (e: KeyboardEvent): void => {
    if (e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
    const active = document.activeElement;
    const onSwitch = active instanceof Element && active.getAttribute('role') === 'switch';
    if (((e.key === ' ' || e.key === 'Enter') && onSwitch) || ((e.key === 'd' || e.key === 'D') && !isTextInput(e.target))) unlock();
  };

  const onVisibility = (): void => {
    if (!ac || !engine) return;
    window.clearTimeout(hideTimer);
    if (document.hidden) {
      engine.setHidden(true, ac.currentTime);
      hideTimer = window.setTimeout(() => {
        if (document.hidden && ac && ac.state === 'running') ac.suspend().catch(() => undefined);
      }, 150);
    } else {
      engine.setHidden(false, ac.currentTime);
      // Resumed lazily on the next transition or gesture.
    }
  };

  const offToggle = ctx.events.on('toggle', ({ target, source }) => {
    if (GESTURE_SOURCES.has(source)) unlock();
    if (!engine || !ac || ctx.state.muted) return;
    if (source !== 'drag') engine.onToggle(target, ctx.state.p, ac.currentTime, canPlay(), ctx.state.reducedMotion);
  });

  const offMute = ctx.events.on('mute', ({ muted }) => {
    if (!muted) {
      // The unmute click is a gesture: unlock, then a quiet tick confirms sound is on.
      if (unlock(true) && engine && ac) {
        engine.setMuted(false, ac.currentTime);
        engine.tick(ac.currentTime + 0.03, 0.55);
      }
    } else if (engine && ac) {
      engine.setMuted(true, ac.currentTime);
    }
  });

  // Prebuild the noise + reverb buffers in idle slices after load, so the first gesture only wires up the graph.
  // Skipped while muted (the context may never be needed).
  if (!ctx.state.muted) {
    const builder = assetBuilder(LIKELY_RATE);
    const w = window as Window & { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number };
    const later = (fn: () => void): void => {
      if (w.requestIdleCallback) w.requestIdleCallback(fn, { timeout: 2000 });
      else window.setTimeout(fn, 50);
    };
    const work = (): void => {
      if (disposed || ac) return; // unlocked meanwhile: the engine built what it needed
      if (builder.step()) prebuilt = builder.result();
      else later(work);
    };
    later(work);
  }

  ctx.container.addEventListener('pointerdown', onPointerDown, { capture: true, passive: true });
  window.addEventListener('keydown', onKeyDown, { capture: true, passive: true });
  document.addEventListener('visibilitychange', onVisibility);

  const apply = (): void => {
    if (engine && ac) engine.applySettings(ac.currentTime);
  };
  ctx.tweaks.add({ folder: 'audio', target: settings, key: 'volume', min: 0, max: 2, step: 0.01, onChange: apply });
  ctx.tweaks.add({ folder: 'audio', target: settings, key: 'reverb', min: 0, max: 2, step: 0.01, onChange: apply });
  ctx.tweaks.add({ folder: 'audio', target: settings, key: 'air', min: 0, max: 2, step: 0.01 });
  ctx.tweaks.add({ folder: 'audio', target: settings, key: 'chime', min: 0, max: 2, step: 0.01 });
  ctx.tweaks.add({ folder: 'audio', target: settings, key: 'drag', min: 0, max: 2, step: 0.01 });
  ctx.tweaks.add({ folder: 'audio', target: settings, key: 'transpose', min: -7, max: 7, step: 1 });

  mod.update = (f: FrameInfo): void => {
    const s = f.state;
    if (!ac || !engine) {
      lastP = s.p;
      lastPress = s.press;
      return;
    }
    if (ac.state === 'closed') return;
    // Wake a suspended context when something is about to sound (sticky activation allows it once unlocked).
    const active = Math.abs(s.p - lastP) > 1e-5 || s.dragging || (s.press > lastPress && s.press > 0.02);
    if (active && ac.state !== 'running' && !s.muted) resume(false);
    lastP = s.p;
    lastPress = s.press;
    engine.setMuted(s.muted, ac.currentTime);

    frame.now = ac.currentTime;
    frame.dt = f.dt;
    frame.p = s.p;
    frame.pan = f.layout.knobTravel > 0 ? f.layout.knobCenter.x / f.layout.knobTravel : 0;
    frame.flare = f.ch.flare;
    frame.energy = f.ch.energy;
    frame.theme = f.ch.theme;
    frame.press = s.press;
    frame.dragging = s.dragging;
    frame.reduced = s.reducedMotion;
    frame.canPlay = canPlay();
    engine.update(frame);

    // Power: suspend after a quiet spell (resumed on the next transition or gesture).
    if (ac.state === 'running' && !suspendPending && !resumePending && engine.idle(ac.currentTime, IDLE_SUSPEND_S)) {
      suspendPending = true;
      ac.suspend().then(
        () => {
          suspendPending = false;
        },
        () => {
          suspendPending = false;
        },
      );
    }
  };

  mod.dispose = (): void => {
    disposed = true;
    offToggle();
    offMute();
    ctx.container.removeEventListener('pointerdown', onPointerDown, { capture: true });
    window.removeEventListener('keydown', onKeyDown, { capture: true });
    document.removeEventListener('visibilitychange', onVisibility);
    window.clearTimeout(hideTimer);
    engine?.dispose();
    ac?.close().catch(() => undefined);
    engine = null;
    ac = null;
  };

  return mod;
};

export default create;