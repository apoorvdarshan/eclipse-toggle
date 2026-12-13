/**
 * Satin backdrop for the no-WebGL fallback, painted procedurally into a canvas (once per theme and size).
 *
 * Deep black satin (pearl in light mode) with two large folds, modelled the way satin actually catches light: every
 * fold ridge carries an asymmetric sheen — a broad soft lobe on the side that turns toward the light, a crisp edge
 * where the cloth turns away, a bright core and a faint warm fringe — over very soft lit faces and a cool vignette.
 * Everything is computed in linear float, shouldered (no hard clipping), encoded to sRGB and dithered, so the long
 * gradients stay smooth on 8-bit displays (SVG blur filters band and blotch in near-black).
 */
type RGB = readonly [number, number, number];

interface Ridge {
  /** Control points in design space (1600 × 900, y down), x strictly increasing. */
  pts: ReadonlyArray<readonly [number, number]>;
  /** Visible span along x with soft ends: [start, fade-in length, end, fade-out length]. */
  span: readonly [number, number, number, number];
  /** Lobe widths (design px) on the soft side and the crisp side; soft = +1 → below the ridge (larger y). */
  soft: number;
  crisp: number;
  side: 1 | -1;
  lobe: number;
  /** Core width (design px) and intensity. */
  coreW: number;
  core: number;
  /** Darkening on the crisp side (the cloth turning away): offset, width, strength. */
  shade: number;
}

interface Face {
  x: number;
  y: number;
  rx: number;
  ry: number;
  k: number;
}

interface Look {
  base: RGB;
  face: RGB;
  lobe: RGB;
  core: RGB;
  warm: RGB;
  shade: RGB;
  vignette: RGB;
  vignetteK: number;
  /** Exposure of the highlight terms. */
  sheen: number;
}

const RIDGES: readonly Ridge[] = [
  // Crease sweeping in from the top-left: the brightest, crispest edge.
  { pts: [[60, -140], [190, 30], [330, 150], [470, 225], [600, 262], [760, 280]], span: [60, 60, 860, 380], soft: 74, crisp: 15, side: 1, lobe: 1, coreW: 2.6, core: 1, shade: 0.5 },
  // Upper crest behind the toggle, rising to the top-right: broad and quiet.
  { pts: [[480, 262], [760, 236], [1040, 170], [1320, 98], [1720, 18]], span: [480, 260, 1720, 10], soft: 120, crisp: 34, side: -1, lobe: 0.34, coreW: 4, core: 0.22, shade: 0.35 },
  // The long luminous band below the toggle.
  { pts: [[520, 860], [760, 742], [1010, 612], [1260, 482], [1500, 368], [1720, 270]], span: [520, 280, 1720, 10], soft: 118, crisp: 19, side: 1, lobe: 1.1, coreW: 3.1, core: 1.15, shade: 0.55 },
  // Soft fold face lower-left.
  { pts: [[-80, 560], [120, 584], [300, 640], [440, 730], [560, 900]], span: [-80, 10, 560, 160], soft: 150, crisp: 70, side: 1, lobe: 0.3, coreW: 6, core: 0.1, shade: 0.25 },
];

const FACES: readonly Face[] = [
  { x: 70, y: 130, rx: 560, ry: 430, k: 0.9 },
  { x: 120, y: 820, rx: 600, ry: 340, k: 0.55 },
  { x: 1360, y: 150, rx: 520, ry: 150, k: 0.4 },
];

/** sRGB hex → linear. */
function lin(hex: string): RGB {
  const n = parseInt(hex.slice(1), 16);
  const f = (c: number): number => {
    const v = c / 255;
    return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  };
  return [f((n >> 16) & 255), f((n >> 8) & 255), f(n & 255)];
}
const scale = (c: RGB, k: number): RGB => [c[0] * k, c[1] * k, c[2] * k];

