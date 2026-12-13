import type { ModuleFactory } from './types';

type Loader = () => Promise<{ default: ModuleFactory }>;

/** Module registry, in update order within each phase. Loaded dynamically so one broken module can't break the rest. */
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
  // Competing background variants (load with ?use=silk-a, which swaps it in for silk).
  'silk-a': () => import('../modules/silk-a/index'),
  'silk-b': () => import('../modules/silk-b/index'),
  'silk-c': () => import('../modules/silk-c/index'),
};

/** Modules loaded by default (variants excluded). */
export const DEFAULT_ORDER: string[] = [
  'quality', 'controller', 'silk', 'lightplay', 'track', 'celestial', 'knob', 'post', 'audio', 'page', 'debug',
];
