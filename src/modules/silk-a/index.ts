import * as THREE from 'three';
import type { FrameInfo, Module, ModuleFactory } from '../../core/types';
import { GLSL_COMMON, GLSL_SHARED_UNIFORMS } from '../../core/glsl/common';
import { FULLSCREEN_VERT, fullscreenMesh } from '../../core/util/fullscreen';
import { CAMERA } from '../../core/layout';
import { damp, smoothstep } from '../../core/util/math';
import { SILKA_FRAG } from './shader';

/**
 * silk-a — the satin world, variant A: a fullscreen analytic height-field drape (sculpted ridges with exact
 * derivatives) shaded as satin charmeuse under a studio of prefiltered softboxes, a sun whose light follows the local
 * daylight (shared themeField as a falloff) and a real point light in the knob (moon → diamond flash → sun).
 * Everything is lighting: no masks, no crossfades of finished images.
 */

const NR = 6;
/** Ridges (the first NS) that cast shadows / occlude reflections. */
const NS = 3;
const NB = 4;
const DEG = Math.PI / 180;

interface RidgeDef {
  /** centre line y = c0 + c1 x + c2 x² + c3 x³ (composition units: screen heights, x right, y up) */
  c: [number, number, number, number];
  /** amplitude */
  A: number;
  /** half-width below / above the crest */
  lo: number;
  hi: number;
  /** width fan: σ ≈ σ0·(1 + fan·x) — the folds tighten toward the top-left, broaden toward the right */
  fan: number;
  /** amplitude taper along x: x0, x1, tMin */
  taper: [number, number, number];
  /** tail weight of the profile (0 = compact r³ … 1 = long r flank) */
  w: number;
  /** breathing: crest drift amplitude, period (s), phase; amplitude swell, period (s) */
  br: [number, number, number, number, number];
}

/** The drape: an S-crest just below the toggle, a crest above it with a deep valley between, tighter folds at the edges. */
const RIDGES: RidgeDef[] = [
  // A — the hero S-crest: rises from the lower left, levels out just below the toggle, climbs to the upper right
  { c: [-0.245, 0.15, 0.0, 0.36], A: 0.17, lo: 0.06, hi: 0.12, fan: 0.3, taper: [-3, -2, 1], w: 0.25, br: [0.006, 29, 0.3, 0.035, 37] },
  // B — above the deep valley: passes over the toggle and curls down toward its upper-left corner
  { c: [0.28, 0.27, 0.07, 0.05], A: 0.13, lo: 0.05, hi: 0.11, fan: 0.3, taper: [-3, -2, 1], w: 0.25, br: [0.006, 23, 1.7, 0.03, 31] },
  // D — the bottom-right fold
  { c: [-0.48, 0.27, 0.0, 0.27], A: 0.09, lo: 0.04, hi: 0.075, fan: 0.25, taper: [-0.3, 0.45, 0.15], w: 0.3, br: [0.005, 27, 0.9, 0.04, 41] },
  // C — the top-left fold
  { c: [0.5, 0.33, 0.09, 0.0], A: 0.07, lo: 0.03, hi: 0.055, fan: 0.2, taper: [0.2, -0.6, 0.1], w: 0.3, br: [0.005, 31, 2.9, 0.04, 27] },
  // C2, E — tight accents in the corners (no shadow tests: they're small)
  { c: [0.64, 0.37, 0.11, 0.0], A: 0.025, lo: 0.016, hi: 0.028, fan: 0.2, taper: [0.0, -0.6, 0.0], w: 0.3, br: [0.004, 37, 4.1, 0.05, 23] },
  { c: [-0.64, 0.28, 0.0, 0.3], A: 0.025, lo: 0.016, hi: 0.028, fan: 0.2, taper: [0.0, 0.6, 0.0], w: 0.3, br: [0.004, 33, 5.3, 0.05, 29] },
];

interface BoxDef {
  /** hard upper edge (gnomonic y, 0 = none) */
  top?: number;
  az: number;
  el: number;
  hu: number;
  hv: number;
  feather: number;
  night: [number, number, number];
  day: [number, number, number];
}

