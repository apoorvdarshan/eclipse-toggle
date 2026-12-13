#!/usr/bin/env node
/**
 * Eclipse GPU / CPU profiler — real GPU (Apple M-series via ANGLE-Metal), headless Chrome, temporary profile.
 *
 *   node tests/perf/run.mjs --suite all --out .shots/up-perf/r1
 *   node tests/perf/run.mjs --suite poses,sweep --frames 90
 *   node tests/perf/run.mjs --suite variants --variants silk-a,silk-b,silk-c
 *
 * Writes <out>/<suite>.json, <out>/report.json and <out>/report.md (also printed). Exit 1 on page errors / fatal.
 * See tests/perf/README.md for the method and its caveats.
 */
import { mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import {
  ROOT,
  startServer,
  launchBrowser,
  openApp,
  waitQuiet,
  headlessChromes,
  sampleGpuUtilisation,
  summary,
  median,
  quantile,
  mean,
  medianByKey,
  meanByKey,
  r3,
  onExit,
} from './lib.mjs';

const USAGE = `node tests/perf/run.mjs [options]
  --suite LIST        probe,poses,sweep,live,modules,variants,experiments,objects,silkfeatures | all (default all)
  --out DIR           output dir (default .shots/up-perf/run-<time>)
  --size 1440x900     viewport CSS px          --dpr 2     device pixel ratio
  --frames 60         measured frames per pose  --rounds 2  A/B rounds (ABBA) for modules/variants/experiments
  --poses LIST        poses for the poses suite (default 0,0.1,0.25,0.4,0.45,0.47,0.5,0.55,0.6,0.7,0.8,0.9,1)
  --pair-poses LIST   poses for paired A/B suites (default 0,0.47,0.7,1)
  --modules LIST      modules for the modules suite (default: every loaded module)
  --variants LIST     background variants (default silk-a,silk-b,silk-c)
  --experiments LIST  substring filter for experiment names
  --live-frames 300   frames per live phase   --unthrottled  also run live with vsync / frame-rate limit off
                      (diagnostic only: headless Chrome then fires rAF without presenting)
  --quiet-wait 240    each measured unit (pose, sweep, live phase, module, variant, experiment) first waits up to S s
                      until no other headless Chrome (other agents' captures) shares the GPU and is redone (≤ 3×) if
                      one appeared meanwhile; still-contended units are flagged (throughput uses the minimum over
                      blocks, A/B deltas also report a ratio estimate: interference only ever adds time)
  --query "a=1"       extra URL params for every page (q=high is always set unless given)
  --tput 12x4         frames × blocks per side of an A/B measurement
  --shots             save GPU-rendered stills (poses suite) + a contact sheet
  --render DIR        re-render DIR/report.md from DIR/report.json and exit`;

/** @param {string[]} argv */
function parseArgs(argv) {
  /** @type {Record<string, string | boolean>} */
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) o[key] = true;
    else {
      o[key] = next;
      i++;
    }
  }
  return o;
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  console.log(USAGE);
  process.exit(0);
}
const ALL = ['probe', 'poses', 'sweep', 'live', 'modules', 'variants', 'experiments', 'objects', 'silkfeatures'];
const suites = !args.suite || args.suite === 'all' ? ALL : String(args.suite).split(',').map((s) => s.trim()).filter(Boolean);
for (const s of suites) if (!ALL.includes(s)) throw new Error(`unknown suite "${s}" (${ALL.join(', ')})`);
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const outDir = path.resolve(ROOT, String(args.out ?? `.shots/up-perf/run-${stamp}`));
if (!args.render) mkdirSync(outDir, { recursive: true });
const SIZE = String(args.size ?? '1440x900');
const DPR = Number(args.dpr ?? 2);
const FRAMES = Number(args.frames ?? 60);
const ROUNDS = Number(args.rounds ?? 2);
const LIVE_FRAMES = Number(args['live-frames'] ?? 300);
const QUIET_WAIT = Number(args['quiet-wait'] ?? 240) * 1000;
const list = (/** @type {unknown} */ v, /** @type {string} */ d) => String(v ?? d).split(',').map((s) => s.trim()).filter(Boolean);
const POSES = list(args.poses, '0,0.1,0.25,0.4,0.45,0.47,0.5,0.55,0.6,0.7,0.8,0.9,1').map(Number);
const PAIR_POSES = list(args['pair-poses'], '0,0.47,0.7,1').map(Number);
const VARIANTS = list(args.variants, 'silk-a,silk-b,silk-c');
const EXTRA = String(args.query ?? '');
/** Frames × blocks per side of an A/B measurement (shorter = tighter interleaving under contention). */
const [TPUT_FRAMES, TPUT_BLOCKS] = String(args.tput ?? '12x4').split('x').map(Number);
const withQuery = (/** @type {string} */ q) => [EXTRA, q].filter(Boolean).join('&');
const log = (/** @type {string} */ s) => console.error(s);

/** @type {Awaited<ReturnType<typeof startServer>> | null} */
let server = null;
/** @type {import('playwright-core').Browser | null} */
let browser = null;
/** @type {import('./lib.mjs').AppPage | null} */
let basePage = null;
/** Every page error seen, by page label. */
/** @type {Record<string, string[]>} */
const pageErrors = {};
/** Headless Chromes of our own (the main browser; +1 while the unthrottled live browser runs). */
let myChromes = 1;
/** Blocks measured while another headless Chrome was running (after QUIET_WAIT ran out). */
let contendedBlocks = 0;
let totalBlocks = 0;

const cleanup = async () => {
  await browser?.close().catch(() => {});
  browser = null;
  await server?.close();
  server = null;
};
onExit(cleanup);

// ------------------------------------------------------------------------------------------ page helpers
/** @param {string} label @param {string} query @param {{ pause?: boolean, browser?: import('playwright-core').Browser }} [o] */
async function open(label, query, o = {}) {
  const b = o.browser ?? browser;
  if (!b || !server) throw new Error('browser/server not started');
  const P = await openApp(b, server.base, { size: SIZE, dpr: DPR, query: withQuery(query), pause: o.pause });
  pageErrors[label] = P.errors;
  return P;
}
async function base() {
  if (!basePage) basePage = await open('baseline', '');
  return basePage;
}
/**
 * Measure frames at pose p. Other agents' headless captures share the GPU and inflate (or randomise) the timer
 * spans, so wait for a quiet GPU first and re-measure a block that overlapped another Chrome (up to 3 tries).
 * @param {import('./lib.mjs').AppPage} P @param {number} p @param {any} o
 */
