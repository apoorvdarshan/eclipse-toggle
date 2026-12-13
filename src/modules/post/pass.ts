import * as THREE from 'three';
import { Pass } from 'three/addons/postprocessing/Pass.js';
import type { AppContext, FrameInfo, Quality } from '../../core/types';
import { FULLSCREEN_VERT, fullscreenGeometry } from '../../core/util/fullscreen';
import { PALETTE } from '../../core/palette';
import { celestialShared } from '../celestial/shared';
import {
  DOWN_FRAG,
  FINAL_FRAG,
  PREFILTER_FRAG,
  RAYS_FRAG,
  STREAK_BLUR_FRAG,
  STREAK_DOWN_FRAG,
  THEME_FRAG,
  UP_FRAG,
} from './shaders';

/**
 * Every tweakable of the lens. Pairs are (dark, light). The bloom threshold/strength pairs are mixed per pixel by the
 * shared light front (so pale satin never hazes where it is already day); the tone curve, grade and vignette are
 * mixed by the global theme channel, so they can never seam along the front.
 */
export interface PostSettings {
  bloom: boolean;
  /** Fraction of the above-threshold energy scattered into the halo. */
  bloomDark: number;
  bloomLight: number;
  /** Extra bloom while the diamond ring flares: strength × (1 + bloomFlare × uFlare). 0: the bead's own HDR is enough
   *  (a global pulse hazes every highlight on screen). */
  bloomFlare: number;
  /** Linear HDR threshold (max channel). Light areas use a higher one so pale satin never hazes. */
  thresholdDark: number;
  thresholdLight: number;
  /** Soft knee width as a fraction of the threshold. */
  kneeRatio: number;
  /** Mip-chain blend toward the coarser levels (0 tight … 1 wide). */
  scatter: number;
  radius: number;
  /** 1 = energy conserving (the scattered light leaves the core). */
  conserve: number;
  /** Softened Karis average reference luminance (lower = stronger firefly suppression). */
  karisRef: number;
  clampMax: number;
  /** Diamond-ring anamorphic streak gain. */
  streak: number;
  streakThreshold: number;
  /** Streak half-length as a fraction of the screen width. */
  streakLength: number;
  /** Streak source compression knee (linear HDR above the threshold). */
  streakComp: number;
  /** Diamond-ring burst: glare of the bead (the lens' point-spread: a tight core glow, a short soft halo with fine
   *  angular shafts), centred exactly on the bead, briefer than the flare. Analytic, no texture taps. */
  glare: number;
  /** Core glow / halo radii (px at 1440 px buffer height) and shaft contrast (0 … 1). */
  glareCorePx: number;
  glareHaloPx: number;
  glareShafts: number;
  /** Envelope exponent on the flare channel (higher = briefer). */
  glarePow: number;
  /** Screen-space god rays from the bead (texture-sampled; 0 = off, the analytic glare carries the burst). */
  rays: number;
  /** Burst envelope exponent on the flare channel (higher = briefer). */
  raysPow: number;
  /** Burst fade-in radius around the bead (px at 1440 px buffer height): the bead's own core is not doubled. */
  raysInnerPx: number;
  /** Faint corona radiance during totality (× uGlow). 0 = rays only at the diamond ring. */
  raysGlow: number;
  raysDensity: number;
  raysDecay: number;
  /** Extra threshold (on the bloom excess) for the ray source: only the ring/bead, not the corona haze. */
  raysThreshold: number;
  /** Ray sample compression knee (linear HDR): stops one blinding bead from dominating. */
  raysComp: number;
  /** Streak source radius around the knob centre / burst source radius around the bead, in knob half-heights. */
  streakMask: number;
  raysMask: number;
  /** Lateral chromatic aberration at the corners (px at 1440 px buffer height). */
  ca: number;
  caFlare: number;
  vignetteDark: number;
  vignetteLight: number;
  exposureDark: number;
  exposureLight: number;
  /** 0 = AgX (matches the core OutputPass), 1 = Khronos PBR Neutral. */
  toneMapper: number;
  /** With AgX: how much of Khronos Neutral the day blends in (global theme × highlight weight; the shadows stay on
   *  the AgX toe in both themes, so the night never re-grades while the day spreads). */
  lightNeutral: number;
  contrastDark: number;
  contrastLight: number;
  liftDark: number;
  liftLight: number;
  tintDark: number;
  tintLight: number;
  warmthDark: number;
  warmthLight: number;
  roseDark: number;
  roseLight: number;
  satDark: number;
  satLight: number;
  blackDark: number;
  grain: number;
  dither: number;
  /** Bloom mip levels on the high tier (one fewer below it). */
  levels: number;
  /** Bloom quality: 13 = Jimenez 13-tap prefilter, 4 = Karis 4x4 box. */
  prefilterTaps: number;
  /** 9 = 3x3 tent upsample, 4 = bilinear 4-tap equivalent. */
  upsampleTaps: number;
  /** R11G11B10F bloom/burst targets when supported (half the bandwidth). */
  compact: boolean;
  /** 0 off · 1 HDR false colour of the scene (max channel) · 2 bloom only · 3 diamond-ring burst only. */
  debugView: number;
}