const BOXES: BoxDef[] = [
  // K1 — long key strip, upper left (Gaussian across, hard upper edge): luminous bands hugging the crests' lit side
  { az: 128, el: 32, hu: 1.0, hv: 0.12, top: 0.05, feather: 0.08, night: [1.0, 0.72, 0.42], day: [1.0, 0.97, 0.92] },
  // K2 — broad overhead box: day gloss on crests and flats (dark at night: it would light the valleys)
  { az: 70, el: 60, hu: 0.8, hv: 0.22, feather: 0.1, night: [0, 0, 0], day: [1.0, 0.98, 0.95] },
  // K4 — thin hot strip just above the key: a crisp line right at the shoulder of the crests
  { az: 128, el: 44, hu: 0.9, hv: 0.022, top: 0, feather: 0.03, night: [1.0, 0.84, 0.62], day: [1.0, 0.98, 0.95] },
  // K3 — low cool rim from the lower right: the thin line on the shadow side
  { az: -45, el: 18, hu: 1.2, hv: 0.045, feather: 0.05, night: [0.84, 0.88, 0.95], day: [1.0, 0.97, 0.93] },
];

/** Tunables (all numbers: `?silka.<key>=<value>` overrides any of them for A/B captures). */
const DEFAULTS = {
  depth: 1.0,
  swellAmp: 0.01,
  swellKx: 2.3,
  swellKy: 3.1,
  portraitRot: 0.45,
  portraitZoom: 0.35,
  parallax: 0.004,
  clothZ: 1.0,
  sway: 0.8,
  // night
  boxKey: 2.4,
  boxRim: 0.16,
  boxLine: 0.7,
  dayBoxLine: 0.8,
  hush: 0.82,
  poolX: -0.06,
  poolY: 0.02,
  poolR: 0.42,
  poolDepth: 0.98,
  // day
  dayBoxKey: 3.0,
  dayBoxTop: 1.4,
  dayBoxRim: 0.0,
  dome: 0.2,
  keyAz: 128,
  elevLow: 4,
  elevHigh: 50,
  penumbra: 0.06,
  shadow: 0.6,
  keyLo: 0.5,
  keyHi: 0.32,
  sky: 0.44,
  bounce: 0.35,
  // material
  alphaT: 0.32,
  alphaB: 0.1,
  sheen: 0.0,
  specOcc: 0.5,
  specOccR: 1.0,
  aoMin: 0.65,
  aoLo: -0.02,
  aoHi: 0.1,
  cavity: 0.35,
  // knob light
  knobR2: 0.3,
  knobAT: 0.22,
  knobAB: 0.07,
  moonDif: 0.6,
  moonSpc: 0.18,
  flash: 4,
  sun: 8,
  sunTheme: 4,
  sunDif: 0.7,
  sunSpc: 2.2,
  spreadR: 0.65,
  reach0: 2.2,
  reach1: 3.0,
  feather: 0.06,
  // output
  expoDark: 1.0,
  expoLight: 1.0,
  debug: 0,
  ripple: 1.0,
};
type Settings = typeof DEFAULTS;

const RIPPLE = { speed: 0.5, width: 0.08, life: 2.4, decay: 0.75, amp: 0.26 };

const v3 = (r: number, g: number, b: number): THREE.Vector3 => new THREE.Vector3(r, g, b);

