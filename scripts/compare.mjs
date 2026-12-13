#!/usr/bin/env node
/**
 * Reference vs Eclipse, side by side at matching story moments → .shots/compare/compare.png (+ compare.json).
 *
 * Moments are matched by *story*, not by clock (our transition is faster than the reference video): the script
 * loads the live curves (src/core/choreo.ts), simulates the controller springs to find when each beat happens in our
 * timeline (knob leaving, crescent thinning, totality, light flooding, dusk, ring return, crescent emerging), runs
 * scripts/shot.mjs in deterministic video mode (toggle → light at 0.5 s, → dark at 3.6 s), picks those frames, and
 * stacks them next to the reference stills with ffmpeg (hstack/xstack). Labels are drawn with rsvg-convert when
 * available.
 *
 * With --strip it also writes strip-light.png / strip-dark.png: the toggle region every 1/15 s for the first 2.0 s
 * after each click (motion review: knob glide, the held full ring, diamond ring, light front, docking).
 *
 * Usage: node scripts/compare.mjs [--out .shots/compare] [--size 1280x720] [--solo a,b] [--without a,b]
 *                                 [--query "x=1"] [--strip] [--keep]
 */
import { runnerImport } from 'vite';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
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
  console.log('node scripts/compare.mjs [--out .shots/compare] [--size 1280x720] [--solo a,b] [--without a,b] [--query "x=1"] [--keep]');
  process.exit(0);
}
const outDir = path.resolve(root, String(args.out ?? '.shots/compare'));
const runDir = path.join(outDir, 'run');
mkdirSync(outDir, { recursive: true });
const size = String(args.size ?? '1280x720');
const [vw, vh] = size.split('x').map(Number);
const fps = 30;
const T_LIGHT = 0.5; // toggle → light
const T_DARK = 3.6; // toggle → dark
const SECONDS = 5.8;
const refDir = path.join(root, '.reference');

function run(cmd, a, opts = {}) {
  const r = spawnSync(cmd, a, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...opts });
  if (r.status !== 0) throw new Error(`${cmd} failed (${r.status}): ${(r.stderr || r.stdout || '').slice(-2000)}`);
  return r;
}

// ------------------------------------------------------------------ 1. find our beats with the live curves
const cacheDir = path.join(root, 'node_modules', '.vite-compare', String(process.pid));
let choreo;
try {
  const load = async (rel) => (await runnerImport(path.join(root, rel), { configFile: false, root, logLevel: 'error', cacheDir })).module;
  choreo = await load('src/core/choreo.ts');
} finally {
  rmSync(cacheDir, { recursive: true, force: true });
}
const { TIMING, computeChannels, createChannels, knobPose, knobTarget, timelineSubstep, TIMELINE_SUBSTEP } = choreo;

/** Controller integration: the story-paced timeline + knob spring chasing knobTarget(p, pVel), 1/600 s sub-steps. */
function stepSprings(st, target, dt) {
  if (!(dt > 0)) return;
  const n = Math.max(1, Math.ceil(dt / TIMELINE_SUBSTEP));
  const h = dt / n;
  for (let i = 0; i < n; i++) {
    timelineSubstep(st, target, h, false);
    st.kv += (-2 * TIMING.knobZeta * TIMING.knobOmega * st.kv - TIMING.knobOmega * TIMING.knobOmega * (st.k - knobTarget(st.p, st.v))) * h;
    st.k += st.kv * h;
  }
  if (Math.abs(st.p - target) < 1e-3 && Math.abs(st.v) < 5e-3) {
    st.p = target;
    st.v = 0;
  }
}

