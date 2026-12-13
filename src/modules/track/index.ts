import * as THREE from 'three';
import type { AppContext, FrameInfo, Layout, Module, ModuleFactory } from '../../core/types';
import { PALETTE } from '../../core/palette';
import { FLOOR_FRAG, RIM_FRAG, TRACK_VERT } from './shaders';

/**
 * Track — the thin glass pill the knob slides in.
 * Two toggle-local quads under ctx.roots.backdrop:
 *   renderOrder 10  floor: the cloth seen through the slab (smoked crystal dark / clear crystal light), bent into the
 *                   rounded bevel, parallaxing under the tilt, per-pixel themed by the light front
 *   renderOrder 30  rim: luminous hairline + faint inner bevel + light-theme grey definition line, inactive icons,
 *                   focus ring
 * (lightplay draws the knob shadow / caustics / spill at 20, between the two).
 */

const FLOOR_MARGIN = 0.04;
const RIM_MARGIN = 0.24;

const smoothstep = (a: number, b: number, x: number): number => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

/** Signed distance from (x, y) to the current (deformed) knob outline, toggle units. */
function knobSD(L: Layout, x: number, y: number): number {
  const r = L.knobRadius;
  const qx = Math.abs(x - L.knobCenter.x) - L.knobSize.x * 0.5 + r;
  const qy = Math.abs(y - L.knobCenter.y) - L.knobSize.y * 0.5 + r;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

const create: ModuleFactory = async (ctx: AppContext): Promise<Module> => {
  // Dev aid: ?trackbg paints a stand-in satin into the bg layer so the glass can be judged without the silk module.
  let disposeDevBg: (() => void) | null = null;
  if (ctx.params.has('trackbg') && !ctx.modules.has('silk')) {
    const m = await import('./devbg');
    disposeDevBg = m.addDevBackground(ctx);
  }

  const dims = ctx.layout.dims;
  const col = (c: THREE.Color, k = 1): THREE.Color => c.clone().multiplyScalar(k);

  /** Uniforms shared by both layers (same objects ⇒ one tweak drives both). */
  const own = {
    uDpr: { value: ctx.size.dpr },
    uFrontWarm: { value: col(PALETTE.corona) },
    uFrontCool: { value: col(PALETTE.dark.fill).lerp(new THREE.Color(1, 1, 1), 0.45) },
  };

  const floorU = {
    ...ctx.uniforms,
    ...own,
    uQuad: { value: new THREE.Vector2(dims.trackW + 2 * FLOOR_MARGIN, dims.trackH + 2 * FLOOR_MARGIN) },
    uFrost: { value: 0.055 },
    uRefract: { value: 0.05 },
    uBevel: { value: 0.11 },
    uDarkTransmit: { value: 0.52 },
    uLightTransmit: { value: 0.9 },
    uSmoke: { value: 0.0025 },
    uDarkDesat: { value: 0.15 },
    uMilk: { value: 0.03 },
    uFloorAlpha: { value: 1 },
    uDepth: { value: 0.06 },
    uSmokeColor: { value: col(PALETTE.dark.glass) },
    uMilkColor: { value: new THREE.Color('#f7f1e9') },
    uShadeColor: { value: new THREE.Color('#b4aca3') },
  };

  const rimU = {
    ...ctx.uniforms,
    ...own,
    uQuad: { value: new THREE.Vector2(dims.trackW + 2 * RIM_MARGIN, dims.trackH + 2 * RIM_MARGIN) },
    uRimGain: { value: 1.1 },
    uLineWidth: { value: 0.0075 },
    uBevelGlow: { value: 0.014 },
    uRimDark: { value: new THREE.Color('#fff3e2') },
    uRimLight: { value: new THREE.Color('#ffffff') },
    uOutline: { value: new THREE.Color('#7d7268') },
    uOutlineAlpha: { value: 0.42 },
    uInkDark: { value: col(PALETTE.dark.ink) },
    uInkLight: { value: col(PALETTE.light.ink) },
    uInkAlphaDark: { value: 0.8 },
    uInkAlphaLight: { value: 0.72 },
    uIconVis: { value: new THREE.Vector2(1, 0) },
    uIconX: { value: ctx.layout.knobTravel },
    uIconScale: { value: 1.07 },
    uStroke: { value: 0.0178 },
    uFocusDark: { value: col(PALETTE.dark.accent) },
    uFocusLight: { value: new THREE.Color('#94703f') },
    uSpill: { value: col(PALETTE.corona) },
    uMotion: { value: 1 },
  };

  const blend = {
    transparent: true,
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
    blending: THREE.CustomBlending,
    blendEquation: THREE.AddEquation,
    blendSrc: THREE.OneFactor,
    blendDst: THREE.OneMinusSrcAlphaFactor,
    blendSrcAlpha: THREE.OneFactor,
    blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
  } as const;

  const floorMat = new THREE.ShaderMaterial({
    name: 'track.floor',
    uniforms: floorU,
    vertexShader: TRACK_VERT,
    fragmentShader: FLOOR_FRAG,
    ...blend,
  });
  const rimMat = new THREE.ShaderMaterial({
    name: 'track.rim',
    uniforms: rimU,
    vertexShader: TRACK_VERT,
    fragmentShader: RIM_FRAG,
    ...blend,
  });

  const geo = new THREE.PlaneGeometry(1, 1);
  const floor = new THREE.Mesh(geo, floorMat);
  floor.name = 'track.floor';
  floor.renderOrder = 10;
  floor.frustumCulled = false;
  const rim = new THREE.Mesh(geo, rimMat);
  rim.name = 'track.rim';
  rim.renderOrder = 30;
  rim.frustumCulled = false;
  ctx.roots.backdrop.add(floor, rim);

  // Tweakables (?debug).
  const removers: Array<() => void> = [];
  const T = (target: object, key: string, label: string, min?: number, max?: number, step?: number, color?: boolean): void => {
    const rm: unknown = ctx.tweaks.add({ folder: 'track', target, key, label, min, max, step, color });
    if (typeof rm === 'function') removers.push(rm as () => void);
  };
  T(floorU.uFrost, 'value', 'frost radius', 0, 0.4, 0.005);
  T(floorU.uRefract, 'value', 'bevel refraction', 0, 0.2, 0.002);
  T(floorU.uBevel, 'value', 'bevel width', 0.02, 0.3, 0.005);
  T(floorU.uDarkTransmit, 'value', 'dark transmit', 0, 1, 0.01);
  T(floorU.uLightTransmit, 'value', 'light transmit', 0, 1.2, 0.01);
  T(floorU.uSmoke, 'value', 'smoke', 0, 0.1, 0.001);
  T(floorU.uDarkDesat, 'value', 'dark desaturate', 0, 1, 0.01);
  T(floorU.uMilk, 'value', 'milk', 0, 0.6, 0.005);
  T(floorU.uFloorAlpha, 'value', 'floor opacity', 0, 1, 0.01);
  T(floorU.uDepth, 'value', 'slab depth (parallax)', 0, 0.3, 0.005);
  T(rimU.uRimGain, 'value', 'rim gain', 0, 6, 0.05);
  T(rimU.uLineWidth, 'value', 'rim line width', 0.002, 0.03, 0.0005);
  T(rimU.uBevelGlow, 'value', 'bevel glow', 0, 0.3, 0.005);
  T(rimU.uOutlineAlpha, 'value', 'light outline', 0, 1, 0.01);
  T(rimU.uInkAlphaDark, 'value', 'icon alpha dark', 0, 1, 0.01);
  T(rimU.uInkAlphaLight, 'value', 'icon alpha light', 0, 1, 0.01);
  T(rimU.uStroke, 'value', 'icon stroke', 0.008, 0.04, 0.0005);
  T(rimU.uIconScale, 'value', 'icon scale', 0.6, 1.4, 0.01);
  T(rimU.uRimDark, 'value', 'rim colour dark', undefined, undefined, undefined, true);
  T(rimU.uRimLight, 'value', 'rim colour light', undefined, undefined, undefined, true);

  const iconVis = rimU.uIconVis.value;

  return {
    name: 'track',
    phase: 'visual',
    update(f: FrameInfo): void {
      const L = f.layout;
      own.uDpr.value = f.size.dpr;
      rimU.uMotion.value = f.state.reducedMotion ? 0 : 1;
      rimU.uIconX.value = L.knobTravel;
      floorU.uQuad.value.set(L.dims.trackW + 2 * FLOOR_MARGIN, L.dims.trackH + 2 * FLOOR_MARGIN);
      rimU.uQuad.value.set(L.dims.trackW + 2 * RIM_MARGIN, L.dims.trackH + 2 * RIM_MARGIN);
      // Inactive icons: hidden under the knob (fade by distance to the live knob outline) and, like the reference,
      // tucked away while the eclipse plays (calm = low transition energy) so nothing competes with the hero moment.
      const calm = 1 - smoothstep(0.12, 0.72, f.ch.energy);
      const x = L.knobTravel;
      iconVis.set(smoothstep(-0.04, 0.32, knobSD(L, -x, 0)) * calm, smoothstep(-0.04, 0.32, knobSD(L, x, 0)) * calm);
    },
    resize(s): void {
      own.uDpr.value = s.dpr;
    },
    dispose(): void {
      ctx.roots.backdrop.remove(floor, rim);
      geo.dispose();
      floorMat.dispose();
      rimMat.dispose();
      disposeDevBg?.();
      for (const rm of removers) rm();
    },
  };
};

export default create;