const create: ModuleFactory = (ctx) => {
  const S: Settings = { ...DEFAULTS };
  for (const [k, v] of ctx.params) {
    if (!k.startsWith('silka.')) continue;
    const key = k.slice(6) as keyof Settings;
    if (key in S && v !== '' && Number.isFinite(Number(v))) S[key] = Number(v);
  }

  const u = {
    ...ctx.uniforms,
    uRC: { value: RIDGES.map(() => new THREE.Vector4()) },
    uRP: { value: RIDGES.map(() => new THREE.Vector4()) },
    uRT: { value: RIDGES.map((r) => new THREE.Vector4(r.taper[0], 1 / (r.taper[1] - r.taper[0]), r.taper[2], r.w)) },
    uSwell: { value: new THREE.Vector4() },
    uComp: { value: new THREE.Vector4(1, 0, 1, 0) },
    uPar: { value: new THREE.Vector2() },
    uWorld: { value: new THREE.Vector4() },
    uCam: { value: new THREE.Vector3(0, 0, CAMERA.z) },
    uDepth: { value: 1 },
    uKeyAz: { value: new THREE.Vector2() },
    uKeyE: { value: new THREE.Vector4() },
    uKeyLo: { value: new THREE.Vector3() },
    uKeyHi: { value: new THREE.Vector3() },
    uSky: { value: new THREE.Vector3() },
    uSkyDir: { value: new THREE.Vector3(-0.4, 0.5, 0.75).normalize() },
    uBoxC: { value: BOXES.map(() => new THREE.Vector3()) },
    uBoxU: { value: BOXES.map(() => new THREE.Vector3()) },
    uBoxV: { value: BOXES.map(() => new THREE.Vector3()) },
    uBoxS: { value: BOXES.map((b) => new THREE.Vector4(b.hu, b.hv, b.feather, b.top ?? 0)) },
    uBoxN: { value: BOXES.map(() => new THREE.Vector3()) },
    uBoxD: { value: BOXES.map(() => new THREE.Vector3()) },
    uDome: { value: new THREE.Vector3() },
    uPool: { value: new THREE.Vector4() },
    uKnobPos: { value: new THREE.Vector3() },
    uKnobDif: { value: new THREE.Vector3() },
    uKnobSpc: { value: new THREE.Vector3() },
    uKnobP: { value: new THREE.Vector4() },
    uKnobReach: { value: 0.1 },
    uSkyLo: { value: new THREE.Vector3() },
    uAlbN: { value: v3(0.02, 0.016, 0.013) },
    uAlbD: { value: v3(0.88, 0.86, 0.83) },
    uAlbMix: { value: 0 },
    uSpread: { value: new THREE.Vector3(0.06, 1, 0.8) },
    uMat: { value: new THREE.Vector4() },
    uSheenN: { value: v3(0.5, 0.4, 0.3) },
    uSheenD: { value: v3(1, 1, 1) },
    uAO: { value: new THREE.Vector4() },
    uBounce: { value: new THREE.Vector3() },
    uRipple: { value: new THREE.Vector4(0, 0, RIPPLE.width, 0) },
    uExpo: { value: 1 },
    uSpecOccR: { value: 1 },
    uDbg: { value: 0 },
  };

  const material = new THREE.ShaderMaterial({
    name: 'eclipse.silk-a',
    uniforms: u,
    defines: { NR: String(NR), NS: String(NS), NB: String(NB), ...(S.debug > 0 ? { SILKA_DEBUG: '1' } : {}) },
    vertexShader: FULLSCREEN_VERT,
    fragmentShader: GLSL_SHARED_UNIFORMS + GLSL_COMMON + SILKA_FRAG,
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
  });
  const mesh = fullscreenMesh(material);
  mesh.name = 'silk-a';
  mesh.renderOrder = -100;
  ctx.scenes.bgScreen.add(mesh);

  // tweakables
  const removers: Array<() => void> = [];
  const tw = (key: keyof Settings, min: number, max: number, step = 0.01): void => {
    removers.push(ctx.tweaks.add({ folder: 'silk-a', target: S, key, min, max, step }));
  };
  tw('depth', 0.3, 2);
  tw('boxKey', 0, 6);
  tw('boxLine', 0, 3);
  tw('boxRim', 0, 2);
  tw('hush', 0, 1);
  tw('dayBoxKey', 0, 4);
  tw('keyHi', 0, 2);
  tw('sky', 0, 2);
  tw('elevLow', 0, 30, 0.5);
  tw('elevHigh', 10, 80, 0.5);
  tw('alphaT', 0.02, 0.8);
  tw('alphaB', 0.02, 0.5);
  tw('sun', 0, 40, 0.1);
  tw('flash', 0, 80, 0.1);
  tw('expoDark', 0.2, 3);
  tw('expoLight', 0.2, 3);
  tw('debug', 0, 6, 1);

  // toggle ripple
  let rippleT0 = -1e9;
  // verification aid: ?silka.rippleAt=<age s> shows a ripple of that age in stills
  const rippleAt = Number(ctx.params.get('silka.rippleAt') ?? NaN);
  const offToggle = ctx.events.on('toggle', () => {
    if (!ctx.state.reducedMotion) rippleT0 = ctx.time();
  });

  // direction of travel: 1 = dawn (going light), 0 = dusk; held while p is still (stills and scrubbing read as dawn)
  let dir = 1;
  const tmp = new THREE.Vector3();
  const cA = new THREE.Vector3();
  const cB = new THREE.Vector3();

  const update = (f: FrameInfo): void => {
    const s = f.state;
    const ch = f.ch;
    const L = f.layout;
    const motion = s.reducedMotion ? 0 : 1;
    const t = f.time;

    // ---- drape (breathing: slow drift of the crests + amplitude swells) ----
    for (let i = 0; i < NR; i++) {
      const r = RIDGES[i];
      const [da, dp, ph, aa, ap] = r.br;
      const drift = motion * da * Math.sin((t * 2 * Math.PI) / dp + ph);
      const swell = 1 + motion * aa * Math.sin((t * 2 * Math.PI) / ap + ph * 1.7);
      u.uRC.value[i].set(r.c[0] + drift, r.c[1], r.c[2], r.c[3]);
      u.uRP.value[i].set(r.A * swell, 1 / r.lo, 1 / r.hi, r.fan); // shader: 1/σ·(1 − fan·x) ≈ 1/(σ·(1 + fan·x))
    }
    u.uSwell.value.set(S.swellAmp, S.swellKx, S.swellKy, motion * t * ((2 * Math.PI) / 34));
    u.uDepth.value = S.depth;

    // ---- composition: portrait screens turn the folds steeper and show more of them ----
    const aspect = f.size.aspect;
    const pr = 1 - smoothstep(0.55, 1.0, aspect);
    const rot = -pr * S.portraitRot; // negative: coordinates turn clockwise → the folds sweep up more steeply
    u.uComp.value.set(Math.cos(rot), Math.sin(rot), 1 + pr * S.portraitZoom, pr);
    u.uPar.value.set(s.pointer.x * S.parallax * motion, s.pointer.y * S.parallax * motion);

    // ---- world mapping (the cloth hangs clothZ toggle units behind the toggle plane) ----
    const zc = S.clothZ * L.scale;
    const wsh = 2 * Math.tan((CAMERA.fov * DEG) / 2) * (CAMERA.z + zc);
    u.uWorld.value.set(wsh, -zc, 0, 0);
    u.uCam.value.set(s.pointer.x * S.sway * motion, s.pointer.y * S.sway * motion, CAMERA.z);

    // ---- direction of travel: warm dawn going light, cool dusk going dark ----
    const dirTarget = s.pVel > 0.05 ? 1 : s.pVel < -0.05 ? 0 : dir;
    if (f.dt > 0) dir = damp(dir, dirTarget, 5, f.dt);

    // ---- the knob light: moon → (hush) → diamond flash → sun pouring out ----
    tmp.set(L.knobCenter.x, L.knobCenter.y, 0.3).applyMatrix4(L.matrix);
    u.uKnobPos.value.copy(tmp);
    const ecl = ch.eclipse;
    const crescent = 1 - smoothstep(0.06, 0.47, ecl);
    const emerge = smoothstep(0.5, 0.64, ecl);
    const hush = smoothstep(0.06, 0.42, ecl);
    const themeBump = smoothstep(0.0, 0.35, ch.theme) * (1 - smoothstep(0.35, 1.0, ch.theme));
    const k2 = L.scale * L.scale; // intensities are defined in toggle units: the pool keeps its size relative to the toggle
    const sunI = (S.sun * ch.glow * emerge + S.sunTheme * themeBump) * k2;
    const flashI = S.flash * ch.flare * k2;
    const moonD = S.moonDif * crescent * k2;
    const moonS = S.moonSpc * crescent * k2;
    // colours (linear)
    const moonC = cA.set(0.74, 0.82, 1.0);
    // the sun pours gold at dawn; while it gathers the light back at dusk it is a quieter, cooler silver-gold
    const sunC = cB.set(1.0, 0.8 - 0.1 * dir, 0.6 - 0.24 * dir);
    // the sun reads as glossy gold on satin: a little less diffuse, more reflection than the moon or the flash
    const sunD = sunI * S.sunDif;
    const sunS = sunI * S.sunSpc;
    u.uKnobDif.value.set(
      moonC.x * moonD + 1.0 * flashI + sunC.x * sunD,
      moonC.y * moonD + 0.86 * flashI + sunC.y * sunD,
      moonC.z * moonD + 0.66 * flashI + sunC.z * sunD,
    );
    u.uKnobSpc.value.set(
      moonC.x * moonS + 1.0 * flashI + sunC.x * sunS,
      moonC.y * moonS + 0.86 * flashI + sunC.y * sunS,
      moonC.z * moonS + 0.66 * flashI + sunC.z * sunS,
    );
    u.uAlbMix.value = smoothstep(0.49, 0.6, ecl);
    u.uSpread.value.set(S.feather, smoothstep(0.72, 1.0, ch.wave), S.spreadR);
    // the knob light's pool: the moon and the flash stay close to the toggle; the sun pours further out as the front grows
    const reach = (S.reach0 + S.reach1 * smoothstep(0.0, 0.75, ch.wave)) * L.scale;
    u.uKnobReach.value = 1 / (reach * reach);
    // the moon's sheen is broad and soft; the flash and the sun reflect crisply
    const moonFrac = moonS / Math.max(1e-4, moonS + flashI + sunI);
    u.uKnobP.value.set(
      S.knobR2 * L.scale * L.scale,
      S.knobAT + (0.4 - S.knobAT) * moonFrac,
      S.knobAB + (0.2 - S.knobAB) * moonFrac,
      moonD + moonS + flashI + sunI > 1e-5 ? 1 : 0,
    );

    // ---- studio softboxes ----
    const night = 1 - S.hush * hush;
    const nightLv = [S.boxKey, 0, S.boxLine, S.boxRim];
    const dayLv = [S.dayBoxKey, S.dayBoxTop, S.dayBoxLine, S.dayBoxRim];
    for (let i = 0; i < NB; i++) {
      const b = BOXES[i];
      const az = b.az * DEG;
      const el = b.el * DEG;
      const c = u.uBoxC.value[i].set(Math.cos(el) * Math.cos(az), Math.cos(el) * Math.sin(az), Math.sin(el));
      const ua = u.uBoxU.value[i].set(-Math.sin(az), Math.cos(az), 0);
      u.uBoxV.value[i].crossVectors(c, ua).normalize();
      u.uBoxN.value[i].set(b.night[0], b.night[1], b.night[2]).multiplyScalar(nightLv[i] * night);
      u.uBoxD.value[i].set(b.day[0], b.day[1], b.day[2]).multiplyScalar(dayLv[i]);
    }
    u.uDome.value.set(1.0, 0.97, 0.92).multiplyScalar(S.dome);
    u.uPool.value.set(S.poolX, S.poolY, S.poolR, S.poolDepth);

    // ---- sun / sky ----
    const kaz = S.keyAz * DEG;
    u.uKeyAz.value.set(Math.cos(kaz), Math.sin(kaz));
    u.uKeyE.value.set(Math.tan(S.elevLow * DEG), Math.tan(S.elevHigh * DEG), S.penumbra, S.shadow);
    // dawn edge: warm gold going light; dusk: a cooler, quieter silver-rose
    const dawn = [1.0, 0.62, 0.3];
    const dusk = [0.88, 0.84, 0.82];
    u.uKeyLo.value.set(
      (dusk[0] + (dawn[0] - dusk[0]) * dir) * S.keyLo,
      (dusk[1] + (dawn[1] - dusk[1]) * dir) * S.keyLo,
      (dusk[2] + (dawn[2] - dusk[2]) * dir) * S.keyLo,
    );
    u.uKeyHi.value.set(1.0, 0.94, 0.84).multiplyScalar(S.keyHi); // a whisper of champagne in the half-tones
    u.uSky.value.set(1.0, 0.95, 0.92).multiplyScalar(S.sky);
    // the sky at the edge of the light: amber at dawn, a quiet rose-grey at dusk
    u.uSkyLo.value.set(1.0, 0.72 + 0.06 * (1 - dir), 0.48 + 0.3 * (1 - dir)).multiplyScalar(S.sky * 0.8);
    u.uBounce.value.set(1.0, 0.8, 0.7).multiplyScalar(S.bounce);

    // ---- material ----
    u.uMat.value.set(S.alphaT, S.alphaB, S.sheen, S.specOcc);
    u.uSpecOccR.value = S.specOccR * (1 - smoothstep(0.6, 1.0, ch.theme));
    u.uAO.value.set(S.aoMin, S.aoLo, S.aoHi, S.cavity);
    u.uExpo.value = S.expoDark + (S.expoLight - S.expoDark) * ch.theme;
    u.uDbg.value = S.debug;

    // ---- toggle ripple ----
    const age = Number.isFinite(rippleAt) ? rippleAt : t - rippleT0;
    const rp = u.uRipple.value;
    if (age >= 0 && age < RIPPLE.life && motion > 0) {
      rp.x = age * RIPPLE.speed;
      rp.y = S.ripple * RIPPLE.amp * Math.exp(-age / RIPPLE.decay) * Math.min(1, age / 0.12) * (1 - smoothstep(RIPPLE.life * 0.7, RIPPLE.life, age));
      rp.z = RIPPLE.width * (1 + 0.5 * age);
    } else rp.y = 0;
  };

  const mod: Module = {
    name: 'silk-a',
    phase: 'visual',
    update,
    dispose() {
      offToggle();
      for (const off of removers) off();
      ctx.scenes.bgScreen.remove(mesh);
      material.dispose();
    },
  };
  return mod;
};

export default create;