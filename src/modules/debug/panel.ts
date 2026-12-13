import GUI from 'lil-gui';
import type { Controller } from 'lil-gui';
import type { Object3D } from 'three';
import type { Pass } from 'three/addons/postprocessing/Pass.js';
import type { AppContext, FrameInfo, Module, Theme } from '../../core/types';
import type { TweakEntry, TweakSnapshot } from '../../core/tweaks';
import { CURVES, TIMING } from '../../core/choreo';
import { CHANNEL_STYLE } from './style';
import { CurvePlot } from './plot';
import { BeatTracker } from './beats';
import { formatBeats, predictBeats } from './sim';
import { installTimeScale } from './timescale';
import { useDebugStyles } from './css';

type Rec = Record<string, unknown>;
const REMEMBER_FLAG = 'eclipse-debug-remember';
const REMEMBER_DATA = 'eclipse-debug-tweaks';

const isColorLike = (v: unknown): v is { isColor: true; getHexString(): string; set(s: string): unknown } =>
  typeof v === 'object' && v !== null && (v as Rec).isColor === true && typeof (v as Rec).getHexString === 'function';
const isVectorLike = (v: unknown): v is Rec & { x: number; y: number } =>
  typeof v === 'object' && v !== null && typeof (v as Rec).x === 'number' && typeof (v as Rec).y === 'number';

const FOLDER_TITLES: Record<string, string> = { choreo: 'Choreography' };
const prettyFolder = (s: string): string => FOLDER_TITLES[s] ?? s.charAt(0).toUpperCase() + s.slice(1);