function simulate(toLight, seconds = 3, dt = 1 / 240) {
  const st = { p: toLight ? 0 : 1, v: 0, k: 0, kv: 0 };
  st.k = knobPose(st.p);
  const target = toLight ? 1 : 0;
  const rows = [];
  for (let i = 0; i <= seconds / dt; i++) {
    rows.push({ t: i * dt, p: st.p, k: st.k, ...computeChannels({ p: st.p, reducedMotion: false }, createChannels()) });
    stepSprings(st, target, dt);
  }
  return rows;
}
const L = simulate(true);
const D = simulate(false);
const when = (rows, pred, fallback) => rows.find(pred)?.t ?? fallback;
/** Middle of the held full ring (eclipse ≥ 0.475 up to the diamond / from the diamond on). */
const mid = (rows) => {
  const ring = rows.filter((r) => r.eclipse >= 0.475 && r.eclipse <= 0.5 + 1e-6);
  return ring.length ? (ring[0].t + ring[ring.length - 1].t) / 2 : 0.6;
};
const moments = [
  { ref: 'ref-00.2s-dark-rest', label: 'dark rest', toggle: null, dt: -0.25 },
  { ref: 'ref-01.0s-knob-leaving', label: 'knob leaving', toggle: 'light', dt: when(L, (r) => r.k >= 0.16, 0.25) },
  { ref: 'ref-01.6s-moon-to-ring', label: 'crescent → ring', toggle: 'light', dt: when(L, (r) => r.eclipse >= 0.36, 0.36) },
  { ref: 'ref-02.2s-eclipse-ring', label: 'totality', toggle: 'light', dt: mid(L) },
  { ref: 'ref-03.0s-light-flooding', label: 'light flooding', toggle: 'light', dt: when(L, (r) => r.wave >= 0.45, 1.1) },
  { ref: 'ref-04.5s-light-rest', label: 'light rest', toggle: 'light', dt: 2.9 },
  { ref: 'ref-06.6s-to-dark-start', label: 'to dark: start', toggle: 'dark', dt: when(D, (r) => r.rays <= 0.75, 0.22) },
  { ref: 'ref-07.1s-darkening', label: 'darkening', toggle: 'dark', dt: when(D, (r) => r.wave <= 0.45, 0.35) },
  { ref: 'ref-07.6s-eclipse-ring-return', label: 'ring returns', toggle: 'dark', dt: mid(D) },
  { ref: 'ref-08.6s-crescent-emerging', label: 'crescent emerging', toggle: 'dark', dt: when(D, (r) => r.eclipse <= 0.2, 1.0) },
];
// frame i is captured after the step that follows a toggle applied at frame round(T*fps): τ = (i − iT + 1)/fps
for (const m of moments) {
  const iT = Math.round((m.toggle === 'dark' ? T_DARK : T_LIGHT) * fps);
  const i = m.toggle === null ? Math.round((T_LIGHT + m.dt) * fps) - 1 : iT - 1 + Math.max(1, Math.round(m.dt * fps));
  m.frame = i;
  m.tau = m.toggle === null ? m.dt : (i - iT + 1) / fps;
  const rows = m.toggle === 'dark' ? D : L;
  const r = m.toggle === null ? { p: 0, k: 0, eclipse: 0, wave: 0 } : rows.reduce((a, b) => (Math.abs(b.t - m.tau) < Math.abs(a.t - m.tau) ? b : a));
  m.state = { p: +r.p.toFixed(3), knob: +r.k.toFixed(3), eclipse: +r.eclipse.toFixed(3), wave: +r.wave.toFixed(3) };
}

// ------------------------------------------------------------------ 2. capture our timeline with shot.mjs
rmSync(runDir, { recursive: true, force: true });
const shotArgs = [
  path.join(root, 'scripts', 'shot.mjs'),
  '--out', runDir,
  '--video', String(SECONDS),
  '--fps', String(fps),
  '--toggles', `${T_LIGHT},${T_DARK}`,
  '--size', size,
  '--keep-frames',
];
if (args.solo) shotArgs.push('--solo', String(args.solo));
if (args.without) shotArgs.push('--without', String(args.without));
if (args.query) shotArgs.push('--query', String(args.query));
console.error(`compare: capturing ${Math.round(SECONDS * fps)} frames at ${size} …`);
const shot = spawnSync(process.execPath, shotArgs, { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
let shotJson = null;
try {
  shotJson = JSON.parse(shot.stdout.slice(shot.stdout.indexOf('{')));
} catch {
  /* keep raw */
}
const framesDir = path.join(runDir, 'frames');
if (!existsSync(framesDir) || readdirSync(framesDir).length === 0) {
  console.error(shot.stdout || shot.stderr);
  throw new Error('compare: shot.mjs produced no frames');
}

// ------------------------------------------------------------------ 3. stack: [ref | ours] pairs, 2 per row
const TW = 640;
const TH = Math.round((TW * vh) / vw / 2) * 2;
const BAND = 30;
const GAP = 8;
const PW = TW * 2;
const PH = TH + BAND;
const COLS = 2;
const rows = Math.ceil(moments.length / COLS);
const SW = COLS * PW + (COLS - 1) * GAP;
const SH = rows * PH + (rows - 1) * GAP;
const inputs = [];
const filters = [];
moments.forEach((m, i) => {
  const refFile = path.join(refDir, `${m.ref}.png`);
  const ours = path.join(framesDir, `f${String(Math.min(m.frame, Math.round(SECONDS * fps) - 1)).padStart(5, '0')}.jpg`);
  inputs.push('-i', refFile, '-i', ours);
  filters.push(
    `[${2 * i}:v]scale=${TW}:${TH}:flags=lanczos,setsar=1[r${i}]`,
    `[${2 * i + 1}:v]scale=${TW}:${TH}:flags=lanczos,setsar=1[o${i}]`,
    `[r${i}][o${i}]hstack=inputs=2,pad=${PW}:${PH}:0:${BAND}:color=0x121014[p${i}]`,
  );
});
const layout = moments.map((_, i) => `${(i % COLS) * (PW + GAP)}_${Math.floor(i / COLS) * (PH + GAP)}`).join('|');
filters.push(`${moments.map((_, i) => `[p${i}]`).join('')}xstack=inputs=${moments.length}:layout=${layout}:fill=0x08070a[grid]`);

// Labels (rsvg-convert → transparent PNG overlay).
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const svg = [`<svg xmlns="http://www.w3.org/2000/svg" width="${SW}" height="${SH}">`];
moments.forEach((m, i) => {
  const x = (i % COLS) * (PW + GAP);
  const y = Math.floor(i / COLS) * (PH + GAP);
  const refT = m.ref.match(/ref-([\d.]+)s/)?.[1] ?? '';
  const ours = m.toggle === null ? 'before the click' : `${m.tau.toFixed(2)} s after → ${m.toggle}`;
  svg.push(
    `<text x="${x + 10}" y="${y + 20}" font-family="Helvetica Neue, Helvetica, Arial" font-size="14" font-weight="600" fill="#efe6d8" letter-spacing="0.6">${esc(m.label.toUpperCase())}</text>`,
    `<text x="${x + TW - 10}" y="${y + 20}" font-family="Menlo, monospace" font-size="12" fill="#a39a8f" text-anchor="end">reference ${esc(refT)} s</text>`,
    `<text x="${x + TW + 10}" y="${y + 20}" font-family="Menlo, monospace" font-size="12" fill="#e9c07a">eclipse · ${esc(ours)}</text>`,
    `<text x="${x + PW - 10}" y="${y + 20}" font-family="Menlo, monospace" font-size="11" fill="#8b8278" text-anchor="end">p ${m.state.p.toFixed(2)} · knob ${m.state.knob.toFixed(2)}</text>`,
  );
});
svg.push('</svg>');
const svgPath = path.join(outDir, 'labels.svg');
const labelsPng = path.join(outDir, 'labels.png');
writeFileSync(svgPath, svg.join('\n'));
let haveLabels = false;
rmSync(labelsPng, { force: true });
if (spawnSync('rsvg-convert', ['-f', 'png', '-b', 'none', '-o', labelsPng, svgPath]).status === 0 && existsSync(labelsPng)) {
  inputs.push('-i', labelsPng);
  filters.push(`[grid][${2 * moments.length}:v]overlay=0:0[out]`);
  haveLabels = true;
} else filters.push('[grid]null[out]');

const outPng = path.join(outDir, 'compare.png');
run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...inputs, '-filter_complex', filters.join(';'), '-map', '[out]', '-frames:v', '1', outPng]);
rmSync(svgPath, { force: true });
rmSync(labelsPng, { force: true });