async function measureAt(P, p, o) {
  const before = Math.max(0, headlessChromes() - myChromes);
  await P.ev(([pp, kn]) => /** @type {any} */ (window).__perf.pose(pp, 4, kn), [p, o.knob ?? null]);
  const res = await P.ev((oo) => /** @type {any} */ (window).__perf.measure(oo), o);
  const after = Math.max(0, headlessChromes() - myChromes);
  res.contended = before > 0 || after > 0;
  totalBlocks++;
  if (res.contended) contendedBlocks++;
  return res;
}
/** Wait (bounded) for a quiet GPU between experiments / modules — never inside a measurement. */
const settle = () => waitQuiet({ maxMs: QUIET_WAIT, mine: myChromes, log });
/**
 * An atomic measured unit: wait for a quiet GPU, run it, and redo it (≤ 3 attempts) if another headless Chrome
 * overlapped any of its blocks. Returns fn's result plus { clean, attempts }.
 * @template T
 * @param {string} label @param {() => Promise<T>} fn
 * @returns {Promise<T & { clean: boolean, attempts: number }>}
 */
async function unit(label, fn) {
  /** @type {any} */
  let res = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    await settle();
    const c0 = contendedBlocks;
    res = await fn();
    if (contendedBlocks === c0) return { ...res, clean: true, attempts: attempt };
    log(`[perf] ${label}: another headless Chrome overlapped (attempt ${attempt}/3)`);
  }
  return { ...res, clean: false, attempts: 3 };
}
/** Paired A/B: alternate order every round so drift (thermals, DVFS, neighbours) cancels. */
/**
 * @param {{ a: () => Promise<number>, b: () => Promise<number> }} fns
 * @param {number} rounds
 */
async function pairedRounds(fns, rounds) {
  /** @type {number[]} */ const A = [];
  /** @type {number[]} */ const B = [];
  /** @type {number[]} */ const D = [];
  for (let r = 0; r < rounds; r++) {
    let a;
    let b;
    if (r % 2 === 0) {
      a = await fns.a();
      b = await fns.b();
    } else {
      b = await fns.b();
      a = await fns.a();
    }
    A.push(a);
    B.push(b);
    D.push(b - a);
  }
  const ratio = median(B.map((b, i) => b / A[i]));
  return { base: r3(median(A)), exp: r3(median(B)), delta: r3(median(D)), dMin: r3(Math.min(...D)), dMax: r3(Math.max(...D)), ratio: r3(ratio, 4), deltaRatio: r3((ratio - 1) * Math.min(...A)) };
}

// ------------------------------------------------------------------------------------------ suites
async function suiteProbe() {
  const P = await base();
  const info = await P.ev(() => /** @type {any} */ (window).__perf.describe());
  const gl = await P.ev(() => /** @type {any} */ (window).__perf.info());
  return { info, gl, url: P.url };
}

/**
 * GPU ms/frame at a pose: the minimum over throughput blocks. Another process on the GPU can only add time, and a
 * block's own spread is ~0.5 %, so the minimum is a robust estimate of the uncontended cost.
 * @param {import('./lib.mjs').AppPage} P @param {number} p @param {number} [frames] @param {number} [blocks]
 */
async function tput(P, p, frames = TPUT_FRAMES, blocks = TPUT_BLOCKS) {
  const m = await measureAt(P, p, { mode: 'throughput', frames, blocks, warmup: 8 });
  return Math.min(...m.msPerFrame.filter((/** @type {number} */ x) => Number.isFinite(x)));
}

/** Stage breakdown: wall per isolated stage minus the calibrated drain round trip, + isolated timer queries. */
/** @param {any} st */
function stageSummary(st) {
  const ovh = median(st.syncOverhead);
  /** @type {Record<string, number[]>} */
  const acc = {};
  for (const m of st.stagesWall) for (const [k, v] of Object.entries(m)) (acc[k] ??= []).push(Math.max(0, /** @type {number} */ (v) - ovh));
  /** @type {Record<string, number | null>} */
  const wall = {};
  for (const [k, v] of Object.entries(acc)) wall[k] = r3(median(v) * (v.length / st.stagesWall.length));
  const timer = meanByKey(st.stages);
  const calls = medianByKey(st.stageCalls);
  const sumWall = Object.entries(wall).filter(([k]) => k !== '(empty)').reduce((x, [, y]) => x + (y ?? 0), 0);
  const sumTimer = Object.entries(timer).filter(([k]) => k !== '(empty)').reduce((x, [, y]) => x + (y ?? 0), 0);
  return { syncOverhead: r3(ovh), timer, wall, calls, sumTimer: r3(sumTimer), sumWall: r3(sumWall) };
}

async function suitePoses() {
  const P = await base();
  /** @type {any[]} */
  const poses = [];
  for (const p of POSES) {
    const { tp, whole, st, clean } = await unit(`pose ${p}`, async () => ({
      tp: await measureAt(P, p, { mode: 'throughput', frames: 16, blocks: 6, warmup: 30 }),
      whole: await measureAt(P, p, { frames: FRAMES, mode: 'whole', warmup: 6 }),
      st: await measureAt(P, p, { frames: 16, mode: 'stages', warmup: 4 }),
    }));
    const ch = await P.ev(() => /** @type {any} */ (window).__perf.channels());
    const gl = await P.ev(() => /** @type {any} */ (window).__perf.info());
    poses.push({
      p,
      channels: Object.fromEntries(Object.entries(ch).map(([k, v]) => [k, r3(Number(v))])),
      gpuThroughput: summary(tp.msPerFrame),
      timerWhole: summary(whole.gpu),
      syncWall: summary(whole.wall),
      cpu: summary(whole.cpu),
      stages: stageSummary(st),
      moduleCpu: meanByKey(whole.mods),
      drawCalls: median(whole.calls),
      programs: gl.programs,
      memory: gl.memory,
      contended: !clean,
    });
    log(`[perf] pose p=${p}: GPU ${r3(median(tp.msPerFrame))} ms/frame (throughput), sync wall ${r3(median(whole.wall))} ms, timer ${r3(median(whole.gpu))} ms, isolated stage sum ${poses[poses.length - 1].stages.sumTimer} ms`);
  }
  if (args.shots) await gpuStills(P, POSES, 'gpu-stills');
  return { size: SIZE, dpr: DPR, frames: FRAMES, poses };
}

