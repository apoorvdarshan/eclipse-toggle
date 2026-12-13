#!/usr/bin/env node
/**
 * Eclipse choreography plot.
 * Loads the live curves from src/core/choreo.ts (via Vite's module runner, so the plot never drifts from the code),
 * simulates the controller's springs (p: exact critically damped, TIMING.omega; knob: TIMING.knobOmega/knobZeta
 * following knobPose(p) in 1/600 s sub-steps) for dark→light, light→dark and a mid-flight reversal, then renders:
 *   - every channel vs p, with knobPose and the story landmarks
 *   - every channel vs time for both directions, with the measured beats (totality, diamond ring, knob at centre,
 *     light front leaving the knob / passing the track / filling the screen, settle)
 *   - a reversal test (continuity of p, knob and channels when the user changes their mind mid-transition)
 * → <out>/curves.svg, <out>/curves.png (rsvg-convert → qlmanage → sips fallback) and <out>/curves.json (beats).
 *
 * Usage: node scripts/curves.mjs [--out .shots/debug] [--omega 3.2] [--reverse-at 0.38] [--fps 240]
 */
import { runnerImport } from 'vite';
import { mkdirSync, writeFileSync, rmSync, existsSync, renameSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) o[a.slice(2)] = true;
    else {
      o[a.slice(2)] = next;
      i++;
    }
  }
  return o;
}
const args = parseArgs(process.argv.slice(2));
if (args.help) {
  console.log('node scripts/curves.mjs [--out .shots/debug] [--omega 3.2] [--reverse-at 0.38] [--fps 240]');
  process.exit(0);
}
const outDir = path.resolve(root, String(args.out ?? '.shots/debug'));
mkdirSync(outDir, { recursive: true });

const cacheDir = path.join(root, 'node_modules', '.vite-curves', String(process.pid));
async function load(rel) {
  const { module } = await runnerImport(path.join(root, rel), { configFile: false, root, logLevel: 'error', cacheDir });
  return module;
}
let choreo, mathMod, style;
try {
  [choreo, mathMod, style] = await Promise.all([
    load('src/core/choreo.ts'),
    load('src/core/util/math.ts'),
    load('src/modules/debug/style.ts'),
  ]);
} finally {
  rmSync(cacheDir, { recursive: true, force: true });
}
const { TIMING, CURVES, computeChannels, createChannels, knobPose } = choreo;
const choreoMarks = choreo.choreoMarks ?? (() => []);
const { clamp } = mathMod;
const { CHANNEL_STYLE, FRONT_MARKS: FM } = style;
if (args.omega) TIMING.omega = Number(args.omega);
const fps = Number(args.fps ?? 240);
const dt = 1 / fps;
const CH_KEYS = ['theme', 'wave', 'eclipse', 'flare', 'rays', 'stars', 'glow', 'energy'];

// ---------------------------------------------------------------------------------------------------- simulation
/** Controller integration: exact critically damped p spring + under-damped knob spring in 1/600 s sub-steps. */
function stepSprings(st, target, dt) {
  if (!(dt > 0)) return;
  const n = Math.max(1, Math.ceil(dt / (1 / 600)));
  const h = dt / n;
  const omega = TIMING.omega;
  const e = Math.exp(-omega * h);
  for (let i = 0; i < n; i++) {
    const d = st.p - target;
    const c = st.v + omega * d;
    st.p = target + (d + c * h) * e;
    st.v = (st.v - c * omega * h) * e;
    if (st.p > 1) { st.p = 1; if (st.v > 0) st.v = 0; } else if (st.p < 0) { st.p = 0; if (st.v < 0) st.v = 0; }
    st.kv += (-2 * TIMING.knobZeta * TIMING.knobOmega * st.kv - TIMING.knobOmega * TIMING.knobOmega * (st.k - knobPose(st.p))) * h;
    st.k += st.kv * h;
  }
}

/** toggles: times (s) at which the target flips. */
function simulate(from, toggles, T) {
  let target = from;
  const st = { p: from, v: 0, k: knobPose(from), kv: 0 };
  let ti = 0;
  const rows = [];
  const n = Math.round(T / dt);
  for (let i = 0; i <= n; i++) {
    const t = i * dt;
    while (ti < toggles.length && toggles[ti] <= t + 1e-9) {
      target = target === 1 ? 0 : 1;
      ti++;
    }
    const ch = computeChannels({ p: st.p, reducedMotion: false }, createChannels());
    rows.push({ t, p: st.p, pVel: st.v, k: st.k, kv: st.kv, target, pose: knobPose(st.p), ...ch });
    stepSprings(st, target, dt);
  }
  return rows;
}