export const DEFAULT_SETTINGS: PostSettings = {
  bloom: true,
  bloomDark: 0.42,
  bloomLight: 0.15,
  bloomFlare: 0.0,
  thresholdDark: 1.5,
  thresholdLight: 3.6,
  kneeRatio: 0.5,
  scatter: 0.62,
  radius: 1.0,
  conserve: 1.0,
  karisRef: 4.0,
  clampMax: 32,
  streak: 2.6,
  streakThreshold: 9.0,
  streakLength: 0.042,
  streakComp: 6,
  glare: 0.85,
  glareCorePx: 4.5,
  glareHaloPx: 17,
  glareShafts: 0.38,
  glarePow: 3.0,
  rays: 0.0,
  raysPow: 2.5,
  raysInnerPx: 6,
  raysGlow: 0.0,
  raysDensity: 0.72,
  raysDecay: 0.95,
  raysComp: 1.2,
  raysThreshold: 1.5,
  streakMask: 0.45,
  raysMask: 0.16,
  ca: 0.6,
  caFlare: 0.3,
  vignetteDark: 0.45,
  vignetteLight: 0.1,
  exposureDark: 1.0,
  exposureLight: 1.0,
  toneMapper: 0,
  lightNeutral: 1,
  contrastDark: 1.1,
  contrastLight: 1.04,
  liftDark: 0.0,
  liftLight: 0.12,
  tintDark: 0.5,
  tintLight: 0.3,
  warmthDark: 0.7,
  warmthLight: 0.25,
  roseDark: 1.0,
  roseLight: 0.15,
  satDark: 0.95,
  satLight: 0.94,
  blackDark: 0.008,
  grain: 0.012,
  dither: 1.0,
  debugView: 0,
  levels: 5,
  prefilterTaps: 13,
  upsampleTaps: 4,
  compact: true,
};

type U = Record<string, THREE.IUniform>;

/** compact: R11F_G11F_B10F (4 B/px, half the bandwidth of RGBA16F) when the GPU can render to it. */
function makeTarget(w: number, h: number, name: string, compact = false): THREE.WebGLRenderTarget {
  const rt = new THREE.WebGLRenderTarget(Math.max(1, w), Math.max(1, h), {
    type: compact ? THREE.UnsignedInt101111Type : THREE.HalfFloatType,
    format: compact ? THREE.RGBFormat : THREE.RGBAFormat,
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    wrapS: THREE.ClampToEdgeWrapping,
    wrapT: THREE.ClampToEdgeWrapping,
    generateMipmaps: false,
    depthBuffer: false,
    stencilBuffer: false,
  });
  rt.texture.name = `eclipse.post.${name}`;
  return rt;
}