/** GPU-rendered stills of the baseline at poses (+ labelled contact sheet). */
/** @param {import('./lib.mjs').AppPage} P @param {number[]} poses @param {string} dirName @param {string} [tag] */
async function gpuStills(P, poses, dirName, tag = '') {
  const dir = path.join(outDir, dirName);
  mkdirSync(dir, { recursive: true });
  /** @type {string[]} */
  const tiles = [];
  /** @type {string[]} */
  const files = [];
  for (const p of poses) {
    await P.ev((pp) => /** @type {any} */ (window).__perf.pose(pp, 4), p);
    const file = path.join(dir, `p${p.toFixed(3)}.png`);
    await P.page.screenshot({ path: file, type: 'png' });
    files.push(file);
    await P.ev((text) => {
      const d = document.createElement('div');
      d.id = '__perf_label';
      d.textContent = text;
      d.style.cssText = 'position:fixed;left:12px;top:12px;z-index:2147483647;font:600 15px/1 ui-monospace,Menlo,monospace;color:#fff;background:rgba(0,0,0,.6);padding:6px 9px;border-radius:6px;pointer-events:none';
      document.body.appendChild(d);
    }, `${tag ? tag + '  ' : ''}p ${p.toFixed(3)}  (GPU)`);
    await P.ev((pp) => /** @type {any} */ (window).__perf.pose(pp, 4), p);
    const tile = path.join(dir, `.tile-${tiles.length}.jpg`);
    await P.page.screenshot({ path: tile, type: 'jpeg', quality: 85 });
    await P.ev(() => document.getElementById('__perf_label')?.remove());
    tiles.push(tile);
  }
  if (tiles.length > 1) {
    const [vw, vh] = SIZE.split('x').map(Number);
    const cols = tiles.length <= 4 ? tiles.length : tiles.length <= 6 ? 3 : 4;
    const tw = 640;
    const th = Math.round((tw * vh) / vw / 2) * 2;
    const inputs = tiles.flatMap((f) => ['-i', f]);
    const scaled = tiles.map((_, i) => `[${i}:v]scale=${tw}:${th}[v${i}]`).join(';');
    const layout = tiles.map((_, i) => `${(i % cols) * (tw + 6)}_${Math.floor(i / cols) * (th + 6)}`).join('|');
    const stack = tiles.map((_, i) => `[v${i}]`).join('') + `xstack=inputs=${tiles.length}:layout=${layout}:fill=0x303030[out]`;
    const sheet = path.join(dir, 'sheet.png');
    const r = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...inputs, '-filter_complex', `${scaled};${stack}`, '-map', '[out]', '-frames:v', '1', sheet], { encoding: 'utf8' });
    if (r.status === 0) files.push(sheet);
    else log(`[perf] ffmpeg sheet failed: ${r.stderr}`);
  }
  for (const t of tiles) rmSync(t, { force: true });
  return files;
}

async function suiteSweep() {
  const P = await base();
  /** @type {Record<string, any>} */
  const out = {};
  for (const [dir, from] of /** @type {const} */ ([['darkToLight', 0], ['lightToDark', 1]])) {
    const res = await unit(`sweep ${dir}`, () => sweepOnce(P, from));
    out[dir] = res;
    log(`[perf] sweep ${dir}: GPU over the transition mean ${res.gpuTransition.mean} ms (max ${res.peak.ms} at p=${res.peak.p}, frame ${res.peak.i}); ${res.transitionSeconds}s with energy > 0.1${res.clean ? '' : ' (contended)'}`);
  }
  return out;
}

/** @param {import('./lib.mjs').AppPage} P @param {number} from */
async function sweepOnce(P, from) {
  {
    const c0 = contendedBlocks;
    // 1. the real toggle stepped at 60 Hz: per-frame sync wall (submit → drained) + the trajectory (p, knob)
    const b0 = Math.max(0, headlessChromes() - myChromes);
    const w = await P.ev((o) => /** @type {any} */ (window).__perf.sweep(o), { from, frames: 150, mode: 'whole' });
    if (b0 > 0 || headlessChromes() - myChromes > 0) contendedBlocks++;
    // 2. contention-robust GPU cost along that trajectory: throughput at every 5th frame's pose (p and knob)
    /** @type {{ i: number, p: number, knob: number, e: number, fl: number, ms: number }[]} */
    const timeline = [];
    for (let i = 0; i < w.chans.length; i += 5) {
      const c = w.chans[i];
      if (i > 0 && c.e < 0.005 && timeline.length && timeline[timeline.length - 1].e < 0.005) continue; // settled tail
      const m = await measureAt(P, c.p, { mode: 'throughput', frames: 10, blocks: 3, warmup: 6, knob: c.knob });
      timeline.push({ i, p: r3(c.p) ?? 0, knob: r3(c.knob) ?? 0, e: r3(c.e) ?? 0, fl: r3(c.fl) ?? 0, ms: r3(Math.min(...m.msPerFrame)) ?? NaN });
    }
    // 3. stage attribution over the moving frames
    const b1 = Math.max(0, headlessChromes() - myChromes);
    const st = await P.ev((o) => /** @type {any} */ (window).__perf.sweep(o), { from, frames: 150, mode: 'stages' });
    if (b1 > 0 || headlessChromes() - myChromes > 0) contendedBlocks++;
    const tIdx = st.chans.map((/** @type {any} */ c, /** @type {number} */ i) => (c.e > 0.1 ? i : -1)).filter((/** @type {number} */ i) => i >= 0);
    const stSel = { syncOverhead: st.syncOverhead, stagesWall: tIdx.map((/** @type {number} */ i) => st.stagesWall[i]), stages: tIdx.map((/** @type {number} */ i) => st.stages[i]), stageCalls: tIdx.map((/** @type {number} */ i) => st.stageCalls[i]) };
    const moving = timeline.filter((x) => x.e > 0.1);
    let peak = timeline[0];
    for (const x of timeline) if (x.ms > peak.ms) peak = x;
    const transWall = w.wall.filter((/** @type {number} */ _g, /** @type {number} */ i) => w.chans[i].e > 0.1);
    return {
      contendedBlocks: contendedBlocks - c0,
      frames: w.wall.length,
      transitionFrames: transWall.length,
      transitionSeconds: r3(transWall.length / 60),
      gpuTransition: summary(moving.map((x) => x.ms)),
      gpuSettled: summary(timeline.filter((x) => x.e < 0.01).map((x) => x.ms)),
      peak,
      syncWallTransition: summary(transWall),
      timerTransition: summary(w.gpu.filter((/** @type {number} */ _g, /** @type {number} */ i) => w.chans[i].e > 0.1)),
      cpuTransition: summary(w.cpu.filter((/** @type {number} */ _c, /** @type {number} */ i) => w.chans[i].e > 0.1)),
      stagesTransition: stageSummary(stSel),
      timeline,
    };
  }
}

