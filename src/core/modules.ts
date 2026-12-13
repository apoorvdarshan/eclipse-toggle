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
};

export const DEFAULT_ORDER: string[] = Object.keys(MODULES);