const firstT = (rows, pred) => rows.find(pred)?.t ?? null;
const lastT = (rows, pred) => {
  for (let i = rows.length - 1; i >= 0; i--) if (pred(rows[i])) return rows[i].t;
  return null;
};
const peakT = (rows, key) => rows.reduce((a, r) => (r[key] > a[key] ? r : a), rows[0]).t;

function beats(rows, dir) {
  const k0 = rows[0].k;
  const toLight = dir > 0;
  const tot = (r) => Math.abs(r.eclipse - 0.5) < 0.004;
  const list = [
    ['knob departs', firstT(rows, (r) => Math.abs(r.k - k0) > 0.01)],
    ['totality begins', firstT(rows, tot)],
    ['diamond ring (flare peak)', peakT(rows, 'flare')],
    ['knob at track centre', firstT(rows, (r) => (toLight ? r.k >= 0.5 : r.k <= 0.5))],
    ['totality ends', lastT(rows, tot)],
  ];
  if (toLight) {
    list.push(
      ['front leaves the knob', firstT(rows, (r) => r.wave >= FM.leavesKnob)],
      ['sun disc out (eclipse 0.9)', firstT(rows, (r) => r.eclipse >= 0.9)],
      ['rays half unfurled', firstT(rows, (r) => r.rays >= 0.5)],
      ['theme half', firstT(rows, (r) => r.theme >= 0.5)],
      ['front passes the track', firstT(rows, (r) => r.wave >= FM.passesTrack)],
      ['knob lands (99%)', firstT(rows, (r) => r.k >= 0.99)],
      ['light fills the screen', firstT(rows, (r) => r.wave >= FM.fullScreen)],
      ['p within 1%', firstT(rows, (r) => r.p >= 0.99)],
    );
  } else {
    list.push(
      ['dusk enters the corners', firstT(rows, (r) => r.wave < FM.fullScreen)],
      ['rays half retracted', firstT(rows, (r) => r.rays <= 0.5)],
      ['dusk passes the track', firstT(rows, (r) => r.wave <= FM.passesTrack)],
      ['theme half', firstT(rows, (r) => r.theme <= 0.5)],
      ['dusk reaches the knob', firstT(rows, (r) => r.wave <= FM.leavesKnob)],
      ['light gone (wave 0)', firstT(rows, (r) => r.wave <= 1e-4)],
      ['crescent back (eclipse 0.1)', firstT(rows, (r) => r.eclipse <= 0.1)],
      ['knob lands (99%)', firstT(rows, (r) => r.k <= 0.01)],
      ['p within 1%', firstT(rows, (r) => r.p <= 0.01)],
    );
  }
  return list.filter(([, t]) => t !== null).map(([label, t]) => ({ label, t: Math.round(t * 1000) / 1000 }));
}

const T = 2.6;
const toLight = simulate(0, [0], T);
const toDark = simulate(1, [0], T);
const reverseAt = Number(args['reverse-at'] ?? 0.38);
const reversal = simulate(0, [0, reverseAt, reverseAt + 0.62], 3.2);

// continuity check of the reversal run: max per-step change of every channel
const maxStep = {};
for (const key of [...CH_KEYS, 'k', 'p']) {
  let m = 0;
  for (let i = 1; i < reversal.length; i++) m = Math.max(m, Math.abs(reversal[i][key] - reversal[i - 1][key]));
  maxStep[key] = m;
}
// knob pose monotonicity
let monotonic = true;
for (let i = 1; i <= 2000; i++) if (knobPose(i / 2000) < knobPose((i - 1) / 2000) - 1e-12) monotonic = false;

const beatsL = beats(toLight, 1);
const beatsD = beats(toDark, -1);

// ---------------------------------------------------------------------------------------------------- SVG helpers
const W = 1600;
const BG = '#0d0c0f';
const INK = '#d9d0c2';
const MUTED = '#8b8278';
const GRID = '#24212a';
const FONT = "'Helvetica Neue', Helvetica, Arial, sans-serif";
const MONO = "Menlo, 'SF Mono', monospace";
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const f2 = (x) => x.toFixed(2);
const parts = [];
const text = (x, y, s, o = {}) =>
  parts.push(
    `<text x="${f2(x)}" y="${f2(y)}" fill="${o.fill ?? INK}" font-family="${o.mono ? MONO : FONT}" font-size="${o.size ?? 12}"` +
      `${o.anchor ? ` text-anchor="${o.anchor}"` : ''}${o.weight ? ` font-weight="${o.weight}"` : ''}${o.ls ? ` letter-spacing="${o.ls}"` : ''}` +
      `${o.opacity ? ` opacity="${o.opacity}"` : ''}>${esc(s)}</text>`,
  );