function makeMaterial(name: string, fragmentShader: string, uniforms: U, defines?: Record<string, string>): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    name: `eclipse.post.${name}`,
    uniforms,
    defines: defines ?? {},
    vertexShader: FULLSCREEN_VERT,
    fragmentShader,
    depthTest: false,
    depthWrite: false,
    blending: THREE.NoBlending,
    toneMapped: false,
  });
}

/** Highlight tint multiplier: warmth = amber (less blue), rose = pulls olive/khaki toward champagne (less green). */
const highlightTint = (w: number, rose: number, out: THREE.Vector3): THREE.Vector3 =>
  out.set(1, 1 - 0.035 * w - 0.04 * rose, 1 - 0.11 * w - 0.01 * rose);

/**
 * The whole lens in one pass: theme field → bloom mip chain → (diamond-ring streak + rays) → final grade to the screen.
 * It replaces the core OutputPass (which the module disables) so it can tone map, grade, grain and dither last.
 */
export class EclipsePostPass extends Pass {
  private readonly ctx: AppContext;
  private readonly s: PostSettings;
  private readonly quad: THREE.Mesh;
  private readonly cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

  private width = 1;
  private height = 1;
  /** R11G11B10F bloom targets (needs EXT_color_buffer_float). */
  private readonly compact: boolean;
  private levels = 0;
  private bloomAllowed = true;
  private mips: THREE.WebGLRenderTarget[] = [];
  private ups: THREE.WebGLRenderTarget[] = [];
  private rtTheme: THREE.WebGLRenderTarget | null = null;
  private rtStreakA: THREE.WebGLRenderTarget | null = null;
  private rtStreakB: THREE.WebGLRenderTarget | null = null;
  private rtRays: THREE.WebGLRenderTarget | null = null;

  private readonly mTheme: THREE.ShaderMaterial;
  private readonly mPre: THREE.ShaderMaterial;
  private readonly mDown: THREE.ShaderMaterial;
  private readonly mUp: THREE.ShaderMaterial;
  private readonly mStreakDown: THREE.ShaderMaterial;
  private readonly mStreakBlur: THREE.ShaderMaterial;
  private readonly mRays: THREE.ShaderMaterial;
  private readonly mFinal: THREE.ShaderMaterial;

  /** Shared theme-field uniforms (live objects referenced by several materials). */
  private readonly uThemeTex = { value: null as THREE.Texture | null };
  private readonly uThemeMode = { value: 0 };
  private readonly uThemeConst = { value: 0 };
  private readonly uThreshold = { value: new THREE.Vector2(1, 2.6) };
  private readonly uKneeRatio = { value: 0.5 };

  private readonly knobUV = new THREE.Vector2(0.5, 0.5);
  /** Where the diamond bead is on screen (from celestial; the knob centre when celestial is absent). */
  private readonly burstUV = new THREE.Vector2(0.5, 0.5);
  private streakMaskPx = 0;
  private raysReachPx = 0;
  private readonly rectA = new THREE.Vector4();
  private readonly rectB = new THREE.Vector4();
  private readonly rectR = new THREE.Vector4();
  private themeActive = false;
  private bloomActive = false;
  private burstActive = false;
  private streakEnv = 0;
  private raysEnv = 0;
  private glareEnv = 0;
  private readonly streakTint = new THREE.Color().copy(PALETTE.corona).lerp(new THREE.Color(1, 1, 1), 0.5);
  private readonly raysTint = new THREE.Color().copy(PALETTE.corona).lerp(new THREE.Color(1, 1, 1), 0.55);

