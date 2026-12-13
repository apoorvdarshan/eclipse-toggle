import * as THREE from 'three';
import type { ModuleFactory, Quality } from '../../core/types';
import { GLSL_COMMON, GLSL_SHARED_UNIFORMS } from '../../core/glsl/common';
import { PALETTE } from '../../core/palette';
import { BODY, CELESTIAL_FRAG, CELESTIAL_VERT } from './shader';
import { celestialShared } from './shared';

/**
 * celestial — moon ⇄ eclipse ⇄ sun.
 * One quad in toggle-local space under the knob glass (ctx.roots.backdrop, renderOrder 40). The quad follows the
 * knob (sized to its live footprint); the body inside floats with liquid inertia (a damped spring on an offset
 * driven by the knob velocity) plus a tiny idle drift. All looks are functions of the shared channels.
 */

const RENDER_ORDER = 40;
/** Body sits slightly above the track floor so it parallaxes a touch under pointer tilt (toggle units). */
const BODY_Z = 0.05;
/** Extra margin around the knob footprint covered by the quad (toggle units). */
const MESH_PAD = 0.5;
/** Inertia: lag (units) per unit/s of knob speed, its clamp, and the follower spring. */
const LAG_PER_SPEED = 0.012;
const LAG_MAX = 0.055;
const LAG_OMEGA = 10.5;
const LAG_ZETA = 0.34;

const detailFor = (q: Quality): number => (q.tier === 'high' ? 1 : q.tier === 'medium' ? 0.6 : 0);