/** Choreography tunables exposed in the panel (registered in ctx.tweaks so "Copy settings" exports them). */
const CHOREO_TWEAKS: Array<{ folder: string; target: Rec; key: string; min: number; max: number; step: number; label?: string }> = [
  { folder: 'choreo/pace', target: TIMING, key: 'paceGlide', min: 0.3, max: 4, step: 0.01, label: 'glide (p/s)' },
  { folder: 'choreo/pace', target: TIMING, key: 'paceHold', min: 0.05, max: 1.5, step: 0.005, label: 'hold (p/s)' },
  { folder: 'choreo/pace', target: TIMING, key: 'paceOut', min: 0.3, max: 4, step: 0.01, label: 'light (p/s)' },
  { folder: 'choreo/pace', target: CURVES, key: 'holdFrom', min: 0.2, max: 0.6, step: 0.001, label: 'hold from (p)' },
  { folder: 'choreo/pace', target: CURVES, key: 'holdTo', min: 0.3, max: 0.7, step: 0.001, label: 'hold to (p)' },
  { folder: 'choreo/pace', target: TIMING, key: 'holdEaseIn', min: 0.005, max: 0.3, step: 0.001, label: 'ease into hold' },
  { folder: 'choreo/pace', target: TIMING, key: 'holdEaseOut', min: 0.005, max: 0.3, step: 0.001, label: 'ease out of hold' },
  { folder: 'choreo/pace', target: TIMING, key: 'accel', min: 2, max: 60, step: 0.5, label: 'servo rate' },
  { folder: 'choreo/pace', target: TIMING, key: 'maxAccel', min: 2, max: 80, step: 0.5, label: 'max accel' },
  { folder: 'choreo/pace', target: TIMING, key: 'paceLead', min: 0, max: 0.2, step: 0.005, label: 'pace look-ahead s' },
  { folder: 'choreo/pace', target: TIMING, key: 'landOmega', min: 1, max: 20, step: 0.1, label: 'landing ω' },
  { folder: 'choreo/timing', target: TIMING, key: 'knobOmega', min: 6, max: 40, step: 0.5, label: 'knob ω' },
  { folder: 'choreo/timing', target: TIMING, key: 'knobZeta', min: 0.2, max: 1.2, step: 0.01, label: 'knob ζ' },
  { folder: 'choreo/timing', target: TIMING, key: 'knobLead', min: 0, max: 0.2, step: 0.005, label: 'knob lead s' },
  { folder: 'choreo/timing', target: TIMING, key: 'reducedOmega', min: 4, max: 30, step: 0.5, label: 'reduced ω' },
  { folder: 'choreo/timing', target: TIMING, key: 'omega', min: 1, max: 8, step: 0.05, label: 'fallback p spring ω' },
  { folder: 'choreo/timing', target: TIMING, key: 'demoHold', min: 0.5, max: 6, step: 0.1, label: 'demo hold s' },
  { folder: 'choreo/knob', target: CURVES, key: 'knobStart', min: 0, max: 0.3, step: 0.001 },
  { folder: 'choreo/knob', target: CURVES, key: 'knobEnd', min: 0.7, max: 1, step: 0.001 },
  { folder: 'choreo/knob', target: CURVES, key: 'knobCentre', min: 0.2, max: 0.8, step: 0.001 },
  { folder: 'choreo/knob', target: CURVES, key: 'knobHold', min: 0, max: 0.9, step: 0.01 },
  { folder: 'choreo/knob', target: CURVES, key: 'knobEdge', min: 0, max: 2, step: 0.01 },
  { folder: 'choreo/eclipse', target: CURVES, key: 'umbraStart', min: 0, max: 0.4, step: 0.001 },
  { folder: 'choreo/eclipse', target: CURVES, key: 'ringSet', min: 0.2, max: 0.6, step: 0.001, label: 'ring set (hairline)' },
  { folder: 'choreo/eclipse', target: CURVES, key: 'totalityStart', min: 0.2, max: 0.6, step: 0.001 },
  { folder: 'choreo/eclipse', target: CURVES, key: 'totalityEnd', min: 0.3, max: 0.7, step: 0.001 },
  { folder: 'choreo/eclipse', target: CURVES, key: 'sunFull', min: 0.5, max: 1, step: 0.001 },
  { folder: 'choreo/flare', target: CURVES, key: 'flareP', min: 0.3, max: 0.7, step: 0.001 },
  { folder: 'choreo/flare', target: CURVES, key: 'flareRise', min: 0.002, max: 0.15, step: 0.0005 },
  { folder: 'choreo/flare', target: CURVES, key: 'flareFall', min: 0.005, max: 0.2, step: 0.001 },
  { folder: 'choreo/flare', target: CURVES, key: 'flareBeads', min: 0.001, max: 0.15, step: 0.001, label: 'beads span' },
  { folder: 'choreo/flare', target: CURVES, key: 'flareBeadsLevel', min: 0, max: 0.9, step: 0.01, label: 'beads level' },
  { folder: 'choreo/flare', target: CURVES, key: 'flareReduced', min: 0, max: 1, step: 0.01 },
  { folder: 'choreo/light', target: CURVES, key: 'waveStart', min: 0.3, max: 0.8, step: 0.001 },
  { folder: 'choreo/light', target: CURVES, key: 'waveEnd', min: 0.7, max: 1, step: 0.001 },
  { folder: 'choreo/light', target: CURVES, key: 'waveEaseIn', min: 0.01, max: 0.6, step: 0.005 },
  { folder: 'choreo/light', target: CURVES, key: 'waveBurst', min: 0, max: 1, step: 0.01 },
  { folder: 'choreo/light', target: CURVES, key: 'waveTail', min: 0.2, max: 1, step: 0.01 },
  { folder: 'choreo/pace', target: TIMING, key: 'landEngage', min: 0.5, max: 1.5, step: 0.01, label: 'landing engage' },
  { folder: 'choreo/light', target: CURVES, key: 'themeFrom', min: 0, max: 0.8, step: 0.005 },
  { folder: 'choreo/light', target: CURVES, key: 'themeTo', min: 0.1, max: 1, step: 0.005 },
  { folder: 'choreo/sun · stars', target: CURVES, key: 'raysStart', min: 0.3, max: 0.95, step: 0.001 },
  { folder: 'choreo/sun · stars', target: CURVES, key: 'raysEnd', min: 0.4, max: 1, step: 0.001 },
  { folder: 'choreo/sun · stars', target: CURVES, key: 'glowFrom', min: 0, max: 0.6, step: 0.001 },
  { folder: 'choreo/sun · stars', target: CURVES, key: 'glowTo', min: 0.1, max: 0.8, step: 0.001 },
  { folder: 'choreo/sun · stars', target: CURVES, key: 'glowCoolFrom', min: 0, max: 1, step: 0.005 },
  { folder: 'choreo/sun · stars', target: CURVES, key: 'glowCoolPow', min: 0.5, max: 8, step: 0.05 },
  { folder: 'choreo/sun · stars', target: CURVES, key: 'starsFrom', min: 0, max: 1, step: 0.005 },
  { folder: 'choreo/sun · stars', target: CURVES, key: 'starsTo', min: 0, max: 1, step: 0.005 },
  { folder: 'choreo/sun · stars', target: CURVES, key: 'energyPow', min: 0.2, max: 2, step: 0.01 },
];

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall through to the legacy path */
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