const line = (x1, y1, x2, y2, stroke, o = {}) =>
  parts.push(
    `<line x1="${f2(x1)}" y1="${f2(y1)}" x2="${f2(x2)}" y2="${f2(y2)}" stroke="${stroke}" stroke-width="${o.w ?? 1}"` +
      `${o.dash ? ` stroke-dasharray="${o.dash}"` : ''}${o.opacity ? ` stroke-opacity="${o.opacity}"` : ''}/>`,
  );
const rect = (x, y, w, h, fill, o = {}) =>
  parts.push(
    `<rect x="${f2(x)}" y="${f2(y)}" width="${f2(w)}" height="${f2(h)}" fill="${fill}"${o.rx ? ` rx="${o.rx}"` : ''}` +
      `${o.opacity ? ` fill-opacity="${o.opacity}"` : ''}${o.stroke ? ` stroke="${o.stroke}" stroke-width="${o.sw ?? 1}"` : ''}/>`,
  );
function poly(pts, stroke, o = {}) {
  if (pts.length < 2) return;
  const d = pts.map(([x, y], i) => `${i ? 'L' : 'M'}${f2(x)} ${f2(y)}`).join('');
  parts.push(
    `<path d="${d}" fill="none" stroke="${stroke}" stroke-width="${o.w ?? 1.6}" stroke-linejoin="round" stroke-linecap="round"` +
      `${o.dash ? ` stroke-dasharray="${o.dash}"` : ''}${o.opacity ? ` stroke-opacity="${o.opacity}"` : ''}/>`,
  );
}

function panel(x, y, w, h, opts) {
  const { title, x0 = 0, x1 = 1, xTicks = [], xFmt = (v) => v, xLabel = '' } = opts;
  const sx = (v) => x + ((v - x0) / (x1 - x0)) * w;
  const sy = (v) => y + h - v * h;
  rect(x - 14, y - 40, w + 28, h + 74, '#131116', { rx: 10, stroke: '#211e25' });
  text(x, y - 18, title, { size: 13, weight: 600, ls: 0.6 });
  for (const v of [0, 0.25, 0.5, 0.75, 1]) {
    line(x, sy(v), x + w, sy(v), GRID, { w: v === 0 || v === 1 ? 1 : 0.8 });
    text(x - 6, sy(v) + 4, v.toFixed(2), { size: 10, fill: MUTED, anchor: 'end', mono: true });
  }
  for (const v of xTicks) {
    line(sx(v), y, sx(v), y + h, GRID, { w: 0.8 });
    text(sx(v), y + h + 15, xFmt(v), { size: 10, fill: MUTED, anchor: 'middle', mono: true });
  }
  if (xLabel) text(x + w, y + h + 30, xLabel, { size: 10, fill: MUTED, anchor: 'end' });
  return { sx, sy, x, y, w, h };
}

function drawSeries(P, rows, xKey) {
  for (const st of CHANNEL_STYLE) {
    const key = st.key === 'knob' ? (xKey === 'p' ? 'pose' : 'k') : st.key;
    const pts = rows.map((r) => [P.sx(r[xKey]), P.sy(clamp(r[key], -0.1, 1.1))]);
    poly(pts, st.color, { w: 1.7 * (st.weight ?? 1), dash: st.dash ? '5 4' : undefined, opacity: st.key === 'energy' ? 0.8 : undefined });
  }
}

function vmark(P, xv, label, color, row = 0, dash = '3 3') {
  if (xv === null || xv === undefined) return;
  line(P.sx(xv), P.y, P.sx(xv), P.y + P.h, color, { dash, opacity: 0.85 });
  text(P.sx(xv) + 3, P.y + 11 + row * 12, label, { size: 9.5, fill: color, opacity: 0.95 });
}

// ---------------------------------------------------------------------------------------------------- compose
const H = 1545;
parts.push(`<rect width="${W}" height="${H}" fill="${BG}"/>`);
text(40, 46, 'ECLIPSE · CHOREOGRAPHY', { size: 20, weight: 700, ls: 3 });
text(40, 68,
  `channels are pure functions of p · p: critically damped spring ω=${TIMING.omega} · knob: spring ω=${TIMING.knobOmega} ζ=${TIMING.knobZeta} following knobPose(p) · reduced-motion ω=${TIMING.reducedOmega}`,
  { size: 12, fill: MUTED });