/** Live (rAF-driven) frames: paced (default 60 Hz) and unthrottled (vsync/frame-rate limit off). */
async function suiteLive() {
  /** @type {Record<string, any>} */
  const out = {};
  // Unthrottled rAF (--disable-frame-rate-limit) decouples rAF from presentation in headless Chrome (5000 "fps"
  // with nothing presented, then multi-second stalls), so it is opt-in only (--unthrottled).
  for (const mode of args.unthrottled ? ['paced', 'unthrottled'] : ['paced']) {
    const b = mode === 'paced' ? browser : await launchBrowser({ unthrottled: true });
    if (!b) throw new Error('no browser');
    if (mode !== 'paced') myChromes = 2;
    await waitQuiet({ maxMs: QUIET_WAIT, mine: myChromes, log });
    const P = await open(`live-${mode}`, '', { pause: false, browser: b });
    try {
      const run = async (/** @type {any} */ o) => {
        /** @type {any} */
        let res = null;
        for (let attempt = 1; attempt <= 3; attempt++) {
          await settle();
          const b0 = Math.max(0, headlessChromes() - myChromes);
          res = await P.ev((oo) => /** @type {any} */ (window).__perf.live(oo), o);
          res.contended = b0 > 0 || headlessChromes() - myChromes > 0;
          if (!res.contended) break;
          log(`[perf] live ${mode}: another headless Chrome overlapped (attempt ${attempt}/3)`);
        }
        return res;
      };
      await P.ev(() => /** @type {any} */ (window).__app.reset(0));
      await run({ frames: 120 }); // warm-up (shader caches, GPU clocks)
      /** @type {Record<string, any>} */
      const phases = {};
      await P.ev(() => /** @type {any} */ (window).__app.reset(0));
      phases.restDark = await run({ frames: LIVE_FRAMES, timer: true });
      await P.ev(() => /** @type {any} */ (window).__app.reset(0));
      phases.transitions = await run({ frames: 2 * Math.max(180, Math.round(LIVE_FRAMES * 0.6)), toggles: [0, Math.max(180, Math.round(LIVE_FRAMES * 0.6))], timer: true });
      await P.ev(() => /** @type {any} */ (window).__app.reset(1));
      phases.restLight = await run({ frames: LIVE_FRAMES, timer: true });
      /** @type {Record<string, any>} */
      const res = {};
      for (const [k, ph] of Object.entries(phases)) {
        const rec = ph.rec;
        /** @type {number[]} */
        const iv = [];
        for (let i = 1; i < rec.length; i++) iv.push(rec[i].t - rec[i - 1].t);
        const sel = (/** @type {(r: any) => boolean} */ f) => rec.filter(f);
        const moving = k === 'transitions' ? sel((r) => r.e > 0.1) : rec;
        const ivMoving = k === 'transitions' ? iv.filter((_, i) => rec[i + 1].e > 0.1) : iv;
        const vs = 1000 / 60;
        res[k] = {
          frames: rec.length,
          framesMeasured: moving.length,
          rafInterval: summary(ivMoving),
          p99Interval: r3(quantile(ivMoving, 0.99)),
          fps: r3(1000 / (mean(ivMoving) || NaN)),
          longFrames: ivMoving.filter((x) => x > vs * 1.5).length,
          cpu: summary(moving.map((/** @type {any} */ r) => r.cpu)),
          gpuTimerPipelined: summary(moving.map((/** @type {any} */ r) => r.gpu)),
          frameSkip: ph.frameSkip,
          contended: !!ph.contended,
        };
      }
      out[mode] = res;
      log(`[perf] live ${mode}: rest dark ${res.restDark.rafInterval.med} ms/frame (${res.restDark.fps} fps), transitions ${res.transitions.rafInterval.med} ms (${res.transitions.fps} fps, ${res.transitions.longFrames} long)`);
    } finally {
      await P.close();
      if (mode !== 'paced') {
        await b.close().catch(() => {});
        myChromes = 1;
      }
    }
  }
  return out;
}

async function suiteModules() {
  const A = await base();
  const loaded = /** @type {string[]} */ (A.info.modules);
  const mods = args.modules ? list(args.modules, '') : loaded;
  /** @type {Record<string, any>} */
  const out = {};
  // per-module CPU (update) from the baseline page, all poses pooled
  /** @type {Record<string, number>[]} */
  const cpuMaps = [];
  for (const p of PAIR_POSES) cpuMaps.push(...(await measureAt(A, p, { frames: 30, mode: 'whole', warmup: 10 })).mods);
  const cpu = meanByKey(cpuMaps);
  for (const m of mods) {
    await settle();
    let B;
    try {
      B = await open(`without-${m}`, `without=${m}`);
    } catch (e) {
      out[m] = { error: String(e) };
      continue;
    }
    try {
      const Bp = B;
      const { poses, clean } = await unit(`module ${m}`, async () => {
        /** @type {Record<string, any>} */
        const poses = {};
        for (const p of PAIR_POSES) poses[p] = await pairedRounds({ a: () => tput(A, p), b: () => tput(Bp, p) }, ROUNDS);
        return { poses };
      });
      // cost of the module = baseline − without
      /** @type {Record<string, number | null>} */
      const cost = {};
      for (const [p, v] of Object.entries(poses)) cost[p] = r3(-(v.delta ?? NaN));
      out[m] = { gpuCost: cost, poses, clean, cpuUpdateMed: cpu[m] ?? null, errors: B.errors.length };
      log(`[perf] module ${m}: GPU cost ${JSON.stringify(cost)} ms, CPU update ${cpu[m] ?? '-'} ms`);
    } finally {
      await B.close();
    }
  }
  return { cpuUpdateMed: cpu, modules: out };
}

async function suiteVariants() {
  const A = await base();
  /** @type {Record<string, any>} */
  const out = {};
  for (const v of VARIANTS) {
    await settle();
    let B;
    try {
      B = await open(`use-${v}`, `use=${v}`);
    } catch (e) {
      out[v] = { status: 'failed to open', error: String(e) };
      continue;
    }
    try {
      const info = B.info;
      const bgObjs = [...(info.scenes.bgScreen ?? []), ...(info.scenes.bgWorld ?? [])];
      const loadedV = info.modules.includes(v);
      if (!loadedV || bgObjs.length === 0) {
        out[v] = { status: loadedV ? 'stub (adds nothing to bgScreen/bgWorld)' : 'not loaded', modules: info.modules, errors: B.errors };
        log(`[perf] variant ${v}: ${out[v].status}`);
        continue;
      }
      const Bp = B;
      const { poses, clean } = await unit(`variant ${v} vs silk`, async () => {
        /** @type {Record<string, any>} */
        const poses = {};
        for (const p of PAIR_POSES) poses[p] = await pairedRounds({ a: () => tput(A, p), b: () => tput(Bp, p) }, ROUNDS);
        return { poses };
      });
      /** @type {Record<string, any>} */
      const stages = {};
      /** @type {Record<string, any>} */
      const whole = {};
      for (const p of PAIR_POSES) {
        const one = await unit(`variant ${v} p${p}`, async () => ({
          w: await measureAt(Bp, p, { mode: 'throughput', frames: 16, blocks: 5, warmup: 20 }),
          st: await measureAt(Bp, p, { frames: 12, mode: 'stages', warmup: 4 }),
        }));
        whole[p] = { gpu: summary(one.w.msPerFrame), cpu: summary(one.w.cpu), moduleCpu: meanByKey(one.w.mods)[v] ?? null, clean: one.clean };
        stages[p] = stageSummary(one.st);
      }
      const shots = await gpuStills(B, [0, 0.47, 0.7, 1], `variant-${v}`, v);
      out[v] = { status: 'renders', bgObjects: bgObjs, vsSilk: poses, clean, whole, stages, errors: B.errors, shots };
      log(`[perf] variant ${v}: Δ vs silk ${JSON.stringify(Object.fromEntries(Object.entries(poses).map(([p, x]) => [p, x.delta])))} ms`);
    } finally {
      await B.close();
    }
  }
  return out;
}