  constructor(ctx: AppContext, settings: PostSettings) {
    super();
    this.ctx = ctx;
    this.s = settings;
    this.compact = settings.compact && ctx.renderer.extensions.has('EXT_color_buffer_float');
    this.quad = new THREE.Mesh(fullscreenGeometry());
    this.quad.frustumCulled = false;
    const shared = ctx.uniforms as unknown as U;
    const themeU: U = { tTheme: this.uThemeTex, uThemeMode: this.uThemeMode, uThemeConst: this.uThemeConst };

    this.mTheme = makeMaterial('theme', THEME_FRAG, { ...shared });
    this.mPre = makeMaterial('prefilter', PREFILTER_FRAG, {
      ...themeU,
      tSrc: { value: null },
      uTexel: { value: new THREE.Vector2() },
      uThreshold: this.uThreshold,
      uKneeRatio: this.uKneeRatio,
      uClampMax: { value: settings.clampMax },
      uKarisRef: { value: settings.karisRef },
    });
    this.mDown = makeMaterial('down', DOWN_FRAG, { tSrc: { value: null }, uTexel: { value: new THREE.Vector2() } });
    this.mUp = makeMaterial('up', UP_FRAG, {
      tLow: { value: null },
      tHigh: { value: null },
      uTexel: { value: new THREE.Vector2() },
      uRadius: { value: 1 },
      uScatter: { value: 0.6 },
    }, settings.upsampleTaps >= 9 ? { UP9: '' } : undefined);
    this.mStreakDown = makeMaterial('streakDown', STREAK_DOWN_FRAG, {
      ...shared,
      tSrc: { value: null },
      uTexel: { value: new THREE.Vector2() },
      uThresh: { value: 1 },
      uComp: { value: 6 },
      uMaskR: { value: 100 },
    });
    this.mStreakBlur = makeMaterial('streakBlur', STREAK_BLUR_FRAG, {
      tSrc: { value: null },
      uTexel: { value: new THREE.Vector2() },
      uStep: { value: 1 },
      uL1: { value: 2 },
      uL2: { value: 8 },
    });
    this.mRays = makeMaterial('rays', RAYS_FRAG, {
      ...shared,
      tSrc: { value: null },
      uDensity: { value: 0.8 },
      uDecay: { value: 0.96 },
      uMaskR: { value: 100 },
      uComp: { value: 2 },
      uSeed: { value: 0 },
      uInner: { value: 0 },
      uOuter: { value: 1 },
      uThresh: { value: 0.5 },
      uBurstUV: { value: this.burstUV },
    });
    this.mFinal = makeMaterial('final', FINAL_FRAG, {
      ...shared,
      ...themeU,
      tScene: { value: null },
      tBloom: { value: null },
      tStreak: { value: null },
      tRays: { value: null },
      uBloomOn: { value: 0 },
      uBloomStrength: { value: new THREE.Vector2() },
      uThreshold: this.uThreshold,
      uKneeRatio: this.uKneeRatio,
      uConserve: { value: 1 },
      uBurstOn: { value: 0 },
      uRaysOn: { value: 0 },
      uStreakColor: { value: new THREE.Vector3() },
      uRaysColor: { value: new THREE.Vector3() },
      uRaysReach: { value: 1e6 },
      uBurstUV: { value: this.burstUV },
      uGlareColor: { value: new THREE.Vector3() },
      uGlareShape: { value: new THREE.Vector3(5, 26, 0.5) },
      uCAPx: { value: 0 },
      uVignette: { value: new THREE.Vector2() },
      uExposure: { value: new THREE.Vector2(1, 1) },
      uToneMapper: { value: 0 },
      uLightNeutral: { value: 1 },
      uGradeDark: { value: new THREE.Vector4(1, 0, 0, 1) },
      uGradeLight: { value: new THREE.Vector4(1, 0, 0, 1) },
      uHiTintDark: { value: new THREE.Vector3(1, 1, 1) },
      uHiTintLight: { value: new THREE.Vector3(1, 1, 1) },
      uBlackDark: { value: 0 },
      uGrain: { value: 0 },
      uGrainSeed: { value: 0 },
      uDitherOffset: { value: 0 },
      uDither: { value: 1 },
      uDebugView: { value: 0 },
    });
    this.configure(ctx.quality);
  }

