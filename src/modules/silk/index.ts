import * as THREE from 'three';
import type { FrameInfo, Module, ModuleFactory } from '../../core/types';
import { GLSL_COMMON, GLSL_SHARED_UNIFORMS } from '../../core/glsl/common';
import { FULLSCREEN_VERT, fullscreenMesh } from '../../core/util/fullscreen';
import { PALETTE } from '../../core/palette';
import { damp } from '../../core/util/math';
import { SILK_FRAG } from './shader';

/**
 * silk — the satin world behind the toggle.
 * One fullscreen pass into the bg target (linear HDR): draped satin with champagne sheen in the dark, pearl in the
 * light, a light front that rakes across the folds from the knob, starlight threads, breathing and a flare ripple.
 * See shader.ts for the model. A tiny half-float target caches the shared themeField() while a transition runs.
 */

/** Linear palette colours baked into the shader as constants (PALETTE is already linear). */
function paletteGLSL(): string {
  const v = (c: THREE.Color): string => `vec3(${c.r.toFixed(5)}, ${c.g.toFixed(5)}, ${c.b.toFixed(5)})`;
  const d = PALETTE.dark;
  const l = PALETTE.light;
  return /* glsl */ `
const vec3 DK_DEEP = ${v(d.deep)};
const vec3 DK_MID = ${v(d.mid)};
const vec3 DK_SHEEN = ${v(d.sheen)};
const vec3 DK_HIGH = ${v(d.high)};
const vec3 DK_FILL = ${v(d.fill)};
const vec3 LT_BASE = ${v(l.base)};
const vec3 LT_SHEEN = ${v(l.sheen)};
const vec3 LT_HIGH = ${v(l.high)};
const vec3 LT_ACCENT = ${v(l.accent)};
const vec3 CORONA = ${v(PALETTE.corona)};
const vec3 SUN_WARM = ${v(new THREE.Color().copy(l.accent).lerp(PALETTE.corona, 0.6))};
const vec3 CHAMP = ${v(champagne())};
const vec3 PEARL_SHEEN = ${v(new THREE.Color().copy(l.sheen).lerp(new THREE.Color().copy(l.accent).multiplyScalar(1.35), 0.28))};
const vec3 MOON_FILL = ${v(desaturate(d.fill, 0.45).multiplyScalar(0.018))};
`;
}

const lumaOf = (c: THREE.Color): number => 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;
/** Mix toward the colour's own luma (linear). */
function desaturate(c: THREE.Color, k: number): THREE.Color {
  const y = lumaOf(c);
  return new THREE.Color().copy(c).lerp(new THREE.Color(y, y, y), k);
}
/** Champagne sheen for the dark satin: bronze sheen lifted toward the highlight and pulled away from khaki. */
function champagne(): THREE.Color {
  return desaturate(new THREE.Color().copy(PALETTE.dark.sheen).lerp(PALETTE.dark.high, 0.3), 0.18);
}

/** 256² tiling RGBA8 value-noise texture (deterministic LCG), sampled with hardware bilinear filtering. */
function createNoiseTexture(): THREE.DataTexture {
  const n = 256;
  const data = new Uint8Array(n * n * 4);
  let s = 0x9e3779b9 >>> 0;
  for (let i = 0; i < data.length; i++) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    data[i] = s >>> 24;
  }
  const tex = new THREE.DataTexture(data, n, n, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearFilter;
  tex.generateMipmaps = false;
  tex.colorSpace = THREE.NoColorSpace;
  tex.name = 'eclipse.silk.noise';
  tex.needsUpdate = true;
  return tex;
}

/** Flare channel levels that fire / re-arm the ripple (read from ch.flare — no hard-coded timings). */
const FLARE_FIRE = 0.35;
const FLARE_REARM = 0.08;
/** Flare ripple: travel speed (screen heights/s), packet width, lifetime and decay (s). */
const RIPPLE = { speed: 0.95, width: 0.06, life: 2.0, decay: 0.9 };
/** Height (px) of the cached theme-field target. */
const THEME_RT_HEIGHT = 160;

