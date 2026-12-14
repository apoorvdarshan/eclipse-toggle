import { bump, clamp, damp, smoothstep } from '../../core/util/math';
import { revealAt, type RevealSample } from './reveal';
import { socialNavHTML } from './social';
import { formatVisits, loadVisits, shareEclipse, sourceShareHTML } from './extras';

/** Everything the chrome needs per frame (the WebGL page and the CSS fallback both provide it). */
export interface ChromeFrame {
  /** Scene time (s) — deterministic in capture mode. */
  time: number;
  /** Seconds since the last frame (may be 0). */
  dt: number;
  /** Knob centre in screen uv (origin bottom-left). */
  knobU: number;
  knobV: number;
  /** Viewport width / height. */
  aspect: number;
  wave: number;
  energy: number;
  eclipse: number;
  flare: number;
  rays: number;
  /**
   * Optional measured background brightness behind each item (same order as the items, 0..1 perceptual, −1 = none)
   * and whether to use it (only while a transition is running). See lumaProbe.ts.
   */
  luma?: Float32Array | null;
  /** Darkest / brightest measured background behind each item (same encoding), when the probe provides them. */
  lumaMin?: Float32Array | null;
  lumaMax?: Float32Array | null;
  lumaLive?: boolean;
}

export interface ChromeOptions {
  /** Sound toggle (the WebGL page only; the CSS fallback has no audio). */
  mute?: { muted: boolean; onToggle: () => void } | null;
  /** Remember a dismissed hint across visits (off in capture runs, which must not depend on storage). */
  persistHint?: boolean;
  /** Keyboard-shortcuts switch (D / M on or off; WCAG 2.1.4). */
  shortcuts?: { enabled: boolean; onToggle: () => void } | null;
}

const HINT_KEY = 'eclipse-hint-seen';

function hintSeen(): boolean {
  try {
    return localStorage.getItem(HINT_KEY) === '1';
  } catch {
    return false;
  }
}

function rememberHint(): void {
  try {
    localStorage.setItem(HINT_KEY, '1');
  } catch {
    /* storage unavailable */
  }
}

/**
 * Tweakables. Text flips colour over [flipLo, flipHi] of the local light-front value: the satin mixes its two looks
 * in linear light, so the background crosses perceptual mid-grey early (≈0.2) — flipping there keeps contrast up.
 * With measured backgrounds the ink follows worst-case contrast instead: inkBias shifts the crossover (log contrast
 * ratio, > 0 favours light ink), inkWidth is the soft crossover width.
 */
export const CHROME_TUNING = { flipLo: 0.06, flipHi: 0.4, frontTint: 1, inkBias: 0, inkWidth: 0.3 };

/** Relative luminance of the two inks (CSS --ec-ink-light #1c1915 on light, --ec-ink-dark #efe6d8 on dark). */
const Y_DARK_INK = 0.0099;
const Y_LIGHT_INK = 0.799;

interface Item {
  el: HTMLElement;
  u: number;
  v: number;
  /** Element box in screen uv (origin bottom-left) and its height in CSS px. */
  u0: number;
  v0: number;
  u1: number;
  v1: number;
  hCss: number;
  s: number;
  f: number;
}

/** Bar heights of the sound glyph (viewBox units, centred on y = 12): a still waveform that collapses to dots muted. */
const BAR_H = [4.5, 10, 7, 3.5];
const BAR_X = [7.5, 10.5, 13.5, 16.5];
let uid = 0;

function markSVG(id: string): string {
  const rays = Array.from({ length: 8 }, (_, i) => {
    const a = (i * Math.PI) / 4;
    const c = Math.cos(a);
    const s = Math.sin(a);
    const f = (n: number): string => n.toFixed(2);
    return `<line x1="${f(12 + c * 7.3)}" y1="${f(12 + s * 7.3)}" x2="${f(12 + c * 9.9)}" y2="${f(12 + s * 9.9)}"/>`;
  }).join('');
  return `<svg class="ec-mark" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
  <defs><mask id="${id}" maskUnits="userSpaceOnUse" x="0" y="0" width="24" height="24">
    <rect width="24" height="24" fill="#fff"/><circle class="ec-mark__occ" cx="15.4" cy="9.3" r="6.9" fill="#000"/>
  </mask></defs>
  <g class="ec-mark__rays" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" opacity="0">${rays}</g>
  <circle class="ec-mark__ring" cx="12" cy="12" r="7.3" fill="none" stroke="currentColor" stroke-width="1.25" opacity="0"/>
  <circle class="ec-mark__body" cx="12" cy="12" r="6.6" fill="currentColor" mask="url(#${id})"/>
  <circle class="ec-mark__bead" cx="17.2" cy="7.8" r="1.55" fill="currentColor" opacity="0"/>
</svg>`;
}

