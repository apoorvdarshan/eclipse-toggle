#!/usr/bin/env node
/**
 * Eclipse choreography plot.
 * Loads the live curves and the timeline from src/core/choreo.ts (via Vite's module runner, so the plot never drifts
 * from the code), simulates the controller (p: the story-paced timeline `timelineSubstep`; knob: TIMING.knobOmega /
 * knobZeta spring chasing knobTarget(p, pVel); 1/600 s sub-steps) for dark→light, light→dark and two interruptions,
 * then renders:
 *   - every channel vs p, with knobPose, the pace field paceAt(p) and the story landmarks
 *   - every channel vs time for both directions, with p, dp/dt and the measured beats (ring closes, diamond,
 *     knob docks, light front leaving the knob / passing the track / filling the screen, settle)
 *   - interruption tests (a reversal mid-glide and one mid-hold: p, knob and channels must stay continuous)
 *   - the frame map of `scripts/shot.mjs --video N` (same deterministic stepping) so phases can be counted in the
 *     kept frames
 * → <out>/curves.svg, <out>/curves.png (rsvg-convert → qlmanage → sips → ffmpeg) and <out>/curves.json (beats).
 *
 * Usage: node scripts/curves.mjs [--out .shots/debug] [--reverse-at 0.2] [--fps 240] [--video 9 --vfps 30]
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
  console.log('node scripts/curves.mjs [--out .shots/debug] [--reverse-at 0.2] [--fps 240] [--video 9 --vfps 30]');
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
const { TIMING, CURVES, computeChannels, createChannels, knobPose, knobTarget, paceAt, timelineSubstep, TIMELINE_SUBSTEP, rushOnToggle, RUSH_DECAY } = choreo;
const choreoMarks = choreo.choreoMarks ?? (() => []);
const { clamp } = mathMod;
const { CHANNEL_STYLE, FRONT_MARKS: FM } = style;
const fps = Number(args.fps ?? 240);
const dt = 1 / fps;
const CH_KEYS = ['theme', 'wave', 'eclipse', 'flare', 'rays', 'stars', 'glow', 'energy'];
/** Eclipse value at which the celestial ring closes (the umbra's overhang reaches the limb). */
const RING = 0.475;

// ---------------------------------------------------------------------------------------------------- simulation
/**
 * One frame of the controller: paced timeline + knob spring chasing knobTarget(p, pVel), 1/600 s sub-steps, the rush
 * (set by reversals in flight) decaying, and the same settle snap as the controller.
 */
function stepSprings(st, target, dt) {
  if (!(dt > 0)) return;
  const n = Math.max(1, Math.ceil(dt / TIMELINE_SUBSTEP));
  const h = dt / n;
  const kw = TIMING.knobOmega;
  const kz = TIMING.knobZeta;
  const rush = st.rush ?? 0;
  for (let i = 0; i < n; i++) {
    timelineSubstep(st, target, h, false, rush);
    st.kv += (-2 * kz * kw * st.kv - kw * kw * (st.k - knobTarget(st.p, st.v))) * h;
    st.k += st.kv * h;
  }
  st.rush = rush * Math.exp(-RUSH_DECAY * dt);
  if (Math.abs(st.p - target) < 1e-3 && Math.abs(st.v) < 5e-3) {
    st.p = target;
    st.v = 0;
    st.rush = 0;
  }
}
/** Flip the target like the controller's setTarget (a reversal in flight sets the rush). */
function flip(st, target) {
  const next = target === 1 ? 0 : 1;
  st.rush = Math.max(st.rush ?? 0, rushOnToggle(st.p, st.v, next));
  return next;
}

