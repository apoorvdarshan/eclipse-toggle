import type { ModuleFactory } from './types';

type Loader = () => Promise<{ default: ModuleFactory }>;

/**
 * Module registry, in update order within each phase. Loaded dynamically so one broken module can't break the rest.
 *
 * Variants: register an extra entry named `<base>-<variant>` (e.g. `'silk-x': () => import('../modules/silk-x/index')`)
 * and load it with `?use=silk-x`; core swaps it in for its base module (see `loadModules` in app.ts). None are
 * registered in production.
 */
export const MODULES: Record<string, Loader> = {
  quality: () => import('../modules/quality/index'),
  controller: () => import('../modules/controller/index'),
  silk: () => import('../modules/silk/index'),
  lightplay: () => import('../modules/lightplay/index'),
  track: () => import('../modules/track/index'),
  celestial: () => import('../modules/celestial/index'),
  knob: () => import('../modules/knob/index'),
  post: () => import('../modules/post/index'),
  audio: () => import('../modules/audio/index'),
  page: () => import('../modules/page/index'),
  debug: () => import('../modules/debug/index'),
};

/** Modules loaded by default (variants excluded). */
export const DEFAULT_ORDER: string[] = [
  'quality', 'controller', 'silk', 'lightplay', 'track', 'celestial', 'knob', 'post', 'audio', 'page', 'debug',
];