// legend
let lx = 40;
for (const st of CHANNEL_STYLE) {
  line(lx, 92, lx + 22, 92, st.color, { w: 2.4, dash: st.dash ? '5 4' : undefined });
  text(lx + 28, 96, st.label, { size: 12 });
  lx += 40 + st.label.length * 7.2;
}
line(lx, 92, lx + 22, 92, '#ffffff', { w: 1, opacity: 0.55 });
text(lx + 28, 96, 'p (time panels)', { size: 12 });

// Panel A: channels vs p
const pRows = [];
for (let i = 0; i <= 1000; i++) {
  const p = i / 1000;
  pRows.push({ p, pose: knobPose(p), ...computeChannels({ p, reducedMotion: false }, createChannels()) });
}
const A = panel(70, 150, 1460, 330, {
  title: 'CHANNELS vs p   (0 dark … 1 light — light→dark plays it backwards)',
  xTicks: [0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1],
  xFmt: (v) => v.toFixed(1),
  xLabel: 'p',
});
rect(A.sx(CURVES.totalityStart), A.y, A.sx(CURVES.totalityEnd) - A.sx(CURVES.totalityStart), A.h, '#7fc8b8', { opacity: 0.07 });
{
  // greedy row packing so landmark labels never overlap
  const rowEnd = [];
  for (const m of [...choreoMarks()].sort((a, b) => a.p - b.p)) {
    const label = `${m.label} ${m.p.toFixed(3)}`;
    const x = A.sx(m.p) + 3;
    let row = rowEnd.findIndex((e) => e < x);
    if (row < 0) {
      row = rowEnd.length;
      rowEnd.push(0);
    }
    rowEnd[row] = x + label.length * 5.9 + 8;
    vmark(A, m.p, label, '#a39a8f', row);
  }
}
drawSeries(A, pRows, 'p');

// Panels B/C: vs time
const timeTicks = [0, 0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.25, 2.5];
function timePanel(x, y, rows, dir, title, bl) {
  const P = panel(x, y, 700, 300, { title, x0: 0, x1: T, xTicks: timeTicks, xFmt: (v) => `${v}`, xLabel: 'seconds after the click' });
  const ts = bl.find((b) => b.label === 'totality begins')?.t;
  const te = bl.find((b) => b.label === 'totality ends')?.t;
  if (ts != null && te != null) rect(P.sx(ts), P.y, P.sx(te) - P.sx(ts), P.h, '#7fc8b8', { opacity: 0.1 });
  poly(rows.map((r) => [P.sx(r.t), P.sy(r.p)]), '#ffffff', { w: 1, opacity: 0.55 });
  drawSeries(P, rows, 't');
  const pick = (label) => bl.find((b) => b.label === label)?.t;
  vmark(P, pick('diamond ring (flare peak)'), 'diamond', '#ffffff', 0);
  vmark(P, pick('knob at track centre'), 'knob centre', '#c9c3ba', 1);
  if (dir > 0) {
    vmark(P, pick('front leaves the knob'), 'front out', '#e9c07a', 2);
    vmark(P, pick('front passes the track'), 'past track', '#e9c07a', 3);
    vmark(P, pick('light fills the screen'), 'screen lit', '#e9c07a', 0);
    vmark(P, pick('knob lands (99%)'), 'knob lands', '#c9c3ba', 2);
  } else {
    vmark(P, pick('dusk enters the corners'), 'dusk in', '#e9c07a', 2);
    vmark(P, pick('dusk reaches the knob'), 'dusk at knob', '#e9c07a', 3);
    vmark(P, pick('crescent back (eclipse 0.1)'), 'crescent', '#7fc8b8', 2);
    vmark(P, pick('knob lands (99%)'), 'knob lands', '#c9c3ba', 0);
  }
  return P;
}
timePanel(70, 560, toLight, 1, 'DARK → LIGHT   vs time (from rest)', beatsL);
timePanel(830, 560, toDark, -1, 'LIGHT → DARK   vs time (from rest)', beatsD);

// Panel D: reversal
const D = panel(70, 960, 1460, 240, {
  title: `REVERSAL TEST   → light at 0 s, changes mind at ${reverseAt} s, → light again at ${(reverseAt + 0.62).toFixed(2)} s  (everything must stay continuous)`,
  x0: 0,
  x1: 3.2,
  xTicks: [0, 0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.25, 2.5, 2.75, 3],
  xFmt: (v) => `${v}`,
  xLabel: 'seconds',
});
poly(reversal.map((r) => [D.sx(r.t), D.sy(r.p)]), '#ffffff', { w: 1, opacity: 0.55 });
drawSeries(D, reversal, 't');
vmark(D, reverseAt, 'reverse', '#ffffff', 0, '2 2');
vmark(D, reverseAt + 0.62, 'reverse', '#ffffff', 0, '2 2');

