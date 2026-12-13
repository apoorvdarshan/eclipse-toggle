import type { Channels } from '../../core/types';

export type PlotKey = keyof Channels | 'knob';

export interface ChannelStyle {
  key: PlotKey;
  label: string;
  /** CSS colour used by the debug overlay and scripts/curves.mjs. */
  color: string;
  /** Dashed stroke (secondary curves). */
  dash?: boolean;
  /** Line width multiplier. */
  weight?: number;
}

/** Shared by the debug overlay and scripts/curves.mjs so both plots read the same. */
export const CHANNEL_STYLE: readonly ChannelStyle[] = [
  { key: 'eclipse', label: 'eclipse', color: '#7fc8b8', weight: 1.25 },
  { key: 'flare', label: 'flare', color: '#ffffff', weight: 1.25 },
  { key: 'wave', label: 'wave', color: '#e9c07a', weight: 1.25 },
  { key: 'theme', label: 'theme', color: '#f3e9d9', weight: 1 },
  { key: 'rays', label: 'rays', color: '#f0935a', weight: 1 },
  { key: 'glow', label: 'glow', color: '#e0645c', weight: 1 },
  { key: 'stars', label: 'stars', color: '#8eaad8', weight: 1 },
  { key: 'energy', label: 'energy', color: '#9b9085', dash: true, weight: 0.9 },
  /** Curve: knobPose(p); dot / time panels: the actual (spring-lagged) knob. */
  { key: 'knob', label: 'knob', color: '#c9c3ba', dash: true, weight: 0.9 },
];

/** Approximate light-front landmarks in `wave` units (from themeField: R = −0.02 + 1.41·wave, band 0.24), at 16:10. */
export const FRONT_MARKS = {
  /** Front band centre crosses the knob edge. */
  leavesKnob: 0.214,
  /** Front band centre passes the far end of the track. */
  passesTrack: 0.427,
  /** Whole screen lit (incl. noise). */
  fullScreen: 0.954,
} as const;