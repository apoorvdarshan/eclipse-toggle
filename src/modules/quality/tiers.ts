/**
 * Device classification → initial quality tier + DPR cap.
 * Pure functions (no DOM / WebGL access) so test.mjs can unit-test them through Vite's SSR loader.
 */
import type { Quality } from '../../core/types';

export type Tier = Quality['tier'];
export type GpuClass = 'high' | 'medium' | 'low' | 'software' | 'unknown';

export interface DeviceHints {
  /** Unmasked WebGL renderer string ('' if unavailable). */
  renderer: string;
  /** window.devicePixelRatio */
  dpr: number;
  /** Viewport (container) size in CSS px. */
  cssWidth: number;
  cssHeight: number;
  /** screen.width / screen.height in CSS px. */
  screenWidth: number;
  screenHeight: number;
  /** navigator.hardwareConcurrency (null if unknown). */
  cores: number | null;
  /** navigator.deviceMemory in GB (Chromium only, rounded, capped at 8; null if unknown). */
  memoryGB: number | null;
  /** Phone / tablet. */
  mobile: boolean;
}

export interface TierPreset {
  /**
   * Drawing-buffer pixel budget. The DPR cap is the largest DPR that fits it, so huge viewports
   * (5K displays, 4K at 100 %) start below 2× while zoomed-in pages (DPR 3–4) stay crisp: cost
   * follows physical pixels, not the DPR number.
   */
  pixelBudget: number;
  /** Hard DPR ceiling on desktop. */
  maxDpr: number;
  /** Hard DPR ceiling on phones/tablets (spec: mobile → cap DPR 2). */
  maxDprMobile: number;
  /** bg (silk) target scale. */
  bgScale: number;
  bloom: boolean;
}

/**
 * Budgets: high ≈ 3840×2160, medium ≈ 2560×1440, low ≈ 1600×1060 drawing-buffer pixels.
 * On a typical 1440×900 CSS laptop this gives exactly the core defaults (2 / 1.5 / 1).
 */
export const TIER_PRESETS: Readonly<Record<Tier, Readonly<TierPreset>>> = {
  high: { pixelBudget: 8.3e6, maxDpr: 3, maxDprMobile: 2, bgScale: 1, bloom: true },
  medium: { pixelBudget: 3.7e6, maxDpr: 2, maxDprMobile: 1.75, bgScale: 1, bloom: true },
  low: { pixelBudget: 1.7e6, maxDpr: 1.25, maxDprMobile: 1.25, bgScale: 0.75, bloom: false },
};

const RANK: Record<Tier, number> = { low: 0, medium: 1, high: 2 };
const atMost = (t: Tier, cap: Tier): Tier => (RANK[t] > RANK[cap] ? cap : t);

export function parseTier(v: string | null | undefined): Tier | null {
  return v === 'high' || v === 'medium' || v === 'low' ? v : null;
}

/** Classify a WebGL renderer string (Chrome/ANGLE, Firefox's sanitised names, Safari's "Apple GPU", mobile GPUs). */
export function classifyRenderer(raw: string): { cls: GpuClass; why: string } {
  const r = raw.toLowerCase();
  if (!r.trim()) return { cls: 'unknown', why: 'renderer hidden' };
  if (/swiftshader|llvmpipe|softpipe|lavapipe|software|basic render|gdi generic|mesa offscreen/.test(r)) {
    return { cls: 'software', why: 'software rasteriser' };
  }

  // Apple
  if (/apple m\d/.test(r)) return { cls: 'high', why: 'Apple M-series' };
  const appleA = r.match(/apple a(\d{1,2})\b/);
  if (appleA) {
    const n = Number(appleA[1]);
    return { cls: n >= 14 ? 'high' : n >= 12 ? 'medium' : 'low', why: `Apple A${n}` };
  }
  if (/apple gpu/.test(r)) return { cls: 'high', why: 'Apple GPU (Safari, masked)' };

  // NVIDIA
  if (/nvidia|geforce|quadro|rtx|tesla|titan/.test(r)) {
    if (/\bmx\s?\d{3}\b|geforce (gt|gts)\s?\d|geforce \d{3}m\b|geforce 9\d{2}m|\bnvs\b|geforce [2-7]\d{2}\b|gtx [4-6]\d{2}\b|geforce [89]\d{3}/.test(r)) {
      return { cls: 'medium', why: 'entry/older NVIDIA' };
    }
    return { cls: 'high', why: 'NVIDIA discrete' };
  }

  // AMD
  if (/radeon|\bamd\b|ati technologies|firepro/.test(r)) {
    if (/\brx\s?\d{3,4}|radeon pro|radeon vii|\br9\b|firepro|vega (56|64)|radeon hd 7[89]\d{2}/.test(r)) {
      return { cls: 'high', why: 'AMD discrete' };
    }
    if (/radeon\(tm\) graphics|radeon graphics|vega \d+ graphics|radeon \d{3}m\b/.test(r)) {
      return { cls: 'medium', why: 'AMD integrated' };
    }
    if (/radeon (hd|r[57]) /.test(r)) return { cls: 'low', why: 'older AMD' };
    return { cls: 'medium', why: 'AMD' };
  }

  // Intel
  if (/intel/.test(r)) {
    if (/arc(\(tm\))? [ab]\d{3}/.test(r)) return { cls: 'high', why: 'Intel Arc discrete' };
    if (/\barc\b|arc\(tm\)/.test(r)) return { cls: 'medium', why: 'Intel Arc integrated' };
    if (/iris/.test(r)) return { cls: 'medium', why: 'Intel Iris' };
    if (/uhd|hd graphics|\bhd \d{3,4}\b|\bgma\b/.test(r)) return { cls: 'low', why: 'Intel HD/UHD' };
    return { cls: 'medium', why: 'Intel' };
  }

  // Qualcomm
  const adreno = r.match(/adreno[^\d]*(\d{3,4})/);
  if (adreno) {
    const n = Number(adreno[1]);
    return { cls: n >= 730 ? 'high' : n >= 640 ? 'medium' : 'low', why: `Adreno ${n}` };
  }

  // ARM
  if (/immortalis/.test(r)) return { cls: 'high', why: 'Immortalis' };
  const mali = r.match(/mali-g(\d+)/);
  if (mali) {
    const n = Number(mali[1]);
    const ok = n >= 100 ? n >= 710 : n >= 76;
    return { cls: ok ? 'medium' : 'low', why: `Mali-G${n}` };
  }
  if (/mali/.test(r)) return { cls: 'low', why: 'Mali' };

  if (/xclipse/.test(r)) return { cls: 'medium', why: 'Samsung Xclipse' };
  if (/powervr|\bsgx\b|videocore|vivante|tegra/.test(r)) return { cls: 'low', why: 'legacy mobile GPU' };
  return { cls: 'unknown', why: 'unrecognised renderer' };
}

