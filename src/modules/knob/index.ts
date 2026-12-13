import * as THREE from 'three';
import type { AppContext, FrameInfo, Module, ModuleFactory } from '../../core/types';
import { PALETTE } from '../../core/palette';
import { KNOB_LIQUID, knobLiquid } from '../../core/knobShape';
import { GLASS_FRAG, GLASS_VERT } from './glass.glsl';

/** Extra margin around the deformed knob covered by the quad (units): AA + asymmetry growth. */
const QUAD_MARGIN = 0.1;

function createGlass(ctx: AppContext) {
  const uniforms = {
    ...ctx.uniforms,
    uQuad: { value: new THREE.Vector4(0, 0, 2.2, 1.7) },
    uTaper: { value: 0 },
    uImpact: { value: 0 },
    uCornerN: { value: 2.0 },
    uCornerScale: { value: 1.0 },
    uDome: { value: 0.32 },
    uRimWidth: { value: 0.155 },
    uProfileK: { value: 2.3 },
    uBevel: { value: 1.6 },
    uRefract: { value: 0.095 },
    uMagnify: { value: 1.08 },
    uDispersion: { value: 0.12 },
    uLodBias: { value: 0.5 },
    uRimFrost: { value: 0.55 },
    uSmoke: { value: 0.5 },
    uMilk: { value: 0.1 },
    uReflect: { value: 1.0 },
    uGlint: { value: 1.0 },
    uInnerBand: { value: 1.0 },
    uEdgeDark: { value: 0.55 },
    uHairline: { value: 1.0 },
    uSheen: { value: 1.0 },
    uTotalityDark: { value: 0.8 },
    uInnerGlow: { value: 1.0 },
    uCorona: { value: PALETTE.corona.clone() },
    uDebugView: { value: 0 },
  };
  const material = new THREE.ShaderMaterial({
    name: 'eclipse.knob.glass',
    uniforms,
    vertexShader: GLASS_VERT,
    fragmentShader: GLASS_FRAG,
    transparent: true,
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
  });
  const geometry = new THREE.PlaneGeometry(1, 1, 1, 1);
  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = 'knob.glass';
  mesh.renderOrder = 10;
  mesh.frustumCulled = false;
  return { mesh, material, geometry, uniforms };
}

const create: ModuleFactory = async (ctx) => {
  const glass = createGlass(ctx);
  ctx.roots.glass.add(glass.mesh);
  const u = glass.uniforms;

  // Dev-only test bench (fake silk / track / celestial) for judging the optics in isolation: ?knobbench
  let bench: { update(f: FrameInfo): void; dispose(): void } | null = null;
  if (ctx.params.has('knobbench')) {
    const m = await import('./bench');
    bench = m.createBench(ctx);
  }
  const debugView = ctx.params.get('knobview');
  if (debugView) u.uDebugView.value = Number(debugView) || 0;

  const T = (key: keyof typeof u, min: number, max: number, step = 0.001, label?: string) =>
    ctx.tweaks.add({ folder: 'knob', target: u[key], key: 'value', min, max, step, label: label ?? String(key).slice(1) });
  T('uRefract', 0, 0.5);
  T('uMagnify', 1, 1.3);
  T('uRimWidth', 0.06, 0.4);
  T('uProfileK', 2, 5, 0.01);
  T('uBevel', 0.3, 4, 0.01);
  T('uCornerN', 2, 4, 0.01);
  T('uCornerScale', 0.8, 1.3);
  T('uDome', 0, 2, 0.01);
  T('uDispersion', 0, 0.3);
  T('uLodBias', 0, 2);
  T('uRimFrost', 0, 4, 0.01);
  T('uSmoke', 0, 1);
  T('uMilk', 0, 0.6);
  T('uReflect', 0, 2);
  T('uGlint', 0, 3);
  T('uInnerBand', 0, 3);
  T('uEdgeDark', 0, 1);
  T('uHairline', 0, 3);
  T('uSheen', 0, 3);
  T('uTotalityDark', 0, 1);
  T('uInnerGlow', 0, 3);
  T('uDebugView', 0, 6, 1, 'debugView');
  const LQ = KNOB_LIQUID as unknown as Record<string, number>;
  const L = (key: string, min: number, max: number, step = 0.001) =>
    ctx.tweaks.add({ folder: 'knob liquid', target: LQ, key, min, max, step });
  L('stretchPerSpeed', 0, 0.15);
  L('maxStretch', 0, 0.4);
  L('strainHz', 2, 12, 0.1);
  L('strainZeta', 0.03, 1, 0.01);
  L('sloshHz', 1, 10, 0.1);
  L('sloshZeta', 0.03, 1, 0.01);
  L('taperPerSpeed', 0, 0.05);
  L('taperPerAccel', 0, 0.006, 0.0001);
  L('dockSquash', 0, 0.2);
  L('dockSurge', 0, 0.08);
  L('pressX', 0, 0.15);
  L('pressY', 0, 0.15);
  L('radiusScale', 0.8, 1.25);
  L('enabled', 0, 1, 1);

  const mod: Module = {
    name: 'knob',
    phase: 'visual',
    update(f: FrameInfo) {
      const Lo = f.layout;
      const taper = knobLiquid.taper;
      const w = Lo.knobSize.x + QUAD_MARGIN * 2;
      const h = Lo.knobSize.y * (1 + Math.abs(taper)) + QUAD_MARGIN * 2;
      u.uQuad.value.set(Lo.knobCenter.x, Lo.knobCenter.y, w, h);
      u.uTaper.value = taper;
      u.uImpact.value = knobLiquid.impact;
      bench?.update(f);
    },
    dispose() {
      ctx.roots.glass.remove(glass.mesh);
      glass.geometry.dispose();
      glass.material.dispose();
      bench?.dispose();
    },
  };
  return mod;
};

export default create;