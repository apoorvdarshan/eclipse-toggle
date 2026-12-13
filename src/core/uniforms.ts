import * as THREE from 'three';
import type { AppContext } from './types';

/** Shared uniform objects. Spread `...ctx.uniforms` into a ShaderMaterial's uniforms: the objects are shared, so they stay live. */
export function createSharedUniforms() {
  return {
    uTime: { value: 0 },
    uDt: { value: 0 },
    uResolution: { value: new THREE.Vector2(1, 1) },
    uBgResolution: { value: new THREE.Vector2(1, 1) },
    uAspect: { value: 1 },
    uP: { value: 0 },
    uTheme: { value: 0 },
    uWave: { value: 0 },
    uEclipse: { value: 0 },
    uFlare: { value: 0 },
    uRays: { value: 0 },
    uStars: { value: 1 },
    uGlow: { value: 0 },
    uEnergy: { value: 0 },
    uKnob: { value: 0 },
    uKnobVel: { value: 0 },
    uPress: { value: 0 },
    uHover: { value: 0 },
    uFocus: { value: 0 },
    uPointer: { value: new THREE.Vector2() },
    uKnobUV: { value: new THREE.Vector2(0.5, 0.5) },
    uTrackUV: { value: new THREE.Vector2(0.5, 0.5) },
    uKnobPx: { value: new THREE.Vector2() },
    uPxPerUnit: { value: 1 },
    uTrackSize: { value: new THREE.Vector2(4, 1.72) },
    uTrackRadius: { value: 0.86 },
    uKnobCenter: { value: new THREE.Vector2() },
    uKnobSize: { value: new THREE.Vector2(1.94, 1.48) },
    uKnobRadius: { value: 0.62 },
    uKeyDir: { value: new THREE.Vector3(-0.48, 0.62, 0.62).normalize() },
    uKeyColor: { value: new THREE.Color() },
    uFillColor: { value: new THREE.Color() },
    uAmbient: { value: new THREE.Color() },
    uRimColor: { value: new THREE.Color() },
    uAccent: { value: new THREE.Color() },
    uInk: { value: new THREE.Color() },
    uGlassTint: { value: new THREE.Color() },
    tBackground: { value: null as THREE.Texture | null },
    tBackdrop: { value: null as THREE.Texture | null },
    /** Screen-uv rect covered by tBackdrop (xy origin, zw size; origin bottom-left). Core updates it every frame. */
    uBackdropRect: { value: new THREE.Vector4(0, 0, 1, 1) },
  };
}

export type SharedUniforms = ReturnType<typeof createSharedUniforms>;

export function syncSharedUniforms(u: SharedUniforms, ctx: AppContext, time: number, dt: number): void {
  const { state: s, ch, layout: L, light, size, targets } = ctx;
  u.uTime.value = time;
  u.uDt.value = dt;
  u.uResolution.value.set(size.pixelWidth, size.pixelHeight);
  u.uBgResolution.value.set(targets.bg.width, targets.bg.height);
  u.uAspect.value = size.aspect;
  u.uP.value = s.p;
  u.uTheme.value = ch.theme;
  u.uWave.value = ch.wave;
  u.uEclipse.value = ch.eclipse;
  u.uFlare.value = ch.flare;
  u.uRays.value = ch.rays;
  u.uStars.value = ch.stars;
  u.uGlow.value = ch.glow;
  u.uEnergy.value = ch.energy;
  u.uKnob.value = s.knob;
  u.uKnobVel.value = s.knobVel;
  u.uPress.value = s.press;
  u.uHover.value = s.hover;
  u.uFocus.value = s.focus;
  u.uPointer.value.set(s.pointer.x, s.pointer.y);
  u.uKnobUV.value.copy(L.knobUV);
  u.uTrackUV.value.copy(L.trackUV);
  u.uKnobPx.value.copy(L.knobPx);
  u.uPxPerUnit.value = L.pxPerUnit;
  u.uTrackSize.value.set(L.dims.trackW, L.dims.trackH);
  u.uTrackRadius.value = L.dims.trackR;
  u.uKnobCenter.value.copy(L.knobCenter);
  u.uKnobSize.value.copy(L.knobSize);
  u.uKnobRadius.value = L.knobRadius;
  u.uKeyDir.value.copy(light.keyDir);
  u.uKeyColor.value.copy(light.keyColor);
  u.uFillColor.value.copy(light.fillColor);
  u.uAmbient.value.copy(light.ambient);
  u.uRimColor.value.copy(light.rimColor);
  u.uAccent.value.copy(light.accent);
  u.uInk.value.copy(light.ink);
  u.uGlassTint.value.copy(light.glass);
  u.tBackground.value = targets.bg.texture;
  u.tBackdrop.value = targets.backdrop.texture;
}