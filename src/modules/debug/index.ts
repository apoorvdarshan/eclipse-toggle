import type { ModuleFactory } from '../../core/types';

/**
 * Debug tooling (`?debug`): lil-gui panel built from ctx.tweaks (+ late entries), a Timeline (scrub p, hold/release,
 * toggle, replays, loop, slow motion, live state/channel readouts, measured beats), the Choreography tunables,
 * layer/post-pass toggles, copy/paste settings, and a canvas overlay plotting every channel over p. Without
 * `?debug` this module is a no-op and neither lil-gui nor the panel code is loaded.
 */
const create: ModuleFactory = async (ctx) => {
  if (!ctx.debug) return { name: 'debug', phase: 'output' };
  const { createDebugPanel } = await import('./panel');
  return createDebugPanel(ctx);
};

export default create;