/** toggles: times (s) at which the target flips. Rows are sampled before each step (t = time since the start). */
function simulate(from, toggles, T, step = dt) {
  let target = from;
  const st = { p: from, v: 0, k: knobPose(from), kv: 0, rush: 0 };
  let ti = 0;
  const rows = [];
  const n = Math.round(T / step);
  for (let i = 0; i <= n; i++) {
    const t = i * step;
    while (ti < toggles.length && toggles[ti] <= t + 1e-9) {
      target = flip(st, target);
      ti++;
    }
    const ch = computeChannels({ p: st.p, reducedMotion: false }, createChannels());
    rows.push({ t, p: st.p, pVel: st.v, k: st.k, kv: st.kv, target, pose: knobPose(st.p), pace: paceAt(st.p), ...ch });
    stepSprings(st, target, step);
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
  const end = toLight ? 1 : 0;
  const tot = (r) => Math.abs(r.eclipse - 0.5) < 0.002;
  const list = [['knob departs', firstT(rows, (r) => Math.abs(r.k - k0) > 0.01)]];
  if (toLight) {
    list.push(
      ['ring closes', firstT(rows, (r) => r.eclipse >= RING)],
      ['totality', firstT(rows, tot)],
      ['knob at track centre', firstT(rows, (r) => r.k >= 0.5)],
      ["Baily's beads", firstT(rows, (r) => r.flare >= 0.1)],
      ['diamond ring (flare peak)', peakT(rows, 'flare')],
      ['sun breaks out (eclipse 0.6)', firstT(rows, (r) => r.eclipse >= 0.6)],
      ['front leaves the knob', firstT(rows, (r) => r.wave >= FM.leavesKnob)],
      ['front passes the track', firstT(rows, (r) => r.wave >= FM.passesTrack)],
      ['theme half', firstT(rows, (r) => r.theme >= 0.5)],
      ['knob docks (1%)', firstT(rows, (r) => r.k >= 0.99)],
      ['sun cooled (glow 0.05)', firstT(rows, (r) => r.eclipse > 0.9 && r.glow <= 0.05)],
      ['light fills the screen', firstT(rows, (r) => r.wave >= FM.fullScreen)],
      ['p within 1%', firstT(rows, (r) => r.p >= 0.99)],
      ['settle (p = 1)', firstT(rows, (r) => r.p === 1)],
    );
  } else {
    list.push(
      ['dusk enters the corners', firstT(rows, (r) => r.wave < FM.fullScreen)],
      ['dusk passes the track', firstT(rows, (r) => r.wave <= FM.passesTrack)],
      ['theme half', firstT(rows, (r) => r.theme <= 0.5)],
      ['dusk reaches the knob', firstT(rows, (r) => r.wave <= FM.leavesKnob)],
      ['light gone (wave 0)', firstT(rows, (r) => r.wave <= 1e-4)],
      ['light gathers (diamond)', peakT(rows, 'flare')],
      ['knob at track centre', firstT(rows, (r) => r.k <= 0.5)],
      ['beads wink out', firstT(rows, (r) => r.p < CURVES.flareP && r.flare <= 0.02)],
      ['totality ends', lastT(rows, tot)],
      ['ring opens (crescent)', firstT(rows, (r) => r.eclipse < RING)],
      ['crescent back (eclipse 0.1)', firstT(rows, (r) => r.eclipse <= 0.1)],
      ['knob docks (1%)', firstT(rows, (r) => r.k <= 0.01)],
      ['p within 1%', firstT(rows, (r) => r.p <= 0.01)],
      ['settle (p = 0)', firstT(rows, (r) => r.p === 0)],
    );
  }
  const out = list.filter(([, t]) => t !== null).map(([label, t]) => ({ label, t: Math.round(t * 1000) / 1000 }));
  const get = (l) => out.find((b) => b.label === l)?.t ?? null;
  const ring = toLight ? get('ring closes') : get('ring opens (crescent)');
  const dia = toLight ? get('diamond ring (flare peak)') : get('light gathers (diamond)');
  const over = toLight ? Math.max(...rows.map((r) => r.k)) - 1 : -Math.min(...rows.map((r) => r.k));
  const hold = ring !== null && dia !== null ? Math.abs(dia - ring) : null;
  const metrics = {
    holdRingDiamond: hold === null ? null : Math.round(hold * 1000) / 1000,
    knobOvershoot: Math.round(Math.max(0, over) * 10000) / 10000,
    maxPVel: Math.round(Math.max(...rows.map((r) => Math.abs(r.pVel))) * 1000) / 1000,
    maxKnobVel: Math.round(Math.max(...rows.map((r) => Math.abs(r.kv))) * 1000) / 1000,
  };
  void end;
  return { beats: out, metrics };
}

const T = 2.6;
const toLight = simulate(0, [0], T);
const toDark = simulate(1, [0], T);
const reverseAt = Number(args['reverse-at'] ?? 0.2);
const reversal = simulate(0, [0, reverseAt, reverseAt + 0.5], 3.2);
const holdReverseAt = 0.62;
const reversal2 = simulate(0, [0, holdReverseAt], 3.2);

// continuity checks of the interruption runs: max per-step change of every channel
function maxSteps(rows) {
  const m = {};
  for (const key of [...CH_KEYS, 'k', 'p']) {
    let v = 0;
    for (let i = 1; i < rows.length; i++) v = Math.max(v, Math.abs(rows[i][key] - rows[i - 1][key]));
    m[key] = v;
  }
  let acc = 0;
  for (let i = 1; i < rows.length; i++) acc = Math.max(acc, Math.abs(rows[i].pVel - rows[i - 1].pVel) / dt);
  m.pAccel = acc;
  return m;
}
const maxStep = maxSteps(reversal);
const maxStep2 = maxSteps(reversal2);
// knob pose monotonicity
let monotonic = true;
for (let i = 1; i <= 2000; i++) if (knobPose(i / 2000) < knobPose((i - 1) / 2000) - 1e-12) monotonic = false;

const BL = beats(toLight, 1);
const BD = beats(toDark, -1);
const beatsL = BL.beats;
const beatsD = BD.beats;

// ---------------------------------------------------------------------------------------------------- video frame map
// scripts/shot.mjs --video N: reset at frame 0; for i in 0..N·fps−1: toggle (if i ∈ round(t·fps)) → step(1/fps) → frame i.
const vSeconds = Number(args.video ?? 9);
const vfps = Number(args.vfps ?? 30);
const vToggles = [1.0, vSeconds / 2 + 0.5];
function videoMap() {
  const total = Math.round(vSeconds * vfps);
  const tf = new Set(vToggles.map((s) => Math.round(s * vfps)));
  const st = { p: 0, v: 0, k: 0, kv: 0, rush: 0 };
  let target = 0;
  const frames = [];
  for (let i = 0; i < total; i++) {
    if (tf.has(i)) target = flip(st, target);
    stepSprings(st, target, 1 / vfps);
    const ch = computeChannels({ p: st.p, reducedMotion: false }, createChannels());
    frames.push({ i, p: st.p, k: st.k, target, ...ch });
  }
  const span = (pred, from, to) => {
    const idx = frames.filter((f) => f.i >= from && f.i < to && pred(f)).map((f) => f.i);
    return idx.length ? { from: idx[0], to: idx[idx.length - 1], frames: idx.length, seconds: +(idx.length / vfps).toFixed(3) } : null;
  };
  const [a, b] = [...tf].sort((x, y) => x - y);
  const ringHeld = (f) => f.eclipse >= RING && f.eclipse <= 0.5 + 1e-6 && f.flare < 0.97;
  const flarePeak = (from, to) => frames.slice(from, to).reduce((m, f) => (f.flare > m.flare ? f : m), { flare: -1, i: -1 }).i;
  return {
    fps: vfps,
    seconds: vSeconds,
    toggleFrames: [a, b],
    toLight: {
      click: a,
      knobMoving: span((f) => Math.abs(f.k - 0) > 0.01 && Math.abs(f.k - 1) > 0.01, a, b),
      crescentThinning: span((f) => f.eclipse > 0.002 && f.eclipse < RING, a, b),
      fullRing: span(ringHeld, a, b),
      diamondPeakFrame: flarePeak(a, b),
      flareAbove50: span((f) => f.flare >= 0.5, a, b),
      sunEmerging: span((f) => f.eclipse > 0.5 + 1e-4 && f.eclipse < 0.99, a, b),
      lightFront: span((f) => f.wave > 1e-4 && f.wave < FM.fullScreen, a, b),
      knobDocksFrame: frames.find((f) => f.i >= a && f.k >= 0.99)?.i ?? null,
      settledFrame: frames.find((f) => f.i >= a && f.p === 1)?.i ?? null,
    },
    toDark: {
      click: b,
      knobMoving: span((f) => Math.abs(f.k - 0) > 0.01 && Math.abs(f.k - 1) > 0.01, b, frames.length),
      dusk: span((f) => f.wave > 1e-4 && f.wave < FM.fullScreen, b, frames.length),
      flareAbove50: span((f) => f.flare >= 0.5, b, frames.length),
      diamondPeakFrame: flarePeak(b, frames.length),
      fullRing: span(ringHeld, b, frames.length),
      crescentWidening: span((f) => f.eclipse > 0.002 && f.eclipse < RING, b, frames.length),
      knobDocksFrame: frames.find((f) => f.i >= b && f.k <= 0.01)?.i ?? null,
      settledFrame: frames.find((f) => f.i >= b && f.p === 0)?.i ?? null,
    },
  };
}
const vmap = videoMap();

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
const PACE_MAX = Math.max(2, Math.ceil(Math.max(TIMING.paceGlide, TIMING.paceOut) * 1.15 * 2) / 2);
const H = 1830;
parts.push(`<rect width="${W}" height="${H}" fill="${BG}"/>`);
text(40, 46, 'ECLIPSE · CHOREOGRAPHY', { size: 20, weight: 700, ls: 3 });
text(40, 68,
  `channels are pure functions of p · p: paced timeline (glide ${TIMING.paceGlide} · hold ${TIMING.paceHold} · light ${TIMING.paceOut} p/s, servo ${TIMING.accel}/s ≤ ${TIMING.maxAccel} p/s², landing ω ${TIMING.landOmega}) · knob: ω ${TIMING.knobOmega} ζ ${TIMING.knobZeta} → knobPose(p + ${TIMING.knobLead}·dp/dt)`,
  { size: 12, fill: MUTED });
// legend
let lx = 40;
for (const st of CHANNEL_STYLE) {
  line(lx, 92, lx + 22, 92, st.color, { w: 2.4, dash: st.dash ? '5 4' : undefined });
  text(lx + 28, 96, st.label, { size: 12 });
  lx += 40 + st.label.length * 7.2;
}
line(lx, 92, lx + 22, 92, '#ffffff', { w: 1, opacity: 0.55 });
text(lx + 28, 96, 'p', { size: 12 });
lx += 48;
line(lx, 92, lx + 22, 92, '#ffffff', { w: 1.2, dash: '2 3', opacity: 0.8 });
text(lx + 28, 96, `pace / |dp/dt| (÷${PACE_MAX})`, { size: 12 });

// Panel A: channels vs p
const pRows = [];
for (let i = 0; i <= 1000; i++) {
  const p = i / 1000;
  pRows.push({ p, pose: knobPose(p), pace: paceAt(p), ...computeChannels({ p, reducedMotion: false }, createChannels()) });
}
const A = panel(70, 150, 1460, 330, {
  title: 'CHANNELS vs p   (0 dark … 1 light — light→dark plays it backwards) · amber band: held window · teal: totality',
  xTicks: [0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1],
  xFmt: (v) => v.toFixed(1),
  xLabel: 'p',
});
rect(A.sx(CURVES.holdFrom), A.y, A.sx(CURVES.holdTo) - A.sx(CURVES.holdFrom), A.h, '#e9c07a', { opacity: 0.07 });
rect(A.sx(CURVES.totalityStart), A.y, A.sx(CURVES.totalityEnd) - A.sx(CURVES.totalityStart), A.h, '#7fc8b8', { opacity: 0.08 });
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
poly(pRows.map((r) => [A.sx(r.p), A.sy(r.pace / PACE_MAX)]), '#ffffff', { w: 1.2, dash: '2 3', opacity: 0.8 });
drawSeries(A, pRows, 'p');

// Panels B/C: vs time
const timeTicks = [0, 0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.25, 2.5];
function timePanel(x, y, rows, dir, title, bl) {
  const P = panel(x, y, 700, 300, { title, x0: 0, x1: T, xTicks: timeTicks, xFmt: (v) => `${v}`, xLabel: 'seconds after the click' });
  const pick = (label) => bl.find((b) => b.label === label)?.t;
  const ts = dir > 0 ? pick('ring closes') : pick('light gathers (diamond)');
  const te = dir > 0 ? pick('diamond ring (flare peak)') : pick('ring opens (crescent)');
  if (ts != null && te != null) {
    rect(P.sx(ts), P.y, P.sx(te) - P.sx(ts), P.h, '#e9c07a', { opacity: 0.09 });
    text(P.sx((ts + te) / 2), P.y + P.h - 8, `full ring ${(te - ts).toFixed(2)} s`, { size: 10, fill: '#e9c07a', anchor: 'middle' });
  }
  poly(rows.map((r) => [P.sx(r.t), P.sy(r.p)]), '#ffffff', { w: 1, opacity: 0.55 });
  poly(rows.map((r) => [P.sx(r.t), P.sy(Math.min(1.08, Math.abs(r.pVel) / PACE_MAX))]), '#ffffff', { w: 1.2, dash: '2 3', opacity: 0.8 });
  drawSeries(P, rows, 't');
  vmark(P, dir > 0 ? pick('diamond ring (flare peak)') : pick('light gathers (diamond)'), 'diamond', '#ffffff', 0);
  vmark(P, pick('knob at track centre'), 'knob centre', '#c9c3ba', 1);
  vmark(P, pick('knob docks (1%)'), 'knob docks', '#c9c3ba', 2);
  if (dir > 0) {
    vmark(P, pick('ring closes'), 'ring', '#7fc8b8', 3);
    vmark(P, pick('front leaves the knob'), 'front out', '#e9c07a', 3);
    vmark(P, pick('light fills the screen'), 'screen lit', '#e9c07a', 0);
  } else {
    vmark(P, pick('dusk enters the corners'), 'dusk in', '#e9c07a', 2);
    vmark(P, pick('dusk reaches the knob'), 'dusk at knob', '#e9c07a', 3);
    vmark(P, pick('ring opens (crescent)'), 'crescent', '#7fc8b8', 3);
  }
  return P;
}
timePanel(70, 560, toLight, 1, 'DARK → LIGHT   vs time (from rest)', beatsL);
timePanel(830, 560, toDark, -1, 'LIGHT → DARK   vs time (from rest)', beatsD);

// Panels D/E: interruptions
function revPanel(x, y, rows, marks, title) {
  const P = panel(x, y, 700, 220, { title, x0: 0, x1: 3.2, xTicks: [0, 0.5, 1, 1.5, 2, 2.5, 3], xFmt: (v) => `${v}`, xLabel: 'seconds' });
  poly(rows.map((r) => [P.sx(r.t), P.sy(r.p)]), '#ffffff', { w: 1, opacity: 0.55 });
  drawSeries(P, rows, 't');
  for (const m of marks) vmark(P, m, 'reverse', '#ffffff', 0, '2 2');
  return P;
}
revPanel(70, 960, reversal, [reverseAt, reverseAt + 0.5], `INTERRUPTED GLIDE   → light, back at ${reverseAt} s, → light at ${(reverseAt + 0.5).toFixed(2)} s`);
revPanel(830, 960, reversal2, [holdReverseAt], `INTERRUPTED HOLD   → light, back to dark at ${holdReverseAt} s (mid-totality)`);

// Beats tables
function table(x, y, title, rows, metrics) {
  text(x, y, title, { size: 13, weight: 600, ls: 0.6 });
  rows.forEach((b, i) => {
    text(x, y + 22 + i * 17, b.label, { size: 12, fill: INK });
    text(x + 300, y + 22 + i * 17, `${b.t.toFixed(3)} s`, { size: 12, fill: '#e9c07a', mono: true, anchor: 'end' });
  });
  const m = [
    `full ring held   ${metrics.holdRingDiamond?.toFixed(3) ?? '—'} s`,
    `knob overshoot   ${metrics.knobOvershoot.toFixed(4)}`,
    `max |dp/dt|      ${metrics.maxPVel.toFixed(2)} /s`,
    `max |knob vel|   ${metrics.maxKnobVel.toFixed(2)} /s`,
  ];
  m.forEach((s, i) => text(x, y + 30 + rows.length * 17 + i * 16, s, { size: 11.5, fill: '#7fc8b8', mono: true }));
}
table(70, 1268, 'BEATS · DARK → LIGHT', beatsL, BL.metrics);
table(450, 1268, 'BEATS · LIGHT → DARK', beatsD, BD.metrics);
const fmtStep = (ms) => Object.entries(ms).map(([k, v]) => `  ${k.padEnd(8)} ${v.toFixed(k === 'pAccel' ? 2 : 4)}`);
const checks = [
  `knobPose monotonic: ${monotonic ? 'yes' : 'NO'}`,
  `glide reversal, max step / ${(1000 / fps).toFixed(2)} ms:`,
  ...fmtStep(maxStep),
  `hold reversal:`,
  ...fmtStep(maxStep2),
];
text(840, 1268, 'CHECKS', { size: 13, weight: 600, ls: 0.6 });
checks.forEach((c, i) => text(840, 1290 + i * 14.5, c, { size: 11, mono: true, fill: c.includes('NO') ? '#ff7a6a' : INK }));
text(1120, 1268, `VIDEO FRAME MAP · shot.mjs --video ${vSeconds} (${vfps} fps)`, { size: 13, weight: 600, ls: 0.6 });
{
  const fmt = (s) => (s ? `f${s.from}–f${s.to} (${s.frames} fr, ${s.seconds.toFixed(2)} s)` : '—');
  const L = vmap.toLight;
  const D = vmap.toDark;
  const rowsV = [
    [`→ light: click before f${L.click}`, ''],
    ['knob moving', fmt(L.knobMoving)],
    ['crescent thinning', fmt(L.crescentThinning)],
    ['full ring held', fmt(L.fullRing)],
    ['diamond peak', `f${L.diamondPeakFrame}`],
    ['sun emerging', fmt(L.sunEmerging)],
    ['light front', fmt(L.lightFront)],
    ['knob docks / settled', `f${L.knobDocksFrame} / f${L.settledFrame}`],
    [`→ dark: click before f${D.click}`, ''],
    ['knob moving', fmt(D.knobMoving)],
    ['dusk', fmt(D.dusk)],
    ['diamond peak', `f${D.diamondPeakFrame}`],
    ['full ring held', fmt(D.fullRing)],
    ['crescent widening', fmt(D.crescentWidening)],
    ['knob docks / settled', `f${D.knobDocksFrame} / f${D.settledFrame}`],
  ];
  rowsV.forEach(([a, b], i) => {
    text(1120, 1290 + i * 15.5, a, { size: 11, fill: b ? INK : '#e9c07a' });
    if (b) text(1530, 1290 + i * 15.5, b, { size: 11, fill: MUTED, mono: true, anchor: 'end' });
  });
}
text(70, 1640, 'NOTES', { size: 13, weight: 600, ls: 0.6 });
[
  `Front landmarks use themeField (R = −0.02 + 1.39·wave, soft 0.32, half-lit at R − 0.16) at 16:10 with the toggle centred: leaves the knob at wave ${FM.leavesKnob},`,
  `passes the track at ${FM.passesTrack}, fills the screen at ${FM.fullScreen}. "Ring closes" = eclipse ${RING} (the celestial umbra's overhang reaches the limb).`,
  'Time panels start from rest at the click; there the knob curve is the simulated spring (incl. its lag and docking overshoot); the p-panel shows knobPose(p).',
  'The pace field is direction independent: both directions spend the same time in every phase — only the launch and landing ends differ.',
].forEach((s, i) => text(70, 1662 + i * 17, s, { size: 11.5, fill: MUTED }));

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
  metrics: { toLight: BL.metrics, toDark: BD.metrics },
  videoFrames: vmap,
  checks: { knobPoseMonotonic: monotonic, glideReversalMaxStep: maxStep, holdReversalMaxStep: maxStep2, reverseAt, holdReverseAt },
  files: { svg: svgPath, png: converter ? pngPath : null, converter },
};
writeFileSync(path.join(outDir, 'curves.json'), JSON.stringify(json, null, 2));
const pad = (s, n) => String(s).padEnd(n);
console.log(`curves → ${svgPath}${converter ? ` + ${pngPath} (${converter})` : ' (no SVG→PNG converter found)'}`);
console.log(`\n${pad('dark → light', 40)}light → dark`);
for (let i = 0; i < Math.max(beatsL.length, beatsD.length); i++) {
  const a = beatsL[i] ? `${pad(beatsL[i].label, 32)}${beatsL[i].t.toFixed(3)}` : '';
  const b = beatsD[i] ? `${pad(beatsD[i].label, 32)}${beatsD[i].t.toFixed(3)}` : '';
  console.log(`${pad(a, 40)}${b}`);
}
console.log(`\nfull ring held: →light ${BL.metrics.holdRingDiamond} s, →dark ${BD.metrics.holdRingDiamond} s · knob overshoot ${BL.metrics.knobOvershoot} / ${BD.metrics.knobOvershoot}`);
console.log(`knobPose monotonic: ${monotonic}; glide reversal max p accel ${maxStep.pAccel.toFixed(2)}, hold reversal ${maxStep2.pAccel.toFixed(2)} p/s²`);
console.log(`video frame map (--video ${vSeconds}, ${vfps} fps): ${JSON.stringify(vmap)}`);