const LOOKS: Record<'dark' | 'light', Look> = {
  dark: {
    base: lin('#030303'),
    face: scale(lin('#3a3633'), 0.42),
    lobe: scale(lin('#cdbfae'), 0.3),
    core: lin('#fff3e2'),
    warm: scale(lin('#d6a66e'), 0.18),
    shade: [0, 0, 0],
    vignette: [0, 0, 0],
    vignetteK: 0.62,
    sheen: 1,
  },
  light: {
    base: lin('#d9d5d0'),
    face: scale(lin('#fbf9f6'), 0.2),
    lobe: scale(lin('#fffaf3'), 0.52),
    core: scale(lin('#ffffff'), 0.5),
    warm: scale(lin('#f3c7a0'), 0.2),
    shade: lin('#a7a3a2'),
    vignette: lin('#9a958f'),
    vignetteK: 0.36,
    sheen: 1,
  },
};

const smooth = (a: number, b: number, x: number): number => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

/** Catmull-Rom through x-monotone points: y and dy/dx at x (linear extrapolation outside). */
function ridgeAt(pts: Ridge['pts'], x: number, out: { y: number; dy: number }): void {
  const n = pts.length;
  if (x <= pts[0][0]) {
    const s = (pts[1][1] - pts[0][1]) / (pts[1][0] - pts[0][0]);
    out.y = pts[0][1] + (x - pts[0][0]) * s;
    out.dy = s;
    return;
  }
  if (x >= pts[n - 1][0]) {
    const s = (pts[n - 1][1] - pts[n - 2][1]) / (pts[n - 1][0] - pts[n - 2][0]);
    out.y = pts[n - 1][1] + (x - pts[n - 1][0]) * s;
    out.dy = s;
    return;
  }
  let i = 0;
  while (i < n - 2 && x > pts[i + 1][0]) i++;
  const p0 = pts[Math.max(0, i - 1)];
  const p1 = pts[i];
  const p2 = pts[i + 1];
  const p3 = pts[Math.min(n - 1, i + 2)];
  const h = p2[0] - p1[0];
  const m1 = ((p2[1] - p0[1]) / (p2[0] - p0[0])) * h;
  const m2 = ((p3[1] - p1[1]) / (p3[0] - p1[0])) * h;
  const t = (x - p1[0]) / h;
  const t2 = t * t;
  const t3 = t2 * t;
  out.y = (2 * t3 - 3 * t2 + 1) * p1[1] + (t3 - 2 * t2 + t) * m1 + (-2 * t3 + 3 * t2) * p2[1] + (t3 - t2) * m2;
  out.dy = ((6 * t2 - 6 * t) * p1[1] + (3 * t2 - 4 * t + 1) * m1 + (-6 * t2 + 6 * t) * p2[1] + (3 * t2 - 2 * t) * m2) / h;
}

const toSrgb = (v: number): number => (v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055);
/** Soft shoulder above 0.82 so bright cores roll off instead of clipping. */
const shoulder = (v: number): number => (v < 0.82 ? v : 0.82 + 0.18 * (1 - Math.exp(-(v - 0.82) / 0.18)));

/**
 * Paint the satin for a viewport (CSS px) into `canvas`, at `k` canvas px per CSS px. The 1600 × 900 design is
 * fitted like CSS background-size: cover (portrait keeps the lit folds of its left half in view).
 */