/** In-page A/B experiments on the baseline page (apply → measure → undo, alternating order). */
async function suiteExperiments() {
  const P = await base();
  const ev = P.ev;
  const scenes = /** @type {Record<string, { name: string }[]>} */ (P.info.scenes);
  /** @typedef {{ name: string, apply: () => Promise<any>, undo: () => Promise<any>, poses?: number[] }} Exp */
  /** @type {Exp[]} */
  const E = [];
  E.push({ name: 'core: bg mips off', apply: () => ev(() => /** @type {any} */ (window).__perf.setAutoMips('bg', false)), undo: () => ev(() => /** @type {any} */ (window).__perf.setAutoMips('bg', true)) });
  E.push({ name: 'core: backdrop mips off', apply: () => ev(() => /** @type {any} */ (window).__perf.setAutoMips('backdrop', false)), undo: () => ev(() => /** @type {any} */ (window).__perf.setAutoMips('backdrop', true)) });
  for (const sc of ['bgScreen', 'bgWorld', 'backdrop', 'glass', 'overlay']) {
    for (const o of scenes[sc] ?? []) {
      E.push({
        name: `hide ${sc}/${o.name}`,
        apply: () => ev((nm) => /** @type {any} */ (window).__perf.setVisible(nm, false), o.name),
        undo: () => ev((nm) => /** @type {any} */ (window).__perf.setVisible(nm, true), o.name),
      });
    }
  }
  const post = (/** @type {string} */ name, /** @type {Record<string, any>} */ kv, cfg = false) => {
    /** @type {Record<string, any>} */
    let prev = {};
    E.push({
      name,
      apply: async () => {
        prev = await ev(
          ([o, c]) => {
            /** @type {Record<string, any>} */
            const pr = {};
            for (const [k, v] of Object.entries(o)) pr[k] = /** @type {any} */ (window).__perf.setPost(k, v);
            if (c) /** @type {any} */ (window).__perf.postConfigure();
            return pr;
          },
          [kv, cfg],
        );
      },
      undo: () =>
        ev(
          ([o, c]) => {
            for (const [k, v] of Object.entries(o)) /** @type {any} */ (window).__perf.setPost(k, v);
            if (c) /** @type {any} */ (window).__perf.postConfigure();
          },
          [prev, cfg],
        ),
    });
  };
  post('post: bloom off', { bloom: false });
  post('post: CA off', { ca: 0, caFlare: 0 });
  post('post: grain + dither off', { grain: 0, dither: 0 });
  post('post: 4-tap prefilter', { prefilterTaps: 4 }, true);
  post('post: 4 bloom levels', { levels: 4 }, true);
  post('post: AgX only (no Neutral blend)', { lightNeutral: 0 });
  /** Silk shader ablations: [search, replace] pairs against the current silk source. */
  const silk = (/** @type {string} */ name, /** @type {[string, string][]} */ pairs, /** @type {string} */ material = 'eclipse.silk') => {
    E.push({
      name,
      apply: async () => {
        const hits = await ev(([m, pr]) => /** @type {any} */ (window).__perf.patchShader(m, pr), [material, pairs]);
        if (hits !== pairs.length) throw new Error(`patch matched ${hits}/${pairs.length} (source changed?)`);
      },
      undo: () => ev(() => /** @type {any} */ (window).__perf.restoreShaders()),
    });
  };
  silk('silk: no woven fibres', [['float fib = silkFibres(fd.u, fd.F, gF / fs, pxP);', 'float fib = 0.5;']]);
  silk('silk: no starlight glints', [['float starK = uStars * (1.0 - thB) * uSilkGlint;', 'float starK = 0.0;']]);
  silk('silk: no horizon shadows', [['float vis = o4.x * o4.y * o4.z * o4.w;', 'float vis = 1.0;']]);
  silk('silk: no knob light block', [['if (uEnergy > 1e-3 || gl > 1e-3 || (thB < 1.0 && moonGate > 0.0)) {', 'if (false) {']]);
  silk('silk: lips via exp2/log2 (no pow)', [['float hq = A * pow(q, -k);', 'float hq = A * exp2(-k * log2(q));']]);
  E.push({
    name: 'knob: dispersion off (1 tap)',
    apply: () => ev(() => /** @type {any} */ (window).__perf.setUniform('eclipse.knob.glass', 'uDispersion', 0)),
    undo: () => ev(() => /** @type {any} */ (window).__perf.setUniform('eclipse.knob.glass', 'uDispersion', 0.12)),
  });
  /** @type {any} */
  let qPrev = null;
  for (const [name, q] of /** @type {const} */ ([
    ['quality: bgScale 0.75', { bgScale: 0.75 }],
    ['quality: bgScale 0.5', { bgScale: 0.5 }],
    ['quality: dpr 1.5', { dpr: 1.5 }],
    ['quality: dpr 1', { dpr: 1 }],
  ])) {
    E.push({
      name,
      apply: async () => {
        qPrev = await ev((qq) => /** @type {any} */ (window).__perf.setQuality(qq), q);
      },
      undo: () => ev((qq) => /** @type {any} */ (window).__perf.setQuality(qq), qPrev),
    });
  }
  const filter = args.experiments ? list(args.experiments, '') : null;
  const chosen = filter ? E.filter((e) => filter.some((f) => e.name.includes(f))) : E;
  /** @type {Record<string, any>} */
  const out = {};
  for (const e of chosen) {
    try {
      const { poses, clean } = await unit(`exp ${e.name}`, async () => {
        /** @type {Record<string, any>} */
        const poses = {};
        for (const p of e.poses ?? PAIR_POSES) {
          poses[p] = await pairedRounds(
            {
              a: () => tput(P, p),
              b: async () => {
                await e.apply();
                try {
                  return await tput(P, p);
                } finally {
                  await e.undo();
                }
              },
            },
            ROUNDS,
          );
        }
        return { poses };
      });
      out[e.name] = { delta: Object.fromEntries(Object.entries(poses).map(([p, v]) => [p, v.delta])), poses, clean };
      log(`[perf] exp ${e.name}: Δ ${JSON.stringify(out[e.name].delta)} ms`);
    } catch (err) {
      await e.undo().catch(() => {});
      out[e.name] = { error: String(/** @type {any} */ (err)?.message ?? err) };
      log(`[perf] exp ${e.name}: ${out[e.name].error}`);
    }
  }
  return out;
}

/**
 * Isolated stage time (GPU ms, median of drained stage frames) of the stages whose label matches `re`, summed.
 * @param {import('./lib.mjs').AppPage} P @param {number} p @param {RegExp} re @param {number} [frames]
 */
async function stageTime(P, p, re, frames = 8) {
  const st = await measureAt(P, p, { frames, mode: 'stages', warmup: 3 });
  const v = st.stages.map((/** @type {Record<string, number>} */ m) => Object.entries(m).filter(([k]) => re.test(k)).reduce((a, [, x]) => a + x, 0));
  return median(v);
}