  /** Quality tier / bloom switch changed (also called once at start). */
  configure(q: Quality): void {
    const levels = q.tier === 'high' ? this.s.levels : Math.max(3, this.s.levels - 1);
    this.bloomAllowed = q.bloom;
    // The 13-tap prefilter (steadiest on thin moving highlights) on the high tier; a Karis 4x4 box below it.
    const pre13 = this.s.prefilterTaps >= 13 && q.tier === 'high';
    if (pre13 !== 'PRE13' in this.mPre.defines) {
      this.mPre.defines = pre13 ? { PRE13: '' } : {};
      this.mPre.needsUpdate = true;
    }
    if (levels !== this.levels) {
      this.levels = levels;
      this.allocate();
    }
  }

  setSize(width: number, height: number): void {
    const w = Math.max(1, Math.round(width));
    const h = Math.max(1, Math.round(height));
    if (w === this.width && h === this.height && this.mips.length > 0) return;
    this.width = w;
    this.height = h;
    this.allocate();
  }

  private disposeTargets(): void {
    for (const rt of this.mips) rt.dispose();
    for (const rt of this.ups) rt.dispose();
    this.mips = [];
    this.ups = [];
    this.rtTheme?.dispose();
    this.rtStreakA?.dispose();
    this.rtStreakB?.dispose();
    this.rtRays?.dispose();
    this.rtTheme = this.rtStreakA = this.rtStreakB = this.rtRays = null;
  }

  private allocate(): void {
    this.disposeTargets();
    const W = this.width;
    const H = this.height;
    // Keep the coarsest level ≥ 2 px.
    let n = this.levels;
    while (n > 2 && (Math.floor(W / 2 ** n) < 2 || Math.floor(H / 2 ** n) < 2)) n--;
    for (let i = 0; i < n; i++) {
      const w = Math.max(1, Math.floor(W / 2 ** (i + 1)));
      const h = Math.max(1, Math.floor(H / 2 ** (i + 1)));
      this.mips.push(makeTarget(w, h, `mip${i}`, this.compact));
      if (i < n - 1) this.ups.push(makeTarget(w, h, `up${i}`, this.compact));
    }
    this.rtTheme = makeTarget(Math.ceil(W / 8), Math.ceil(H / 8), 'theme');
    this.rtStreakA = makeTarget(Math.max(2, Math.floor(W / 16)), Math.max(2, Math.floor(H / 4)), 'streakA', this.compact);
    this.rtStreakB = makeTarget(Math.max(2, Math.floor(W / 16)), Math.max(2, Math.floor(H / 4)), 'streakB', this.compact);
    this.rtRays = makeTarget(Math.max(2, Math.floor(W / 4)), Math.max(2, Math.floor(H / 4)), 'rays', this.compact);
    this.uThemeTex.value = this.rtTheme.texture;
  }

