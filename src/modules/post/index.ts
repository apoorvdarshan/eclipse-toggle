import type { FrameInfo, ModuleFactory, Quality } from '../../core/types';
import { DEFAULT_SETTINGS, EclipsePostPass, type PostSettings } from './pass';

/** [key, min, max, step] for the debug panel. */
const TWEAKS: ReadonlyArray<readonly [keyof PostSettings, number, number, number]> = [
  ['bloomDark', 0, 2, 0.01],
  ['bloomLight', 0, 2, 0.01],
  ['bloomFlare', 0, 3, 0.01],
  ['thresholdDark', 0.2, 4, 0.01],
  ['thresholdLight', 0.2, 8, 0.01],
  ['kneeRatio', 0.05, 1, 0.01],
  ['scatter', 0, 1, 0.01],
  ['radius', 0.5, 2, 0.01],
  ['conserve', 0, 1, 0.01],
  ['karisRef', 0.25, 32, 0.25],
  ['streak', 0, 8, 0.05],
  ['streakThreshold', 0, 32, 0.1],
  ['streakLength', 0.02, 0.5, 0.005],
  ['streakComp', 0.25, 64, 0.25],
  ['glare', 0, 8, 0.05],
  ['glareCorePx', 0.5, 30, 0.5],
  ['glareHaloPx', 2, 120, 1],
  ['glareShafts', 0, 1, 0.01],
  ['glarePow', 0.5, 6, 0.05],
  ['rays', 0, 8, 0.05],
  ['raysPow', 0.5, 6, 0.05],
  ['raysInnerPx', 0, 40, 0.5],
  ['raysGlow', 0, 1, 0.01],
  ['raysDensity', 0.1, 1, 0.01],
  ['raysDecay', 0.85, 1, 0.001],
  ['raysComp', 0.1, 16, 0.05],
  ['raysThreshold', 0, 8, 0.05],
  ['streakMask', 0.1, 2, 0.01],
  ['raysMask', 0.1, 2, 0.01],
  ['ca', 0, 3, 0.05],
  ['caFlare', 0, 3, 0.05],
  ['vignetteDark', 0, 1, 0.01],
  ['vignetteLight', 0, 1, 0.01],
  ['exposureDark', 0.25, 4, 0.01],
  ['exposureLight', 0.25, 4, 0.01],
  ['toneMapper', 0, 1, 1],
  ['lightNeutral', 0, 1, 0.01],
  ['contrastDark', 0.7, 1.5, 0.01],
  ['contrastLight', 0.7, 1.5, 0.01],
  ['liftDark', -0.3, 0.3, 0.005],
  ['liftLight', -0.3, 0.3, 0.005],
  ['tintDark', 0, 1, 0.01],
  ['tintLight', 0, 1, 0.01],
  ['warmthDark', -1, 2, 0.01],
  ['warmthLight', -1, 2, 0.01],
  ['roseDark', -1, 2, 0.01],
  ['roseLight', -1, 2, 0.01],
  ['satDark', 0, 2, 0.01],
  ['satLight', 0, 2, 0.01],
  ['blackDark', 0, 0.05, 0.001],
  ['grain', 0, 0.05, 0.001],
  ['dither', 0, 2, 0.05],
  ['debugView', 0, 3, 1],
];

/** `?tm=neutral|agx`, `?bloom=0`, and `?post.<setting>=<number>` overrides (handy for A/B captures). */
function applyParams(params: URLSearchParams, s: PostSettings): void {
  const tm = params.get('tm');
  if (tm === 'neutral') s.toneMapper = 1;
  else if (tm === 'agx') s.toneMapper = 0;
  if (params.get('bloom') === '0') s.bloom = false;
  const rec = s as unknown as Record<string, number | boolean>;
  for (const [k, v] of params) {
    if (!k.startsWith('post.')) continue;
    const key = k.slice(5);
    if (!(key in rec)) continue;
    if (typeof rec[key] === 'boolean') rec[key] = v === '1' || v === 'true';
    else if (v !== '' && Number.isFinite(Number(v))) rec[key] = Number(v);
  }
}

/**
 * post — the lens. Replaces the core OutputPass with one HDR pass: energy-conserving mip-chain bloom (threshold per
 * pixel by the light front), the diamond-ring burst (a short anamorphic streak through the bead + a brief burst of
 * rays radiating from it, only while the flare lives), whisper CA, then one tone curve for the whole frame (AgX toe;
 * the day blends Khronos Neutral into the highlights by the global theme channel), a global per-theme grade and
 * vignette, luminance-weighted grain and triangular dither.
 */
const create: ModuleFactory = async (ctx) => {
  const settings: PostSettings = { ...DEFAULT_SETTINGS };
  applyParams(ctx.params, settings);

  const pass = new EclipsePostPass(ctx, settings);
  const composer = ctx.composer;
  ctx.outputPass.enabled = false;
  ctx.addPostPass(pass);

  const offQuality = ctx.events.on('quality', (q: Quality) => pass.configure(q));
  ctx.tweaks.add({ folder: 'post', target: settings, key: 'bloom', label: 'bloom on' });
  for (const [key, min, max, step] of TWEAKS) ctx.tweaks.add({ folder: 'post', target: settings, key, min, max, step });

  let testcard: { update(f: FrameInfo): void; dispose(): void } | null = null;
  if (ctx.params.has('posttest')) {
    const mod = await import('./testcard');
    testcard = mod.createTestcard(ctx);
  }

  /** Our pass must stay the last enabled pass (it writes display-referred, dithered 8-bit output). */
  const keepLast = (): void => {
    const passes = composer.passes;
    let last = -1;
    for (let i = passes.length - 1; i >= 0; i--) {
      if (passes[i].enabled) {
        last = i;
        break;
      }
    }
    if (passes[last] !== pass) {
      composer.removePass(pass);
      composer.addPass(pass);
    }
  };

  // Inspection hook for the debug panel / capture scripts only.
  if (ctx.debug || ctx.capture) (window as unknown as { __post?: unknown }).__post = { settings, info: () => pass.info() };

  return {
    name: 'post',
    phase: 'visual',
    update(f: FrameInfo) {
      if (ctx.outputPass.enabled) ctx.outputPass.enabled = false;
      keepLast();
      testcard?.update(f);
      pass.update(f);
    },
    dispose() {
      offQuality();
      composer.removePass(pass);
      ctx.outputPass.enabled = true;
      pass.dispose();
      testcard?.dispose();
      delete (window as unknown as { __post?: unknown }).__post;
    },
  };
};

export default create;