/**
 * Per-object GPU cost inside the backdrop and out passes, by solo isolation: each layer pass is timed (drained,
 * one render pass) with only its full-screen underlay copy, and with the copy + one object. Cost = difference.
 * No render pass is split, so no tile store/load is added; interleaved rounds cancel drift.
 */
async function suiteObjects() {
  const P = await base();
  const scenes = /** @type {Record<string, { name: string }[]>} */ (P.info.scenes);
  /** @type {{ scene: string, stage: RegExp, under: string, objs: string[] }[]} */
  const layers = [
    { scene: 'backdrop', stage: /^pass:eclipse\.backdrop$/, under: 'underlay:bg', objs: [] },
    { scene: 'glass', stage: /^pass:composer\.out$/, under: 'underlay:backdrop', objs: [] },
  ];
  for (const L of layers) L.objs = (scenes[L.scene] ?? []).map((o) => o.name).filter((n) => n !== L.under);
  const setAll = async (/** @type {string[]} */ names, /** @type {boolean} */ v) => {
    for (const nm of names) await P.ev(([n, vv]) => /** @type {any} */ (window).__perf.setVisible(n, vv), [nm, v]);
  };
  /** @type {Record<string, any>} */
  const out = {};
  for (const L of layers) {
    /** @type {Record<string, any>} */
    const res = {};
    for (const p of PAIR_POSES) {
      const r = await unit(`objects ${L.scene} p${p}`, async () => {
        /** @type {Record<string, number[]>} */
        const acc = { all: [], copyOnly: [], empty: [] };
        for (const o of L.objs) acc[o] = [];
        for (let round = 0; round < ROUNDS + 1; round++) {
          await setAll(L.objs, true);
          acc.all.push(await stageTime(P, p, L.stage));
          await setAll(L.objs, false);
          acc.copyOnly.push(await stageTime(P, p, L.stage));
          await setAll([L.under], false);
          acc.empty.push(await stageTime(P, p, L.stage));
          await setAll([L.under], true);
          for (const o of L.objs) {
            await setAll([o], true);
            acc[o].push(await stageTime(P, p, L.stage) - acc.copyOnly[acc.copyOnly.length - 1]);
            await setAll([o], false);
          }
          await setAll(L.objs, true);
        }
        /** @type {Record<string, number | null>} */
        const med = {};
        for (const [k, v] of Object.entries(acc)) med[k] = r3(median(v));
        med.copy = r3(median(acc.copyOnly) - median(acc.empty));
        med.objectsSum = r3(L.objs.reduce((a, o) => a + (med[o] ?? 0), 0));
        return { med };
      });
      res[p] = { ...r.med, clean: r.clean };
      log(`[perf] objects ${L.scene} p=${p}: ${JSON.stringify(r.med)}${r.clean ? '' : ' (contended)'}`);
    }
    out[L.scene] = res;
  }
  return out;
}

/** Silk shader features: isolated time of the bg pass with one feature compiled out (paired, drained stages). */
async function suiteSilkFeatures() {
  const P = await base();
  /** @type {[string, [string, string][]][]} */
  const feats = [
    ['woven fibres (6 texture taps)', [['float fib = silkFibres(fd.u, fd.F, gF / fs, pxP);', 'float fib = 0.5;']]],
    ['starlight glints', [['float starK = uStars * (1.0 - thB) * uSilkGlint;', 'float starK = 0.0;']]],
    ['horizon shadows', [['float vis = o4.x * o4.y * o4.z * o4.w;', 'float vis = 1.0;']]],
    ['knob light block', [['if (uEnergy > 1e-3 || gl > 1e-3 || (thB < 1.0 && moonGate > 0.0)) {', 'if (false) {']]],
    ['sharp crest pow(cyl, qS)', [['float sharp = alongS * pow(cyl, qS);', 'float sharp = alongS * c16 * c16 * c16 * c16;']]],
    ['5 fold lips: pow → exp2/log2', [['float hq = A * pow(q, -k);', 'float hq = A * exp2(-k * log2(q));']]],
    ['breathing trig (4 sin/cos)', [['float w  = br * (0.0065 * sin(a1) + 0.0040 * sin(a2));', 'float w = 0.0;'], ['float wx = br * (0.0065 * 1.7 * cos(a1) + 0.0040 * 2.9 * cos(a2));', 'float wx = 0.0;'], ['float wy = br * (-0.0065 * 0.6 * cos(a1) + 0.0040 * 2.1 * cos(a2));', 'float wy = 0.0;']]],
    ['calm masks (3 SDFs)', [['float calm = 1.0 - smoothstep(-0.25 * trkHalf.y, 0.9 * trkHalf.y, sdT);', 'float calm = 0.0;'], ['float knobCalm = 1.0 - smoothstep(-0.2 * kHalf.y, 0.5 * kHalf.y, sdK);', 'float knobCalm = 0.0;']]],
  ];
  const re = /^pass:eclipse\.bg$/;
  /** @type {Record<string, any>} */
  const out = {};
  for (const [name, pairs] of feats) {
    /** @type {Record<string, any>} */
    const poses = {};
    let err = '';
    const r = await unit(`silk feature ${name}`, async () => {
      for (const p of PAIR_POSES) {
        poses[p] = await pairedRounds(
          {
            a: () => stageTime(P, p, re),
            b: async () => {
              const hits = await P.ev(([m, pr]) => /** @type {any} */ (window).__perf.patchShader(m, pr), ['eclipse.silk', pairs]);
              try {
                if (hits !== pairs.length) {
                  err = `patch matched ${hits}/${pairs.length} (source changed?)`;
                  return NaN;
                }
                return await stageTime(P, p, re);
              } finally {
                await P.ev(() => /** @type {any} */ (window).__perf.restoreShaders());
              }
            },
          },
          ROUNDS,
        );
      }
      return {};
    });
    out[name] = err ? { error: err } : { delta: Object.fromEntries(Object.entries(poses).map(([p, v]) => [p, v.delta])), poses, clean: r.clean };
    log(`[perf] silk feature ${name}: ${err || JSON.stringify(out[name].delta)}`);
  }
  return out;
}

/** @type {Record<string, () => Promise<any>>} */
const SUITES = {
  objects: suiteObjects,
  silkfeatures: suiteSilkFeatures,
  probe: suiteProbe,
  poses: suitePoses,
  sweep: suiteSweep,
  live: suiteLive,
  modules: suiteModules,
  variants: suiteVariants,
  experiments: suiteExperiments,
};

