import type { FrameInfo, ModuleFactory, Theme } from '../../core/types';
import { Chrome, CHROME_TUNING, type ChromeFrame } from './chrome';
import { DocumentTheme } from './docTheme';
import { LumaProbe, PROBE_MAX } from './lumaProbe';
import { applyShortcuts, readShortcutsEnabled, shortcutsEnabled, writeShortcutsEnabled } from './shortcuts';

const MUTE_KEY = 'eclipse-muted';
/** Toggle sources that count as a first interaction (hides the hint). 'capture' only fires in capture runs. */
const INTERACTION_SOURCES = new Set(['pointer', 'keyboard', 'drag', 'shortcut', 'capture']);
/** Theme changes announced through the live region (the focused switch announces its own clicks / key presses). */
const ANNOUNCE_SOURCES = new Set(['shortcut', 'drag', 'system', 'storage']);

function readMuted(): boolean {
  try {
    const v = localStorage.getItem(MUTE_KEY);
    return v === '1' || v === 'true';
  } catch {
    return false;
  }
}

function writeMuted(muted: boolean): void {
  try {
    localStorage.setItem(MUTE_KEY, muted ? '1' : '0');
  } catch {
    /* storage unavailable (private mode / sandbox) — keep the in-memory state */
  }
}

function isEditable(t: EventTarget | null): boolean {
  if (!(t instanceof HTMLElement)) return false;
  return t.isContentEditable || t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT';
}

/**
 * page — the typographic shell around the toggle and the document's theme sync.
 * Output phase: reads state/channels/layout after every visual module ran, writes DOM only when values change.
 */
