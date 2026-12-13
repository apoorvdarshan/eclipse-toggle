import * as THREE from 'three';
import type { FrameInfo, Module, ModuleFactory, Size } from '../../core/types';
import { CAMERA } from '../../core/layout';
import { clamp, damp, smoothstep, smootherstep } from '../../core/util/math';
import { SILKB_FRAG, SILKB_VERT } from './shaders';

/**
 * silk-b — the satin world as a real 3D cloth (variant B).
 *
 * A plane in scenes.bgWorld (main camera → bg target with depth), behind the toggle at z = Z0, displaced in the vertex
 * shader by an analytic drape (drape.ts): S-curved rolled folds — one hero crest just below the toggle, the black
 * valley behind it, an upper fold framing the top, a lower fold — over a broad soft undulation. Per pixel: exact
 * analytic normals, satin gloss reflecting long strip softboxes, the celestial body in the knob as a point light at
 * its true world position, soft height-field shadows + occlusion from the vertex stage (shaders.ts).
 *
 * Light story (all from channels): night studio on black silk (champagne key, faint cool rim) · the umbra hushes it ·
 * the diamond ring flashes a glint line through the satin · daylight: the crest bands swell warm-white, then one key
 * climbs from a grazing rake (fold-aligned shadows, crests first) to soft high daylight while the sky fills, weighted
 * toward the toggle by the shared light front · the reverse plays back as a cool dusk. The silk's colour swaps only
 * during totality, when no diffuse light falls on it, so the change is never seen as a material crossfade.
 *
 * Motion: slow breathing (23–37 s periods), a broad billow rolling out from the knob on every toggle (~2 s), the
 * softboxes swing a little with the pointer so the bands glide over the folds. Reduced motion holds the cloth still.
 *
 * Dev aids: ?sbdebug=1..4 (clay, normals, height, shadow/occlusion), ?sb_* overrides (see `last` uses), bench.mjs.
 */

/** Cloth plane depth (world z; the toggle plane is z = 0). Closer than the camera's focus so the knob's light rakes. */
const Z0 = -2.0;
/** Largest |displacement| the plane must still cover the frustum for (world units). */
const MAX_DEPTH = 1.0;
const TAU = Math.PI * 2;

const col = (hex: string, k = 1): THREE.Color => new THREE.Color(hex).multiplyScalar(k);

/** Unit direction from azimuth (rad, from +x toward +y) and elevation above the cloth plane (rad). */
function dirAzEl(az: number, el: number, out = new THREE.Vector3()): THREE.Vector3 {
  return out.set(Math.cos(el) * Math.cos(az), Math.cos(el) * Math.sin(az), Math.sin(el));
}

interface StripDef {
  az: number;
  el: number;
  /** In-plane angle of the long axis (rad): along the folds. */
  axis: number;
  /** Diffuser profile (rad): flat-topped extent along the long axis, Gaussian sigma across. */
  along: number;
  across: number;
  color: THREE.Color;
}