// ------------------------------------------------------------------------------------------ report
/** @param {any} rep */
function markdown(rep) {
  const L = [];
  const f = (/** @type {any} */ x) => (x === null || x === undefined || Number.isNaN(x) ? '–' : typeof x === 'number' ? x.toFixed(2) : String(x));
  L.push(`# Eclipse perf — ${rep.meta.date}`);
  L.push('');
  L.push(`renderer: \`${rep.meta.renderer}\` · timer query: ${rep.meta.timerQuery} · ${rep.meta.size} @${rep.meta.dpr}x (${rep.meta.buffer}) · q=high`);
  L.push(`measured blocks: ${rep.meta.blocks} · overlapped by another headless Chrome: ${rep.meta.contendedBlocks}`);
  if (rep.fatal) L.push(`\n**FATAL**: ${rep.fatal}`);
  const raw = rep.suites;
  /** @type {any} */
  const s = Object.fromEntries(
    Object.entries(raw).map(([k, v]) => {
      const { env: _env, ...rest } = /** @type {any} */ (v) ?? {};
      return [k, rest];
    }),
  );
  /** Pair poses actually used by a run (keys of the first A/B result). */
  const pairPoses = (() => {
    for (const k of ['experiments', 'modules', 'variants']) {
      const src = k === 'modules' ? s.modules?.modules : s[k];
      for (const v of Object.values(src ?? {})) {
        const x = /** @type {any} */ (v);
        const o = x?.poses ?? x?.vsSilk ?? x?.delta;
        if (o && typeof o === 'object') return Object.keys(o).map(Number).sort((a, b) => a - b);
      }
    }
    return PAIR_POSES;
  })();
  for (const [name, r] of Object.entries(raw)) {
    if (/** @type {any} */ (r).env) L.push(`\n<!-- ${name}: other headless chromes before ${/** @type {any} */ (r).env.before.others} / GPU ${/** @type {any} */ (r).env.before.gpuUtil}% · after ${/** @type {any} */ (r).env.after.others} / ${/** @type {any} */ (r).env.after.gpuUtil}% · ${/** @type {any} */ (r).env.seconds}s -->`);
  }
  if (s.poses) {
    L.push('\n## Whole frame per pose\n');
    L.push('GPU = sustained ms/frame (back-to-back frames, one drain per block); sync wall = submit → drained for one frame (upper bound, includes ~0.3 ms round trip); timer = TIME_ELAPSED around one frame (ANGLE-Metal sums overlapping command-buffer spans: unreliable, shown for reference).\n');
    L.push('| p | GPU ms/frame (median of blocks) | (min–max of blocks) | sync wall | timer | isolated stage sum | CPU mean | draws |');
    L.push('|---|---|---|---|---|---|---|---|');
    for (const x of s.poses.poses) L.push(`| ${x.p}${x.contended ? '*' : ''} | **${f(x.gpuThroughput.med)}** | ${f(x.gpuThroughput.min)}–${f(x.gpuThroughput.max)} | ${f(x.syncWall.med)} | ${f(x.timerWhole.med)} | ${f(x.stages.sumTimer)} | ${f(x.cpu.mean)} | ${x.drawCalls} |`);
    const keys = [...new Set(s.poses.poses.flatMap((/** @type {any} */ x) => Object.keys(x.stages.timer)))].filter((k) => k !== '(empty)');
    const mx = (/** @type {string} */ k) => Math.max(...s.poses.poses.map((/** @type {any} */ x) => x.stages.timer[k] ?? 0));
    keys.sort((a, b) => mx(b) - mx(a));
    L.push('\n### Stages — isolated GPU ms (timer query on a drained GPU; wall − round trip in brackets)\n');
    L.push(`| stage | ${s.poses.poses.map((/** @type {any} */ x) => `p ${x.p}`).join(' | ')} |`);
    L.push(`|---|${s.poses.poses.map(() => '---').join('|')}|`);
    for (const k of keys) L.push(`| ${k} | ${s.poses.poses.map((/** @type {any} */ x) => (x.stages.timer[k] === undefined ? '' : `${f(x.stages.timer[k])} (${f(x.stages.wall[k])})`)).join(' | ')} |`);
    const mk = [...new Set(s.poses.poses.flatMap((/** @type {any} */ x) => Object.keys(x.moduleCpu)))];
    L.push('\n### Main-thread CPU per frame (µs, mean)\n');
    L.push(`| module | ${s.poses.poses.map((/** @type {any} */ x) => `p ${x.p}`).join(' | ')} |`);
    L.push(`|---|${s.poses.poses.map(() => '---').join('|')}|`);
    for (const k of mk) L.push(`| ${k} | ${s.poses.poses.map((/** @type {any} */ x) => (x.moduleCpu[k] === null ? '–' : Math.round(1000 * x.moduleCpu[k]))).join(' | ')} |`);
  }
  if (s.sweep) {
    L.push('\n## Real toggles (controller spring at 60 Hz; GPU = throughput at the trajectory poses, every 5th frame)\n');
    L.push('| direction | moving frames | GPU settled | GPU moving mean | p90 | max (at p, frame) | sync wall moving med | isolated stage sum | CPU mean |');
    L.push('|---|---|---|---|---|---|---|---|---|');
    for (const [k, v] of Object.entries(s.sweep)) {
      const x = /** @type {any} */ (v);
      if (x.error || !x.gpuTransition) continue;
      L.push(`| ${k} | ${x.transitionFrames} (${f(x.transitionSeconds)} s) | ${f(x.gpuSettled.med)} | ${f(x.gpuTransition.mean)} | ${f(x.gpuTransition.p90)} | ${f(x.peak.ms)} (p ${f(x.peak.p)}, #${x.peak.i}) | ${f(x.syncWallTransition.med)} | ${f(x.stagesTransition.sumTimer)} | ${f(x.cpuTransition.mean)} |`);
    }
    for (const [k, v] of Object.entries(s.sweep)) {
      const x = /** @type {any} */ (v);
      if (!x.stagesTransition) continue;
      const top = Object.entries(x.stagesTransition.timer).filter(([a]) => a !== '(empty)').sort((a, b) => Number(b[1]) - Number(a[1])).slice(0, 10);
      L.push(`\n${k} — stages over transition frames (ms): ${top.map(([a, b]) => `${a} ${f(b)}`).join(' · ')}`);
    }
  }
  if (s.live) {
    L.push('\n## Live rAF (app loop)\n');
    L.push('| mode | phase | rAF interval med | p90 | p99 | fps | long frames | CPU med | CPU p90 | timer GPU med (pipelined) |');
    L.push('|---|---|---|---|---|---|---|---|---|---|');
    for (const [mode, ph] of Object.entries(s.live)) {
      for (const [k, v] of Object.entries(/** @type {any} */ (ph))) {
        const x = /** @type {any} */ (v);
        L.push(`| ${mode} | ${k}${x.contended ? '*' : ''} | ${f(x.rafInterval.med)} | ${f(x.rafInterval.p90)} | ${f(x.p99Interval)} | ${f(x.fps)} | ${x.longFrames}/${x.framesMeasured} | ${f(x.cpu.med)} | ${f(x.cpu.p90)} | ${f(x.gpuTimerPipelined.med)} |`);
      }
    }
  }
  if (s.modules) {
    L.push('\n## Per-module GPU cost (baseline − ?without=module, paired rounds)\n');
    L.push(`| module | ${pairPoses.map((p) => `p ${p}`).join(' | ')} | CPU update med |`);
    L.push(`|---|${pairPoses.map(() => '---').join('|')}|---|`);
    for (const [m, v] of Object.entries(s.modules.modules)) {
      const x = /** @type {any} */ (v);
      if (x.error) L.push(`| ${m} | ${x.error} |`);
      else L.push(`| ${m}${x.clean === false ? '*' : ''} | ${pairPoses.map((p) => `${f(x.gpuCost[p])} (${f(-x.poses[p].dMax)}…${f(-x.poses[p].dMin)})`).join(' | ')} | ${x.cpuUpdateMed === null ? '–' : Math.round(1000 * x.cpuUpdateMed) + ' µs'} |`);
    }
  }
  if (s.variants) {
    L.push('\n## Background variants (?use=…)\n');
    for (const [v, x0] of Object.entries(s.variants)) {
      const x = /** @type {any} */ (x0);
      if (x.status !== 'renders') {
        L.push(`- **${v}**: ${x.status}`);
        continue;
      }
      L.push(`- **${v}** Δ vs silk (GPU ms): ${pairPoses.map((p) => `p${p} ${f(x.vsSilk[p].delta)}`).join(' · ')}; whole: ${pairPoses.map((p) => `p${p} ${f(x.whole[p].gpu.med)}`).join(' · ')}`);
      for (const p of pairPoses) {
        const st = x.stages[p].timer;
        L.push(`  - p${p}: ${Object.entries(st).filter(([k]) => /bg|silk/.test(k)).map(([k, ms]) => `${k} ${f(ms)}`).join(' · ')} · module CPU ${f(x.whole[p].moduleCpu)} ms`);
      }
    }
  }
  if (s.experiments) {
    L.push('\n## Experiments (Δ GPU ms vs baseline; negative = saving)\n');
    L.push(`| experiment | ${pairPoses.map((p) => `p ${p}`).join(' | ')} |`);
    L.push(`|---|${pairPoses.map(() => '---').join('|')}|`);
    for (const [k, v] of Object.entries(s.experiments)) {
      const x = /** @type {any} */ (v);
      if (x.error) L.push(`| ${k} | ${x.error} |`);
      else L.push(`| ${k}${x.clean === false ? '*' : ''} | ${pairPoses.map((p) => f(x.delta[p])).join(' | ')} |`);
    }
  }
  L.push('\n\\* = another headless Chrome (other agents\' captures) shared the GPU during that unit even after 3 attempts: treat as noisy.');
  if (s.objects) {
    L.push('\n## Objects inside the layer passes (isolated pass time: copy + object − copy only; GPU ms)\n');
    for (const [sc, byPose] of Object.entries(s.objects)) {
      if (/** @type {any} */ (byPose).error) continue;
      const poses = Object.keys(/** @type {any} */ (byPose));
      const keys = Object.keys(/** @type {any} */ (byPose)[poses[0]]).filter((k) => k !== 'clean');
      L.push(`| ${sc} | ${poses.map((p) => `p ${p}`).join(' | ')} |`);
      L.push(`|---|${poses.map(() => '---').join('|')}|`);
      for (const k of keys) L.push(`| ${k} | ${poses.map((p) => f(/** @type {any} */ (byPose)[p][k])).join(' | ')} |`);
      L.push('');
    }
  }
  if (s.silkfeatures) {
    L.push('\n## Silk features (Δ of the isolated bg pass when compiled out; negative = saving)\n');
    for (const [k, v] of Object.entries(s.silkfeatures)) {
      const x = /** @type {any} */ (v);
      L.push(`- ${k}${x.clean === false ? '*' : ''}: ${x.error ? x.error : Object.entries(x.delta).map(([p, d]) => `p${p} ${f(d)}`).join(' · ')}`);
    }
  }
  const errs = Object.entries(rep.pageErrors).filter(([, v]) => /** @type {any[]} */ (v).length > 0);
  L.push(`\n## Page errors: ${errs.length === 0 ? 'none' : ''}`);
  for (const [k, v] of errs) L.push(`- ${k}: ${/** @type {string[]} */ (v).slice(0, 5).join(' | ')}`);
  return L.join('\n');
}