function keysSVG(): string {
  return `<svg class="ec-keys__glyph" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><g stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" fill="none"><rect x="5.2" y="6.6" width="13.6" height="10.8" rx="2.6"/><path class="ec-keys__legend" d="M10.4 9.9v4.2h1.1a2.1 2.1 0 0 0 0-4.2z"/><line class="ec-keys__off" x1="4.2" y1="19.2" x2="19.8" y2="4.8"/></g></svg>`;
}

function soundSVG(): string {
  const bars = BAR_X.map((x, i) => `<line x1="${x}" x2="${x}" y1="${12 - BAR_H[i] / 2}" y2="${12 + BAR_H[i] / 2}"/>`).join('');
  return `<svg class="ec-sound__glyph" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><g stroke="currentColor" stroke-width="1.45" stroke-linecap="round" fill="none">${bars}</g></svg>`;
}

/**
 * Minimal typographic page chrome: wordmark (with a live micro-eclipse mark), sound toggle, interaction hint and a
 * Dark/Light status. Each element changes colour when the light front reaches it (CSS custom properties --s / --f).
 */
export class Chrome {
  /** Tail layer (tools, hint, status): after the switch in reading / Tab order. */
  readonly root: HTMLDivElement;
  /** Head layer (the h1 wordmark): before the switch in reading order. */
  readonly head: HTMLDivElement;
  readonly muteButton: HTMLButtonElement | null;
  readonly keysButton: HTMLButtonElement | null;
  private readonly live: HTMLElement;
  private liveTimer = 0;
  private readonly hint: HTMLElement;
  private readonly hintInner: HTMLElement;
  private readonly items: Item[] = [];
  private readonly sample: RevealSample = { t: 0, lead: 0, front: 0 };
  private readonly occ: SVGCircleElement;
  private readonly body: SVGCircleElement;
  private readonly ring: SVGCircleElement;
  private readonly bead: SVGCircleElement;
  private readonly rays: SVGGElement;
  private readonly bars: SVGLineElement[];
  private markKey = '';
  private barLevel = 1;
  private barKey = '';
  private muted = false;
  private hintDismissAt = -1;
  private hintAlpha = -1;
  private hintGone = false;
  private readonly persistHint: boolean;
  private readonly onMuteClick: (() => void) | null = null;
  private readonly onKeysClick: (() => void) | null = null;
  private readonly shareButton: HTMLButtonElement | null = null;
  private readonly onShareClick: (() => void) | null = null;
  private readonly visitsEl: HTMLElement | null = null;
  private shareTipTimer = 0;
  private soundItem: Item | null = null;
  private keysS = -1;
  private keysF = -1;