const create: ModuleFactory = (ctx) => {
  const { container, state } = ctx;
  const html = document.documentElement;
  if (ctx.capture) html.classList.add('ec-capture');
  container.classList.add('ec-page');

  const docTheme = new DocumentTheme();
  let shownMuted = readMuted();
  state.muted = shownMuted;

  const setMuted = (muted: boolean): void => {
    if (muted === state.muted && muted === shownMuted) return;
    state.muted = muted;
    ctx.events.emit('mute', { muted });
  };

  // Single-key shortcuts (D / M) can be switched off (WCAG 2.1.4); the choice persists outside captures.
  let keysOn = readShortcutsEnabled(!ctx.capture);
  applyShortcuts(keysOn);
  const setKeys = (on: boolean): void => {
    keysOn = on;
    applyShortcuts(on);
    chrome.setShortcuts(on);
    if (!ctx.capture) writeShortcutsEnabled(on);
    chrome.announce(on ? 'Keyboard shortcuts on' : 'Keyboard shortcuts off');
  };

  const chrome = new Chrome(container, {
    mute: { muted: shownMuted, onToggle: () => setMuted(!state.muted) },
    shortcuts: { enabled: keysOn, onToggle: () => setKeys(!keysOn) },
    persistHint: !ctx.capture,
  });
  applyShortcuts(keysOn); // the sound button exists now: sync its aria-keyshortcuts too

  let live = false;
  const goLive = (): void => {
    if (live) return;
    live = true;
    container.classList.add('is-live');
  };

  let lastTime = 0;
  const offs: Array<() => void> = [
    ctx.events.on('firstframe', goLive),
    ctx.events.on('toggle', ({ source, target }) => {
      if (INTERACTION_SOURCES.has(source) && (source !== 'capture' || ctx.capture)) chrome.dismissHint(lastTime);
      if (ANNOUNCE_SOURCES.has(source)) chrome.announce(target === 1 ? 'Light mode' : 'Dark mode');
    }),
    ctx.events.on('mute', ({ muted }) => {
      state.muted = muted;
      if (muted !== shownMuted) {
        shownMuted = muted;
        chrome.setMuted(muted);
        writeMuted(muted);
      }
    }),
  ];
  // No 'mute' event at start-up: the audio module reads state.muted, and treats an unmute event as a user gesture
  // (it unlocks Web Audio and plays a confirmation tick) — so events are only emitted from real clicks / key presses.

  const onKey = (e: KeyboardEvent): void => {
    if (e.repeat || e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented) return;
    if ((e.key === 'm' || e.key === 'M') && shortcutsEnabled() && !isEditable(e.target)) setMuted(!state.muted);
  };
  window.addEventListener('keydown', onKey);

  const frame: ChromeFrame = { time: 0, dt: 0, knobU: 0.5, knobV: 0.5, aspect: 1, wave: 0, energy: 0, eclipse: 0, flare: 0, rays: 0 };

  // Background luminance probe (GPU): keeps the chrome legible over whatever the satin does mid-transition.
  let probe: LumaProbe | null = null;
  try {
    // Capture mode reads synchronously inside the frame, so re-ink right away (the still is taken after this frame).
    probe = new LumaProbe(ctx.renderer, ctx.uniforms.tBackground, ctx.capture, () => {
      if (!probe) return;
      frame.luma = probe.values;
      frame.lumaMin = probe.mins;
      frame.lumaMax = probe.maxs;
      chrome.updateColors(frame);
    });
    ctx.addPostPass(probe.pass);
  } catch (err) {
    console.warn('[eclipse:page] luminance probe unavailable; using the light-front math only', err);
    probe = null;
  }
  const setProbeRects = (): void => {
    if (!probe) return;
    const bgPxPerCss = ctx.targets.bg.width / Math.max(1, ctx.size.width);
    const n = Math.min(PROBE_MAX, chrome.itemCount);
    for (let i = 0; i < n; i++) {
      const b = chrome.itemBox(i);
      if (!b) continue;
      // small glyph buttons: judge the satin right behind the glyph (the button box reaches past it into neighbouring folds)
      const wCss = (b.u1 - b.u0) * ctx.size.width;
      const k = wCss < 48 ? 0.25 : 0;
      const du = (b.u1 - b.u0) * k;
      probe.setRect(i, { u0: b.u0 + du, v0: b.v0, u1: b.u1 - du, v1: b.v1, lod: Math.log2(Math.max(2, b.hCss * (k ? 1.4 : 2.2) * bgPxPerCss)) });
    }
  };
  if (ctx.capture || ctx.debug) (window as unknown as { __pageProbe?: LumaProbe | null }).__pageProbe = probe;

  const measure = (): void => {
    chrome.measure(ctx.size.width, ctx.size.height);
    setProbeRects();
  };
  measure();
  document.fonts?.ready.then(measure).catch(() => undefined);

  const tuning = { ...CHROME_TUNING };
  const apply = (): void => {
    CHROME_TUNING.flipLo = tuning.flipLo;
    CHROME_TUNING.flipHi = Math.max(tuning.flipLo + 0.01, tuning.flipHi);
    CHROME_TUNING.frontTint = tuning.frontTint;
    CHROME_TUNING.inkBias = tuning.inkBias;
    CHROME_TUNING.inkWidth = Math.max(0.02, tuning.inkWidth);
  };
  ctx.tweaks.add({ folder: 'page', target: tuning, key: 'flipLo', label: 'text flip from', min: 0, max: 1, step: 0.01, onChange: apply });
  ctx.tweaks.add({ folder: 'page', target: tuning, key: 'flipHi', label: 'text flip to', min: 0, max: 1, step: 0.01, onChange: apply });
  ctx.tweaks.add({ folder: 'page', target: tuning, key: 'frontTint', label: 'front warmth', min: 0, max: 2, step: 0.01, onChange: apply });
  ctx.tweaks.add({ folder: 'page', target: tuning, key: 'inkBias', label: 'ink contrast bias', min: -1, max: 1, step: 0.01, onChange: apply });
  ctx.tweaks.add({ folder: 'page', target: tuning, key: 'inkWidth', label: 'ink crossover width', min: 0.02, max: 1, step: 0.01, onChange: apply });

  let wasMoving = false;

  return {
    name: 'page',
    phase: 'output',
    update(f: FrameInfo) {
      lastTime = f.time;
      // Safety net: reveal even if the firstframe event was missed.
      if (!live && f.frame > 3) goLive();
      if (state.muted !== shownMuted) {
        // Someone else (debug panel, audio) flipped state.muted without an event — reflect + persist it.
        shownMuted = state.muted;
        chrome.setMuted(shownMuted);
        writeMuted(shownMuted);
      }
      if (state.dragging) chrome.dismissHint(f.time);
      docTheme.setCommitted(state.target as Theme);
      docTheme.setMix(f.ch.theme);
      frame.time = f.time;
      frame.dt = f.dt;
      frame.knobU = f.layout.knobUV.x;
      frame.knobV = f.layout.knobUV.y;
      frame.aspect = f.size.aspect;
      frame.wave = f.ch.wave;
      frame.energy = f.ch.energy;
      frame.eclipse = f.ch.eclipse;
      frame.flare = f.ch.flare;
      frame.rays = f.ch.rays;
      // Probe only while the light is moving; stale readings are dropped when a new transition starts.
      const moving = f.ch.energy > 0.002 || (state.p > 0.0005 && state.p < 0.9995);
      if (probe) {
        if (moving && !wasMoving) probe.invalidate();
        probe.pass.enabled = moving && probe.ok;
        frame.luma = probe.reads > 0 ? probe.values : null;
        frame.lumaMin = probe.reads > 0 ? probe.mins : null;
        frame.lumaMax = probe.reads > 0 ? probe.maxs : null;
        frame.lumaLive = moving && probe.ok;
      }
      wasMoving = moving;
      chrome.update(frame);
    },
    resize() {
      measure();
    },
    dispose() {
      for (const off of offs) off();
      if (probe) {
        probe.pass.enabled = false;
        if (ctx.composer.passes.includes(probe.pass)) ctx.composer.removePass(probe.pass);
        probe.dispose();
        delete (window as unknown as { __pageProbe?: LumaProbe | null }).__pageProbe;
      }
      window.removeEventListener('keydown', onKey);
      chrome.dispose();
      container.classList.remove('ec-page', 'is-live');
    },
  };
};

export default create;
