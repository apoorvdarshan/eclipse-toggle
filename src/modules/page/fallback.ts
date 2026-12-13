import '../../styles/fallback.css';
import { computeChannels, createChannels, knobPose, TIMING } from '../../core/choreo';
import type { Channels, Theme, ToggleState } from '../../core/types';
import { bump, clamp, damp, lerp, smoothstep, spring } from '../../core/util/math';
import { Chrome, type ChromeFrame } from './chrome';
import { DocumentTheme } from './docTheme';
import { satinUrl } from './fallbackSatin';

/**
 * No-WebGL fallback: a pure DOM/CSS rendition of the toggle (glass pill, liquid knob, SVG moon → eclipse ring → sun),
 * driven by the same choreography (computeChannels / knobPose / TIMING) and spring as the WebGL page, with the same
 * accessibility, persistence and theme sync. The light front is a soft radial mask pouring out of the knob.
 * Default export is called by core (src/core/app.ts) when WebGL2 is unavailable or with ?nowebgl=1.
 */

const THEME_KEY = 'eclipse-theme';
/** Knob centre travel in toggle units — mirrors KNOB_TRAVEL in core/layout.ts (trackW/2 − inset − knobW/2). */
const TRAVEL = 0.91;
/** Light-front softness — mirrors `soft` in GLSL themeField(). */
const SOFT = 0.24;
const USER_SOURCES = new Set(['pointer', 'keyboard', 'drag', 'shortcut']);
/** Screen-space direction of the satin folds (lower-left → upper-right), y down. */
const FOLD = [0.92, -0.39] as const;

const f2 = (n: number): string => n.toFixed(2);

function readStoredTheme(): Theme | null {
  try {
    const v = localStorage.getItem(THEME_KEY);
    return v === 'light' ? 1 : v === 'dark' ? 0 : null;
  } catch {
    return null;
  }
}

function storeTheme(t: Theme): void {
  try {
    localStorage.setItem(THEME_KEY, t === 1 ? 'light' : 'dark');
  } catch {
    /* storage unavailable */
  }
}

function isEditable(t: EventTarget | null): boolean {
  if (!(t instanceof HTMLElement)) return false;
  return t.isContentEditable || t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT';
}