const create: ModuleFactory = (ctx) => {
  const params = ctx.params;
  /** Last occurrence wins (exploration URLs append overrides). */
  const last = (k: string): string | null => {
    const all = params.getAll(k);
    return all.length ? all[all.length - 1] : null;
  };
  const num = (k: string, d: number): number => {
    const v = last(k);
    return v !== null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : d;
  };
  const vec4p = (k: string, d: [number, number, number, number]): THREE.Vector4 => {
    const a = (last(k) ?? '').split(',').map((x) => (x === '' ? NaN : Number(x)));
    return new THREE.Vector4(...(d.map((x, i) => (Number.isFinite(a[i]) ? a[i] : x)) as [number, number, number, number]));
  };

  // ---- softboxes (direction space, world frame) -----------------------------------------------------------------
  const strips: StripDef[] = [
    // night key: a long champagne softbox up-left, grazing, parallel to the folds
    { az: 2.05, el: 0.5, axis: 0.42, along: 0.7, across: 0.1, color: col('#ffe6c4', 5.0) },
    // night rim: a faint cool strip from the lower right (the crests' far side)
    { az: -1.1, el: 0.5, axis: 0.42, along: 0.6, across: 0.03, color: col('#d8dde8', 0.14) },
    // day softbox: the same placement as the night key, white (the bands keep their place through the day)
    { az: 2.05, el: 0.55, axis: 0.42, along: 0.8, across: 0.12, color: col('#ffffff', 4.5) },
  ];
  strips.forEach((s, i) => {
    const v = last(`sb_s${i}`);
    if (!v) return;
    const a = v.split(',').map((x) => (x === '' ? NaN : Number(x)));
    (['az', 'el', 'axis', 'along', 'across'] as const).forEach((k, j) => {
      if (Number.isFinite(a[j])) s[k] = a[j];
    });
    if (Number.isFinite(a[5])) s.color.multiplyScalar(a[5]);
  });
  const stripC = strips.map(() => new THREE.Vector3());
  const stripA = strips.map(() => new THREE.Vector3());
  const stripP = strips.map((s) => new THREE.Vector4(s.along, s.across, 0.1, 0));
  const tmpA = new THREE.Vector3();
  /** rot: the composition's rotation (portrait) — the studio turns with the cloth so the look is the same everywhere. */
  const setStrip = (i: number, dAz: number, dEl: number, rot = 0): void => {
    const s = strips[i];
    const c = dirAzEl(s.az + dAz - rot, s.el + dEl, stripC[i]);
    tmpA.set(Math.cos(s.axis - rot), Math.sin(s.axis - rot), 0);
    stripA[i].copy(tmpA).addScaledVector(c, -tmpA.dot(c)).normalize();
  };
  strips.forEach((_, i) => setStrip(i, 0, 0));

  // ---- folds along the S-curved fold coordinate ψ (0 = the hero crest just below the toggle; + upward) ------------
  // [position ψ, amplitude, width below, width above, —, along-fold variation, —, phase]
  const FOLDS: Array<[number, number, number, number, number, number, number, number]> = [
    [0.0, 0.22, 0.34, 0.16, 0, 0.3, 0, 0.4], // hero S-crest: a big soft roll just below the toggle
    [1.37, 0.15, 0.16, 0.25, 0, 0.35, 0, 1.0], // upper fold beyond the deep valley, framing the top
    [-0.45, 0.1, 0.13, 0.11, 0, 0.35, 0, 1.2], // lower fold
    [1.75, 0.05, 0.07, 0.07, 0, 0.4, 0, 0.7], // tight secondary fold toward the top-left
  ];
  FOLDS.forEach((f, i) => {
    const v = last(`sb_f${i}`);
    if (!v) return;
    v.split(',').forEach((x, j) => {
      if (x !== '' && Number.isFinite(Number(x)) && j < 8) f[j] = Number(x);
    });
  });

  const keyAz = 2.18; // day key from the upper left
  const uniforms = {
    ...ctx.uniforms,
    uSbDrape: { value: new THREE.Vector4(0, 1, 0, 0) },
    uSbRipple: { value: new THREE.Vector4(0, 0, 0, 0) },
    uSbRipple2: { value: new THREE.Vector4(0.2, 1.6, 0, 0) },
    uSbComp: { value: new THREE.Vector4(1, 1, 0, 1) },
    uSbFoldA: { value: vec4p('sb_folda', [0.12, 2.0, 0.16, -0.62]) },
    uSbFoldC: { value: vec4p('sb_foldc', [1.05, 1.25, 0.25, 0.08]) },
    uSbUnd: { value: vec4p('sb_und', [0.03, 1.7, 0.6, 0.15]) },
    uSbFold: { value: FOLDS.map((f) => new THREE.Vector4(f[0], f[1], f[2], f[3])) },
    uSbFoldV: { value: FOLDS.map((f) => new THREE.Vector4(0, f[5], Math.cos(f[7]), Math.sin(f[7]))) },
    uSbKeyEl: { value: new THREE.Vector2(num('sb_elo', 0.07), 0.85) },
    uSbKeyQ: { value: new THREE.Vector2(Math.cos(keyAz), Math.sin(keyAz)) },
    uSbShade: { value: new THREE.Vector4(num('sb_ao', 6), 0.1, 0.02, 0.45) },
    uSbSun: { value: 0 },
    uSbStripC: { value: stripC },
    uSbStripA: { value: stripA },
    uSbStripP: { value: stripP },
    uSbStripCol: { value: strips.map((s) => s.color) },
    uSbLobe: { value: vec4p('sb_lobe', [0.05, 0.22, 0.45, 0.03]) },
    uSbEnv: { value: new THREE.Vector2(0.005, 0.006) },
    uSbNightGain: { value: 1 },
    uSbKnobPos: { value: new THREE.Vector3(0.91, 0, 0.3) },
    uSbKnobCol: { value: new THREE.Vector3() },
    uSbKnobReach: { value: 3.0 },
    uSbKnobLobe: { value: new THREE.Vector4(0.12, 0.03, 0.3, 0.008) },
    uSbAlbedoN: { value: col('#1a1714') },
    uSbAlbedoD: { value: col('#f0e8dc') },
    uSbSky: { value: col('#fbfaf7', 0.46) },
    uSbKeyWarm: { value: col('#ffdcb0', 1.25) },
    uSbDusk: { value: col('#b4c0d8', 0.45) },
    uSbKeyDay: { value: col('#fffaf0', 0.85) },
    uSbDir: { value: 1 },
    uSbDayRamp: { value: new THREE.Vector4(0.25, 0.4, 1.0, 1.5) },
    uSbDebug: { value: num('sbdebug', 0) },
  };

  /** Celestial light levels (intensity × r²) and motion settings — tweakable. */
  const light = { moon: 0.5, flash: 35, sun: 3, reach0: 3.0, reach1: 5.0, breath: 1, billow: 0.02, parallax: 1 };

  const material = new THREE.ShaderMaterial({
    name: 'eclipse.silk-b',
    defines: { SB_FOLDS: String(FOLDS.length) },
    uniforms,
    vertexShader: SILKB_VERT,
    fragmentShader: SILKB_FRAG,
    depthTest: true,
    depthWrite: true,
    toneMapped: false,
  });

  let geometry: THREE.PlaneGeometry | null = null;
  const mesh = new THREE.Mesh(new THREE.BufferGeometry(), material);
  mesh.name = 'silk-b';
  mesh.frustumCulled = false;
  mesh.position.set(0, 0, Z0);
  ctx.scenes.bgWorld.add(mesh);

  const tanHalf = Math.tan(THREE.MathUtils.degToRad(ctx.cameras.main.fov / 2));
  /** Half visible height at the cloth plane: composition units are relative to it. */
  const halfH0 = (CAMERA.z - Z0) * tanHalf;
  let builtAspect = -1;
  /** Covers the frustum at the deepest displacement for this aspect. Normals are analytic per pixel, so the mesh only
   *  carries the displacement and the soft shadow/occlusion terms (~16 px quads keep fragment shading efficient). */
  const build = (aspect: number): void => {
    const halfH = (CAMERA.z - (Z0 - MAX_DEPTH)) * tanHalf * 1.04;
    const halfW = halfH * aspect;
    const segY = num('sb_segy', 100);
    const segX = clamp(Math.round((segY * halfW) / halfH), 24, 480);
    geometry?.dispose();
    geometry = new THREE.PlaneGeometry(2 * halfW, 2 * halfH, segX, segY);
    mesh.geometry = geometry;
    builtAspect = aspect;
  };
  build(ctx.size.aspect);

  // ---- toggle billow --------------------------------------------------------------------------------------------
  let billowT0 = -1e9;
  const knobQ = new THREE.Vector2(0.35, 0);
  const billowOrigin = new THREE.Vector2();
  const offToggle = ctx.events.on('toggle', () => {
    if (ctx.state.reducedMotion) return;
    billowT0 = ctx.time();
    billowOrigin.copy(knobQ); // rolls out from behind the knob where it was pressed
  });

  let dir = 1;
  let prevP = ctx.state.p;
  const knobW = new THREE.Vector3();
  const tmp = new THREE.Vector3();

  const update = (f: FrameInfo): void => {
    const s = f.state;
    const ch = f.ch;
    const L = f.layout;
    const still = s.reducedMotion ? 0 : 1;
    const t = f.time;

    // composition: scales with the toggle (folds keep their size relative to it), steeper folds in portrait
    const trackQ = (2 * L.cssPxPerUnit * L.dims.trackW) / Math.max(1, f.size.height);
    const cs = Math.pow(clamp(trackQ / 1.45, 0.45, 1.2), 0.65);
    const rot = 0.34 * smoothstep(1.0, 0.5, f.size.aspect);
    const comp = uniforms.uSbComp.value;
    comp.set(1 / (halfH0 * cs), Math.cos(rot), Math.sin(rot), halfH0 * cs);

    // breathing (23–37 s periods, tiny)
    const br = still * light.breath;
    uniforms.uSbDrape.value.set(
      br * 0.012 * Math.sin((TAU * t) / 29),
      1 + br * 0.03 * Math.sin((TAU * t) / 37 + 1.1),
      br * 0.4 * Math.sin((TAU * t) / 33),
      br * 0.35 * Math.sin((TAU * t) / 23 + 0.5),
    );

    // celestial body: true world position (toggle-local (knob, 0.3) through the layout matrix); its projection onto
    // the cloth (composition space) is where the billow starts
    knobW.set(L.knobCenter.x, L.knobCenter.y, 0.3).applyMatrix4(L.matrix);
    uniforms.uSbKnobPos.value.copy(knobW);
    const cam = ctx.cameras.main.position;
    const k = (Z0 - cam.z) / (knobW.z - cam.z);
    tmp.set(cam.x + (knobW.x - cam.x) * k, cam.y + (knobW.y - cam.y) * k, Z0);
    const qx = tmp.x * comp.x;
    const qy = tmp.y * comp.x;
    knobQ.set(comp.y * qx - comp.z * qy, comp.z * qx + comp.y * qy);
    // the day key keeps its relation to the folds (composition space), whatever the aspect
    uniforms.uSbKeyQ.value.set(Math.cos(keyAz), Math.sin(keyAz));

    // pointer: the softboxes swing a little, so the light bands glide over the folds
    const px = s.pointer.x * s.pointerActive * still * light.parallax;
    const py = s.pointer.y * s.pointerActive * still * light.parallax;
    setStrip(0, -px * 0.1, py * 0.05, rot);
    setStrip(1, -px * 0.1, -py * 0.04, rot);
    setStrip(2, -px * 0.06, py * 0.04, rot);

    // celestial intensity: dim cool moon → nothing at totality → the diamond flash → warm sun pouring out → day
    const e = ch.eclipse;
    const moon = light.moon * (1 - smoothstep(0.06, 0.44, e));
    const emerged = smoothstep(0.49, 0.62, e);
    const sun = light.sun * emerged * (ch.glow + 0.6 * ch.theme * (1 - ch.theme) * 4);
    const fl = light.flash * ch.flare;
    // (moonlight silver, the flash white-gold, the sun warm)
    uniforms.uSbKnobCol.value.set(0.86 * moon + fl + sun, 0.9 * moon + 0.9 * fl + 0.8 * sun, moon + 0.78 * fl + 0.6 * sun);
    uniforms.uSbKnobReach.value = light.reach0 + (light.reach1 - light.reach0) * smoothstep(0, 0.75, ch.wave);

    // sunrise progress: follows the light front (wave), which sweeps at a near-constant rate in p, so the key's climb
    // from a grazing rake to daylight reads over ~1 s (the theme channel itself switches within ~0.2 s)
    uniforms.uSbSun.value = smootherstep(0.02, 0.9, ch.wave);
    // the world holds its breath through the eclipse: the night studio dims as the umbra closes
    uniforms.uSbNightGain.value = 1 - 0.7 * smoothstep(0.18, 0.48, e);

    // direction of travel tints the low sun: warm dawn going light, cool dusk going dark (static poses read as dawn)
    const dirTarget = Math.abs(s.pVel) > 0.05 ? (s.pVel > 0 ? 1 : 0) : 1;
    if (f.dt === 0 || Math.abs(s.p - prevP) > 0.25) dir = dirTarget;
    else dir = damp(dir, dirTarget, 5, f.dt);
    prevP = s.p;
    uniforms.uSbDir.value = dir;

    // billow: a broad slow wave (not a water ripple) starts beneath the toggle, rolls outward, settles in ~2 s
    const age = t - billowT0;
    const rp = uniforms.uSbRipple.value;
    if (age >= 0 && age < 2.4 && still > 0) {
      rp.set(billowOrigin.x, billowOrigin.y, 0.3 + age * 0.72, light.billow * Math.exp(-age / 0.85) * smoothstep(0, 0.25, age));
      uniforms.uSbRipple2.value.set(0.2 + age * 0.08, 1.6, 0, 0);
    } else rp.w = 0;
  };

  // ---- tweakables (?debug) --------------------------------------------------------------------------------------
  const removers: Array<() => void> = [];
  const tw = (target: object, key: string, label: string, min: number, max: number, step = 0.01): void => {
    removers.push(ctx.tweaks.add({ folder: 'silk-b', target, key, label, min, max, step }));
  };
  const tc = (target: object, key: string, label: string): void => {
    removers.push(ctx.tweaks.add({ folder: 'silk-b', target, key, label, color: true }));
  };
  const u = uniforms;
  tw(u.uSbFoldA.value, 'w', 'hero crest offset', -1, 0);
  tw(u.uSbFoldA.value, 'z', 'S-curve step', 0, 0.4);
  tw(u.uSbFoldC.value, 'w', 'convergence', 0, 0.3);
  tw(u.uSbUnd.value, 'x', 'undulation', 0, 0.08, 0.001);
  tw(u.uSbLobe.value, 'x', 'gloss core', 0.01, 0.2, 0.005);
  tw(u.uSbLobe.value, 'y', 'gloss sheen', 0.05, 0.5, 0.005);
  tw(u.uSbLobe.value, 'z', 'sheen weight', 0, 1);
  tw(u.uSbEnv.value, 'x', 'night ambience', 0, 0.05, 0.001);
  tw(u.uSbShade.value, 'x', 'occlusion', 0, 20, 0.1);
  tw(u.uSbShade.value, 'w', 'daylight floor', 0, 1);
  tw(u.uSbDayRamp.value, 'w', 'dawn swell', 0, 4);
  tw(u.uSbKnobLobe.value, 'z', 'knob gloss', 0, 2);
  tw(light, 'moon', 'moon light', 0, 5);
  tw(light, 'flash', 'flash light', 0, 150, 1);
  tw(light, 'sun', 'sun light', 0, 15);
  tw(light, 'breath', 'breathing', 0, 3);
  tw(light, 'billow', 'toggle billow', 0, 0.06, 0.001);
  tw(light, 'parallax', 'pointer swing', 0, 3);
  tc(u.uSbStripCol.value, '0', 'night key');
  tc(u.uSbAlbedoD, 'value', 'pearl silk');
  tc(u.uSbSky, 'value', 'day sky');
  tc(u.uSbKeyWarm, 'value', 'dawn sun');
  tw(u.uSbDebug, 'value', 'debug view', 0, 4, 1);

  const mod: Module = {
    name: 'silk-b',
    phase: 'visual',
    update,
    resize(sz: Size) {
      if (Math.abs(sz.aspect - builtAspect) > 0.01) build(sz.aspect);
    },
    dispose() {
      offToggle();
      for (const off of removers) off();
      ctx.scenes.bgWorld.remove(mesh);
      geometry?.dispose();
      material.dispose();
    },
  };
  return mod;
};

export default create;