// Motion strips: crop the toggle region, every other frame (1/15 s) for 1.6 s after each click.
const strips = [];
if (args.strip) {
  const cw = Math.round((vw * 0.56) / 2) * 2;
  const chh = Math.round((vh * 0.42) / 2) * 2;
  const cx = Math.round((vw - cw) / 2);
  const cy = Math.round((vh - chh) / 2);
  for (const [name, t0] of [['light', T_LIGHT], ['dark', T_DARK]]) {
    const iT = Math.round(t0 * fps);
    const picks = [];
    for (let k = 0; k < 30; k++) picks.push(Math.min(Math.round(SECONDS * fps) - 1, iT + k * 2));
    const tw = 400;
    const th = Math.round((tw * chh) / cw / 2) * 2;
    const ins = picks.flatMap((i) => ['-i', path.join(framesDir, `f${String(i).padStart(5, '0')}.jpg`)]);
    const fl = picks.map((_, j) => `[${j}:v]crop=${cw}:${chh}:${cx}:${cy},scale=${tw}:${th}:flags=lanczos,setsar=1[s${j}]`);
    const lay = picks.map((_, j) => `${(j % 6) * (tw + 4)}_${Math.floor(j / 6) * (th + 4)}`).join('|');
    fl.push(`${picks.map((_, j) => `[s${j}]`).join('')}xstack=inputs=${picks.length}:layout=${lay}:fill=0x08070a[out]`);
    const file = path.join(outDir, `strip-${name}.png`);
    run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...ins, '-filter_complex', fl.join(';'), '-map', '[out]', '-frames:v', '1', file]);
    strips.push({ file, from: `+${(1 / fps).toFixed(3)} s`, step: `${(2 / fps).toFixed(3)} s`, frames: picks.length, order: 'row-major' });
  }
}

const summary = {
  ok: Boolean(shotJson?.ok),
  strips,
  out: outPng,
  labels: haveLabels,
  moments: moments.map(({ ref, label, toggle, tau, frame, state }) => ({ ref, label, toggle, tau: +tau.toFixed(3), frame, state })),
  shot: shotJson ? { ok: shotJson.ok, errors: shotJson.errors, info: shotJson.info?.modules } : { raw: shot.stdout.slice(-2000) },
};
writeFileSync(path.join(outDir, 'compare.json'), JSON.stringify(summary, null, 2));
if (!args.keep) rmSync(runDir, { recursive: true, force: true });
console.log(JSON.stringify(summary, null, 2));
process.exit(summary.ok ? 0 : 1);