export function paintSatin(canvas: HTMLCanvasElement, theme: 'dark' | 'light', width: number, height: number, k: number): boolean {
  const cw = Math.max(16, Math.round(width * k));
  const chh = Math.max(16, Math.round(height * k));
  canvas.width = cw;
  canvas.height = chh;
  const g = canvas.getContext('2d');
  if (!g) return false;
  const L = LOOKS[theme];
  const s = Math.max(width / 1600, height / 900);
  const fx = width / height < 0.85 ? 0.24 : 0.5;
  const ox = (width - 1600 * s) * fx;
  const oy = (height - 900 * s) * 0.5;
  /** Canvas px → design units. */
  const toD = 1 / (k * s);
  const minCore = 1.15 * toD; // keep cores ≥ ~1 canvas px wide (no aliasing)

  // Per column: every ridge's y, slope correction and span window.
  const nR = RIDGES.length;
  const ry = new Float32Array(cw * nR);
  const rc = new Float32Array(cw * nR);
  const rw = new Float32Array(cw * nR);
  const tmp = { y: 0, dy: 0 };
  for (let i = 0; i < cw; i++) {
    const X = ((i + 0.5) / k - ox) / s;
    for (let r = 0; r < nR; r++) {
      const R = RIDGES[r];
      ridgeAt(R.pts, X, tmp);
      const o = i * nR + r;
      ry[o] = tmp.y;
      rc[o] = 1 / Math.sqrt(1 + tmp.dy * tmp.dy);
      const [a, fa, b, fb] = R.span;
      rw[o] = smooth(a, a + fa, X) * (1 - smooth(b - fb, b, X));
    }
  }

  const img = g.createImageData(cw, chh);
  const px = img.data;
  let seed = 0x9e3779b9;
  const rnd = (): number => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed >>> 0) / 4294967296;
  };
  const vx = 0.5 * width;
  const vy = 0.46 * height;
  const vr = Math.hypot(width, height) * 0.5;
  for (let j = 0; j < chh; j++) {
    const yC = (j + 0.5) / k;
    const Y = (yC - oy) / s;
    for (let i = 0; i < cw; i++) {
      const xC = (i + 0.5) / k;
      const X = (xC - ox) / s;
      // Soft lit faces.
      let face = 0;
      for (let f = 0; f < FACES.length; f++) {
        const F = FACES[f];
        const dx = (X - F.x) / F.rx;
        const dy = (Y - F.y) / F.ry;
        face += F.k * Math.exp(-(dx * dx + dy * dy) * 1.6);
      }
      let lobe = 0;
      let core = 0;
      let warm = 0;
      let shade = 0;
      for (let r = 0; r < nR; r++) {
        const o = i * nR + r;
        const w = rw[o];
        if (w <= 0.001) continue;
        const R = RIDGES[r];
        const d = (Y - ry[o]) * rc[o] * R.side; // > 0 on the soft side
        const ad = d > 0 ? d / R.soft : -d / R.crisp;
        if (ad > 4.5 && -d / R.crisp > 4.5) continue;
        lobe += w * R.lobe * Math.exp(-ad * ad);
        const cw2 = Math.max(R.coreW, minCore);
        const dc = d / cw2;
        core += w * R.core * Math.exp(-dc * dc);
        const dw = (d - R.crisp * 0.9) / (R.crisp * 0.8);
        warm += w * R.lobe * Math.exp(-dw * dw);
        const ds = (d + R.crisp * 1.6) / (R.crisp * 1.7);
        shade += w * R.shade * Math.exp(-ds * ds);
      }
      const vd = Math.hypot((xC - vx) / vr, (yC - vy) / (vr * 0.78));
      const vig = L.vignetteK * smooth(0.42, 1.08, vd);
      const sh = Math.min(1, shade) * 0.85;
      const o4 = (j * cw + i) * 4;
      const dither = (rnd() + rnd() - 1) / 255;
      for (let c = 0; c < 3; c++) {
        let v = L.base[c] + L.face[c] * face;
        v = v * (1 - sh) + L.shade[c] * sh * (theme === 'light' ? 1 : 0);
        v += L.sheen * (L.lobe[c] * lobe + L.core[c] * core + L.warm[c] * warm);
        v = v * (1 - vig) + L.vignette[c] * vig;
        px[o4 + c] = Math.max(0, Math.min(255, Math.round((toSrgb(shoulder(Math.max(0, v))) + dither) * 255)));
      }
      px[o4 + 3] = 255;
    }
  }
  g.putImageData(img, 0, 0);
  return true;
}

/** Canvas px per CSS px for a viewport: sharp enough for the crisp cores, ≈1 Mpx budget. */
export function satinScale(width: number, height: number, dpr: number): number {
  const want = Math.min(2, Math.max(1, dpr)) * 0.75;
  const budget = Math.sqrt(1.1e6 / Math.max(1, width * height));
  return Math.max(0.35, Math.min(want, budget));
}
