import type { AppContext } from '../../core/types';

type FrameFn = (dt: number, opts?: { advance?: boolean; render?: boolean }) => void;
interface AppLike {
  frame: FrameFn;
}

export interface TimeScale {
  /** Multiplier applied to every live frame's dt (0 = freeze, 0.25 = slow motion, 1 = normal). */
  scale: number;
  /** False in capture mode (deterministic stepping) or when the app instance is unreachable. */
  readonly active: boolean;
  dispose(): void;
}

/**
 * Debug-only slow motion: wraps the live app's frame(dt) so springs, wobbles and time-based shaders all slow down
 * together (scene time advances at `scale`). Never installed in capture mode. Core has no time-scale hook, so this
 * patches the instance method exposed through window.__app.app and restores it on dispose.
 */
export function installTimeScale(ctx: AppContext): TimeScale {
  const app = (window as unknown as { __app?: { app?: AppLike } }).__app?.app;
  const ts = { scale: 1, active: false, dispose: (): void => undefined };
  if (ctx.capture || !app || typeof app.frame !== 'function') return ts;
  const hadOwn = Object.prototype.hasOwnProperty.call(app, 'frame');
  const prev = app.frame;
  const orig = prev.bind(app);
  app.frame = (dt, opts) => orig(dt * (Number.isFinite(ts.scale) ? Math.max(0, ts.scale) : 1), opts);
  ts.active = true;
  ts.dispose = () => {
    if (hadOwn) app.frame = prev;
    else delete (app as Partial<AppLike>).frame;
    ts.active = false;
  };
  return ts;
}