const create: ModuleFactory = (ctx) => {
  const params = ctx.params;
  const noise = createNoiseTexture();

  // Low-res copy of the shared themeField(): its fbm front is smooth at this scale, so the silk samples it instead of
  // evaluating 4 simplex octaves per pixel (~1.2 ms saved at 2560×1600). Rendered in update() only mid-transition.
  const themeRT = new THREE.WebGLRenderTarget(4, 4, {
    type: THREE.HalfFloatType,
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    depthBuffer: false,
    stencilBuffer: false,
    generateMipmaps: false,
  });
  themeRT.texture.name = 'eclipse.silk.theme';
  const themeMaterial = new THREE.ShaderMaterial({
    name: 'eclipse.silk.theme',
    uniforms: { ...ctx.uniforms },
    vertexShader: FULLSCREEN_VERT,
    fragmentShader:
      GLSL_SHARED_UNIFORMS +
      GLSL_COMMON +
      /* glsl */ `
      varying vec2 vUv;
      void main() { float th, fr; themeField(vUv, th, fr); gl_FragColor = vec4(th, fr, 0.0, 1.0); }
    `,
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
  });
  const themeScene = new THREE.Scene();
  themeScene.add(fullscreenMesh(themeMaterial));
  const sizeThemeRT = (aspect: number): void => {
    themeRT.setSize(Math.max(1, Math.round(THEME_RT_HEIGHT * aspect)), THEME_RT_HEIGHT);
  };
  sizeThemeRT(ctx.size.aspect);

  /** User-facing motion settings; reduced motion holds the cloth still. */
  const motion = { breath: 1, parallax: 1 };
  const uniforms = {
    ...ctx.uniforms,
    tSilkNoise: { value: noise as THREE.Texture },
    tSilkTheme: { value: themeRT.texture as THREE.Texture },
    uSilkFoldScale: { value: 1.15 },
    uSilkDepth: { value: 1 },
    uSilkSheen: { value: 1 },
    uSilkCrest: { value: 1 },
    uSilkFibre: { value: 1 },
    uSilkGlint: { value: 0.8 },
    uSilkGlintDensity: { value: 1 },
    uSilkExpDark: { value: 0.8 },
    uSilkExpLight: { value: 1 },
    uSilkBreath: { value: 1 },
    uSilkParallax: { value: 1 },
    uSilkLightRot: { value: 0.45 },
    uSilkLightZ: { value: 0.9 },
    uSilkKey: { value: new THREE.Vector3(-0.77, 0.17, 0.5).normalize() },
    uSilkBreathK: { value: new THREE.Vector3(0, 1, 1) },
    uSilkRipple: { value: new THREE.Vector4(0, 0, RIPPLE.width, 0) },
    uSilkDir: { value: ctx.state.target === 1 ? 1 : 0 },
    uSilkDebug: { value: Number(params.get('silkDebug') ?? 0) || 0 },
    uSilkHush: { value: 0.6 },
  };
  // Exploration aid: ?silk_Sheen=1.4 overrides uSilkSheen etc. (numeric uniforms only).
  for (const [k, v] of params) {
    if (!k.startsWith('silk_')) continue;
    const entry = (uniforms as Record<string, { value: unknown } | undefined>)[`uSilk${k.slice(5)}`];
    if (entry && typeof entry.value === 'number' && Number.isFinite(Number(v))) entry.value = Number(v);
  }
  motion.breath = uniforms.uSilkBreath.value;
  motion.parallax = uniforms.uSilkParallax.value;

  const material = new THREE.ShaderMaterial({
    name: 'eclipse.silk',
    uniforms,
    vertexShader: FULLSCREEN_VERT,
    fragmentShader: GLSL_SHARED_UNIFORMS + GLSL_COMMON + paletteGLSL() + SILK_FRAG,
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
  });
  const mesh = fullscreenMesh(material);
  mesh.name = 'silk';
  mesh.renderOrder = -100;
  ctx.scenes.bgScreen.add(mesh);

  // Verification aid only (never set by the app): ?silkTM=neutral|agx|linear previews other output curves.
  const tm = params.get('silkTM');
  if (tm === 'neutral') ctx.renderer.toneMapping = THREE.NeutralToneMapping;
  else if (tm === 'agx') ctx.renderer.toneMapping = THREE.AgXToneMapping;
  else if (tm === 'linear') ctx.renderer.toneMapping = THREE.LinearToneMapping;
  const rippleGain = Number(params.get('silkRippleGain') ?? 1) || 1; // verification aid

  const folder = 'silk';
  const u = uniforms;
  const removers: Array<() => void> = [];
  const add = (target: object, key: string, label: string, min: number, max: number, step = 0.01): void => {
    const off: unknown = ctx.tweaks.add({ folder, target, key, label, min, max, step });
    if (typeof off === 'function') removers.push(off as () => void);
  };
  add(u.uSilkFoldScale, 'value', 'fold scale', 0.6, 1.6);
  add(u.uSilkDepth, 'value', 'fold depth', 0.3, 2);
  add(u.uSilkSheen, 'value', 'sheen', 0, 2.5);
  add(u.uSilkCrest, 'value', 'crest lines', 0, 2.5);
  add(u.uSilkFibre, 'value', 'fibres', 0, 2);
  add(u.uSilkGlint, 'value', 'glint intensity', 0, 3);
  add(u.uSilkGlintDensity, 'value', 'glint density', 0.4, 2.5);
  add(u.uSilkExpDark, 'value', 'exposure dark', 0.3, 3);
  add(u.uSilkExpLight, 'value', 'exposure light', 0.3, 3);
  add(u.uSilkHush, 'value', 'totality hush', 0, 0.95);
  add(motion, 'breath', 'breathing', 0, 3);
  add(motion, 'parallax', 'parallax', 0, 3);
  add(u.uSilkLightRot, 'value', 'key azimuth', -1.5, 1.5);
  add(u.uSilkLightZ, 'value', 'key elevation', 0.3, 1.5);
  add(u.uSilkDebug, 'value', 'debug view', 0, 7, 1);

  let prevP = ctx.state.p;
  let flareArmed = true;
  let rippleT0 = -1e9;
  let rippleAmp = 0;
  let dir = uniforms.uSilkDir.value;

  const update = (f: FrameInfo): void => {
    const s = f.state;
    const still = s.reducedMotion ? 0 : 1;
    const br = motion.breath * still;
    uniforms.uSilkBreath.value = br;
    uniforms.uSilkParallax.value = motion.parallax * still;
    // uniform-only maths hoisted out of the shader
    const TAU = Math.PI * 2;
    uniforms.uSilkBreathK.value.set(
      0.012 * br * Math.sin(f.time * (TAU / 31)),
      1 + 0.035 * br * Math.sin(f.time * (TAU / 23) + 0.4),
      1 + 0.03 * br * Math.sin(f.time * (TAU / 33) + 2.1),
    );
    const k = ctx.uniforms.uKeyDir.value;
    const rot = uniforms.uSilkLightRot.value;
    const cr = Math.cos(rot);
    const sr = Math.sin(rot);
    uniforms.uSilkKey.value.set(cr * k.x - sr * k.y, sr * k.x + cr * k.y, k.z * uniforms.uSilkLightZ.value).normalize();

    // Direction of travel for the front tint: warm while day arrives, cool while dusk closes in.
    const dirTarget = Math.abs(s.pVel) > 0.05 ? (s.pVel > 0 ? 1 : 0) : s.target;
    if (f.dt === 0 && Math.abs(s.p - prevP) > 0.25) dir = dirTarget; // capture jumps carry no history
    else if (f.dt > 0) dir = damp(dir, dirTarget, 5, f.dt);
    uniforms.uSilkDir.value = dir;

    // One soft ripple through the cloth each time the diamond-ring flash fires (rising edge of ch.flare, re-armed
    // once the flash has died away, so scrubbing back and forth near the peak doesn't spam ripples).
    const flare = f.ch.flare;
    if (flare < FLARE_REARM) flareArmed = true;
    if (flareArmed && flare > FLARE_FIRE) {
      flareArmed = false;
      if (!s.reducedMotion && f.time - rippleT0 > 0.8) {
        rippleT0 = f.time;
        const goingLight = Math.abs(s.pVel) > 1e-3 ? s.pVel > 0 : s.p >= prevP;
        rippleAmp = goingLight ? 1 : 0.65;
      }
    }
    prevP = s.p;
    const age = f.time - rippleT0;
    const rp = uniforms.uSilkRipple.value;
    if (age >= 0 && age < RIPPLE.life && rippleAmp > 0) {
      rp.x = age * RIPPLE.speed;
      rp.y = rippleAmp * rippleGain * Math.exp(-age / RIPPLE.decay) * Math.min(1, age / 0.08);
      rp.z = RIPPLE.width * (1 + age * 0.6);
    } else {
      rp.y = 0;
    }

    // Refresh the cached theme field while the front moves (the shader short-cuts both rest states identically).
    const resting = f.ch.wave <= 0 || (f.ch.wave >= 1 && f.ch.energy < 1e-3);
    if (!resting) {
      const r = ctx.renderer;
      const prev = r.getRenderTarget();
      r.setRenderTarget(themeRT);
      r.render(themeScene, ctx.cameras.screen);
      r.setRenderTarget(prev);
    }
  };

  const mod: Module = {
    name: 'silk',
    phase: 'visual',
    update,
    resize(sz) {
      sizeThemeRT(sz.aspect);
    },
    dispose() {
      for (const off of removers) off();
      ctx.scenes.bgScreen.remove(mesh);
      material.dispose();
      themeMaterial.dispose();
      themeRT.dispose();
      noise.dispose();
    },
  };
  return mod;
};

export default create;