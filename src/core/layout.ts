import * as THREE from 'three';
import type { Dims, Layout, Size, ToggleState } from './types';
import { clamp, lerp } from './util/math';
import { updateKnobShape } from './knobShape';

/** Toggle-local dimensions (units). Ratios follow the reference: track ≈ 2.33:1, knob ≈ 0.49 × track width. */
export const DIM: Readonly<Dims> = { trackW: 4.0, trackH: 1.72, trackR: 0.86, knobW: 1.94, knobH: 1.48, knobR: 0.62, inset: 0.12 };
export const KNOB_TRAVEL = DIM.trackW / 2 - DIM.inset - DIM.knobW / 2; // 0.91
export const CAMERA = { fov: 30, z: 10 };
export const MAX_TILT = 0.11; // radians

/** Knob centre x (toggle-local) for knob ∈ [0,1]: 0 → right (+travel), 1 → left (−travel). */
export function knobLocalX(knob: number): number {
  return lerp(KNOB_TRAVEL, -KNOB_TRAVEL, knob);
}

export function createLayout(): Layout {
  return {
    dims: { ...DIM },
    knobTravel: KNOB_TRAVEL,
    knobX: KNOB_TRAVEL,
    knobCenter: new THREE.Vector2(KNOB_TRAVEL, 0),
    knobSize: new THREE.Vector2(DIM.knobW, DIM.knobH),
    knobRadius: DIM.knobR,
    scale: 1,
    tilt: new THREE.Vector2(),
    lift: 0,
    matrix: new THREE.Matrix4(),
    knobUV: new THREE.Vector2(0.5, 0.5),
    trackUV: new THREE.Vector2(0.5, 0.5),
    knobPx: new THREE.Vector2(),
    trackRectCss: { x: 0, y: 0, w: 0, h: 0 },
    pxPerUnit: 1,
    cssPxPerUnit: 1,
  };
}

const _e = new THREE.Euler();
const _q = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _v = new THREE.Vector3();
const _uv = new THREE.Vector2();
const CORNERS: ReadonlyArray<readonly [number, number]> = [[-1, -1], [1, -1], [1, 1], [-1, 1]];

function projectUV(x: number, y: number, L: Layout, cam: THREE.PerspectiveCamera, out: THREE.Vector2): THREE.Vector2 {
  _v.set(x, y, 0).applyMatrix4(L.matrix).project(cam);
  return out.set(_v.x * 0.5 + 0.5, _v.y * 0.5 + 0.5);
}

/** Responsive toggle size: the track's width in CSS px for this viewport (layout.cssPxPerUnit = this / DIM.trackW). */
export function trackCssWidth(size: Size): number {
  const portrait = size.aspect < 0.85;
  return portrait ? Math.min(size.width * 0.8, 520) : clamp(size.width * 0.42, 300, 760);
}

export function updateLayout(L: Layout, s: ToggleState, size: Size, cam: THREE.PerspectiveCamera, dt: number): void {
  // Responsive size: track width in CSS px.
  const targetCss = trackCssWidth(size);
  const visibleH = 2 * CAMERA.z * Math.tan(THREE.MathUtils.degToRad(cam.fov / 2));
  const cssPerWorld = size.height / visibleH;
  L.scale = targetCss / (DIM.trackW * cssPerWorld);

  // Subtle tilt toward the pointer + hover lift.
  const motion = s.reducedMotion ? 0 : 1;
  const engage = 0.35 + 0.65 * s.pointerActive;
  L.tilt.set(-s.pointer.y * MAX_TILT * engage * motion, s.pointer.x * MAX_TILT * engage * motion);
  L.lift = (s.hover * 0.06 - s.press * 0.04) * motion;
  _e.set(L.tilt.x, L.tilt.y, 0, 'XYZ');
  _q.setFromEuler(_e);
  _p.set(0, 0, L.lift * L.scale);
  _s.setScalar(L.scale);
  L.matrix.compose(_p, _q, _s);

  // Knob.
  L.knobX = knobLocalX(s.knob);
  updateKnobShape(L, s, dt);

  // Screen projections.
  projectUV(L.knobCenter.x, L.knobCenter.y, L, cam, L.knobUV);
  projectUV(0, 0, L, cam, L.trackUV);
  L.knobPx.set(L.knobUV.x * size.pixelWidth, L.knobUV.y * size.pixelHeight);
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [cx, cy] of CORNERS) {
    projectUV((cx * DIM.trackW) / 2, (cy * DIM.trackH) / 2, L, cam, _uv);
    const x = _uv.x * size.width;
    const y = (1 - _uv.y) * size.height;
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  }
  L.trackRectCss.x = minX;
  L.trackRectCss.y = minY;
  L.trackRectCss.w = maxX - minX;
  L.trackRectCss.h = maxY - minY;
  L.cssPxPerUnit = L.scale * cssPerWorld;
  L.pxPerUnit = L.cssPxPerUnit * size.dpr;
}