  constructor(container: HTMLElement, opts: ChromeOptions = {}) {
    const id = `ec-mark-mask-${++uid}`;
    // Two layers on the same frame: the heading comes before the switch (read first), the controls after it (the
    // switch stays the first Tab stop).
    const head = document.createElement('div');
    head.className = 'ec-chrome ec-chrome--head';
    head.innerHTML = `
<header class="ec-top">
  <div class="ec-brand">
    <h1 class="ec-wordmark ec-item">${markSVG(id)}<span class="ec-wordmark__text">Eclipse</span></h1>
    <p class="ec-visits ec-item" hidden></p>
  </div>
</header>`;
    container.insertBefore(head, container.firstChild);
    this.head = head;
    const root = document.createElement('div');
    root.className = 'ec-chrome';
    root.innerHTML = `
<div class="ec-tools">
  ${sourceShareHTML()}
  ${opts.shortcuts ? `<button class="ec-keys" type="button" aria-label="Keyboard shortcuts" aria-pressed="true">${keysSVG()}</button>` : ''}
  ${opts.mute ? `<button class="ec-sound ec-item" type="button" aria-label="Mute sound" aria-pressed="false" aria-keyshortcuts="M">${soundSVG()}</button>` : ''}
</div>
<footer class="ec-bottom">
  ${socialNavHTML()}
  <p class="ec-hint ec-item"><span class="ec-hint__inner"><span class="ec-hint__fine">Click, drag, or press <kbd>D</kbd></span><span class="ec-hint__nokeys">Click or drag to switch</span><span class="ec-hint__coarse">Tap or drag to switch</span></span></p>
  <p class="ec-status ec-item" aria-hidden="true"><span class="ec-status__words"><span class="ec-status__word ec-status__word--dark">Dark</span><span class="ec-status__word ec-status__word--light">Light</span></span></p>
</footer>
<p class="ec-sr" role="status" aria-live="polite"></p>`;
    container.appendChild(root);
    this.root = root;
    const q = <T extends Element>(sel: string): T => {
      const el = root.querySelector<T>(sel) ?? head.querySelector<T>(sel);
      if (!el) throw new Error(`[page] chrome element ${sel} missing`);
      return el;
    };
    this.live = q<HTMLElement>('.ec-sr');
    this.hint = q<HTMLElement>('.ec-hint');
    this.hintInner = q<HTMLElement>('.ec-hint__inner');
    this.occ = q<SVGCircleElement>('.ec-mark__occ');
    this.body = q<SVGCircleElement>('.ec-mark__body');
    this.ring = q<SVGCircleElement>('.ec-mark__ring');
    this.bead = q<SVGCircleElement>('.ec-mark__bead');
    this.rays = q<SVGGElement>('.ec-mark__rays');
    for (const el of [...head.querySelectorAll<HTMLElement>('.ec-item'), ...root.querySelectorAll<HTMLElement>('.ec-item')]) {
      const it: Item = { el, u: 0.5, v: 0.5, u0: 0.5, v0: 0.5, u1: 0.5, v1: 0.5, hCss: 12, s: -1, f: -1 };
      this.items.push(it);
      if (el.classList.contains('ec-sound')) this.soundItem = it;
    }
    this.persistHint = !!opts.persistHint;
    if (this.persistHint && hintSeen()) {
      // A returning visitor already knows how it works: no hint at all.
      this.hintGone = true;
      this.hint.hidden = true;
    }
    this.muteButton = root.querySelector<HTMLButtonElement>('.ec-sound');
    this.bars = this.muteButton ? [...this.muteButton.querySelectorAll<SVGLineElement>('line')] : [];
    if (this.muteButton && opts.mute) {
      const cb = opts.mute.onToggle;
      this.onMuteClick = () => cb();
      this.muteButton.addEventListener('click', this.onMuteClick);
      this.setMuted(opts.mute.muted, true);
    }
    this.shareButton = root.querySelector<HTMLButtonElement>('.ec-share');
    if (this.shareButton) {
      const btn = this.shareButton;
      this.onShareClick = () => {
        void shareEclipse().then((r) => {
          if (r === 'copied' || r === 'failed') {
            btn.classList.toggle('is-failed', r === 'failed');
            btn.classList.add('is-tip');
            window.clearTimeout(this.shareTipTimer);
            this.shareTipTimer = window.setTimeout(() => btn.classList.remove('is-tip'), 1800);
            this.announce(r === 'copied' ? 'Link copied' : 'Could not copy the link');
          }
        });
      };
      btn.addEventListener('click', this.onShareClick);
    }
    this.visitsEl = head.querySelector<HTMLElement>('.ec-visits');
    if (this.visitsEl) {
      const el = this.visitsEl;
      loadVisits((n) => {
        el.textContent = formatVisits(n);
        el.hidden = false;
        requestAnimationFrame(() => el.classList.add('is-in'));
      });
    }
    this.keysButton = root.querySelector<HTMLButtonElement>('.ec-keys');
    if (this.keysButton && opts.shortcuts) {
      const cb = opts.shortcuts.onToggle;
      this.onKeysClick = () => cb();
      this.keysButton.addEventListener('click', this.onKeysClick);
      this.setShortcuts(opts.shortcuts.enabled);
    }
  }

  /** Reflect the keyboard-shortcuts state (button, hint wording). */
  setShortcuts(enabled: boolean): void {
    this.hint.classList.toggle('is-nokeys', !enabled);
    const b = this.keysButton;
    if (!b) return;
    b.setAttribute('aria-pressed', String(enabled));
    b.title = enabled ? 'Keyboard shortcuts on (D, M)' : 'Keyboard shortcuts off';
    b.classList.toggle('is-off', !enabled);
  }

  /** Polite screen-reader announcement (theme changes the switch itself does not announce). */
  announce(text: string): void {
    const el = this.live;
    window.clearTimeout(this.liveTimer);
    el.textContent = '';
    // a fresh text node after a tick, so repeating the same words is announced again
    this.liveTimer = window.setTimeout(() => {
      el.textContent = text;
    }, 60);
  }