  /** Per-frame CPU work: decide which sub-passes run and push the settings into the uniforms. */
  update(f: FrameInfo): void {
    const s = this.s;
    const ch = f.ch;
    const L = f.layout;

    // Theme field: constant at rest, low-res texture while the front moves.
    this.themeActive = ch.wave > 1e-4 && ch.wave < 0.9999;
    this.uThemeMode.value = this.themeActive ? 1 : 0;
    this.uThemeConst.value = ch.wave >= 0.5 ? 1 : 0;

    this.uThreshold.value.set(s.thresholdDark, s.thresholdLight);
    this.uKneeRatio.value = s.kneeRatio;
    this.bloomActive = s.bloom && this.bloomAllowed && this.mips.length >= 2;

    // Diamond-ring burst envelopes.
    this.streakEnv = s.streak > 0 ? ch.flare : 0;
    // The burst is briefer than the flare itself (a pop of light at the peak, not a lingering glow).
    this.raysEnv = s.rays > 0 ? Math.min(1, Math.pow(ch.flare, Math.max(0.5, s.raysPow)) + s.raysGlow * ch.glow) : 0;
    this.glareEnv = s.glare > 0 ? Math.pow(ch.flare, Math.max(0.5, s.glarePow)) : 0;
    this.burstActive = this.bloomActive && Math.max(this.streakEnv, this.raysEnv, this.glareEnv) > 0.01;

    const knobHalfPx = 0.5 * L.knobSize.y * L.pxPerUnit;
    this.knobUV.copy(L.knobUV);
    const cs = celestialShared;
    if (cs.frame >= 0 && f.frame - cs.frame <= 1) this.burstUV.copy(cs.beadUV);
    else this.burstUV.copy(L.knobUV);

    const pu = this.mPre.uniforms;
    pu.uClampMax.value = s.clampMax;
    pu.uKarisRef.value = Math.max(0.05, s.karisRef);
    this.mUp.uniforms.uRadius.value = s.radius;
    this.mUp.uniforms.uScatter.value = s.scatter;

    const fu = this.mFinal.uniforms;
    if (this.burstActive && this.rtStreakB) {
      const sd = this.mStreakDown.uniforms;
      sd.uThresh.value = s.streakThreshold;
      sd.uComp.value = s.streakComp;
      this.streakMaskPx = Math.max(6, s.streakMask * knobHalfPx);
      sd.uMaskR.value = this.streakMaskPx;
      const sb = this.mStreakBlur.uniforms;
      const sw = this.rtStreakB.width;
      const lenTex = Math.max(2, s.streakLength * sw);
      // Bright short core, faint tail: a thin anamorphic line through the bead, not a scratch across the lens.
      sb.uL2.value = lenTex / 3.5;
      sb.uL1.value = lenTex / 10;
      sb.uStep.value = (lenTex * 1.05) / 24;
      const ru = this.mRays.uniforms;
      const fl = ch.flare;
      ru.uDensity.value = s.raysDensity * (0.6 + 0.4 * fl);
      ru.uDecay.value = s.raysDecay;
      ru.uMaskR.value = Math.max(6, s.raysMask * knobHalfPx);
      ru.uComp.value = s.raysComp;
      ru.uThresh.value = s.raysThreshold;
      const resScale0 = f.size.pixelHeight / 1440;
      ru.uInner.value = s.raysInnerPx * resScale0;
      ru.uOuter.value = s.raysInnerPx * resScale0 + 0.3 * knobHalfPx;
      const srcR = Math.max(6, s.raysMask * knobHalfPx);
      this.raysReachPx = Math.max(2 * srcR, (srcR / Math.max(0.05, 1 - ru.uDensity.value)) * 1.15);
      fu.uRaysReach.value = this.raysReachPx;
      ru.uSeed.value = (Math.floor(f.time * 60) % 61) * 7.13;
    }

    fu.uBloomOn.value = this.bloomActive ? 1 : 0;
    const glare = 1 + s.bloomFlare * ch.flare * (f.state.reducedMotion ? 0.5 : 1);
    fu.uBloomStrength.value.set(s.bloomDark * glare, s.bloomLight * glare);
    fu.uConserve.value = s.conserve;
    fu.uBurstOn.value = this.burstActive ? 1 : 0;
    const calm = f.state.reducedMotion ? 0.5 : 1;
    const sg = s.streak * this.streakEnv * calm;
    fu.uStreakColor.value.set(this.streakTint.r * sg, this.streakTint.g * sg, this.streakTint.b * sg);
    const rg = s.rays * this.raysEnv * calm;
    fu.uRaysColor.value.set(this.raysTint.r * rg, this.raysTint.g * rg, this.raysTint.b * rg);
    const resScale = f.size.pixelHeight / 1440;
    const gg = s.glare * this.glareEnv * calm;
    fu.uGlareColor.value.set(this.streakTint.r * gg, this.streakTint.g * gg, this.streakTint.b * gg);
    fu.uGlareShape.value.set(Math.max(0.5, s.glareCorePx * resScale), Math.max(1, s.glareHaloPx * resScale), s.glareShafts);
    // (≤ 0.6 px on dense screens: small bright features near the corners must never grow colour fringes)
    const caPx = (s.ca + s.caFlare * ch.flare * (calm - 0.5) * 2) * resScale;
    fu.uCAPx.value = this.ctx.quality.tier === 'low' ? 0 : f.size.dpr >= 2 ? Math.min(caPx, 0.6) : caPx;
    fu.uVignette.value.set(s.vignetteDark, s.vignetteLight);
    // Honour the shared exposure hooks (core Lighting.exposure and renderer.toneMappingExposure, both 1 by default).
    const ex = f.light.exposure * this.ctx.renderer.toneMappingExposure;
    fu.uExposure.value.set(s.exposureDark * ex, s.exposureLight * ex);
    fu.uToneMapper.value = s.toneMapper >= 0.5 ? 1 : 0;
    fu.uLightNeutral.value = s.lightNeutral;
    fu.uGradeDark.value.set(s.contrastDark, s.liftDark, s.tintDark, s.satDark);
    fu.uGradeLight.value.set(s.contrastLight, s.liftLight, s.tintLight, s.satLight);
    highlightTint(s.warmthDark, s.roseDark, fu.uHiTintDark.value as THREE.Vector3);
    highlightTint(s.warmthLight, s.roseLight, fu.uHiTintLight.value as THREE.Vector3);
    fu.uBlackDark.value = s.blackDark;
    fu.uGrain.value = s.grain;
    fu.uGrainSeed.value = f.state.reducedMotion ? 1 : (Math.floor(f.time * 24) % 997) + 1;
    fu.uDitherOffset.value = (Math.floor(f.time * 60) % 32) * 5.588;
    fu.uDither.value = s.dither;
    fu.uDebugView.value = s.debugView;
  }

