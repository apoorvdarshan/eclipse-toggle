import * as THREE from 'three';
import type { FrameInfo, Module, ModuleFactory, Quality } from '../../core/types';
import { PALETTE } from '../../core/palette';
import { damp } from '../../core/util/math';
import { knobLiquid } from '../../core/knobShape';
import { FLOOR_FRAG, LOCAL_VERT, SILK_SHADOW_FRAG } from './shaders';

/**
 * lightplay — the light the glass plays with: the pill's drop shadow on the silk (renderOrder 5), and on the
 * track floor (renderOrder 20) the knob's shadow + contact occlusion, its caustics, and the celestial spill.
 * Everything reads the live (liquid) shapes from the shared uniforms and the spatial theme from themeField().
 */

/** Margins (toggle-local units) of the silk-shadow quad around the track: the shadow reaches ≤ ~1 unit beyond the
 *  outline, offset down-right by the key light, and is windowed to exactly zero inside these bounds. */
const SILK_MARGIN = { left: 1.3, right: 1.6, top: 1.15, bottom: 1.55 } as const;

const create: ModuleFactory = (ctx) => {
  const u = ctx.uniforms;
  const dims = ctx.layout.dims;

  // ---- Pass 1: drop shadow on the silk -------------------------------------------------------
  const silkUniforms = {
    ...u,
    uLift: { value: 0 },
    uTilt: { value: new THREE.Vector2() },
    uSilkA: { value: new THREE.Vector4(0.16, 0.55, 1.1, 0.08) },
    uSilkB: { value: new THREE.Vector4(0.24, 0.34, 0.42, 0.38) },
    uTintDark: { value: new THREE.Color(0.5, 0.46, 0.42) },
    // warm grey, not peach: the ivory satin's own shadows are only faintly warm
    uTintLight: { value: new THREE.Color(0.58, 0.52, 0.45) },
  };
  const silkMat = new THREE.ShaderMaterial({
    name: 'lightplay.silkShadow',
    uniforms: silkUniforms,
    vertexShader: LOCAL_VERT,
    fragmentShader: SILK_SHADOW_FRAG,
    transparent: true,
    depthTest: false,
    depthWrite: false,
    // dst.rgb * src.rgb, destination alpha untouched
    blending: THREE.CustomBlending,
    blendEquation: THREE.AddEquation,
    blendSrc: THREE.ZeroFactor,
    blendDst: THREE.SrcColorFactor,
    blendEquationAlpha: THREE.AddEquation,
    blendSrcAlpha: THREE.ZeroFactor,
    blendDstAlpha: THREE.OneFactor,
  });
  // Generous quad (toggle-local units): the shadow fades to exactly zero well before its edges.
  const M = SILK_MARGIN;
  const silkGeo = new THREE.PlaneGeometry(dims.trackW + M.left + M.right, dims.trackH + M.top + M.bottom);
  silkGeo.translate((M.right - M.left) / 2, (M.top - M.bottom) / 2, 0);
  const silkMesh = new THREE.Mesh(silkGeo, silkMat);
  silkMesh.name = 'lightplay:silk-shadow';
  silkMesh.renderOrder = 5;
  silkMesh.frustumCulled = false;

  // ---- Pass 2: knob shadow, caustics and spill on the track floor ----------------------------
  const floorUniforms = {
    ...u,
    uKnobA: { value: new THREE.Vector4(0.07, 0.55, 0.32, 0.34) },
    // w: corner radius scale — mirrors the knob glass (uCornerScale = 1: knobShape already sets the near-stadium
    // radius ≈ 0.73) so shadow/caustic hug its silhouette
    uKnobB: { value: new THREE.Vector4(0.28, 0.5, 0.2, 1.0) },
    uCausA: { value: new THREE.Vector4(0.16, 0.45, 0.45, 1) },
    uCausB: { value: new THREE.Vector4(0.5, 1.9, 0.04, 0.6) },
    // Spill stays on the track floor and stays subtle: the light the knob throws onto the cloth belongs to the
    // background (silk) — here it only grazes the glass floor around the lens.
    uSpillA: { value: new THREE.Vector4(0.008, 0.05, 0.022, 0.55) },
    uLiquid: { value: new THREE.Vector3() },
    uPhase: { value: 0 },
    uCausDark: { value: PALETTE.dark.high.clone() },
    uCausLight: { value: new THREE.Color('#fffaf0') },
    uMoonCol: { value: PALETTE.moon.clone().lerp(PALETTE.dark.fill, 0.35) },
    uSunCol: { value: PALETTE.corona.clone().lerp(new THREE.Color('#e39a52'), 0.55) },
    uFlashCol: { value: PALETTE.sunCore.clone().lerp(PALETTE.corona, 0.6) },
  };
  const floorMat = new THREE.ShaderMaterial({
    name: 'lightplay.floor',
    uniforms: floorUniforms,
    vertexShader: LOCAL_VERT,
    fragmentShader: FLOOR_FRAG,
    transparent: true,
    depthTest: false,
    depthWrite: false,
    // dst.rgb * src.a + src.rgb (shadow/focus multiplies, glow adds), destination alpha untouched
    blending: THREE.CustomBlending,
    blendEquation: THREE.AddEquation,
    blendSrc: THREE.OneFactor,
    blendDst: THREE.SrcAlphaFactor,
    blendEquationAlpha: THREE.AddEquation,
    blendSrcAlpha: THREE.ZeroFactor,
    blendDstAlpha: THREE.OneFactor,
  });
  const floorGeo = new THREE.PlaneGeometry(dims.trackW + 0.2, dims.trackH + 0.2);
  const floorMesh = new THREE.Mesh(floorGeo, floorMat);
  floorMesh.name = 'lightplay:floor';
  floorMesh.renderOrder = 20;
  floorMesh.frustumCulled = false;

  ctx.roots.backdrop.add(silkMesh, floorMesh);

  // ---- Quality ---------------------------------------------------------------------------------
  const applyQuality = (q: Quality): void => {
    floorUniforms.uCausA.value.w = q.tier === 'low' ? 0 : 1;
  };
  applyQuality(ctx.quality);
  const offQuality = ctx.events.on('quality', applyQuality);

  // ---- Tweakables --------------------------------------------------------------------------
  const F = 'lightplay';
  const sA = silkUniforms.uSilkA.value;
  const sB = silkUniforms.uSilkB.value;
  const kA = floorUniforms.uKnobA.value;
  const kB = floorUniforms.uKnobB.value;
  const cA = floorUniforms.uCausA.value;
  const cB = floorUniforms.uCausB.value;
  const pA = floorUniforms.uSpillA.value;
  const untweak: Array<() => void> = [];
  const tw = (target: object, key: string, label: string, min: number, max: number, step = 0.01): void => {
    untweak.push(ctx.tweaks.add({ folder: F, target, key, label, min, max, step }));
  };
  tw(sA, 'x', 'pill height', 0.02, 0.5, 0.005);
  tw(sB, 'x', 'silk key (dark)', 0, 1);
  tw(sB, 'y', 'silk key (light)', 0, 1);
  tw(sB, 'z', 'silk sky occl. (dark)', 0, 1);
  tw(sB, 'w', 'silk sky occl. (light)', 0, 1);
  tw(kA, 'x', 'knob height', 0, 0.3, 0.005);
  tw(kA, 'z', 'knob shadow (dark)', 0, 1);
  tw(kA, 'w', 'knob shadow (light)', 0, 1);
  tw(kB, 'x', 'knob thickness', 0, 0.6);
  tw(kB, 'y', 'knob body shadow', 0, 1);
  tw(kB, 'z', 'caustic gap', 0, 1);
  tw(cA, 'x', 'caustic glow (dark)', 0, 2);
  tw(cA, 'y', 'caustic glow (light)', 0, 3);
  tw(cA, 'z', 'caustic filaments', 0, 1);
  tw(cB, 'x', 'caustic focus (dark)', 0, 4);
  tw(cB, 'y', 'caustic focus (light)', 0, 4);
  tw(cB, 'z', 'lens core', 0, 0.5);
  tw(cB, 'w', 'caustic totality dim', 0, 1);
  tw(pA, 'x', 'moon spill', 0, 0.1, 0.001);
  tw(pA, 'y', 'sun spill', 0, 1.5);
  tw(pA, 'z', 'flash spill', 0, 2);
  tw(pA, 'w', 'totality hush', 0, 1);

  // ---- Per-frame state -------------------------------------------------------------------------
  let motionPhase = 0;
  let slosh = 0;
  let lastKnobW = ctx.layout.knobSize.x;
  let lastKnobH = ctx.layout.knobSize.y;
  const travel = 2 * ctx.layout.knobTravel; // knob units → toggle-local units

  const mod: Module = {
    name: 'lightplay',
    phase: 'visual',
    update(f: FrameInfo) {
      const L = f.layout;
      const s = f.state;
      const dt = f.dt;
      silkUniforms.uLift.value = L.lift;
      silkUniforms.uTilt.value.copy(L.tilt);

      // Liquid phase: the caustic filaments drift very slowly at rest and stir with motion / deformation
      // (deformation rate capped so teleports — capture stills, instant theme changes — cause no visible jump).
      const vx = -s.knobVel * travel; // toggle-local x velocity (knob 0 → right, 1 → left)
      if (dt > 0) {
        const deform = (Math.abs(L.knobSize.x - lastKnobW) + Math.abs(L.knobSize.y - lastKnobH)) / dt;
        motionPhase += (Math.min(Math.abs(vx), 6) * 0.45 + Math.min(deform, 4) * 0.35) * dt;
      }
      lastKnobW = L.knobSize.x;
      lastKnobH = L.knobSize.y;
      const drift = s.reducedMotion ? 0 : f.time * 0.03;
      floorUniforms.uPhase.value = drift + motionPhase;
      slosh = s.reducedMotion ? 0 : damp(slosh, vx, 9, dt);
      floorUniforms.uLiquid.value.set(knobLiquid.taper, knobLiquid.impact, slosh);
    },
    dispose() {
      offQuality();
      for (const off of untweak) off();
      ctx.roots.backdrop.remove(silkMesh, floorMesh);
      silkGeo.dispose();
      floorGeo.dispose();
      silkMat.dispose();
      floorMat.dispose();
    },
  };
  return mod;
};

export default create;