export interface TierDetection {
  tier: Tier;
  gpuClass: GpuClass;
  reasons: string[];
}

/** Initial tier from all hints. The pixel budget (see dprCap) handles screen size/DPR. */
export function detectTier(h: DeviceHints): TierDetection {
  const { cls, why } = classifyRenderer(h.renderer);
  const reasons = [why];
  let tier: Tier;
  switch (cls) {
    case 'software':
    case 'low':
      tier = 'low';
      break;
    case 'medium':
      tier = 'medium';
      break;
    case 'high':
      tier = 'high';
      break;
    default: {
      // Hidden renderer: a small low-DPR screen suggests a budget laptop; many cores + memory a capable machine.
      const budgetScreen = !h.mobile && h.dpr < 1.5 && h.screenWidth * h.screenHeight <= 1366 * 768 * 1.05;
      const strong = !h.mobile && !budgetScreen && (h.cores ?? 4) >= 8 && (h.memoryGB ?? 8) >= 8;
      tier = strong ? 'high' : 'medium';
      reasons.push(strong ? '≥8 cores / ≥8 GB' : budgetScreen ? 'small low-DPR screen' : 'conservative default');
    }
  }
  if (h.memoryGB !== null) {
    if (h.memoryGB <= 2) {
      tier = 'low';
      reasons.push(`deviceMemory ${h.memoryGB} GB`);
    } else if (h.memoryGB <= 4 && tier === 'high') {
      tier = 'medium';
      reasons.push(`deviceMemory ${h.memoryGB} GB`);
    }
  }
  // Safari reports coarse core counts, so only trust tiny counts or counts on unknown GPUs.
  const apple = /apple/i.test(h.renderer);
  if (h.cores !== null && !apple) {
    if (h.cores <= 2) {
      tier = 'low';
      reasons.push(`${h.cores} cores`);
    } else if (h.cores <= 4 && cls === 'unknown') {
      tier = atMost(tier, 'medium');
      reasons.push(`${h.cores} cores`);
    }
  }
  if (h.mobile) reasons.push('mobile (DPR ≤ 2)');
  return { tier, gpuClass: cls, reasons };
}

/**
 * Highest DPR the tier allows for this viewport: native if it fits the pixel budget and the hard ceiling
 * (renders 1:1, crispest), otherwise the budget-limited DPR quantised down to 0.25 steps (never below
 * min(1, native)).
 */
export function dprCap(tier: Tier, nativeDpr: number, cssWidth: number, cssHeight: number, mobile: boolean): number {
  const p = TIER_PRESETS[tier];
  const native = Math.max(0.5, Number.isFinite(nativeDpr) && nativeDpr > 0 ? nativeDpr : 1);
  const hard = mobile ? p.maxDprMobile : p.maxDpr;
  const budget = Math.sqrt(p.pixelBudget / Math.max(1, cssWidth * cssHeight));
  const limit = Math.min(hard, budget);
  if (native <= limit + 1e-3) return Math.round(native * 1000) / 1000;
  return Math.max(Math.min(1, native), Math.floor(limit * 4 + 1e-6) / 4);
}