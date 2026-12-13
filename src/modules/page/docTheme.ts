import { CSS_PALETTE } from '../../core/palette';
import type { Theme } from '../../core/types';
import { clamp } from '../../core/util/math';

type RGB = [number, number, number];

const toLinear = (c: number): number => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
const toSrgb = (c: number): number => (c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055);

function hexToLinear(hex: string): RGB {
  const n = parseInt(hex.replace('#', ''), 16);
  return [toLinear(((n >> 16) & 255) / 255), toLinear(((n >> 8) & 255) / 255), toLinear((n & 255) / 255)];
}

function linearToHex(c: RGB): string {
  let s = '#';
  for (const v of c) s += Math.round(clamp(toSrgb(clamp(v))) * 255).toString(16).padStart(2, '0');
  return s;
}

/** Page background colour for a global theme mix (0 dark … 1 light), mixed in linear light like the canvas. */
export function pageColor(theme: number): string {
  const a = hexToLinear(CSS_PALETTE.dark.bg);
  const b = hexToLinear(CSS_PALETTE.light.bg);
  const t = clamp(theme);
  return linearToHex([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]);
}

/**
 * Keeps the document in sync with the toggle: `data-theme` + `color-scheme` follow the committed theme,
 * `--eclipse-t`, `--eclipse-page-bg` and <meta name="theme-color"> follow the continuous theme mix.
 * Every write is skipped when the value did not change, so a resting page costs nothing.
 */
export class DocumentTheme {
  private readonly root = document.documentElement;
  private readonly meta: HTMLMetaElement;
  private committed: Theme | -1 = -1;
  private mixKey = -1;
  private color = '';

  constructor() {
    let meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    if (!meta) {
      meta = document.createElement('meta');
      meta.name = 'theme-color';
      document.head.appendChild(meta);
    }
    this.meta = meta;
  }

  setCommitted(theme: Theme): void {
    if (theme === this.committed) return;
    this.committed = theme;
    const name = theme === 1 ? 'light' : 'dark';
    this.root.dataset.theme = name;
    this.root.style.colorScheme = name;
  }

  setMix(theme: number): void {
    const key = Math.round(clamp(theme) * 1000);
    if (key === this.mixKey) return;
    this.mixKey = key;
    const t = key / 1000;
    this.root.style.setProperty('--eclipse-t', String(t));
    const color = pageColor(t);
    if (color !== this.color) {
      this.color = color;
      this.meta.content = color;
      this.root.style.setProperty('--eclipse-page-bg', color);
    }
  }
}