function storageGet(key: string): string | null {
  try {
    return sessionStorage.getItem(key);
  } catch {
    return null;
  }
}
function storageSet(key: string, value: string | null): void {
  try {
    if (value === null) sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, value);
  } catch {
    /* storage unavailable */
  }
}

/* ------------------------------------------------------------------------------------------------ readouts */

interface Cell {
  val: HTMLElement;
  bar?: HTMLElement;
  last: string;
  lastW: string;
  signed: boolean;
}

class Readouts {
  readonly el: HTMLDivElement;
  private readonly cells = new Map<string, Cell>();
  private readonly beatsEl: HTMLDivElement;
  private readonly infoEl: HTMLDivElement;
  private lastBeats = '';
  private lastInfo = '';

  constructor() {
    this.el = document.createElement('div');
    this.el.className = 'ed-readouts';
    this.infoEl = document.createElement('div');
    this.infoEl.className = 'ed-k';
    this.el.appendChild(this.infoEl);
    this.section('state');
    const g1 = this.grid();
    this.row(g1, 'target', 'target');
    this.row(g1, 'p', 'p', '#ffffff');
    this.row(g1, 'pVel', 'p vel', '#ffffff', true);
    this.row(g1, 'knob', 'knob', '#c9c3ba');
    this.row(g1, 'knobVel', 'knob vel', '#c9c3ba', true);
    this.row(g1, 'press', 'press');
    this.row(g1, 'hover', 'hover');
    this.row(g1, 'focus', 'focus');
    this.row(g1, 'pointerActive', 'pointer');
    this.row(g1, 'flags', 'flags');
    this.section('channels');
    const g2 = this.grid();
    for (const st of CHANNEL_STYLE) if (st.key !== 'knob') this.row(g2, st.key, st.label, st.color);
    this.section('beats · s after click');
    this.beatsEl = document.createElement('div');
    this.beatsEl.className = 'ed-beats';
    this.el.appendChild(this.beatsEl);
  }

  private section(title: string): void {
    const d = document.createElement('div');
    d.className = 'ed-section';
    d.textContent = title;
    this.el.appendChild(d);
  }

  private grid(): HTMLDivElement {
    const g = document.createElement('div');
    g.className = 'ed-grid';
    this.el.appendChild(g);
    return g;
  }

  private row(grid: HTMLElement, key: string, label: string, color?: string, signed = false): void {
    const k = document.createElement('div');
    k.className = 'ed-k';
    k.textContent = label;
    const barWrap = document.createElement('div');
    let bar: HTMLElement | undefined;
    if (key !== 'target' && key !== 'flags') {
      barWrap.className = signed ? 'ed-bar ed-signed' : 'ed-bar';
      bar = document.createElement('i');
      if (color) bar.style.background = color;
      barWrap.appendChild(bar);
    }
    const v = document.createElement('div');
    v.className = 'ed-v';
    grid.append(k, barWrap, v);
    this.cells.set(key, { val: v, bar, last: '', lastW: '', signed });
  }

  /** frac: 0..1 for bars, −1..1 for signed bars. */
  set(key: string, text: string, frac = 0): void {
    const c = this.cells.get(key);
    if (!c) return;
    if (text !== c.last) {
      c.val.textContent = text;
      c.last = text;
    }
    if (!c.bar) return;
    const f = Math.max(-1, Math.min(1, frac));
    let w: string;
    if (c.signed) {
      w = `${(Math.abs(f) * 50).toFixed(1)}%|${f < 0 ? 'l' : 'r'}`;
      if (w !== c.lastW) {
        c.bar.style.width = `${(Math.abs(f) * 50).toFixed(1)}%`;
        c.bar.style.left = f < 0 ? `${(50 - Math.abs(f) * 50).toFixed(1)}%` : '50%';
        c.lastW = w;
      }
    } else {
      w = `${(Math.max(0, f) * 100).toFixed(1)}%`;
      if (w !== c.lastW) {
        c.bar.style.width = w;
        c.lastW = w;
      }
    }
  }

  setBeats(html: string): void {
    if (html === this.lastBeats) return;
    this.lastBeats = html;
    this.beatsEl.innerHTML = html;
  }

  setInfo(text: string): void {
    if (text === this.lastInfo) return;
    this.lastInfo = text;
    this.infoEl.textContent = text;
  }
}

/* ------------------------------------------------------------------------------------------------ panel */

