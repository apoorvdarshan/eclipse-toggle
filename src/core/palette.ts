import * as THREE from 'three';
import type { Lighting } from './types';

/** sRGB hex → linear working-space colour (three's ColorManagement converts automatically). */
const c = (hex: string): THREE.Color => new THREE.Color(hex);

/**
 * Art-directed palette (linear colours). Dark: champagne/bronze on near-black satin. Light: pearl/ivory satin.
 * Modules that need both looks per pixel (silk, track…) mix PALETTE.dark/light themselves with themeField().
 */
export const PALETTE = {
  dark: {
    deep: c('#040305'),
    base: c('#0b090c'),
    mid: c('#2a231b'),
    sheen: c('#a48a66'),
    high: c('#f3e2c2'),
    fill: c('#7d889c'),
    ambient: c('#0b0a0d'),
    glass: c('#d6cec3'),
    ink: c('#f6f1e8'),
    accent: c('#e7cc9e'),
  },
  light: {
    deep: c('#b9afa2'),
    base: c('#ede7de'),
    mid: c('#ddd5c9'),
    sheen: c('#fbf8f2'),
    high: c('#ffffff'),
    fill: c('#d5dae3'),
    ambient: c('#e8e2d9'),
    glass: c('#ffffff'),
    ink: c('#1c1915'),
    accent: c('#d8b888'),
  },
  corona: c('#ffd7a1'),
  sunCore: c('#fff5e3'),
  moon: c('#f3eee4'),
  moonShadow: c('#14110f'),
} as const;

/** sRGB CSS colours for DOM chrome. */
export const CSS_PALETTE = {
  dark: { bg: '#050407', text: '#efe6d8', muted: '#8c8273', accent: '#e7cc9e' },
  light: { bg: '#eee8df', text: '#1c1915', muted: '#7b7266', accent: '#a8834f' },
} as const;

export function createLighting(): Lighting {
  return {
    theme: 0,
    keyDir: new THREE.Vector3(-0.48, 0.62, 0.62).normalize(),
    keyColor: new THREE.Color(),
    fillColor: new THREE.Color(),
    ambient: new THREE.Color(),
    rimColor: new THREE.Color(),
    accent: new THREE.Color(),
    ink: new THREE.Color(),
    glass: new THREE.Color(),
    exposure: 1,
  };
}

const tmp = new THREE.Color();

/** Global lighting for the current theme mix. Key light from the upper-left, nudged up to ~10° by the pointer. */
export function computeLighting(theme: number, pointer: { x: number; y: number }, _time: number, out: Lighting): Lighting {
  out.theme = theme;
  out.keyDir.set(-0.48 + pointer.x * 0.18, 0.62 + pointer.y * 0.14, 0.62).normalize();
  out.keyColor.copy(PALETTE.dark.high).multiplyScalar(1.15).lerp(tmp.copy(PALETTE.light.high).multiplyScalar(2.0), theme);
  out.fillColor.copy(PALETTE.dark.fill).multiplyScalar(0.25).lerp(tmp.copy(PALETTE.light.fill).multiplyScalar(0.7), theme);
  out.ambient.copy(PALETTE.dark.ambient).lerp(PALETTE.light.ambient, theme);
  out.rimColor.copy(PALETTE.dark.accent).lerp(PALETTE.light.sheen, theme);
  out.accent.copy(PALETTE.dark.accent).lerp(PALETTE.light.accent, theme);
  out.ink.copy(PALETTE.dark.ink).lerp(PALETTE.light.ink, theme);
  out.glass.copy(PALETTE.dark.glass).lerp(PALETTE.light.glass, theme);
  out.exposure = 1;
  return out;
}