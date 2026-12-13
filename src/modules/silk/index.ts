import * as THREE from 'three';
import { RectAreaLightUniformsLib } from 'three/addons/lights/RectAreaLightUniformsLib.js';
import type { FrameInfo, Module, ModuleFactory, Quality, Size } from '../../core/types';
import { GLSL_COMMON, GLSL_SHARED_UNIFORMS } from '../../core/glsl/common';
import { FULLSCREEN_VERT, fullscreenMesh } from '../../core/util/fullscreen';
import { CAMERA } from '../../core/layout';
import { clamp, damp, smoothstep } from '../../core/util/math';
import { DRAPE_FRAG, SHADE_FRAG } from './glsl';
import { createSilkMaterial, createSilkUniforms, NUM_RECTS } from './material';

/**
 * silk — the satin world as a physically based three.js scene.
 *
 * - A plane behind the toggle (main camera, z = CLOTH_Z, in ctx.scenes.bgWorld), displaced by a GPU-generated drape
 *   (analytic folds → half-float height + gradient target; normals per pixel from it, B-spline filtered), refreshed
 *   for the slow breathing and the toggle billow. The satin has no detail finer than its highlight cores, so the bg
 *   layer renders at a bounded pixel budget per quality tier (ctx.bgBudget) and core upsamples it sharply
 *   (Catmull-Rom) under the backdrop — the stock three.js physical pipeline at full 2880×1800 would cost ~10 ms.
 * - MeshPhysicalMaterial satin (two GGX lobes: a warm base + a crisp clearcoat core on the drape normal) lit by three
 *   long RectAreaLight softboxes (the luminous highlight bands), a hemisphere sky, a PointLight in the knob — the
 *   celestial body: dim cool moonlight at night, nothing at totality, the bead's flash, then the incandescent sun
 *   pouring warm light onto the cloth around the toggle — and a DirectionalLight sun key that climbs from a grazing
 *   angle to high daylight as the day spreads (crests catch it first, the terminator sweeps down the folds).
 *   Light→dark plays it backwards with a cool dusk: the light slides off the crests and gathers into the knob.
 * - A low-res GPU pass ray-marches the drape for soft shadows toward the celestial light and horizon visibility
 *   toward the softboxes/sky (rect lights and hemisphere lights have no shadows in three).
 * - The night→day mix of the softboxes, roughness and sky follows the global theme in time, with a gentle share of
 *   the shared themeField (cached in a small target) so day leans outward from the knob; the spatial spread itself
 *   is carried by real light falloff (the knob light's pool widens as it climbs) — never a mask edge.
 */

/** Cloth plane depth (world z). The toggle plane is z = 0, the camera at z = CAMERA.z. */
const CLOTH_Z = -1.15;
/** Plane margin beyond the visible frame (parallax, tilt). */
const MARGIN = 1.08;
/** Fold angle (rad) the light rig is designed around (landscape slope 0.26); the rig turns with the folds. */
const BASE_FOLD_ANGLE = Math.atan(0.26);

const tmpV = new THREE.Vector3();
const tmpV2 = new THREE.Vector3();
const tmpC = new THREE.Color();

/** Linear colour from sRGB hex as a Vector3 (shader uniform). */
const lin = (hex: string): THREE.Vector3 => {
  const c = new THREE.Color(hex);
  return new THREE.Vector3(c.r, c.g, c.b);
};

interface Softbox {
  light: THREE.RectAreaLight;
  /** Direction from the cloth centre toward the light (unit, world). */
  dir: THREE.Vector3;
  dist: number;
  /** Night reflection colour (night softboxes only reflect: black silk). */
  night: THREE.Vector3;
  /** Day reflection colour. */
  day: THREE.Vector3;
  /** Day diffuse colour. */
  diff: THREE.Vector3;
}