// ------------------------------------------------------------------------------------------ main
if (args.render) {
  const dir = path.resolve(ROOT, String(args.render));
  const rj = JSON.parse(readFileSync(path.join(dir, 'report.json'), 'utf8'));
  const md = markdown(rj);
  writeFileSync(path.join(dir, 'report.md'), md);
  console.log(md);
  process.exit(0);
}
/** @type {any} */
const report = { meta: { date: new Date().toISOString(), size: SIZE, dpr: DPR, frames: FRAMES, rounds: ROUNDS, suites }, suites: {}, pageErrors };
const t00 = Date.now();
const watchdog = setTimeout(() => {
  log('[perf] watchdog: giving up after 45 min');
  void cleanup().then(() => process.exit(2));
}, 45 * 60 * 1000);
try {
  server = await startServer();
  browser = await launchBrowser();
  const P = await base();
  report.meta.renderer = P.info.renderer;
  report.meta.timerQuery = P.info.timerQuery;
  report.meta.buffer = `${P.info.size.pixelWidth}x${P.info.size.pixelHeight}`;
  log(`[perf] ${P.info.renderer} · timer ${P.info.timerQuery} · ${report.meta.buffer}`);
  for (const name of suites) {
    const before = await waitQuiet({ maxMs: QUIET_WAIT, mine: 1, util: true, log });
    const t0 = Date.now();
    log(`[perf] suite ${name} …`);
    try {
      const res = await SUITES[name]();
      res.env = { before, after: { others: Math.max(0, headlessChromes() - 1), gpuUtil: await sampleGpuUtilisation(300) }, seconds: Math.round((Date.now() - t0) / 100) / 10 };
      report.suites[name] = res;
      writeFileSync(path.join(outDir, `${name}.json`), JSON.stringify(res, null, 2));
    } catch (e) {
      report.suites[name] = { error: String(/** @type {any} */ (e)?.stack ?? e) };
      log(`[perf] suite ${name} failed: ${/** @type {any} */ (e)?.stack ?? e}`);
    }
  }
} catch (e) {
  report.fatal = String(/** @type {any} */ (e)?.stack ?? e);
  log(`[perf] fatal: ${report.fatal}`);
} finally {
  clearTimeout(watchdog);
  await basePage?.close();
  await cleanup();
}
report.meta.seconds = Math.round((Date.now() - t00) / 1000);
report.meta.blocks = totalBlocks;
report.meta.contendedBlocks = contendedBlocks;
writeFileSync(path.join(outDir, 'report.json'), JSON.stringify(report, null, 2));
const md = markdown(report);
writeFileSync(path.join(outDir, 'report.md'), md);
console.log(md);
const anyErr = Object.values(pageErrors).some((v) => v.length > 0) || !!report.fatal;
process.exit(anyErr ? 1 : 0);