  /**
   * Draw a fullscreen pass. Every pass overwrites its whole target, so clear first: on tile-based GPUs (Apple, mobile)
   * that turns the attachment load into a free clear instead of reading the old contents back from memory.
   * With a scissor rect only that region is shaded (the rest stays cleared to 0).
   */
  private blit(renderer: THREE.WebGLRenderer, m: THREE.ShaderMaterial, target: THREE.WebGLRenderTarget | null, scissor?: THREE.Vector4): void {
    // The same material is reused for consecutive draws (mip chain): force three to re-upload its uniforms.
    m.uniformsNeedUpdate = true;
    this.quad.material = m;
    if (target) target.scissorTest = false;
    renderer.setRenderTarget(target);
    renderer.clear(true, false, false);
    if (target && scissor) {
      target.scissor.copy(scissor);
      target.scissorTest = true;
      renderer.setRenderTarget(target); // re-applies the target's scissor state
    }
    renderer.render(this.quad, this.cam);
    if (target) target.scissorTest = false;
  }

  /** Pixel rect of a target around the knob (or `centre`): ±rx/±ry main-buffer px (full width when fullWidth). */
  private knobRect(rt: THREE.WebGLRenderTarget, rxPx: number, ryPx: number, fullWidth: boolean, out: THREE.Vector4, centre: THREE.Vector2 = this.knobUV): THREE.Vector4 {
    const sx = rt.width / this.width;
    const sy = rt.height / this.height;
    const cx = centre.x * rt.width;
    const cy = centre.y * rt.height;
    const x0 = fullWidth ? 0 : Math.max(0, Math.floor(cx - rxPx * sx) - 2);
    const x1 = fullWidth ? rt.width : Math.min(rt.width, Math.ceil(cx + rxPx * sx) + 2);
    const y0 = Math.max(0, Math.floor(cy - ryPx * sy) - 2);
    const y1 = Math.min(rt.height, Math.ceil(cy + ryPx * sy) + 2);
    return out.set(x0, y0, Math.max(1, x1 - x0), Math.max(1, y1 - y0));
  }