  /** Cache element centres in screen uv (call on resize / after fonts load). */
  measure(width: number, height: number): void {
    const c = this.root.getBoundingClientRect();
    const w = Math.max(1, width);
    const h = Math.max(1, height);
    for (const it of this.items) {
      const r = it.el.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) continue;
      const x = r.left - c.left;
      const y = r.top - c.top;
      it.u = (x + r.width / 2) / w;
      it.v = 1 - (y + r.height / 2) / h;
      it.u0 = x / w;
      it.u1 = (x + r.width) / w;
      it.v0 = 1 - (y + r.height) / h;
      it.v1 = 1 - y / h;
      it.hCss = r.height;
    }
  }

  /** Number of items whose colour can follow the light front (probe slots, in order). */
  get itemCount(): number {
    return this.items.length;
  }

  /** Item box (screen uv) + CSS height, for the luminance probe. */
  itemBox(i: number): { u0: number; v0: number; u1: number; v1: number; hCss: number } | null {
    const it = this.items[i];
    return it ? { u0: it.u0, v0: it.v0, u1: it.u1, v1: it.v1, hCss: it.hCss } : null;
  }

  setMuted(muted: boolean, instant = false): void {
    this.muted = muted;
    const b = this.muteButton;
    if (!b) return;
    b.setAttribute('aria-pressed', String(muted));
    b.title = muted ? 'Sound off (M)' : 'Sound on (M)';
    b.classList.toggle('is-muted', muted);
    if (instant) this.barLevel = muted ? 0 : 1;
  }

  /** True while a time-driven chrome animation (hint fade, sound glyph easing) is still running. */
  get animating(): boolean {
    return (this.hintDismissAt >= 0 && !this.hintGone) || (this.bars.length > 0 && this.barLevel !== (this.muted ? 0 : 1));
  }

  /** Fade the interaction hint out (first interaction). Driven by scene time so captures stay deterministic. */
  dismissHint(time: number): void {
    if (this.hintDismissAt >= 0 || this.hintGone) return;
    this.hintDismissAt = time;
    if (this.persistHint) rememberHint();
  }

  update(fr: ChromeFrame): void {
    this.updateColors(fr);
    this.updateMark(fr);
    this.updateBars(fr);
    this.updateHint(fr);
  }

  /**
   * Per-item ink: the light-front math says *when* the day reaches an element; while a transition runs, the measured
   * background brightness (if available) decides the exact flip so the text keeps its contrast over whatever the satin
   * is doing there (front light running ahead on a crest, a dark corner lagging) — bounded by the math so nothing
   * flips before the front arrives or stays light once the day has fully settled there.
   */
  updateColors(fr: ChromeFrame): void {
    const T = CHROME_TUNING;
    const live = !!fr.lumaLive;
    const Lmean = live ? fr.luma : null;
    const Lmin = live ? fr.lumaMin : null;
    const Lmax = live ? fr.lumaMax : null;
    for (let i = 0; i < this.items.length; i++) {
      const it = this.items[i];
      revealAt(it.u, it.v, fr.knobU, fr.knobV, fr.aspect, fr.wave, fr.energy, this.sample);
      const t = this.sample.t;
      let sv = smoothstep(T.flipLo, T.flipHi, t);
      const mean = Lmean && i < Lmean.length ? Lmean[i] : -1;
      const lo = Lmin && i < Lmin.length ? Lmin[i] : -1;
      const hi = Lmax && i < Lmax.length ? Lmax[i] : -1;
      if (mean >= 0 && lo >= 0 && hi >= 0) {
        // Contrast of each ink over what is really behind the element (v² ≈ display luminance), each weighed toward
        // its own failure case: light ink against the mean pulled halfway to the brightest patch, dark ink against the
        // mean pulled halfway to the darkest one. The light-front math still bounds it, so nothing flips before the
        // front can have arrived, and fully lit elements settle on the day ink.
        const vb = 0.5 * (mean + hi);
        const vd = 0.5 * (mean + lo);
        const cLight = (Y_LIGHT_INK + 0.05) / (vb * vb + 0.05);
        const cDark = (vd * vd + 0.05) / (Y_DARK_INK + 0.05);
        const x = Math.log(cDark / cLight) - T.inkBias;
        const lum = smoothstep(-T.inkWidth, T.inkWidth, x);
        // The satin brightens mostly with the global day ramp (only a share follows the front), so once the day is well
        // under way the measured background alone decides — the front math only guards the very start.
        const cap = Math.max(smoothstep(0, 0.2, this.sample.lead), smoothstep(0.05, 0.55, fr.wave));
        const floor = smoothstep(0.975, 1, t);
        sv = Math.max(Math.min(lum, cap), floor);
      }
      const s = Math.round(sv * 500) / 500;
      const f = Math.round(clamp(this.sample.front * T.frontTint) * 200) / 200;
      if (s !== it.s) {
        it.s = s;
        it.el.style.setProperty('--s', String(s));
      }
      if (f !== it.f) {
        it.f = f;
        it.el.style.setProperty('--f', String(f));
      }
    }
    // the keyboard-shortcuts button sits right beside the sound button: same ink
    const kb = this.keysButton;
    const si = this.soundItem;
    if (kb && si) {
      if (si.s !== this.keysS) {
        this.keysS = si.s;
        kb.style.setProperty('--s', String(si.s));
      }
      if (si.f !== this.keysF) {
        this.keysF = si.f;
        kb.style.setProperty('--f', String(si.f));
      }
    }
  }

  /** The wordmark's mark is a 16 px eclipse in sync with the hero: crescent → corona ring → diamond bead → sun. */
  private updateMark(fr: ChromeFrame): void {
    const e = clamp(fr.eclipse);
    let ox: number;
    let oy: number;
    if (e <= 0.5) {
      const k = 1 - e * 2;
      ox = 3.4 * k;
      oy = -2.7 * k;
    } else {
      const k = smoothstep(0.5, 1, e);
      ox = -10.8 * k;
      oy = 8.6 * k;
    }
    const rays = clamp(fr.rays);
    const ring = bump(e, 0.5, 0.1);
    const bead = clamp(fr.flare * 1.15);
    const r = 6.6 - 1.9 * rays;
    const key = `${ox.toFixed(2)}|${oy.toFixed(2)}|${ring.toFixed(2)}|${bead.toFixed(2)}|${rays.toFixed(2)}`;
    if (key === this.markKey) return;
    this.markKey = key;
    this.occ.setAttribute('cx', (12 + ox).toFixed(2));
    this.occ.setAttribute('cy', (12 + oy).toFixed(2));
    this.body.setAttribute('r', r.toFixed(2));
    this.ring.setAttribute('opacity', ring.toFixed(2));
    this.bead.setAttribute('opacity', bead.toFixed(2));
    this.rays.setAttribute('opacity', smoothstep(0.15, 0.85, rays).toFixed(2));
    const sc = 0.82 + 0.18 * rays;
    this.rays.setAttribute('transform', `translate(12 12) scale(${sc.toFixed(3)}) translate(-12 -12)`);
  }

  /** Sound glyph: bars collapse to dots when muted; they breathe very slightly while a transition plays. */
  private updateBars(fr: ChromeFrame): void {
    if (this.bars.length === 0) return;
    const target = this.muted ? 0 : 1;
    this.barLevel = damp(this.barLevel, target, 13, fr.dt);
    if (Math.abs(this.barLevel - target) < 0.004) this.barLevel = target;
    const live = this.muted ? 0 : fr.energy;
    let key = '';
    const hs: number[] = [];
    for (let i = 0; i < this.bars.length; i++) {
      const wob = live > 0.001 ? 1 + 0.3 * live * Math.sin(fr.time * (6.3 + i * 2.1) + i * 1.9) : 1;
      const h = Math.round(BAR_H[i] * this.barLevel * wob * 20) / 20;
      hs.push(h);
      key += h + '|';
    }
    if (key === this.barKey) return;
    this.barKey = key;
    for (let i = 0; i < this.bars.length; i++) {
      this.bars[i].setAttribute('y1', (12 - hs[i] / 2).toFixed(2));
      this.bars[i].setAttribute('y2', (12 + hs[i] / 2).toFixed(2));
    }
  }

  private updateHint(fr: ChromeFrame): void {
    if (this.hintGone || this.hintDismissAt < 0) return;
    const a = 1 - smoothstep(this.hintDismissAt, this.hintDismissAt + 0.9, fr.time);
    if (a === this.hintAlpha) return;
    this.hintAlpha = a;
    this.hintInner.style.opacity = a.toFixed(3);
    this.hintInner.style.transform = `translateY(${((1 - a) * 6).toFixed(2)}px)`;
    if (a <= 0) {
      this.hintGone = true;
      this.hint.hidden = true;
    }
  }

  dispose(): void {
    if (this.muteButton && this.onMuteClick) this.muteButton.removeEventListener('click', this.onMuteClick);
    if (this.keysButton && this.onKeysClick) this.keysButton.removeEventListener('click', this.onKeysClick);
    if (this.shareButton && this.onShareClick) this.shareButton.removeEventListener('click', this.onShareClick);
    window.clearTimeout(this.shareTipTimer);
    window.clearTimeout(this.liveTimer);
    this.root.remove();
    this.head.remove();
  }
}