// Beats tables
function table(x, y, title, rows) {
  text(x, y, title, { size: 13, weight: 600, ls: 0.6 });
  rows.forEach((b, i) => {
    text(x, y + 22 + i * 17, b.label, { size: 12, fill: INK });
    text(x + 300, y + 22 + i * 17, `${b.t.toFixed(3)} s`, { size: 12, fill: '#e9c07a', mono: true, anchor: 'end' });
  });
}
table(70, 1268, 'BEATS · DARK → LIGHT', beatsL);
table(450, 1268, 'BEATS · LIGHT → DARK', beatsD);
const checks = [
  `knobPose monotonic: ${monotonic ? 'yes' : 'NO'}`,
  `reversal max step per ${(1000 / fps).toFixed(2)} ms:`,
  ...Object.entries(maxStep).map(([k, v]) => `  ${k.padEnd(8)} ${v.toFixed(4)}`),
];
text(840, 1268, 'CHECKS', { size: 13, weight: 600, ls: 0.6 });
checks.forEach((c, i) => text(840, 1290 + i * 16, c, { size: 11.5, mono: true, fill: c.includes('NO') ? '#ff7a6a' : INK }));
text(1120, 1268, 'NOTES', { size: 13, weight: 600, ls: 0.6 });
[
  'Front landmarks use themeField (R = −0.02 + 1.41·wave,',
  'band 0.24) at 16:10 with the toggle centred: leaves',
  `the knob at wave ${FM.leavesKnob}, passes the track at ${FM.passesTrack},`,
  `fills the screen at ${FM.fullScreen}.`,
  'Time panels start from rest at the click; there the',
  'knob curve is the simulated spring (incl. its lag);',
  'the p-panel shows knobPose(p).',
].forEach((s, i) => text(1120, 1290 + i * 16, s, { size: 11.5, fill: MUTED }));

const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">\n${parts.join('\n')}\n</svg>\n`;
const svgPath = path.join(outDir, 'curves.svg');
const pngPath = path.join(outDir, 'curves.png');
writeFileSync(svgPath, svg);

function tryRun(cmd, a) {
  const r = spawnSync(cmd, a, { encoding: 'utf8' });
  return r.status === 0;
}
let converter = null;
rmSync(pngPath, { force: true });
if (tryRun('rsvg-convert', ['-f', 'png', '-o', pngPath, svgPath]) && existsSync(pngPath)) converter = 'rsvg-convert';
else if (tryRun('qlmanage', ['-t', '-s', String(W), '-o', outDir, svgPath]) && existsSync(`${svgPath}.png`)) {
  renameSync(`${svgPath}.png`, pngPath);
  converter = 'qlmanage';
} else if (tryRun('sips', ['-s', 'format', 'png', svgPath, '--out', pngPath]) && existsSync(pngPath)) converter = 'sips';
else if (tryRun('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', svgPath, pngPath]) && existsSync(pngPath)) converter = 'ffmpeg';

const json = {
  timing: { ...TIMING },
  curves: { ...CURVES },
  beats: { toLight: beatsL, toDark: beatsD },
  checks: { knobPoseMonotonic: monotonic, reversalMaxStep: maxStep, reverseAt },
  files: { svg: svgPath, png: converter ? pngPath : null, converter },
};
writeFileSync(path.join(outDir, 'curves.json'), JSON.stringify(json, null, 2));
const pad = (s, n) => String(s).padEnd(n);
console.log(`curves → ${svgPath}${converter ? ` + ${pngPath} (${converter})` : ' (no SVG→PNG converter found)'}`);
console.log(`\n${pad('dark → light', 34)}light → dark`);
for (let i = 0; i < Math.max(beatsL.length, beatsD.length); i++) {
  const a = beatsL[i] ? `${pad(beatsL[i].label, 27)}${beatsL[i].t.toFixed(3)}` : '';
  const b = beatsD[i] ? `${pad(beatsD[i].label, 27)}${beatsD[i].t.toFixed(3)}` : '';
  console.log(`${pad(a, 34)}${b}`);
}
console.log(`\nknobPose monotonic: ${monotonic}; reversal max step: ${Object.entries(maxStep).map(([k, v]) => `${k} ${v.toFixed(4)}`).join(', ')}`);