  render(renderer: THREE.WebGLRenderer, writeBuffer: THREE.WebGLRenderTarget, readBuffer: THREE.WebGLRenderTarget): void {
    const src = readBuffer.texture;

    if (this.themeActive && this.rtTheme) this.blit(renderer, this.mTheme, this.rtTheme);

    let bloomTex: THREE.Texture | null = null;
    if (this.bloomActive) {
      const n = this.mips.length;
      const pu = this.mPre.uniforms;
      pu.tSrc.value = src;
      (pu.uTexel.value as THREE.Vector2).set(1 / readBuffer.width, 1 / readBuffer.height);
      this.blit(renderer, this.mPre, this.mips[0]);
      const du = this.mDown.uniforms;
      for (let i = 1; i < n; i++) {
        const prev = this.mips[i - 1];
        du.tSrc.value = prev.texture;
        (du.uTexel.value as THREE.Vector2).set(1 / prev.width, 1 / prev.height);
        this.blit(renderer, this.mDown, this.mips[i]);
      }
      const uu = this.mUp.uniforms;
      for (let i = n - 2; i >= 0; i--) {
        const low = i === n - 2 ? this.mips[n - 1] : this.ups[i + 1];
        uu.tLow.value = low.texture;
        uu.tHigh.value = this.mips[i].texture;
        (uu.uTexel.value as THREE.Vector2).set(1 / low.width, 1 / low.height);
        this.blit(renderer, this.mUp, this.ups[i]);
      }
      bloomTex = this.ups[0].texture;

      if (this.burstActive && this.rtStreakA && this.rtStreakB && this.rtRays) {
        const sd = this.mStreakDown.uniforms;
        sd.tSrc.value = src;
        (sd.uTexel.value as THREE.Vector2).set(1 / readBuffer.width, 1 / readBuffer.height);
        // Only the rows/columns around the celestial body can hold the bead: shade just that rect.
        this.blit(renderer, this.mStreakDown, this.rtStreakA, this.knobRect(this.rtStreakA, this.streakMaskPx, this.streakMaskPx, false, this.rectA));
        const sb = this.mStreakBlur.uniforms;
        sb.tSrc.value = this.rtStreakA.texture;
        (sb.uTexel.value as THREE.Vector2).set(1 / this.rtStreakA.width, 1 / this.rtStreakA.height);
        this.blit(renderer, this.mStreakBlur, this.rtStreakB, this.knobRect(this.rtStreakB, 0, this.streakMaskPx, true, this.rectB));
        if (this.raysEnv > 0.01) {
          const ru = this.mRays.uniforms;
          ru.tSrc.value = this.mips[1].texture;
          this.blit(renderer, this.mRays, this.rtRays, this.knobRect(this.rtRays, this.raysReachPx, this.raysReachPx, false, this.rectR, this.burstUV));
        }
      }
    }

    const fu = this.mFinal.uniforms;
    fu.tScene.value = src;
    fu.tBloom.value = bloomTex;
    fu.tStreak.value = this.burstActive ? (this.rtStreakB?.texture ?? null) : null;
    fu.tRays.value = this.burstActive ? (this.rtRays?.texture ?? null) : null;
    fu.uRaysOn.value = this.burstActive && this.raysEnv > 0.01 ? 1 : 0;
    this.blit(renderer, this.mFinal, this.renderToScreen ? null : writeBuffer);
  }

  /** For the debug panel / reports. */
  info(): Record<string, unknown> {
    return {
      size: [this.width, this.height],
      levels: this.mips.map((m) => `${m.width}x${m.height}`),
      bloom: this.bloomActive,
      theme: this.themeActive,
      burst: this.burstActive,
    };
  }

  dispose(): void {
    this.disposeTargets();
    for (const m of [this.mTheme, this.mPre, this.mDown, this.mUp, this.mStreakDown, this.mStreakBlur, this.mRays, this.mFinal]) m.dispose();
  }
}