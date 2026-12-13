import * as THREE from 'three';

/**
 * celestial → post hand-off (both modules are owned together). celestial writes it every frame before post updates
 * (celestial precedes post in the visual-module order); post aims the diamond-ring burst at the bead and falls back
 * to the knob centre when the entry is stale (celestial not loaded).
 */
export const celestialShared = {
  /** Apparent screen uv of the diamond bead (as seen through the knob lens), origin bottom-left. */
  beadUV: new THREE.Vector2(0.5, 0.5),
  /** Frame number of the last write (−1: never). */
  frame: -1,
};