const create: ModuleFactory = (ctx) => {
  const L0 = ctx.layout;
  const own = {
    uMeshCenter: { value: new THREE.Vector2(L0.knobCenter.x, L0.knobCenter.y) },
    uMeshSize: { value: new THREE.Vector2(L0.knobSize.x + MESH_PAD, L0.knobSize.y + MESH_PAD) },
    uBodyCenter: { value: new THREE.Vector2(L0.knobCenter.x, L0.knobCenter.y) },
    uBodyScale: { value: 1 },
    uMoonColor: { value: PALETTE.moon.clone() },
    uMoonWarm: { value: new THREE.Color('#efc790') },
    uCool: { value: new THREE.Color('#cfd5de') },
    uCoronaColor: { value: PALETTE.corona.clone() },
    uPearl: { value: new THREE.Color('#fff8ee') },
    uSunColor: { value: PALETTE.sunCore.clone() },
    uSunGold: { value: new THREE.Color('#f0c98e') },
    // Saturated gold the cooling disc passes through (linear, luminance ≈ 1 so it carries the hot disc's energy).
    uSunEmber: { value: new THREE.Color(1.56, 0.8, 0.24) },
    uSunInkColor: { value: PALETTE.light.ink.clone() },
    uDeepColor: { value: PALETTE.dark.deep.clone() },
    uShadowColor: { value: PALETTE.moonShadow.clone() },
    uMoonI: { value: 4.2 },
    uRingI: { value: 2.8 },
    uCoronaI: { value: 0.6 },
    uBeadI: { value: 1.0 },
    uSunI: { value: 3.4 },
    uEarthshine: { value: 0.006 },
    uVignette: { value: 0.96 },
    uHalo: { value: 1.0 },
    uDetail: { value: detailFor(ctx.quality) },
  };

  const material = new THREE.ShaderMaterial({
    name: 'eclipse.celestial',
    uniforms: { ...ctx.uniforms, ...own },
    vertexShader: CELESTIAL_VERT,
    fragmentShader: GLSL_SHARED_UNIFORMS + GLSL_COMMON + CELESTIAL_FRAG,
    transparent: true,
    premultipliedAlpha: true,
    blending: THREE.NormalBlending,
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
  });
  const geometry = new THREE.PlaneGeometry(1, 1, 1, 1);
  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = 'celestial.body';
  mesh.renderOrder = RENDER_ORDER;
  mesh.frustumCulled = false;
  ctx.roots.backdrop.add(mesh);

  const offQuality = ctx.events.on('quality', (q) => {
    own.uDetail.value = detailFor(q);
  });

  const F = 'celestial';
  const tw = (target: { value: number }, label: string, min: number, max: number, step = 0.01) =>
    ctx.tweaks.add({ folder: F, target, key: 'value', label, min, max, step });
  tw(own.uMoonI, 'moon intensity', 0, 8);
  tw(own.uRingI, 'ring intensity', 0, 16);
  tw(own.uCoronaI, 'corona', 0, 4);
  tw(own.uBeadI, 'diamond / beads', 0, 4);
  tw(own.uSunI, 'sun intensity', 0, 12);
  tw(own.uEarthshine, 'earthshine', 0, 0.2, 0.001);
  tw(own.uVignette, 'lens darkening', 0, 1);
  tw(own.uHalo, 'halo', 0, 3);
  const inertia = { amount: 1 };
  ctx.tweaks.add({ folder: F, target: inertia, key: 'amount', label: 'liquid inertia', min: 0, max: 3, step: 0.01 });

  // The knob lens magnifies what lies under it about the knob centre; read its magnification once the knob exists
  // (read-only; 1.07 is the knob's default if it is missing or renamed).
  let glassUniforms: Record<string, THREE.IUniform> | null = null;
  const magnify = (): number => {
    if (!glassUniforms) {
      const m = ctx.roots.glass.getObjectByName('knob.glass') as THREE.Mesh | undefined;
      const mat = m?.material as THREE.ShaderMaterial | undefined;
      if (mat?.uniforms) glassUniforms = mat.uniforms;
    }
    const v = glassUniforms?.uMagnify?.value;
    return typeof v === 'number' && Number.isFinite(v) ? v : 1.07;
  };
  const tmpV = new THREE.Vector3();

  // Inertia spring state (offset of the body from the knob centre, toggle units).
  let offX = 0;
  let velX = 0;

  return {
    name: 'celestial',
    phase: 'visual',
    update(f) {
      const L = f.layout;
      const s = f.state;
      const dt = f.dt;
      const motion = s.reducedMotion ? 0 : 1;

      // Knob centre velocity along x (toggle units / s). knob 0→1 maps x +travel → −travel.
      const vx = -2 * L.knobTravel * s.knobVel;
      const target = Math.max(-LAG_MAX, Math.min(LAG_MAX, -vx * LAG_PER_SPEED)) * inertia.amount * motion;
      if (dt > 0) {
        const steps = Math.max(1, Math.ceil(dt / (1 / 240)));
        const h = dt / steps;
        for (let i = 0; i < steps; i++) {
          const acc = -2 * LAG_ZETA * LAG_OMEGA * velX - LAG_OMEGA * LAG_OMEGA * (offX - target);
          velX += acc * h;
          offX += velX * h;
        }
      }
      if (!Number.isFinite(offX) || !Number.isFinite(velX)) {
        offX = 0;
        velX = 0;
      }

      // Tiny slow idle float (±0.01) — deterministic in scene time.
      const t = f.time;
      const idleX = (0.006 * Math.sin(t * 0.43 + 0.4) + 0.003 * Math.sin(t * 0.97 + 1.7)) * motion;
      const idleY = (0.007 * Math.sin(t * 0.61 + 0.6) + 0.0025 * Math.sin(t * 1.33 + 2.1)) * motion;
      // A whisper of depth: the body floats deeper than the glass surface, so it parallaxes against the pointer.
      const par = 0.012 * s.pointerActive * motion;

      const kx = L.knobCenter.x;
      const ky = L.knobCenter.y;
      own.uBodyCenter.value.set(kx + offX + idleX - s.pointer.x * par, ky + idleY - s.pointer.y * par);
      own.uBodyScale.value = 1 - 0.035 * s.press;

      const sx = L.knobSize.x + MESH_PAD;
      const sy = L.knobSize.y + MESH_PAD;
      mesh.position.set(kx, ky, BODY_Z);
      mesh.scale.set(sx, sy, 1);
      own.uMeshCenter.value.set(kx, ky);
      own.uMeshSize.value.set(sx, sy);

      // Where the diamond bead appears on screen (through the lens): the lens aims its burst at it.
      const rb = (BODY.R_MOON * (1 + BODY.SWELL) - 0.35 * BODY.RING_W) * own.uBodyScale.value;
      const M = magnify();
      const bx = kx + (own.uBodyCenter.value.x + BODY.NB[0] * rb - kx) * M;
      const by = ky + (own.uBodyCenter.value.y + BODY.NB[1] * rb - ky) * M;
      tmpV.set(bx, by, 0).applyMatrix4(L.matrix).project(ctx.cameras.main);
      celestialShared.beadUV.set(tmpV.x * 0.5 + 0.5, tmpV.y * 0.5 + 0.5);
      celestialShared.frame = f.frame;
    },
    dispose() {
      offQuality();
      celestialShared.frame = -1;
      ctx.roots.backdrop.remove(mesh);
      geometry.dispose();
      material.dispose();
    },
  };
};

export default create;