export function createDebugPanel(ctx: AppContext): Module {
  const releaseStyles = useDebugStyles();
  const offs: Array<() => void> = [];
  const host = document.body;

  const root = document.createElement('div');
  root.className = 'eclipse-debug';
  host.appendChild(root);
  const gui = new GUI({ container: root, title: 'Eclipse · debug', width: 300 });

  const toastEl = document.createElement('div');
  toastEl.className = 'eclipse-debug-toast';
  host.appendChild(toastEl);
  let toastTimer = 0;
  const toast = (msg: string) => {
    toastEl.textContent = msg;
    toastEl.classList.add('ed-show');
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => toastEl.classList.remove('ed-show'), 1800);
  };

  const plot = new CurvePlot(host);
  const beats = new BeatTracker(ctx);
  const timeScale = installTimeScale(ctx);

  /* ---------------------------------------------------------------- Timeline */
  const tl = {
    p: ctx.state.p,
    hold: false,
    timeScale: 1,
    loop: false,
  };
  let pendingTarget: Theme | null = null;
  let pendingFrames = 0;
  let loopAt = -1;

  const fTimeline = gui.addFolder('Timeline');
  const scrub = (p: number) => {
    tl.p = Math.min(1, Math.max(0, p));
    tl.hold = true;
    pendingTarget = null;
    ctx.api.scrub({ p: tl.p });
    holdCtrl.updateDisplay();
    pCtrl.updateDisplay();
  };
  const release = () => {
    tl.hold = false;
    ctx.api.scrub(null);
    holdCtrl.updateDisplay();
  };
  const pCtrl = fTimeline
    .add(tl, 'p', 0, 1, 0.001)
    .name('scrub p')
    .decimals(3)
    .onChange((v: number) => scrub(v));
  const holdCtrl = fTimeline
    .add(tl, 'hold')
    .name('hold pose')
    .onChange((v: boolean) => (v ? scrub(tl.p) : release()));

  const buttonRow = (folder: GUI, buttons: Array<[string, () => void, string?]>): HTMLButtonElement[] => {
    const row = document.createElement('div');
    row.className = 'ed-row';
    const els = buttons.map(([label, fn, title]) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = label;
      if (title) b.title = title;
      b.addEventListener('click', (e) => {
        e.preventDefault();
        fn();
      });
      row.appendChild(b);
      return b;
    });
    folder.$children.appendChild(row);
    return els;
  };
  const go = (t: Theme) => {
    release();
    ctx.api.setTarget(t, { source: 'debug' });
  };
  const replay = (to: Theme) => {
    release();
    ctx.api.setTarget(to === 1 ? 0 : 1, { instant: true, source: 'debug' });
    pendingTarget = to;
    pendingFrames = 0;
  };
  buttonRow(fTimeline, [
    ['◀ dark', () => go(0), 'Animate to dark'],
    ['toggle', () => (release(), ctx.api.toggle('debug')), 'Toggle (same as D)'],
    ['light ▶', () => go(1), 'Animate to light'],
    ['release', () => release(), 'Release the scrub hold'],
  ]);
  const [, , loopBtn] = buttonRow(fTimeline, [
    ['replay → light', () => replay(1), 'Jump to dark, then play dark → light'],
    ['replay → dark', () => replay(0), 'Jump to light, then play light → dark'],
    ['loop', () => setLoop(!tl.loop), 'Keep toggling (demo loop)'],
  ]);
  const setLoop = (v: boolean) => {
    tl.loop = v;
    loopBtn.classList.toggle('ed-on', v);
    if (v && Math.abs(ctx.state.p - ctx.state.target) < 0.002) loopAt = ctx.time() + TIMING.demoHold;
  };
  offs.push(
    ctx.events.on('settle', () => {
      if (tl.loop) loopAt = ctx.time() + TIMING.demoHold;
    }),
  );

  if (timeScale.active) {
    const tsCtrl = fTimeline
      .add(tl, 'timeScale', 0, 2, 0.01)
      .name('time scale')
      .decimals(2)
      .onChange((v: number) => (timeScale.scale = v));
    const setScale = (v: number) => {
      tl.timeScale = v;
      timeScale.scale = v;
      tsCtrl.updateDisplay();
    };
    buttonRow(fTimeline, [
      ['pause', () => setScale(0), 'Freeze scene time'],
      ['×0.1', () => setScale(0.1)],
      ['×0.25', () => setScale(0.25)],
      ['×0.5', () => setScale(0.5)],
      ['×1', () => setScale(1)],
    ]);
  } else {
    const note = document.createElement('div');
    note.className = 'ed-note';
    note.textContent = 'capture mode: time is stepped by the shot tool (time scale off)';
    fTimeline.$children.appendChild(note);
  }
  const readouts = new Readouts();
  fTimeline.$children.appendChild(readouts.el);

  plot.onScrub = (p) => scrub(p);
  plot.onRelease = () => release();

  /* ---------------------------------------------------------------- tweak folders */
  const folders = new Map<string, GUI>();
  let anchor: HTMLElement | null = null; // module folders are inserted before Layers/Settings
  const folderFor = (path: string): GUI => {
    const hit = folders.get(path);
    if (hit) return hit;
    let parent: GUI = gui;
    let acc = '';
    for (const part of path.split('/').filter(Boolean)) {
      acc = acc ? `${acc}/${part}` : part;
      let f = folders.get(acc);
      if (!f) {
        f = parent.addFolder(prettyFolder(part));
        f.close();
        if (parent === gui && anchor) gui.$children.insertBefore(f.domElement, anchor);
        folders.set(acc, f);
      }
      parent = f;
    }
    return parent;
  };

  const entryCtrls = new Map<TweakEntry, Controller[]>();
  const liveCtrls = new Set<Controller>();
  let dirty = false;

  const addEntry = (entry: TweakEntry): void => {
    if (entryCtrls.has(entry)) return;
    const t = entry.target as Rec;
    const v = t[entry.key];
    const name = entry.label ?? entry.key;
    const folder = folderFor(entry.folder || 'misc');
    const ctrls: Controller[] = [];
    try {
      if (entry.options) {
        ctrls.push(folder.add(t, entry.key, entry.options as object));
      } else if (isColorLike(v)) {
        const proxy = {
          get hex(): string {
            return `#${v.getHexString()}`;
          },
          set hex(s: string) {
            v.set(s);
          },
        };
        ctrls.push(folder.addColor(proxy, 'hex'));
      } else if (entry.color && (typeof v === 'number' || typeof v === 'string')) {
        ctrls.push(folder.addColor(t, entry.key));
      } else if (typeof v === 'number') {
        const c = folder.add(t, entry.key);
        if (entry.min !== undefined) c.min(entry.min);
        if (entry.max !== undefined) c.max(entry.max);
        if (entry.step !== undefined) c.step(entry.step);
        ctrls.push(c);
      } else if (typeof v === 'boolean' || typeof v === 'string') {
        ctrls.push(folder.add(t, entry.key));
      } else if (isVectorLike(v)) {
        for (const k of ['x', 'y', 'z', 'w'] as const) {
          if (typeof v[k] !== 'number') continue;
          const c = folder.add(v, k).name(`${name}.${k}`);
          if (entry.min !== undefined) c.min(entry.min);
          if (entry.max !== undefined) c.max(entry.max);
          if (entry.step !== undefined) c.step(entry.step);
          ctrls.push(c);
        }
      } else {
        console.warn(`[eclipse:debug] tweak ${entry.folder}/${name}: unsupported value`, v);
        return;
      }
    } catch (err) {
      console.warn(`[eclipse:debug] tweak ${entry.folder}/${name} failed`, err);
      return;
    }
    for (const c of ctrls) {
      if (ctrls.length === 1) c.name(name);
      c.onChange(() => {
        entry.onChange?.(t[entry.key]);
        dirty = true;
      });
      if (entry.readonly) c.disable();
      if (entry.readonly || entry.listen) liveCtrls.add(c);
    }
    entryCtrls.set(entry, ctrls);
  };
  const removeEntry = (entry: TweakEntry): void => {
    const ctrls = entryCtrls.get(entry);
    if (!ctrls) return;
    for (const c of ctrls) {
      liveCtrls.delete(c);
      c.destroy();
    }
    entryCtrls.delete(entry);
  };
  const refreshAll = () => {
    for (const ctrls of entryCtrls.values()) for (const c of ctrls) c.updateDisplay();
  };

  // Choreography first (right under the Timeline), then whatever modules registered, then late arrivals.
  folderFor('choreo');
  for (const e of ctx.tweaks.list) addEntry(e);
  offs.push(ctx.tweaks.onAdd((e) => addEntry(e)));
  offs.push(ctx.tweaks.onRemove((e) => removeEntry(e)));
  const choreoRemovers = CHOREO_TWEAKS.map((c) => ctx.tweaks.add({ ...c }));
  offs.push(() => choreoRemovers.forEach((r) => r()));

  /* ---------------------------------------------------------------- Layers */
  const fLayers = gui.addFolder('Layers');
  fLayers.close();
  anchor = fLayers.domElement;
  const isUnderlay = (o: Object3D) => o.name.startsWith('underlay:');
  const byOrder = (rootObj: Object3D, order: number): Object3D[] => {
    const out: Object3D[] = [];
    rootObj.traverse((o) => {
      if (o !== rootObj && o.renderOrder === order) out.push(o);
    });
    return out;
  };
  const layerSpecs: Array<{ label: string; objects: () => Object3D[] }> = [
    { label: 'silk (bgScreen)', objects: () => [ctx.scenes.bgScreen] },
    { label: 'bgWorld', objects: () => [ctx.scenes.bgWorld] },
    { label: 'backdrop · all', objects: () => ctx.scenes.backdrop.children.filter((o) => !isUnderlay(o)) },
    { label: '· 5 silk shadow', objects: () => byOrder(ctx.roots.backdrop, 5) },
    { label: '· 10 track floor', objects: () => byOrder(ctx.roots.backdrop, 10) },
    { label: '· 20 lightplay', objects: () => byOrder(ctx.roots.backdrop, 20) },
    { label: '· 30 rim + icons', objects: () => byOrder(ctx.roots.backdrop, 30) },
    { label: '· 40 celestial', objects: () => byOrder(ctx.roots.backdrop, 40) },
    { label: 'glass (knob)', objects: () => ctx.scenes.glass.children.filter((o) => !isUnderlay(o)) },
    { label: 'overlay', objects: () => [ctx.scenes.overlay] },
  ];
  const layerOn: Record<string, boolean> = {};
  for (const spec of layerSpecs) {
    layerOn[spec.label] = true;
    fLayers.add(layerOn, spec.label);
  }
  const hiddenObjs = new Map<Object3D, boolean>();
  const passOn: Record<string, boolean> = {};
  const passByLabel = new Map<string, Pass>();
  const forcedPasses = new Map<Pass, boolean>();
  let knownPasses = 0;
  const syncPassList = () => {
    const passes = ctx.composer.passes;
    if (passes.length === knownPasses) return;
    knownPasses = passes.length;
    passes.forEach((pass, i) => {
      if (i === 0 || [...passByLabel.values()].includes(pass)) return; // 0 = core layers pass
      const base = `post · ${(pass as Pass & { name?: string }).name || pass.constructor.name || `pass ${i}`}`;
      let label = base;
      for (let n = 2; passByLabel.has(label); n++) label = `${base} ${n}`;
      passByLabel.set(label, pass);
      passOn[label] = true;
      fLayers.add(passOn, label);
    });
  };
  syncPassList();
  const applyLayers = () => {
    const want = new Set<Object3D>();
    for (const spec of layerSpecs) if (!layerOn[spec.label]) for (const o of spec.objects()) want.add(o);
    for (const [o, vis] of hiddenObjs) {
      if (!want.has(o)) {
        o.visible = vis;
        hiddenObjs.delete(o);
      }
    }
    for (const o of want) {
      if (!hiddenObjs.has(o)) hiddenObjs.set(o, o.visible);
      o.visible = false;
    }
    for (const [label, pass] of passByLabel) {
      if (!passOn[label]) {
        if (!forcedPasses.has(pass)) forcedPasses.set(pass, pass.enabled);
        pass.enabled = false;
      } else if (forcedPasses.has(pass)) {
        pass.enabled = forcedPasses.get(pass) ?? true;
        forcedPasses.delete(pass);
      }
    }
  };

  /* ---------------------------------------------------------------- Settings */
  const fSettings = gui.addFolder('Settings');
  fSettings.close();
  const settings = {
    remember: storageGet(REMEMBER_FLAG) === '1',
    plot: true,
  };
  buttonRow(fSettings, [
    ['copy settings', () => void copySettings(), 'Copy every tweak value as JSON'],
    ['paste…', () => pasteSettings(), 'Apply a JSON snapshot'],
    ['reset all', () => resetAll(), 'Reset every tweak to its initial value'],
  ]);
  buttonRow(fSettings, [['copy choreo (TS)', () => void copyChoreo(), 'Copy TIMING + CURVES as TypeScript for src/core/choreo.ts']]);
  fSettings
    .add(settings, 'remember')
    .name('remember (tab)')
    .onChange((v: boolean) => {
      storageSet(REMEMBER_FLAG, v ? '1' : null);
      storageSet(REMEMBER_DATA, v ? JSON.stringify(ctx.tweaks.snapshot()) : null);
    });
  fSettings
    .add(settings, 'plot')
    .name('curve plot')
    .onChange((v: boolean) => plot.setVisible(v));

  async function copySettings(): Promise<void> {
    const snap = ctx.tweaks.snapshot();
    const n = Object.values(snap).reduce((a, f) => a + Object.keys(f).length, 0);
    const json = JSON.stringify(snap, null, 2);
    console.info(`[eclipse:debug] settings (${n})\n${json}`);
    const ok = await copyText(json);
    toast(ok ? `Copied ${n} settings as JSON` : 'Clipboard blocked — JSON logged to the console');
  }
  async function copyChoreo(): Promise<void> {
    const fmt = (o: Record<string, number>) =>
      Object.entries(o)
        .map(([k, v]) => `  ${k}: ${Number(v.toFixed(4))},`)
        .join('\n');
    const ts = `export const TIMING = {\n${fmt(TIMING)}\n};\n\nexport const CURVES = {\n${fmt(CURVES)}\n};\n`;
    console.info(`[eclipse:debug] choreography\n${ts}`);
    const ok = await copyText(ts);
    toast(ok ? 'Copied TIMING + CURVES as TypeScript' : 'Clipboard blocked — logged to the console');
  }
  function pasteSettings(): void {
    const text = window.prompt('Paste settings JSON (from "copy settings")');
    if (!text) return;
    try {
      const n = ctx.tweaks.apply(JSON.parse(text) as TweakSnapshot);
      refreshAll();
      dirty = true;
      toast(`Applied ${n} settings`);
    } catch (err) {
      toast('Could not parse that JSON');
      console.warn('[eclipse:debug] paste failed', err);
    }
  }
  function resetAll(): void {
    for (const f of folders.values()) f.reset(false);
    dirty = true;
    toast('Reset to initial values');
  }

  // Remembered values (this tab only).
  if (settings.remember) {
    const raw = storageGet(REMEMBER_DATA);
    if (raw) {
      try {
        const snap = JSON.parse(raw) as TweakSnapshot;
        ctx.tweaks.apply(snap);
        refreshAll();
        offs.push(
          ctx.tweaks.onAdd((e) => {
            const v = snap[e.folder]?.[ctx.tweaks.id(e).slice(e.folder.length + 1)];
            if (v !== undefined && ctx.tweaks.set(e, v)) for (const c of entryCtrls.get(e) ?? []) c.updateDisplay();
          }),
        );
      } catch {
        storageSet(REMEMBER_DATA, null);
      }
    }
  }

  /* ---------------------------------------------------------------- keyboard + errors */
  const onKey = (e: KeyboardEvent) => {
    if ((e.key !== '`' && e.code !== 'Backquote') || e.metaKey || e.ctrlKey || e.altKey) return;
    const el = e.target as HTMLElement | null;
    if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable)) return;
    root.hidden = !root.hidden;
    plot.setVisible(!root.hidden && settings.plot);
  };
  window.addEventListener('keydown', onKey);
  offs.push(() => window.removeEventListener('keydown', onKey));
  let errorCount = ((window as unknown as { __app?: { errors?: unknown[] } }).__app?.errors ?? []).length;
  offs.push(ctx.events.on('error', () => errorCount++));

  /* ---------------------------------------------------------------- per frame */
  let fpsAvg = 0;
  let frameNo = 0;
  let predicted: string | null = null;
  let predictedKey = '';

  return {
    name: 'debug',
    phase: 'output',
    update(f: FrameInfo) {
      frameNo++;
      const s = f.state;
      const ch = f.ch;

      // Replays / loop.
      if (pendingTarget !== null && ++pendingFrames >= 2) {
        ctx.api.setTarget(pendingTarget, { source: 'debug' });
        pendingTarget = null;
      }
      if (tl.loop && loopAt >= 0 && f.time >= loopAt && Math.abs(s.p - s.target) < 0.002) {
        loopAt = -1;
        ctx.api.toggle('debug');
      }

      beats.update(f);
      syncPassList();
      if (hiddenObjs.size > 0 || forcedPasses.size > 0 || Object.values(layerOn).includes(false) || Object.values(passOn).includes(false))
        applyLayers();

      // Timeline display.
      if (!tl.hold && Math.abs(tl.p - s.p) > 1e-5) {
        tl.p = s.p;
        pCtrl.updateDisplay();
      }
      plot.holding = tl.hold;
      if (frameNo % 30 === 1) {
        // Stay clear of the quality module's ?stats HUD (also bottom-left).
        const hud = document.querySelector<HTMLElement>('.eq-hud');
        const h = hud && hud.offsetParent !== null ? hud.getBoundingClientRect().height : 0;
        const bottom = h > 0 ? `${Math.round(h + 26)}px` : '';
        if (plot.el.style.bottom !== bottom) plot.el.style.bottom = bottom;
      }
      if (!root.hidden && settings.plot) plot.update(f);

      // Readouts (every frame in capture so stills are exact; every other frame live).
      if (!root.hidden && (f.capture || frameNo % 2 === 0)) {
        // Real frame rate: undo the debug time scale (f.dt is scene time).
        const realDt = timeScale.active && timeScale.scale > 0 ? f.dt / timeScale.scale : f.dt;
        if (realDt > 0) fpsAvg = fpsAvg ? fpsAvg * 0.92 + (1 / realDt) * 0.08 : 1 / realDt;
        const q = ctx.quality;
        readouts.setInfo(
          `${f.capture ? 'capture' : timeScale.active && timeScale.scale === 0 ? 'paused' : `${Math.round(fpsAvg)} fps${timeScale.active && timeScale.scale !== 1 ? ` · ×${timeScale.scale}` : ''}`} · ${q.tier} · dpr ${q.dpr.toFixed(2)} · bg ${q.bgScale.toFixed(2)}${errorCount ? ` · ⚠ ${errorCount} error${errorCount > 1 ? 's' : ''}` : ''}`,
        );
        readouts.set('target', s.target === 1 ? 'light' : 'dark');
        readouts.set('p', s.p.toFixed(4), s.p);
        readouts.set('pVel', s.pVel.toFixed(3), s.pVel / 3);
        readouts.set('knob', s.knob.toFixed(4), s.knob);
        readouts.set('knobVel', s.knobVel.toFixed(3), s.knobVel / 6);
        readouts.set('press', s.press.toFixed(3), s.press);
        readouts.set('hover', s.hover.toFixed(3), s.hover);
        readouts.set('focus', s.focus.toFixed(3), s.focus);
        readouts.set('pointerActive', `${s.pointer.x.toFixed(2)},${s.pointer.y.toFixed(2)}`, s.pointerActive);
        const flags = [s.dragging && 'drag', s.reducedMotion && 'reduced', s.muted && 'muted', tl.hold && 'hold'].filter(Boolean);
        readouts.set('flags', flags.length ? flags.join(' · ') : '—');
        for (const st of CHANNEL_STYLE) if (st.key !== 'knob') readouts.set(st.key, ch[st.key].toFixed(3), ch[st.key]);
        if (beats.dir !== 0 && beats.beats.length > 0) {
          readouts.setBeats(`${beats.dir > 0 ? '→ light' : '→ dark'}${beats.reversal ? ' (reversal)' : ''}: ${formatBeats(beats.beats)}`);
        } else {
          const key = `${Object.values(CURVES).join(',')}|${Object.values(TIMING).join(',')}`;
          if (predicted === null || key !== predictedKey) {
            predictedKey = key;
            predicted = `predicted → light: ${formatBeats(predictBeats(true).filter((b) => b.label !== 'knob'))}<br>predicted → dark: ${formatBeats(predictBeats(false).filter((b) => b.label !== 'knob'))}`;
          }
          readouts.setBeats(predicted);
        }
      }

      // Live tweak readouts.
      if (liveCtrls.size > 0 && (f.capture || frameNo % 3 === 0)) for (const c of liveCtrls) c.updateDisplay();

      if (dirty) {
        dirty = false;
        if (settings.remember) storageSet(REMEMBER_DATA, JSON.stringify(ctx.tweaks.snapshot()));
      }
    },
    dispose() {
      for (const off of offs) off();
      for (const [o, vis] of hiddenObjs) o.visible = vis;
      hiddenObjs.clear();
      for (const [pass, en] of forcedPasses) pass.enabled = en;
      forcedPasses.clear();
      if (tl.hold) ctx.api.scrub(null);
      timeScale.dispose();
      beats.dispose();
      plot.dispose();
      gui.destroy();
      root.remove();
      window.clearTimeout(toastTimer);
      toastEl.remove();
      releaseStyles();
    },
  };
}