const create: ModuleFactory = (ctx) => {
  const params = ctx.params;
  RectAreaLightUniformsLib.init();
  // Half-float LTC tables (bilinear half-float fetches are full rate; the 32-bit tables gain nothing visible here).
  const UL = THREE.UniformsLib as unknown as Record<string, unknown>;
  if (UL.LTC_HALF_1 && UL.LTC_HALF_2 && params.get('silkLtc') !== 'float') {
    UL.LTC_FLOAT_1 = UL.LTC_HALF_1;
    UL.LTC_FLOAT_2 = UL.LTC_HALF_2;
  }
  const { renderer } = ctx;

  // ---------------------------------------------------------------- GPU drape + occlusion targets
  const rtOpts: THREE.RenderTargetOptions = {
    type: THREE.HalfFloatType,
    format: THREE.RGBAFormat,
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    wrapS: THREE.ClampToEdgeWrapping,
    wrapT: THREE.ClampToEdgeWrapping,
    depthBuffer: false,
    stencilBuffer: false,
    generateMipmaps: false,
  };
  const drapeRT = new THREE.WebGLRenderTarget(4, 4, rtOpts);
  drapeRT.texture.name = 'silk.drape';
  const shadeRT = new THREE.WebGLRenderTarget(4, 4, rtOpts);
  shadeRT.texture.name = 'silk.shade';
  const themeRT = new THREE.WebGLRenderTarget(4, 4, rtOpts);
  themeRT.texture.name = 'silk.theme';

  const u = createSilkUniforms(drapeRT.texture, shadeRT.texture, themeRT.texture);

  const drapeMat = new THREE.ShaderMaterial({
    name: 'silk.drape',
    uniforms: {
      uFold: u.uFold,
      uBreath: u.uBreath,
      uPlane: u.uPlane,
      uTexelQ: { value: new THREE.Vector2(0.001, 0.001) },
      uHc: { value: 1 },
      uRipple: { value: new THREE.Vector4(0, 0, 0, 0) },
      uRippleW: { value: 0.07 },
    },
    vertexShader: FULLSCREEN_VERT,
    fragmentShader: DRAPE_FRAG,
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
  });
  const shadeMat = new THREE.ShaderMaterial({
    name: 'silk.shade',
    uniforms: {
      tDrape: { value: drapeRT.texture },
      uPlaneW: { value: new THREE.Vector2(1, 1) },
      uLightPos: { value: new THREE.Vector3(0, 0, 1) },
      uLightSize: { value: 0.3 },
      uKeyDirC: { value: new THREE.Vector3(0, 0, 1) },
      uSunDirC: { value: new THREE.Vector3(0, 0, 1) },
      uAoRadius: { value: 0.5 },
      uMarch: { value: new THREE.Vector3(1, 1, 1) },
    },
    vertexShader: FULLSCREEN_VERT,
    fragmentShader: SHADE_FRAG,
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
  });
  const themeMat = new THREE.ShaderMaterial({
    name: 'silk.theme',
    uniforms: { ...ctx.uniforms },
    vertexShader: FULLSCREEN_VERT,
    fragmentShader:
      GLSL_SHARED_UNIFORMS +
      GLSL_COMMON +
      /* glsl */ `
      varying vec2 vUv;
      void main() { float th, fr; themeField(vUv, th, fr); gl_FragColor = vec4(th, fr, 0.0, 1.0); }
    `,
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
  });
  const passScene = new THREE.Scene();
  const passQuad = fullscreenMesh(drapeMat);
  passScene.add(passQuad);
  const runPass = (mat: THREE.Material, target: THREE.WebGLRenderTarget): void => {
    passQuad.material = mat;
    renderer.setRenderTarget(target);
    renderer.render(passScene, ctx.cameras.screen);
  };

  // ---------------------------------------------------------------- the cloth (bg layer, world space)
  const clothScene = ctx.scenes.bgWorld;
  const featParam = params.get('silkFeat');
  const feat = featParam === null
    ? { coat: true, sheen: false, aniso: false }
    : { coat: featParam.includes('coat'), sheen: featParam.includes('sheen'), aniso: featParam.includes('aniso') };
  const material = createSilkMaterial(u, drapeRT.texture, feat);
  let geometry = new THREE.PlaneGeometry(1, 1, 8, 8);
  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = 'silk.cloth';
  mesh.frustumCulled = false;
  mesh.position.set(0, 0, CLOTH_Z);
  clothScene.add(mesh);


  // ---------------------------------------------------------------- lights
  const rig = new THREE.Group();
  rig.name = 'silk.rig';
  clothScene.add(rig);

  const champagne = lin('#ffe6c8');
  const champagneDeep = lin('#f3d0a8');
  const moonCool = lin('#e4e9f2');
  const warmWhite = lin('#fffaf3');
  const mkBox = (
    dir: [number, number, number],
    dist: number,
    w: number,
    h: number,
    night: THREE.Vector3,
    day: THREE.Vector3,
    diff: THREE.Vector3,
  ): Softbox => {
    const light = new THREE.RectAreaLight(0xffffff, 1, w, h);
    rig.add(light);
    return { light, dir: new THREE.Vector3(...dir).normalize(), dist, night, day, diff };
  };
  // 0 key: long strip up-left, grazing — the champagne bands on the crests' light-facing shoulders
  // 1 top: broad soft strip high overhead — the soft sheen along the crest tops (open cloth only, via AO)
  // 2 rim: thin cool strip low on the lower right — the faint moonlit rim on the opposite flanks
  const boxes: Softbox[] = [
    mkBox([-0.45, 0.75, 0.36], 7.5, 11, 0.45, champagne.clone().multiplyScalar(46), warmWhite.clone().multiplyScalar(95), warmWhite.clone().multiplyScalar(4.0)),
    mkBox([-0.12, 0.3, 1.0], 8, 13, 2.6, champagneDeep.clone().multiplyScalar(0), warmWhite.clone().multiplyScalar(20), warmWhite.clone().multiplyScalar(0.9)),
    mkBox([0.5, -0.8, 0.3], 7.5, 12, 0.5, moonCool.clone().multiplyScalar(2.2), lin('#fff4ea').multiplyScalar(9), lin('#fff4ea').multiplyScalar(0.6)),
  ];
  if (boxes.length !== NUM_RECTS) throw new Error('silk: softbox count mismatch');

  const celestial = new THREE.PointLight(0xffffff, 0, 0, 2);
  celestial.name = 'silk.celestial';
  rig.add(celestial);

  // the rising sun: a directional key that climbs from a grazing angle to high daylight as the day spreads
  const sunKey = new THREE.DirectionalLight(0xffffff, 0);
  sunKey.name = 'silk.sun';
  rig.add(sunKey);
  rig.add(sunKey.target);
  sunKey.target.position.set(0, 0, CLOTH_Z);

  const sky = new THREE.HemisphereLight(0xffffff, 0xffffff, 1);
  sky.position.set(-0.25, 0.55, 0.8).normalize();
  rig.add(sky);

  // ---------------------------------------------------------------- art direction (tweakable)
  const look = {
    // composition
    /** Hero crest offset below the track's lower edge (screen heights). */
    crestY: -0.055,
    slope: 0.26,
    slopePortrait: 1.05,
    scurve: 0.36,
    fan: 0.26,
    // materials
    albedo: new THREE.Color().setRGB(0.82, 0.8, 0.765),
    roughNight: 0.36,
    roughDay: 0.34,
    coatNight: 1.0,
    coatDay: 1.0,
    coatRoughNight: 0.13,
    coatRoughDay: 0.16,
    aniso: 0.72,
    // light levels
    moon: 3.0,
    flash: 110,
    sunNear: 3.6,
    sunDay: 1.9,
    /** How far the knob light climbs as the front grows (world units at toggle scale 1): its pool widens. */
    poolRise: 5,
    /** Share of the shared light front in the per-pixel day weight (the rest follows the global theme in time). */
    frontShare: 0.3,
    skyDay: 1.4,
    /** How much of the warm dawn tint the rising sun key carries at a grazing angle (0 = ivory, 1 = full amber). */
    dawnWarmth: 0.45,
    /** Share of the crisp clearcoat core in the knob light's reflection (0 = streaks only). */
    knobCoat: 0,
    /** Saturation of the incandescent sun's warm tint (0 = ivory … 1 = the full amber #ffc690). */
    sunHeat: 0.55,
    hush: 0.8,
    exposureNight: 1,
    exposureDay: 1,
    breathing: 1,
    parallax: 1,
    /** Specular anti-aliasing gain (roughness from the normal's screen derivatives). */
    aa: 1,
    albedoK: 1,
    /** Celestial-light shadow strength. */
    shadow: 1,
    /** Cloth (bg layer) resolution relative to the drawing buffer; 0 = the per-tier pixel budget below. */
    clothScale: Number(params.get('silkScale') ?? 0) || 0,
    /** Pixel budget of the cloth render per quality tier (the satin is smooth: its cost scales with these). */
    clothPixelsHigh: 1600000,
    clothPixelsMedium: 640000,
    clothPixelsLow: 380000,
    debug: Number(params.get('silkDebug') ?? 0) || 0,
    /** Verification aid: bit mask of lights to switch off (1 key, 2 top, 4 rim, 8 celestial, 16 sun key, 32 sky). */
    lightsOff: Number(params.get('silkOff') ?? 0) || 0,
  };
  for (const [k, v] of params) {
    if (!k.startsWith('silk_')) continue;
    const key = k.slice(5) as keyof typeof look;
    if (key in look && typeof look[key] === 'number' && Number.isFinite(Number(v))) (look as Record<string, unknown>)[key] = Number(v);
  }

  const removers: Array<() => void> = [];
  const tw = (key: keyof typeof look, min: number, max: number, step = 0.01): void => {
    removers.push(ctx.tweaks.add({ folder: 'silk', target: look, key, min, max, step }));
  };
  tw('crestY', -0.3, 0.2);
  tw('slope', 0, 0.8);
  tw('slopePortrait', 0, 2);
  tw('scurve', -0.5, 0.6);
  tw('fan', 0, 1);
  tw('roughNight', 0.1, 0.8);
  tw('roughDay', 0.1, 0.8);
  tw('aniso', 0, 0.9);
  tw('coatNight', 0, 1);
  tw('coatDay', 0, 1);
  tw('coatRoughNight', 0.02, 0.6);
  tw('coatRoughDay', 0.02, 0.6);
  tw('moon', 0, 10);
  tw('flash', 0, 200, 1);
  tw('sunNear', 0, 20);
  tw('sunDay', 0, 8);
  tw('skyDay', 0, 6);
  tw('dawnWarmth', 0, 1);
  tw('sunHeat', 0, 1);
  tw('hush', 0, 1);
  tw('exposureNight', 0.2, 3);
  tw('exposureDay', 0.2, 3);
  tw('breathing', 0, 3);
  tw('parallax', 0, 3);
  tw('debug', 0, 8, 1);
  removers.push(ctx.tweaks.add({ folder: 'silk', target: look, key: 'albedo', color: true }));

  // ---------------------------------------------------------------- sizing
  // The bg layer renders at a bounded pixel budget per tier (core sizes targets.bg from it and upsamples sharply).
  const budget = (q: Quality, sz: Size): number => {
    if (look.clothScale > 0) return clamp(look.clothScale, 0.2, 1) ** 2 * sz.pixelWidth * sz.pixelHeight;
    return q.tier === 'low' ? look.clothPixelsLow : q.tier === 'medium' ? look.clothPixelsMedium : look.clothPixelsHigh;
  };
  ctx.bgBudget = budget;
  let Hc = 1; // visible frame height at the cloth plane (world)
  const planeQ = new THREE.Vector2(1, 1);
  let segKey = '';
  const resize = (s: Size): void => {
    const aspect = s.aspect;
    Hc = 2 * (CAMERA.z - CLOTH_Z) * Math.tan(THREE.MathUtils.degToRad(CAMERA.fov / 2));
    planeQ.set(aspect * MARGIN, MARGIN);
    mesh.scale.set(planeQ.x * Hc, planeQ.y * Hc, 1);
    // mesh resolution: square cells of ~12–16 px (normals are per pixel from the drape texture; tiny triangles would
    // multiply the fragment cost through quad over-shading)
    const n = Number(params.get('silkVerts') ?? 9000) || 9000;
    const sx = Math.max(16, Math.round(Math.sqrt(n * planeQ.x / planeQ.y)));
    const sy = Math.max(16, Math.round(Math.sqrt(n * planeQ.y / planeQ.x)));
    const key = `${sx}x${sy}`;
    if (key !== segKey) {
      segKey = key;
      const g = new THREE.PlaneGeometry(1, 1, sx, sy);
      mesh.geometry = g;
      geometry.dispose();
      geometry = g;
    }
    // drape / occlusion resolution follows the drawing buffer (smooth folds: B-spline sampled), lighter on low
    const bufH = Math.max(1, s.pixelHeight) * (ctx.quality.tier === 'low' ? 0.75 : 1);
    const dh = Math.round(clamp(bufH * 0.45, 256, 760) * MARGIN);
    const dw = Math.round(dh * planeQ.x / planeQ.y);
    drapeRT.setSize(dw, dh);
    const sh = Math.round(clamp(bufH * 0.16, 130, 250) * MARGIN);
    const sw = Math.round(sh * planeQ.x / planeQ.y);
    shadeRT.setSize(sw, sh);
    const th = 160;
    themeRT.setSize(Math.max(1, Math.round(th * aspect)), th);
    // the cloth renders straight into the bg target (sized by core from the budget above)
    u.silkBgRes.value.set(Math.max(1, ctx.targets.bg.width), Math.max(1, ctx.targets.bg.height));
    u.silkDrapeSize.value.set(dw, dh);
    u.silkShadeSize.value.set(sw, sh);

    drapeMat.uniforms.uTexelQ.value.set(planeQ.x / dw, planeQ.y / dh);
    drapeMat.uniforms.uHc.value = Hc;
    shadeMat.uniforms.uPlaneW.value.set(planeQ.x * Hc, planeQ.y * Hc);
  };
  resize(ctx.size);

  // ---------------------------------------------------------------- story state
  let dir = ctx.state.target === 1 ? 1 : 0; // 1 = going light (warm), 0 = going dark (cool)
  let prevP = ctx.state.p;
  let rippleT0 = -1e9;
  let rippleAmp = 0;
  let lastThemeKey = -2;
  let tick = 0;
  let lastPtrX = 0;
  let lastPtrY = 0;
  const offToggle = ctx.events.on('toggle', () => {
    if (ctx.state.reducedMotion) return;
    rippleT0 = ctx.time();
    rippleAmp = 1;
  });

  const knobW = new THREE.Vector3();
  const clothC = new THREE.Vector3(0, 0, CLOTH_Z);
  const sunAzi = new THREE.Vector2(-0.62, 0.78);
  const sunDirW = new THREE.Vector3();
  const keyCol = new THREE.Vector3();
  const foldDir = new THREE.Vector3();
  const zAxis = new THREE.Vector3();
  const sunCol = new THREE.Vector3();
  const moonCol = lin('#b8c8ea');
  const flashCol = lin('#fff1dc');
  const sunHot = lin('#ffc690');
  const sunDayCol = lin('#fff3e2');
  const duskCol = lin('#d3dbee');
  const skyDusk = lin('#dfe4f1');
  const skyCol = lin('#fbfaf8');
  const groundCol = lin('#efd9bf');

  const update = (f: FrameInfo): void => {
    const s = f.state;
    const ch = f.ch;
    const L = f.layout;
    const still = s.reducedMotion ? 0 : 1;
    const t = f.time;
    const TAU = Math.PI * 2;

    // ---- composition + breathing (aspect-aware: a steeper diagonal in portrait; the hero crest runs just below the
    // toggle whatever its size)
    const br = look.breathing * still;
    const aspect = f.size.aspect;
    const land = smoothstep(0.55, 1.35, aspect);
    const slope = look.slope + (look.slopePortrait - look.slope) * (1 - land);
    const trackHalf = Math.max(0.04, (L.trackRectCss.h * 0.5) / Math.max(1, f.size.height));
    const crestY = (L.trackUV.y - 0.5) - trackHalf + look.crestY;
    u.uFold.value.set(crestY, slope, look.scurve * land, look.fan * (0.4 + 0.6 * land));
    u.uBreath.value.set(
      0.006 * br * Math.sin(t * (TAU / 31)),
      1 + 0.04 * br * Math.sin(t * (TAU / 23) + 0.4),
      1 + 0.035 * br * Math.sin(t * (TAU / 33) + 2.1),
      t * br,
    );
    const px = look.parallax * still;
    u.uPlane.value.set(planeQ.x, planeQ.y, -s.pointer.x * 0.006 * px, -s.pointer.y * 0.006 * px);

    // ---- billow from the toggle on each toggle (≈2 s)
    const age = t - rippleT0;
    const rp = drapeMat.uniforms.uRipple.value as THREE.Vector4;
    if (age >= 0 && age < 2.2 && rippleAmp > 0) {
      rp.set((L.trackUV.x - 0.5) * f.size.aspect, L.trackUV.y - 0.5, 0.05 + age * 0.62, 0.0055 * rippleAmp * Math.exp(-age / 0.8) * Math.min(1, age / 0.12));
      drapeMat.uniforms.uRippleW.value = 0.075 * (1 + age * 0.5);
    } else rp.w = 0;

    // ---- direction of travel (warm dawn / cool dusk)
    // (scrubbed stills carry no velocity: show the dawn variant)
    const dirTarget = s.pVel > 0.05 ? 1 : s.pVel < -0.05 ? 0 : s.dragging ? dir : 1;
    if (f.dt === 0 && Math.abs(s.p - prevP) > 0.25) dir = dirTarget;
    else if (f.dt > 0) dir = damp(dir, dirTarget, 5, f.dt);
    prevP = s.p;

    // ---- the story (functions of the channels only)
    const ecl = ch.eclipse;
    const moon = 1 - smoothstep(0.04, 0.47, ecl);
    const hush = smoothstep(0.28, 0.48, ecl) * (1 - smoothstep(0.5, 0.6, ecl));
    const sunOn = smoothstep(0.49, 0.6, ecl);

    // knob position (world), the celestial's birthplace
    knobW.set(L.knobCenter.x, L.knobCenter.y, 0.3).applyMatrix4(L.matrix);
    const knobScale = L.scale;

    // softboxes: positions around the cloth centre, long axis along the folds, nudged by the pointer
    const foldAng = Math.atan(slope);
    foldDir.set(Math.cos(foldAng), Math.sin(foldAng), 0);
    const turn = foldAng - BASE_FOLD_ANGLE; // the rig was designed for the landscape fold angle
    const ct = Math.cos(turn);
    const st = Math.sin(turn);
    for (let i = 0; i < boxes.length; i++) {
      const b = boxes[i];
      tmpV.set(ct * b.dir.x - st * b.dir.y, st * b.dir.x + ct * b.dir.y, b.dir.z);
      tmpV.x += s.pointer.x * 0.05 * still;
      tmpV.y += s.pointer.y * 0.04 * still;
      tmpV.normalize();
      b.light.position.copy(clothC).addScaledVector(tmpV, b.dist);
      zAxis.copy(tmpV);
      b.light.up.copy(zAxis).cross(foldDir).normalize();
      b.light.lookAt(clothC);
      const nightK = i === 1 ? 1 - look.hush * hush * 0.9 : 1 - look.hush * hush;
      u.silkRectN.value[i].copy(b.night).multiplyScalar(nightK);
      u.silkRectD.value[i].copy(b.day);
      u.silkRectDiff.value[i].copy(b.diff);
    }
    shadeMat.uniforms.uKeyDirC.value.set(ct * boxes[0].dir.x - st * boxes[0].dir.y, st * boxes[0].dir.x + ct * boxes[0].dir.y, boxes[0].dir.z);


    // the celestial body: a point light in the knob (dim cool moon → hush → the bead's flash → the incandescent
    // sun pouring warm light onto the cloth around the toggle, cooling into the ink glyph as daylight takes over)
    celestial.position.copy(knobW);
    celestial.position.z += look.poolRise * ch.wave * ch.wave * knobScale;
    tmpV2.set(knobW.x, knobW.y, CLOTH_Z);
    const d2 = celestial.position.distanceToSquared(tmpV2);
    const knobSun = sunOn * clamp(ch.glow);
    const sunE = look.sunNear * knobSun;
    sunCol.copy(sunDayCol).lerp(sunHot, clamp(ch.glow * 1.1) * look.sunHeat);
    sunCol.lerp(duskCol, (1 - dir) * 0.7);
    const mI = look.moon * moon;
    // the diamond lights the cloth, Baily's beads (flare ≤ 0.25 before it) don't
    const fI = look.flash * smoothstep(0.3, 1, ch.flare);
    const sI = sunE * d2;
    tmpC.setRGB(
      moonCol.x * mI + flashCol.x * fI + sunCol.x * sI,
      moonCol.y * mI + flashCol.y * fI + sunCol.y * sI,
      moonCol.z * mI + flashCol.z * fI + sunCol.z * sI,
    );
    celestial.color.copy(tmpC);
    celestial.intensity = mI + fI + sI > 1e-4 ? 1 : 0;
    // the moon and the bead only glint on the black silk; the sun lights it
    const sunDiff = sI / Math.max(1e-6, sI + mI + fI);
    const lp = shadeMat.uniforms.uLightPos.value as THREE.Vector3;
    lp.set(celestial.position.x, celestial.position.y, celestial.position.z - CLOTH_Z);
    shadeMat.uniforms.uLightSize.value = 0.32;

    // sunrise: the key climbs from a grazing 4° to ~52° as the day comes (→dark it sinks: the light slides off the
    // crests). Warm at dawn, ivory by day, cool silver at dusk. A global light, shadowed by the marched drape.
    // (driven by the front radius over its whole sweep, so the light changes as long as the front travels)
    const climb = smoothstep(0.1, 1.0, ch.wave);
    const elev = THREE.MathUtils.degToRad(4 + 48 * Math.pow(climb, 1.6));
    const az = Math.atan2(sunAzi.y, sunAzi.x) + turn;
    sunDirW.set(Math.cos(az) * Math.cos(elev), Math.sin(az) * Math.cos(elev), Math.sin(elev));
    sunKey.position.copy(clothC).addScaledVector(sunDirW, 20);
    const keyOn = smoothstep(0.0, 0.6, ch.wave);
    keyCol.copy(sunDayCol).lerp(sunHot, (1 - climb) * look.dawnWarmth * look.sunHeat * dir);
    keyCol.lerp(duskCol, (1 - dir) * (0.6 + 0.4 * (1 - climb)));
    const keyE = look.sunDay * keyOn;
    sunKey.color.setRGB(keyCol.x * keyE, keyCol.y * keyE, keyCol.z * keyE);
    sunKey.intensity = keyE > 1e-4 ? 1 : 0;
    shadeMat.uniforms.uSunDirC.value.copy(sunDirW);

    // sky (day values; the shader scales by the per-pixel day weight × the lag below)
    // (cooler while dusk closes in)
    tmpV.copy(skyCol).lerp(skyDusk, (1 - dir) * (1 - climb));
    sky.color.setRGB(tmpV.x * look.skyDay, tmpV.y * look.skyDay, tmpV.z * look.skyDay);
    sky.groundColor.setRGB(groundCol.x * look.skyDay, groundCol.y * look.skyDay, groundCol.z * look.skyDay);

    // daylight fills in behind the sun: sky and softbox diffuse lag the global theme a little
    const lag = Math.pow(smoothstep(0.08, 1.0, ch.wave), 1.5);
    // The knob light reflects through the fold-aligned anisotropic base lobe only: its reflection streaks along the
    // threads. The crisp (isotropic) clearcoat core would turn a small light into a round hot spot that blooms into a
    // ball — a blob — wherever a fold faces it (steep portrait folds especially). look.knobCoat brings a little back.
    const coatW = look.knobCoat * (0.3 * fI + sI) / Math.max(1e-6, sI + mI + fI);
    u.silkLightK.value.set(sunDiff, lag, lag, coatW);
    // per-pixel day weight: mostly the global theme (smooth in time), a gentle share of the shared front
    u.silkLightK2.value.set(smoothstep(0.04, 0.96, ch.wave), look.frontShare, 0, 0);

    // material
    material.color.copy(look.albedo).multiplyScalar(look.albedoK);
    u.silkSpecN.value.copy(lin('#d9b98e')).multiplyScalar(0.62);
    u.silkSpecD.value.copy(lin('#fffaf2'));
    u.silkCoat.value.set(look.coatNight, look.coatDay, look.coatRoughNight, look.coatRoughDay);
    u.silkSheenN.value.copy(lin('#20180f'));
    u.silkSheenD.value.copy(lin('#6b6256'));
    u.silkRough.value.set(look.roughNight, look.roughDay, look.aa, look.aniso);
    u.silkSky.value.y = look.shadow;
    u.silkExposure.value.set(look.exposureNight, look.exposureDay);
    u.silkSky.value.w = look.debug;

    if (look.lightsOff) {
      for (let i = 0; i < boxes.length; i++) {
        if (look.lightsOff & (1 << i)) {
          u.silkRectN.value[i].set(0, 0, 0);
          u.silkRectD.value[i].set(0, 0, 0);
          u.silkRectDiff.value[i].set(0, 0, 0);
        }
      }
      if (look.lightsOff & 8) celestial.intensity = 0;
      if (look.lightsOff & 16) sunKey.intensity = 0;
      if (look.lightsOff & 32) sky.intensity = 0;
    } else sky.intensity = 1;

    // occlusion marches only for lights that are on (the sun key is off at night)
    (shadeMat.uniforms.uMarch.value as THREE.Vector3).set(celestial.intensity > 0 ? 1 : 0, 1, sunKey.intensity > 0 ? 1 : 0);

    // ---- GPU passes: theme cache → drape → occlusion (the cloth itself renders in core's bg layer, bgWorld)
    // The theme cache only changes while the front moves. The drape (slow breathing, the billow, pointer parallax)
    // and the occlusion (soft shadows) alternate frames while anything moves, and refresh every 4th frame at rest
    // (the breathing is far below a pixel per frame); stills (dt = 0) refresh everything.
    const prev = renderer.getRenderTarget();
    const themeKey = ch.wave <= 0 ? 0 : ch.wave >= 1 && ch.energy < 1e-3 ? 1 : -1;
    if (themeKey < 0 || themeKey !== lastThemeKey || f.dt === 0) runPass(themeMat, themeRT);
    lastThemeKey = themeKey;
    const ptrMoved = Math.abs(s.pointer.x - lastPtrX) + Math.abs(s.pointer.y - lastPtrY) > 2e-4;
    lastPtrX = s.pointer.x;
    lastPtrY = s.pointer.y;
    const force = f.dt === 0 || f.frame < 3;
    const busy = ch.energy > 1e-3 || rp.w > 0 || ptrMoved || s.dragging;
    tick = (tick + 1) & 3;
    if (force || (busy ? (tick & 1) === 0 : tick === 0)) runPass(drapeMat, drapeRT);
    if (force || (busy ? (tick & 1) === 1 : tick === 2)) runPass(shadeMat, shadeRT);
    renderer.setRenderTarget(prev);
  };

  // Inspection hook for capture/profiling scripts only (like post's __post).
  if (ctx.capture || ctx.debug) {
    (window as unknown as { __silk?: unknown }).__silk = {
      look,
      rig,
      material,
      mesh,
      drape: () => runPass(drapeMat, drapeRT),
      shade: () => runPass(shadeMat, shadeRT),
      theme: () => runPass(themeMat, themeRT),
      sizes: () => ({ drape: [drapeRT.width, drapeRT.height], shade: [shadeRT.width, shadeRT.height], cloth: [ctx.targets.bg.width, ctx.targets.bg.height] }),
    };
  }

  const mod: Module = {
    name: 'silk',
    phase: 'visual',
    update,
    resize,
    dispose() {
      offToggle();
      delete (window as unknown as { __silk?: unknown }).__silk;
      for (const off of removers) off();
      if (ctx.bgBudget === budget) ctx.bgBudget = null;
      clothScene.remove(mesh, rig);
      geometry.dispose();
      material.dispose();
      drapeMat.dispose();
      shadeMat.dispose();
      themeMat.dispose();
      drapeRT.dispose();
      shadeRT.dispose();
      themeRT.dispose();
      for (const b of boxes) b.light.dispose();
      celestial.dispose();
      sky.dispose();
    },
  };
  return mod;
};

export default create;