/** Inverse of knobPose (monotonic) by bisection — robust to curve changes in choreo.ts. */
function poseToP(k: number): number {
  const target = clamp(k);
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 26; i++) {
    const mid = (lo + hi) / 2;
    if (knobPose(mid) < target) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

/**
 * Alpha masks for the light front, rendered once into a canvas: a soft blob a little longer along the folds, with an
 * organic, wavy rim (so the day reads as light pouring out over the cloth, not as a spotlight disc), plus a thin band
 * at its rim for the warm low-sun edge. Blob units: 1 = front radius R; the bitmap spans ±EXTENT.
 */
const EXTENT = 1.25;
function frontMasks(): { fill: string; band: string } | null {
  const N = 320;
  const cv = document.createElement('canvas');
  cv.width = N;
  cv.height = N;
  const g = cv.getContext('2d');
  if (!g) return null;
  const fill = g.createImageData(N, N);
  const band = g.createImageData(N, N);
  const ang0 = Math.atan2(FOLD[1], FOLD[0]);
  const ca = Math.cos(ang0);
  const sa = Math.sin(ang0);
  for (let y = 0; y < N; y++) {
    for (let x = 0; x < N; x++) {
      const dx = (((x + 0.5) / N) * 2 - 1) * EXTENT;
      const dy = (((y + 0.5) / N) * 2 - 1) * EXTENT;
      const ax = dx * ca + dy * sa;
      const ay = -dx * sa + dy * ca;
      const a = Math.atan2(ay, ax);
      let d = Math.hypot(ax * 0.8, ay);
      const n = 0.016 * Math.sin(2 * a + 0.7) + 0.011 * Math.sin(3 * a + 2.3) + 0.007 * Math.sin(5 * a + 4.1);
      d += n * smoothstep(0.2, 0.8, d);
      const i = (y * N + x) * 4 + 3;
      const lit = 1 - smoothstep(0.42, 1.0, d);
      fill.data[i] = Math.round(lit * lit * (3 - 2 * lit) * 255);
      band.data[i] = Math.round(Math.exp(-(((d - 0.78) / 0.17) ** 2)) * 255);
    }
  }
  g.putImageData(fill, 0, 0);
  const fillUrl = cv.toDataURL('image/png');
  g.putImageData(band, 0, 0);
  const bandUrl = cv.toDataURL('image/png');
  return { fill: `url("${fillUrl}")`, band: `url("${bandUrl}")` };
}

/** Outline path of a crescent: disc R at the origin minus a disc r at (ox, oy). */
function crescentPath(R: number, ox: number, oy: number, r: number): string {
  const d = Math.hypot(ox, oy);
  const a = (R * R - r * r + d * d) / (2 * d);
  const h = Math.sqrt(Math.max(0, R * R - a * a));
  const px = (a * ox) / d;
  const py = (a * oy) / d;
  const nx = -oy / d;
  const ny = ox / d;
  const x1 = px + h * nx;
  const y1 = py + h * ny;
  const x2 = px - h * nx;
  const y2 = py - h * ny;
  return `M${f2(x1)},${f2(y1)} A${R},${R} 0 1 1 ${f2(x2)},${f2(y2)} A${r},${r} 0 0 0 ${f2(x1)},${f2(y1)} Z`;
}

function rayLines(n: number, r0: number, r1: number): string {
  let s = '';
  for (let i = 0; i < n; i++) {
    const a = (i * Math.PI * 2) / n;
    const c = Math.cos(a);
    const si = Math.sin(a);
    s += `<line x1="${f2(c * r0)}" y1="${f2(si * r0)}" x2="${f2(c * r1)}" y2="${f2(si * r1)}"/>`;
  }
  return s;
}

/* Knob glyph geometry (viewBox −60…60, ≈0.9 toggle units). */
const DISC_R = 27;
const OCC_R = 28.4;
const CRESCENT = [15, -11.5] as const;
const EXIT = [-0.8, 0.6] as const;
const SUN_R = 15.5;
const RAY_IN = 23;
const RAY_LEN = 7.5;
const BEAD_A = (-38 * Math.PI) / 180;

const TEMPLATE = `
<div class="fb-silk fb-silk--dark"></div>
<div class="fb-silk fb-silk--light"></div>
<div class="fb-glow"></div>
<div class="fb-front"></div>
<div class="fb-stage">
  <button class="fb-switch" type="button" role="switch" aria-checked="true" aria-label="Dark mode" aria-keyshortcuts="D">
    <span class="fb-track" aria-hidden="true">
      <svg class="fb-ico fb-ico--sun" viewBox="-12 -12 24 24" focusable="false"><g fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"><circle r="4.3"/>${rayLines(8, 6.9, 9.5)}</g></svg>
      <svg class="fb-ico fb-ico--moon" viewBox="-12 -12 24 24" focusable="false"><path fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round" d="${crescentPath(8.2, 4.6, -3.9, 7.2)}"/></svg>
    </span>
    <span class="fb-knob" aria-hidden="true">
      <span class="fb-knob__shade"></span>
      <svg class="fb-body" viewBox="-60 -60 120 120" focusable="false">
        <defs>
          <mask id="fb-occ-mask" maskUnits="userSpaceOnUse" x="-60" y="-60" width="120" height="120">
            <rect x="-60" y="-60" width="120" height="120" fill="#fff"/>
            <circle class="fb-occ" r="${OCC_R}" cx="${CRESCENT[0]}" cy="${CRESCENT[1]}" fill="#000"/>
          </mask>
          <radialGradient id="fb-corona-grad" r="0.5">
            <stop offset="0.5" stop-color="#ffd7a1" stop-opacity="0"/>
            <stop offset="0.56" stop-color="#ffe2b8" stop-opacity="0.8"/>
            <stop offset="0.7" stop-color="#ffd7a1" stop-opacity="0.22"/>
            <stop offset="1" stop-color="#ffd7a1" stop-opacity="0"/>
          </radialGradient>
        </defs>
        <circle class="fb-corona" r="56" fill="url(#fb-corona-grad)" opacity="0"/>
        <g class="fb-rays" stroke-linecap="round" stroke-width="3.3" opacity="0">${rayLines(8, RAY_IN, RAY_IN + RAY_LEN)}</g>
        <circle class="fb-disc" r="${DISC_R}" mask="url(#fb-occ-mask)"/>
        <circle class="fb-ring" r="${DISC_R + 0.6}" fill="none" stroke-width="1.7" opacity="0"/>
        <circle class="fb-bead" r="3.4" cx="${f2(Math.cos(BEAD_A) * (DISC_R + 0.6))}" cy="${f2(Math.sin(BEAD_A) * (DISC_R + 0.6))}" opacity="0"/>
      </svg>
    </span>
  </button>
</div>`;

interface HookTarget {
  ready?: boolean;
  render?: (o?: { p?: number; knob?: number; t?: number }) => Promise<void>;
  step?: (dt?: number, n?: number) => Promise<void>;
  toggle?: (source?: string) => void;
  release?: () => void;
  reset?: (theme: Theme) => void;
  setTime?: (t: number) => void;
  __ecFallback?: boolean;
}

const nextFrame = (): Promise<void> => new Promise((resolve) => requestAnimationFrame(() => resolve()));

class CssEclipse {
  private readonly params = new URLSearchParams(location.search);
  private readonly capture = this.params.has('capture');
  private readonly root: HTMLDivElement;
  private readonly sw: HTMLButtonElement;
  private readonly light: HTMLElement;
  private readonly occ: SVGCircleElement;
  private readonly disc: SVGCircleElement;
  private readonly ring: SVGCircleElement;
  private readonly bead: SVGCircleElement;
  private readonly corona: SVGCircleElement;
  private readonly rays: SVGGElement;
  private readonly rayEls: SVGLineElement[];
  private readonly chrome: Chrome;
  private readonly docTheme = new DocumentTheme();
  private readonly s: ToggleState;
  private readonly ch: Channels = createChannels();
  private readonly vars = new Map<string, string>();
  private readonly attrs = new WeakMap<Element, Map<string, string>>();
  private readonly frame: ChromeFrame = { time: 0, dt: 0, knobU: 0.5, knobV: 0.5, aspect: 1, wave: 0, energy: 0, eclipse: 0, flare: 0, rays: 0 };
  private time = 0;
  private raf = 0;
  private last = 0;
  private pressTarget = 0;
  private width = 1;
  private height = 1;
  private trackX = 0;
  private trackY = 0;
  private unit = 100;
  private scrubPose: { p: number; knob?: number } | null = null;
  private lightMode = '';
  private ariaChecked = '';
  private sunMode = -1;
  // drag
  private dragId = -1;
  private dragStartX = 0;
  private dragStartKnob = 0;
  private dragLastX = 0;
  private dragLastT = 0;
  private dragVel = 0;
  private suppressClick = false;

  constructor(private readonly container: HTMLElement) {
    const html = document.documentElement;
    if (this.capture) html.classList.add('ec-capture');
    const root = document.createElement('div');
    root.className = 'fb';
    root.innerHTML = TEMPLATE;
    container.appendChild(root);
    this.root = root;
    const q = <T extends Element>(sel: string): T => {
      const el = root.querySelector<T>(sel);
      if (!el) throw new Error(`[page/fallback] ${sel} missing`);
      return el;
    };
    q<HTMLElement>('.fb-silk--dark').style.backgroundImage = satinUrl('dark');
    this.light = q<HTMLElement>('.fb-silk--light');
    this.light.style.backgroundImage = satinUrl('light');
    const masks = frontMasks();
    if (masks) {
      this.light.style.setProperty('-webkit-mask-image', masks.fill);
      this.light.style.setProperty('mask-image', masks.fill);
      const front = q<HTMLElement>('.fb-front');
      front.style.setProperty('-webkit-mask-image', masks.band);
      front.style.setProperty('mask-image', masks.band);
    } else {
      root.classList.add('fb--plain-front');
    }
    this.sw = q<HTMLButtonElement>('.fb-switch');
    this.occ = q<SVGCircleElement>('.fb-occ');
    this.disc = q<SVGCircleElement>('.fb-disc');
    this.ring = q<SVGCircleElement>('.fb-ring');
    this.bead = q<SVGCircleElement>('.fb-bead');
    this.corona = q<SVGCircleElement>('.fb-corona');
    this.rays = q<SVGGElement>('.fb-rays');
    this.rayEls = [...this.rays.querySelectorAll<SVGLineElement>('line')];
    this.chrome = new Chrome(root, { mute: null });

    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    const pParam = this.params.get('p');
    const stored = readStoredTheme();
    const system: Theme = window.matchMedia?.('(prefers-color-scheme: light)').matches ? 1 : 0;
    const p0 = pParam !== null && pParam !== '' && Number.isFinite(Number(pParam)) ? clamp(Number(pParam)) : (stored ?? system);
    const tParam = this.params.get('t');
    if (tParam !== null && Number.isFinite(Number(tParam))) this.time = Number(tParam);
    this.s = {
      target: p0 >= 0.5 ? 1 : 0,
      p: p0,
      pVel: 0,
      knob: knobPose(p0),
      knobVel: 0,
      press: 0,
      hover: 0,
      focus: 0,
      dragging: false,
      pointer: { x: 0, y: 0 },
      pointerActive: 0,
      reducedMotion: reduced?.matches ?? false,
      muted: true,
    };
    reduced?.addEventListener?.('change', (e) => (this.s.reducedMotion = e.matches));
    window.matchMedia?.('(prefers-color-scheme: light)').addEventListener?.('change', (e) => {
      if (readStoredTheme() === null) this.setTarget(e.matches ? 1 : 0, 'system');
    });

    this.bind();
    this.measure();
    new ResizeObserver(() => {
      this.measure();
      this.apply(0);
    }).observe(container);
    this.apply(0);
    if (this.capture) root.classList.add('is-live');
    else requestAnimationFrame(() => root.classList.add('is-live'));
    this.patchHooks();
  }

  // ───────────────────────── interaction ─────────────────────────
  private bind(): void {
    const sw = this.sw;
    sw.addEventListener('click', (e) => {
      if (this.suppressClick) {
        this.suppressClick = false;
        return;
      }
      this.toggle(e.detail === 0 ? 'keyboard' : 'pointer');
    });
    sw.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || this.dragId !== -1) return;
      this.dragId = e.pointerId;
      this.dragStartX = this.dragLastX = e.clientX;
      this.dragLastT = e.timeStamp;
      this.dragStartKnob = this.s.knob;
      this.dragVel = 0;
      this.pressTarget = 1;
      sw.setPointerCapture?.(e.pointerId);
      this.wake();
    });
    sw.addEventListener('pointermove', (e) => {
      if (e.pointerId !== this.dragId) return;
      const dx = e.clientX - this.dragStartX;
      if (!this.s.dragging && Math.abs(dx) > 3) {
        this.s.dragging = true;
        this.root.classList.add('is-dragging');
        this.chrome.dismissHint(this.time);
      }
      if (!this.s.dragging) return;
      const raw = this.dragStartKnob - dx / (2 * TRAVEL * this.unit);
      const over = raw < 0 ? raw : raw > 1 ? raw - 1 : 0;
      const k = clamp(raw) + (over * 0.22) / (1 + Math.abs(over) * 2.5);
      const dt = Math.max(1e-3, (e.timeStamp - this.dragLastT) / 1000);
      const v = -(e.clientX - this.dragLastX) / (2 * TRAVEL * this.unit) / dt;
      this.dragVel = lerp(this.dragVel, v, 0.35);
      this.dragLastX = e.clientX;
      this.dragLastT = e.timeStamp;
      this.s.knobVel = this.s.reducedMotion ? 0 : this.dragVel;
      this.s.knob = k;
      this.s.p = poseToP(k);
      this.s.pVel = 0;
      this.wake();
    });
    const end = (e: PointerEvent): void => {
      if (e.pointerId !== this.dragId) return;
      this.dragId = -1;
      this.pressTarget = 0;
      if (this.s.dragging) {
        this.s.dragging = false;
        this.root.classList.remove('is-dragging');
        const t: Theme = Math.abs(this.dragVel) > 1.2 ? (this.dragVel > 0 ? 1 : 0) : this.s.knob > 0.5 ? 1 : 0;
        this.suppressClick = e.type === 'pointerup';
        if (this.s.reducedMotion) this.s.knobVel = 0;
        this.setTarget(t, 'drag', true);
      }
      this.wake();
    };
    sw.addEventListener('pointerup', end);
    sw.addEventListener('pointercancel', end);
    sw.addEventListener('keydown', (e) => {
      if (e.key === ' ' || e.key === 'Enter') {
        this.pressTarget = 1;
        this.wake();
      }
    });
    sw.addEventListener('keyup', () => {
      this.pressTarget = 0;
      this.wake();
    });
    sw.addEventListener('blur', () => {
      this.pressTarget = 0;
      this.wake();
    });
    window.addEventListener('keydown', (e) => {
      if (e.repeat || e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented) return;
      if ((e.key === 'd' || e.key === 'D') && !isEditable(e.target)) this.toggle('shortcut');
    });
  }

  toggle(source: string): void {
    this.setTarget(this.s.target === 1 ? 0 : 1, source);
  }

  setTarget(t: Theme, source: string, force = false, instant = false): void {
    const s = this.s;
    const changed = s.target !== t;
    s.target = t;
    if (instant) {
      s.p = t;
      s.pVel = 0;
      s.knob = knobPose(t);
      s.knobVel = 0;
    }
    if (changed || force) {
      if (USER_SOURCES.has(source)) {
        storeTheme(t);
        navigator.vibrate?.(8);
      }
      if (USER_SOURCES.has(source) || (this.capture && source === 'capture')) this.chrome.dismissHint(this.time);
    }
    this.wake();
  }

  // ───────────────────────── simulation ─────────────────────────
  private wake(): void {
    if (this.capture) {
      this.apply(0);
      return;
    }
    if (this.raf) return;
    this.last = 0;
    this.raf = requestAnimationFrame(this.tick);
  }

  private readonly tick = (now: number): void => {
    this.raf = 0;
    const dt = this.last ? clamp((now - this.last) / 1000, 0, 1 / 20) : 1 / 60;
    this.last = now;
    this.advance(dt);
    this.apply(dt);
    if (!this.settled()) this.raf = requestAnimationFrame(this.tick);
  };

  private settled(): boolean {
    const s = this.s;
    return (
      !s.dragging &&
      this.dragId === -1 &&
      s.p === s.target &&
      Math.abs(s.knob - knobPose(s.p)) < 1e-4 &&
      Math.abs(s.knobVel) < 1e-3 &&
      Math.abs(s.press - this.pressTarget) < 1e-3 &&
      !this.chrome.animating
    );
  }

  private advance(dt: number): void {
    const s = this.s;
    this.time += dt;
    s.press = damp(s.press, this.pressTarget, this.pressTarget > s.press ? 38 : 14, dt);
    if (this.scrubPose) {
      s.p = clamp(this.scrubPose.p);
      s.pVel = 0;
      s.knob = this.scrubPose.knob ?? knobPose(s.p);
      s.knobVel = 0;
      return;
    }
    if (s.dragging) return;
    const omega = s.reducedMotion ? TIMING.reducedOmega : TIMING.omega;
    [s.p, s.pVel] = spring(s.p, s.pVel, s.target, omega, 1, dt);
    if (Math.abs(s.p - s.target) < 1e-4 && Math.abs(s.pVel) < 1e-3) {
      s.p = s.target;
      s.pVel = 0;
    }
    s.p = clamp(s.p);
    [s.knob, s.knobVel] = spring(s.knob, s.knobVel, knobPose(s.p), TIMING.knobOmega, s.reducedMotion ? 1 : TIMING.knobZeta, dt);
    if (Math.abs(s.knob - knobPose(s.p)) < 1e-5 && Math.abs(s.knobVel) < 1e-4) {
      s.knob = knobPose(s.p);
      s.knobVel = 0;
    }
  }

  // ───────────────────────── rendering ─────────────────────────
  private measure(): void {
    const c = this.container.getBoundingClientRect();
    const r = this.sw.getBoundingClientRect();
    this.width = Math.max(1, c.width);
    this.height = Math.max(1, c.height);
    this.unit = Math.max(1, r.width / 4);
    this.trackX = r.left - c.left + r.width / 2;
    this.trackY = r.top - c.top + r.height / 2;
    this.chrome.measure(this.width, this.height);
  }

  private setVar(name: string, value: string): void {
    if (this.vars.get(name) === value) return;
    this.vars.set(name, value);
    this.root.style.setProperty(name, value);
  }

  private setAttr(el: Element, name: string, value: string): void {
    let m = this.attrs.get(el);
    if (!m) {
      m = new Map();
      this.attrs.set(el, m);
    }
    if (m.get(name) === value) return;
    m.set(name, value);
    el.setAttribute(name, value);
  }

  private apply(dt: number): void {
    const s = this.s;
    const ch = computeChannels(s, this.ch);
    const theme = ch.theme;

    // Liquid knob shape — mirrors core/knobShape.ts.
    const stretch = Math.min(Math.abs(s.knobVel) * 0.07, 0.26);
    const sx = 1 + stretch * 0.8 - s.press * 0.04;
    const sy = 1 - stretch * 0.3 - s.press * 0.06;
    const maxX = 2 - 0.06 - (1.94 * sx) / 2;
    const kx = clamp(lerp(TRAVEL, -TRAVEL, s.knob), -maxX, maxX);
    this.setVar('--th', theme.toFixed(3));
    this.setVar('--kx', kx.toFixed(4));
    this.setVar('--sx', sx.toFixed(4));
    this.setVar('--sy', sy.toFixed(4));
    this.setVar('--sv', smoothstep(1.0, 1.55, Math.abs(kx + TRAVEL)).toFixed(3));
    this.setVar('--mv', smoothstep(1.0, 1.55, Math.abs(kx - TRAVEL)).toFixed(3));

    // Celestial glyph: crescent → umbra slides over → corona ring + diamond bead → sun emerges, rays unfurl, cools to ink.
    const e = clamp(ch.eclipse);
    const sun = e > 0.5 ? 1 : 0;
    let ox: number;
    let oy: number;
    if (!sun) {
      const k = 1 - e * 2;
      ox = CRESCENT[0] * k;
      oy = CRESCENT[1] * k;
    } else {
      const k = smoothstep(0.5, 1, e);
      const dist = (DISC_R + OCC_R + 4) * k;
      ox = EXIT[0] * dist;
      oy = EXIT[1] * dist;
    }
    const rays = clamp(ch.rays);
    // The emerging sun is incandescent for a beat, then its disc cools to ink as daylight reaches the knob, while its
    // rays keep glowing gold until the world is lit (as in the reference at 3.0 s).
    const cool = smoothstep(0.015, 0.22, ch.wave);
    const coolRays = 1 - smoothstep(0.06, 0.55, ch.glow);
    this.setAttr(this.occ, 'cx', f2(ox));
    this.setAttr(this.occ, 'cy', f2(oy));
    this.setAttr(this.disc, 'r', f2(sun ? lerp(DISC_R, SUN_R, smoothstep(0, 1, rays)) : DISC_R));
    if (sun !== this.sunMode) {
      this.sunMode = sun;
      this.root.classList.toggle('is-sun', sun === 1);
    }
    const ringA = bump(e, 0.5, 0.11);
    this.setAttr(this.ring, 'opacity', f2(ringA));
    this.setAttr(this.corona, 'opacity', f2(ringA * 0.95 + ch.flare * 0.4));
    this.setAttr(this.bead, 'opacity', f2(clamp(ch.flare * 1.2)));
    const rIn = RAY_IN - (1 - rays) * 2;
    const rOut = rIn + RAY_LEN * smoothstep(0, 1, rays);
    for (let i = 0; i < this.rayEls.length; i++) {
      const a = (i * Math.PI) / 4 - (1 - rays) * 0.42;
      const c = Math.cos(a);
      const si = Math.sin(a);
      const el = this.rayEls[i];
      this.setAttr(el, 'x1', f2(c * rIn));
      this.setAttr(el, 'y1', f2(si * rIn));
      this.setAttr(el, 'x2', f2(c * rOut));
      this.setAttr(el, 'y2', f2(si * rOut));
    }
    this.setAttr(this.rays, 'opacity', f2(smoothstep(0.02, 0.3, rays)));
    this.setVar('--cool', cool.toFixed(3));
    this.setVar('--cool-rays', coolRays.toFixed(3));
    this.setVar('--glow', clamp(ch.glow * 1.1 + ch.flare * 0.6).toFixed(3));
    this.setVar('--shade', (bump(e, 0.5, 0.15) * (1 - theme * 0.85)).toFixed(3));

    // Light front: a soft disc centred on the knob, same radius law as themeField().
    const kpx = this.trackX + kx * this.unit;
    const kpy = this.trackY;
    const far = Math.hypot(Math.max(kpx, this.width - kpx), Math.max(kpy, this.height - kpy));
    const R = lerp(-0.02, 1 + SOFT + 0.15, ch.wave) * far;
    const soft = SOFT * far;
    const mode = ch.wave <= 0.0005 ? 'off' : R * 0.42 > far * 1.02 ? 'full' : 'mask';
    if (mode !== this.lightMode) {
      this.lightMode = mode;
      this.light.classList.toggle('is-off', mode === 'off');
      this.light.classList.toggle('is-full', mode === 'full');
    }
    this.setVar('--kpx', `${kpx.toFixed(1)}px`);
    this.setVar('--kpy', `${kpy.toFixed(1)}px`);
    if (mode === 'mask' || ch.energy > 0.001) {
      this.setVar('--r0', `${(R - soft).toFixed(1)}px`);
      this.setVar('--r1', `${(R - soft * 0.5).toFixed(1)}px`);
      this.setVar('--r2', `${R.toFixed(1)}px`);
      // Organic mask bitmap: blob radius R (px), bitmap spans ±EXTENT·R around the knob.
      const half = Math.max(0.5, R) * EXTENT;
      this.setVar('--ms', `${(half * 2).toFixed(1)}px`);
      this.setVar('--mx', `${(kpx - half).toFixed(1)}px`);
      this.setVar('--my', `${(kpy - half).toFixed(1)}px`);
    }
    this.setVar('--en', ch.energy.toFixed(3));

    const aria = s.target === 0 ? 'true' : 'false';
    if (aria !== this.ariaChecked) {
      this.ariaChecked = aria;
      this.sw.setAttribute('aria-checked', aria);
    }
    this.docTheme.setCommitted(s.target);
    this.docTheme.setMix(theme);

    const fr = this.frame;
    fr.time = this.time;
    fr.dt = dt;
    fr.knobU = kpx / this.width;
    fr.knobV = 1 - kpy / this.height;
    fr.aspect = this.width / this.height;
    fr.wave = ch.wave;
    fr.energy = ch.energy;
    fr.eclipse = ch.eclipse;
    fr.flare = ch.flare;
    fr.rays = ch.rays;
    this.chrome.update(fr);
  }

  // ───────────────────────── capture hooks ─────────────────────────
  /** Core installs inert window.__app hooks after calling us; wrap them so shot.mjs can pose/step the fallback. */
  private patchHooks(): void {
    const w = window as unknown as { __app?: HookTarget };
    let current: HookTarget | undefined = w.__app;
    const wrap = (h: HookTarget | undefined): HookTarget | undefined => {
      if (!h || h.__ecFallback) return h;
      h.__ecFallback = true;
      h.render = async (o = {}) => {
        if (o.t !== undefined) this.time = o.t;
        if (o.p !== undefined) {
          this.scrubPose = { p: clamp(o.p), knob: o.knob };
          this.s.p = clamp(o.p);
          this.s.pVel = 0;
          this.s.knob = o.knob ?? knobPose(this.s.p);
          this.s.knobVel = 0;
          this.s.target = this.s.p >= 0.5 ? 1 : 0;
        }
        this.apply(1 / 60);
        await nextFrame();
      };
      h.step = async (dt = 1 / 60, n = 1) => {
        this.scrubPose = null;
        for (let i = 0; i < n; i++) {
          this.advance(dt);
          this.apply(dt);
        }
        await nextFrame();
      };
      h.toggle = (source = 'capture') => this.toggle(source);
      h.release = () => {
        this.scrubPose = null;
      };
      h.reset = (theme: Theme) => {
        this.scrubPose = null;
        this.setTarget(theme, 'capture', false, true);
        this.time = 0;
        this.apply(0);
      };
      h.setTime = (t: number) => {
        this.time = t;
      };
      return h;
    };
    current = wrap(current);
    try {
      Object.defineProperty(window, '__app', {
        configurable: true,
        enumerable: true,
        get: () => current,
        set: (v: HookTarget) => {
          current = wrap(v);
        },
      });
    } catch {
      queueMicrotask(() => wrap(w.__app));
    }
  }
}

export default function startFallback(container: HTMLElement): void {
  new CssEclipse(container);
}
