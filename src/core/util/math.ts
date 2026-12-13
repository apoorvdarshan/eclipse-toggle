export const clamp = (x: number, a = 0, b = 1): number => Math.min(b, Math.max(a, x));
export const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;
export const invLerp = (a: number, b: number, x: number): number => clamp((x - a) / (b - a));
export const remap = (x: number, a: number, b: number, c: number, d: number): number => lerp(c, d, invLerp(a, b, x));
export const smoothstep = (a: number, b: number, x: number): number => {
  const t = invLerp(a, b, x);
  return t * t * (3 - 2 * t);
};
export const smootherstep = (a: number, b: number, x: number): number => {
  const t = invLerp(a, b, x);
  return t * t * t * (t * (t * 6 - 15) + 10);
};
/** Gaussian bump centred at c with width w. */
export const bump = (x: number, c: number, w: number): number => {
  const d = (x - c) / w;
  return Math.exp(-d * d);
};
/** Frame-rate independent exponential smoothing toward target (lambda in 1/s). Safe with dt = 0. */
export const damp = (current: number, target: number, lambda: number, dt: number): number =>
  lerp(current, target, 1 - Math.exp(-lambda * dt));
/** Damped spring step (semi-implicit Euler with sub-steps). omega: angular frequency (rad/s), zeta: damping ratio. */
export function spring(x: number, v: number, target: number, omega: number, zeta: number, dt: number): [number, number] {
  if (dt <= 0) return [x, v];
  const steps = Math.max(1, Math.ceil(dt / (1 / 240)));
  const h = dt / steps;
  for (let i = 0; i < steps; i++) {
    const a = -2 * zeta * omega * v - omega * omega * (x - target);
    v += a * h;
    x += v * h;
  }
  return [x, v];
}
export const easeOutCubic = (t: number): number => 1 - Math.pow(1 - clamp(t), 3);
export const easeInOutCubic = (t: number): number => {
  const x = clamp(t);
  return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
};