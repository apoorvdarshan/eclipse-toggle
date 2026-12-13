import type * as THREE from 'three';
import type { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import type { Pass } from 'three/addons/postprocessing/Pass.js';
import type { Emitter } from './emitter';
import type { SharedUniforms } from './uniforms';
import type { Tweaks } from './tweaks';

/** 0 = dark, 1 = light. */
export type Theme = 0 | 1;

/** Interaction + simulation state. Written by the controller (input phase); read by everyone else. */
export interface ToggleState {
  /** Committed/desired theme. */
  target: Theme;
  /** Master transition progress: 0 = fully dark … 1 = fully light. Continuous and reversible; visuals are functions of it. */
  p: number;
  /** dp/dt (1/s). */
  pVel: number;
  /** Knob position along the track: 0 = right slot (moon, dark) … 1 = left slot (sun, light). Spring-driven, may overshoot slightly. */
  knob: number;
  /** d(knob)/dt (1/s). */
  knobVel: number;
  /** 0..1 eased pointer/keyboard press. */
  press: number;
  /** 0..1 eased hover over the toggle. */
  hover: number;
  /** 0..1 eased keyboard focus-visible. */
  focus: number;
  /** True while the knob is being dragged. */
  dragging: boolean;
  /** Smoothed pointer position in NDC (-1..1, y up) over the whole viewport. */
  pointer: { x: number; y: number };
  /** 0..1 eased: pointer is inside the window (mouse) or touching (touch). */
  pointerActive: number;
  /** prefers-reduced-motion. */
  reducedMotion: boolean;
  /** Sound muted. */
  muted: boolean;
}

/** Choreography channels derived from state each frame by `computeChannels` (src/core/choreo.ts). All 0..1. */
export interface Channels {
  /** Global palette mix (dark→light) for non-spatial things: glass tint, icon ink, UI. */
  theme: number;
  /** Radius of the radial light front centred on the knob (0 = none lit, 1 = whole screen lit). Use themeField() in GLSL. */
  wave: number;
  /** Celestial morph: 0 crescent moon → 0.5 total eclipse (corona ring) → 1 sun. */
  eclipse: number;
  /** Diamond-ring flash envelope (short peak right after totality). */
  flare: number;
  /** Sun rays extension. */
  rays: number;
  /** Global star/glint visibility (also masked spatially by the light front). */
  stars: number;
  /** Celestial emissive envelope (bright mid-transition, calm at rest). */
  glow: number;
  /** Transition activity: 0 at rest, ~1 mid-transition. */
  energy: number;
}

export interface Dims {
  trackW: number;
  trackH: number;
  trackR: number;
  knobW: number;
  knobH: number;
  knobR: number;
  inset: number;
}

/** Toggle geometry + screen projections, updated by core every frame (after input modules ran). */
export interface Layout {
  /** Rest dimensions in toggle-local units. */
  dims: Dims;
  /** Knob centre x range: +knobTravel (dark/right) … −knobTravel (light/left). */
  knobTravel: number;
  /** Knob centre x from state.knob before shape clamping (toggle-local). */
  knobX: number;
  /** Current knob centre (toggle-local), after liquid shape rules (see knobShape.ts). */
  knobCenter: THREE.Vector2;
  /** Current deformed knob size (toggle-local units). */
  knobSize: THREE.Vector2;
  /** Current knob corner radius (toggle-local units). */
  knobRadius: number;
  /** Toggle group uniform scale (world units per toggle unit). */
  scale: number;
  /** Tilt in radians (x: about X axis, y: about Y axis). */
  tilt: THREE.Vector2;
  /** Z lift (toggle units, before scale). */
  lift: number;
  /** Toggle-local → world matrix (core applies it to ctx.roots.*). */
  matrix: THREE.Matrix4;
  /** Knob centre in screen uv (0..1, origin bottom-left; matches gl_FragCoord / resolution). */
  knobUV: THREE.Vector2;
  /** Track centre in screen uv. */
  trackUV: THREE.Vector2;
  /** Knob centre in drawing-buffer px (origin bottom-left). */
  knobPx: THREE.Vector2;
  /** Track bounding rect in CSS px (origin top-left) — for DOM overlays (e.g. the accessible switch). */
  trackRectCss: { x: number; y: number; w: number; h: number };
  /** Drawing-buffer px per toggle-local unit (at the toggle plane). */
  pxPerUnit: number;
  /** CSS px per toggle-local unit. */
  cssPxPerUnit: number;
}

/** Global (non-spatial) lighting for the current theme mix. Colours are linear. */
export interface Lighting {
  theme: number;
  /** View-space unit vector toward the key light (already nudged by the pointer). */
  keyDir: THREE.Vector3;
  keyColor: THREE.Color;
  fillColor: THREE.Color;
  ambient: THREE.Color;
  rimColor: THREE.Color;
  accent: THREE.Color;
  ink: THREE.Color;
  glass: THREE.Color;
  exposure: number;
}

export interface Size {
  /** CSS px */
  width: number;
  height: number;
  dpr: number;
  /** Drawing-buffer px of the main canvas. */
  pixelWidth: number;
  pixelHeight: number;
  aspect: number;
}

export interface Quality {
  tier: 'high' | 'medium' | 'low';
  /** Effective device pixel ratio for the main canvas. */
  dpr: number;
  /** Cap for dpr. */
  maxDpr: number;
  /** bg target scale relative to the main drawing buffer (0.5..1). */
  bgScale: number;
  bloom: boolean;
  /** The quality module may change values at runtime (false in capture mode or when ?q= is forced). */
  adaptive: boolean;
}

export interface FrameInfo {
  /** Scene time in seconds (deterministic in capture mode). Use this — never performance.now()/Date — for animation. */
  time: number;
  /** Seconds since last frame, clamped to [0, 1/20]. Can be 0. */
  dt: number;
  frame: number;
  state: ToggleState;
  ch: Channels;
  layout: Layout;
  light: Lighting;
  size: Size;
  capture: boolean;
}

export type ModulePhase = 'input' | 'visual' | 'output';

export interface Module {
  name: string;
  /** Default 'visual'. Input modules run before core derives channels/layout; output modules run after visuals. */
  phase?: ModulePhase;
  /** True for the controller: disables the core fallback driver. */
  providesState?: boolean;
  update?(f: FrameInfo): void;
  resize?(s: Size): void;
  dispose?(): void;
}

export type ModuleFactory = (ctx: AppContext) => Module | Promise<Module>;

export interface ScrubPose {
  p: number;
  knob?: number;
}

export interface ToggleAPI {
  toggle(source?: string): void;
  setTarget(target: Theme, opts?: { instant?: boolean; source?: string }): void;
  /** Hold p (and optionally knob) at a pose until called with null. */
  scrub(pose: ScrubPose | null): void;
}

export interface AppEvents {
  /** Committed change of target. source: 'pointer' | 'keyboard' | 'drag' | 'shortcut' | 'system' | 'api' | 'demo' | 'capture' … */
  toggle: { target: Theme; source: string };
  /** Transition finished (p reached target). */
  settle: { theme: Theme };
  /** Quality changed: core re-applies DPR / target sizes. */
  quality: Quality;
  mute: { muted: boolean };
  /** First frame has been rendered. */
  firstframe: Record<string, never>;
  error: { module: string; error: unknown };
}

export interface LoopControl {
  pause(reason: string): void;
  resume(reason: string): void;
  /** Render only every (frameSkip + 1)-th animation frame (0 = every frame). */
  frameSkip: number;
}

export interface AppContext {
  container: HTMLElement;
  canvas: HTMLCanvasElement;
  renderer: THREE.WebGLRenderer;
  cameras: { main: THREE.PerspectiveCamera; screen: THREE.OrthographicCamera };
  /**
   * bgScreen: fullscreen layer rendered with cameras.screen into targets.bg.
   * bgWorld:  world-space layer rendered with cameras.main into targets.bg after bgScreen (silk's cloth).
   * backdrop: everything under the knob glass (track, shadows, caustics, celestial) → composer input, over a sharp
   *           (Catmull-Rom) upsample of bg. Its knob neighbourhood is then copied 1:1 into targets.backdrop.
   * glass:    the knob glass (samples tBackdrop through backdropUv()) → composer input, straight over the backdrop.
   * overlay:  in front of everything, before post.
   */
  scenes: { bgScreen: THREE.Scene; bgWorld: THREE.Scene; backdrop: THREE.Scene; glass: THREE.Scene; overlay: THREE.Scene };
  /** Toggle-local roots (core applies layout.matrix every frame). Add toggle-space meshes here. */
  roots: { backdrop: THREE.Group; glass: THREE.Group; overlay: THREE.Group };
  /**
   * bg: the background layer (linear HDR, mipmapped). Drawing buffer × min(quality.bgScale, √(bgBudget / buffer px)).
   * backdrop: what lies under the knob glass, around the knob only (1:1 with the drawing buffer, mipmapped); it covers
   * the screen-uv rect `uBackdropRect` — sample it with `backdropUv(screenUv)` (GLSL_COMMON).
   */
  targets: { bg: THREE.WebGLRenderTarget; backdrop: THREE.WebGLRenderTarget };
  composer: EffectComposer;
  /** Core output pass (tone mapping + sRGB). Disable it if you supply your own final pass. */
  outputPass: Pass;
  /** Insert a post pass before the output pass. */
  addPostPass(pass: Pass): void;
  /**
   * Pixel budget of targets.bg, set by the background module (silk renders its cloth at a bounded resolution):
   * core sizes the bg target to min(quality.bgScale, √(budget / drawing-buffer px)) of the drawing buffer and
   * upsamples it sharply under the backdrop. Re-evaluated on every resize / quality change; null or ≤ 0 = no limit.
   */
  bgBudget: ((q: Quality, size: Size) => number) | null;
  uniforms: SharedUniforms;
  state: ToggleState;
  ch: Channels;
  layout: Layout;
  light: Lighting;
  size: Size;
  quality: Quality;
  api: ToggleAPI;
  events: Emitter<AppEvents>;
  tweaks: Tweaks;
  loop: LoopControl;
  params: URLSearchParams;
  capture: boolean;
  debug: boolean;
  modules: Map<string, Module>;
  /** Current scene time (s). */
  time(): number;
}