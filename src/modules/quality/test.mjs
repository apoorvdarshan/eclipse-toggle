#!/usr/bin/env node
/**
 * Quality module test — node src/modules/quality/test.mjs [--solo a,b] [--quick] [--verbose]
 *
 *  1. Unit (Node, via Vite's SSR loader, deterministic): renderer classifier, DPR caps, and the adaptive controller
 *     driven by synthetic vsync-quantised frame timings (overload, rate-limited rAF, 48 Hz display, 120 Hz recovery,
 *     transition stutter, hitches, noisy load) — checks convergence and that changes stay bounded (no oscillation).
 *  2. Live (headless Chrome via playwright-core, temporary profile, live mode with ?stats): stability + HUD, idle
 *     frame skipping and instant wake, repeated resizes (memory must stay flat), WEBGL_lose_context loss/restore
 *     cycles, visibility pause/resume, adaptation under a synthetic GPU load (timer path and sync-probe path),
 *     forced tier (?q=low) and capture mode (core defaults untouched).
 * Writes .shots/quality/test/report.json + screenshots; prints a summary; exit code 1 if any check fails.
 *
 *  --audit  (instead of the tests) per-module GPU cost at 2560×1600: real per-frame work from sync probes
 *           (frame start → GPU idle), at rest (p 0) and held at totality (p 0.47), vs the brief's budgets.
 *           → .shots/quality/audit/audit.json
 */
import { createServer } from 'vite';
import { chromium } from 'playwright-core';
import { mkdirSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const outDir = path.join(root, '.shots', 'quality', 'test');
const argv = process.argv.slice(2);
const arg = (k) => {
  const i = argv.indexOf(`--${k}`);
  if (i < 0) return undefined;
  const v = argv[i + 1];
  return v === undefined || v.startsWith('--') ? true : v;
};
const QUICK = !!arg('quick');
const UNIT_ONLY = !!arg('unit');
const AUDIT = !!arg('audit');
const VERBOSE = !!arg('verbose');
const SOLO = typeof arg('solo') === 'string' ? arg('solo') : '';

const CHROME_ARGS = [
  '--ignore-gpu-blocklist',
  '--enable-unsafe-swiftshader',
  '--disable-background-timer-throttling',
  '--disable-renderer-backgrounding',
  '--disable-backgrounding-occluded-windows',
  '--mute-audio',
  '--hide-scrollbars',
  '--js-flags=--expose-gc',
  '--enable-precise-memory-info',
];

const report = { startedAt: new Date().toISOString(), checks: [], unit: {}, live: {}, errors: [] };
const check = (name, ok, detail) => {
  report.checks.push({ name, ok: !!ok, detail });
  const line = `${ok ? 'PASS' : 'FAIL'}  ${name}${detail !== undefined ? `  — ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`;
  console.log(line);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const r2 = (x) => Math.round(x * 100) / 100;

// ------------------------------------------------------------------------------------------------------------
// 1. Unit tests
// ------------------------------------------------------------------------------------------------------------
function mulberry32(a) {
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const median = (a) => {
  const s = [...a].sort((x, y) => x - y);
  return s[Math.floor((s.length - 1) / 2)];
};
/** Frame cost (ms) of a rung: pixel-bound part ∝ dpr², silk share ∝ bgScale², bloom ≈ 1.2 ms. */
const costModel = (base) => (r) => (base * r.dpr * r.dpr) / 4 * (0.72 + 0.28 * r.bgScale * r.bgScale) + (r.bloom ? 1.2 : 0);

function simulate(A, o) {
  const ladder = new A.Ladder();
  ladder.configure(o.cap ?? 2, o.native ?? 2, o.bg ?? 1, o.bloom ?? true);
  const ctl = new A.AdaptiveController(ladder, o.cfg ?? {});
  const rnd = mulberry32(o.seed ?? 7);
  const refresh = o.refreshMs ?? 1000 / 60;
  const log = [];
  let wall = 0;
  let probeLeft = 0;
  let probeWork = [];
  let probes = 0;
  const visits = new Map();
  const record = (d) => {
    if (!d) return;
    log.push({ wall: r2(wall), ...d });
    visits.set(ladder.key(), (visits.get(ladder.key()) ?? 0) + 1);
  };
  while (wall < o.seconds) {
    const busy = o.busy ? o.busy(wall) : false;
    const work = o.cost(ladder.rung(), wall, busy) * (0.97 + rnd() * 0.06);
    // vsync-quantised: a frame needing `work` ms is shown at the next vsync tick (pipelined, interval ≥ refresh)
    let interval = Math.max(1, Math.ceil(work / refresh - 0.02)) * refresh;
    if (o.rateLimitMs) interval = Math.max(1, Math.ceil(interval / o.rateLimitMs - 0.02)) * o.rateLimitMs;
    interval += (rnd() - 0.5) * (o.jitter ?? 0.4);
    if (o.hitch && o.hitch(wall, rnd)) interval += 150 + rnd() * 150;
    if (ctl.probeRequest && probeLeft === 0) {
      probeLeft = ctl.cfg.probeFrames;
      probeWork = [];
      probes++;
    }
    if (probeLeft > 0) {
      probeLeft--;
      if (probeLeft < ctl.cfg.probeFrames - 2) probeWork.push(work + 0.6);
      if (probeLeft === 0) record(ctl.probeResult({ workMs: median(probeWork), cpuMs: 0.6 }));
      wall += Math.max(interval, work + 0.6) / 1000;
      continue;
    }
    record(ctl.sample({ intervalMs: interval, gpuMs: o.gpuTimer ? work : undefined, busy }));
    wall += interval / 1000;
  }
  const lastChange = log.length ? log[log.length - 1].wall : 0;
  return { changes: log.length, lastChange, final: ladder.label(), index: ladder.index, depth: ladder.depth, probes, rateLimitMs: r2(ctl.rateLimitMs), notes: ctl.notes, log, maxVisits: Math.max(0, ...visits.values()) };
}

async function unitTests(server) {
  const T = await server.ssrLoadModule('/src/modules/quality/tiers.ts');
  const A = await server.ssrLoadModule('/src/modules/quality/adaptive.ts');

  // Renderer classifier
  const table = [
    ['ANGLE (Apple, ANGLE Metal Renderer: Apple M1 Pro, Unspecified Version)', 'high'],
    ['ANGLE (Apple, ANGLE Metal Renderer: Apple M4, Unspecified Version)', 'high'],
    ['Apple GPU', 'high'],
    ['Apple M1, or similar', 'high'],
    ['ANGLE (NVIDIA, NVIDIA GeForce RTX 3080 Direct3D11 vs_5_0 ps_5_0, D3D11)', 'high'],
    ['ANGLE (NVIDIA, NVIDIA GeForce MX250 Direct3D11 vs_5_0 ps_5_0, D3D11)', 'medium'],
    ['ANGLE (NVIDIA, NVIDIA GeForce GTX 660 Direct3D11 vs_5_0 ps_5_0, D3D11)', 'medium'],
    ['ANGLE (Intel, Intel(R) UHD Graphics 620 Direct3D11 vs_5_0 ps_5_0, D3D11)', 'low'],
    ['Intel(R) HD Graphics 400, or similar', 'low'],
    ['ANGLE (Intel, Intel(R) Iris(R) Xe Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)', 'medium'],
    ['ANGLE (Intel Inc., Intel(R) Iris(TM) Plus Graphics 655, OpenGL 4.1)', 'medium'],
    ['ANGLE (Intel, Intel(R) Arc(TM) A770 Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)', 'high'],
    ['ANGLE (AMD, AMD Radeon RX 6800 XT Direct3D11 vs_5_0 ps_5_0, D3D11)', 'high'],
    ['ANGLE (AMD, AMD Radeon(TM) Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)', 'medium'],
    ['AMD Radeon Pro 5500M OpenGL Engine', 'high'],
    ['Adreno (TM) 740', 'high'],
    ['Adreno (TM) 650', 'medium'],
    ['Adreno (TM) 610', 'low'],
    ['Mali-G78 MC24', 'medium'],
    ['Mali-G52 MC2', 'low'],
    ['Mali-G715-Immortalis MC11', 'high'],
    ['PowerVR Rogue GE8320', 'low'],
    ['ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)', 'software'],
    ['', 'unknown'],
  ];
  const wrong = table.filter(([s, want]) => T.classifyRenderer(s).cls !== want).map(([s, want]) => `${s || '(empty)'} → ${T.classifyRenderer(s).cls} (want ${want})`);
  check('unit: renderer classifier', wrong.length === 0, wrong.length ? wrong : `${table.length} renderer strings`);

  const caps = [
    [['high', 2, 1440, 900, false], 2, '1440×900 @2'],
    [['medium', 2, 1440, 900, false], 1.5, 'medium 1440×900 @2'],
    [['low', 2, 1440, 900, false], 1, 'low 1440×900 @2'],
    [['high', 2, 2560, 1440, false], 1.5, '5K display: pixel budget'],
    [['high', 4, 720, 450, false], 3, '200% zoom on a 2× laptop stays crisp'],
    [['high', 3, 390, 844, true], 2, 'phone: mobile cap 2'],
    [['high', 1.25, 1536, 864, false], 1.25, 'Windows 125%: native 1:1'],
    [['low', 0.8, 1800, 1100, false], 0.8, 'zoomed out: native < 1 kept'],
  ];
  const capBad = caps.filter(([a, want]) => T.dprCap(...a) !== want).map(([a, want, n]) => `${n}: ${T.dprCap(...a)} (want ${want})`);
  check('unit: DPR cap (pixel budget, mobile cap, zoom)', capBad.length === 0, capBad.length ? capBad : caps.map(([, w, n]) => `${n} → ${w}`).join('; '));

  const hints = (o) => ({ renderer: '', dpr: 2, cssWidth: 1440, cssHeight: 900, screenWidth: 1440, screenHeight: 900, cores: 8, memoryGB: 8, mobile: false, ...o });
  const tiers = [
    [hints({ renderer: 'ANGLE (Apple, ANGLE Metal Renderer: Apple M2, Unspecified Version)' }), 'high'],
    [hints({ renderer: 'Mali-G78 MC24', mobile: true, memoryGB: 8 }), 'medium'],
    [hints({ renderer: 'Adreno (TM) 740', mobile: true, memoryGB: 4 }), 'medium'],
    [hints({ renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 4070 Direct3D11 vs_5_0 ps_5_0, D3D11)', memoryGB: 2 }), 'low'],
    [hints({ renderer: '', cores: 4, memoryGB: null }), 'medium'],
    [hints({ renderer: '', cores: 12, memoryGB: 8 }), 'high'],
    [hints({ renderer: '', cores: 12, memoryGB: 8, dpr: 1, screenWidth: 1366, screenHeight: 768 }), 'medium'],
    [hints({ renderer: 'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)), SwiftShader driver)' }), 'low'],
  ];
  const tierBad = tiers.filter(([h, want]) => T.detectTier(h).tier !== want).map(([h, want]) => `${h.renderer || 'unknown'}: ${T.detectTier(h).tier} (want ${want})`);
  check('unit: detectTier hints (memory/cores/mobile)', tierBad.length === 0, tierBad.length ? tierBad : `${tiers.length} cases`);

  // Ladder
  const L = new A.Ladder();
  L.configure(2, 2, 1, true);
  const rungs = [];
  do rungs.push(L.label());
  while (L.down());
  check('unit: ladder order (spec: DPR −0.25 to 1, then bg 0.75, then bloom off)', rungs.join(' > ') === 'dpr 2 > dpr 1.75 > dpr 1.5 > dpr 1.25 > dpr 1 > dpr 1 · bg 0.75 > dpr 1 · bg 0.75 · no bloom > dpr 1 · bg 0.5 · no bloom', rungs.join(' > '));

  // Adaptive controller scenarios
  const S = {};
  S.fast60 = simulate(A, { seconds: 120, cost: costModel(6) });
  check('unit: fast device @60 Hz → no changes', S.fast60.changes === 0, `${S.fast60.changes} changes, ${S.fast60.final}`);

  S.fast60timer = simulate(A, { seconds: 120, cost: costModel(6), gpuTimer: true });
  check('unit: fast device @60 Hz (GPU timer) → no changes', S.fast60timer.changes === 0, `${S.fast60timer.changes} changes, ${S.fast60timer.final}`);

  S.heavyProbe = simulate(A, { seconds: 120, cost: costModel(26) });
  check(
    'unit: overloaded (27 ms) @60 Hz, sync probes → converges to 60 fps, then stable',
    S.heavyProbe.changes >= 1 && S.heavyProbe.changes <= 3 && S.heavyProbe.lastChange < 30 && costModel(26)(dprRung(S.heavyProbe.final)) < 16.7,
    `${S.heavyProbe.changes} changes (last at ${S.heavyProbe.lastChange}s), final ${S.heavyProbe.final}, ${S.heavyProbe.probes} probes`,
  );

  S.heavyTimer = simulate(A, { seconds: 120, cost: costModel(26), gpuTimer: true });
  check(
    'unit: overloaded (27 ms) @60 Hz, GPU timer → converges, then stable',
    S.heavyTimer.changes >= 1 && S.heavyTimer.changes <= 3 && S.heavyTimer.lastChange < 30,
    `${S.heavyTimer.changes} changes (last at ${S.heavyTimer.lastChange}s), final ${S.heavyTimer.final}`,
  );

  S.energySaver = simulate(A, { seconds: 90, cost: costModel(6), rateLimitMs: 1000 / 30 });
  check(
    'unit: rAF rate-limited to 30 fps (energy saver), cheap frames → never degrades',
    S.energySaver.changes === 0 && S.energySaver.rateLimitMs > 30,
    `${S.energySaver.changes} changes, learned rate limit ${S.energySaver.rateLimitMs} ms, ${S.energySaver.probes} probe(s)`,
  );

  S.display48 = simulate(A, { seconds: 90, cost: costModel(6), refreshMs: 1000 / 48 });
  check('unit: 48 Hz display → never degrades', S.display48.changes === 0, `${S.display48.changes} changes, rate limit ${S.display48.rateLimitMs} ms`);

  S.recover120 = simulate(A, { seconds: 220, refreshMs: 1000 / 120, cost: (r, t) => costModel(6)(r) + (t > 20 && t < 40 ? 20 : 0) });
  check(
    'unit: 120 Hz, 20 s of background load → steps down, then recovers to the top rung',
    S.recover120.changes >= 2 && S.recover120.index === 0,
    `${S.recover120.changes} changes, final ${S.recover120.final} (index ${S.recover120.index})`,
  );

  const transitionBusy = (t) => t % 6 > 3 && t % 6 < 4.4;
  S.transition = simulate(A, { seconds: 240, gpuTimer: true, busy: transitionBusy, cost: (r, t, busy) => (busy ? costModel(24)(r) : costModel(6)(r)) });
  check(
    'unit: stutter only during transitions → steps down until transitions are smooth, bounded retries',
    S.transition.changes >= 1 && S.transition.changes <= 9 && S.transition.maxVisits <= 4 && costModel(24)(dprRung(S.transition.final)) < 16.7 + 1.5,
    `${S.transition.changes} changes, final ${S.transition.final}, max visits per rung ${S.transition.maxVisits}`,
  );

  S.hitches = simulate(A, { seconds: 120, cost: costModel(6), hitch: (t, rnd) => rnd() < 0.006 });
  check('unit: random hitches (GC / shader compile) → no changes', S.hitches.changes === 0, `${S.hitches.changes} changes`);

  // Noisy, non-stationary load (a background job switching on and off): the controller may follow it for a while,
  // but every rung that fails is retried with exponential back-off and at most 3 times ⇒ it must settle for good.
  S.noisy = simulate(A, {
    seconds: 1500,
    gpuTimer: false,
    seed: 11,
    cost: (r, t) => costModel(13)(r) + (Math.sin(t * 0.21) + Math.sin(t * 0.077) > 1.1 ? 9 : 0),
  });
  const lateNoisy = S.noisy.log.filter((d) => d.wall > 900).length;
  check(
    'unit: on/off background load for 25 min → follows it with back-off, then settles (no oscillation)',
    S.noisy.changes <= 1 + 2 * 3 * 3 && lateNoisy === 0,
    `${S.noisy.changes} changes (last at ${S.noisy.lastChange}s), none after 900 s: ${lateNoisy === 0}, final ${S.noisy.final}`,
  );

  // Borderline flip-flop: rung above passes the probe at rest but fails right after → failure memory stops it.
  S.flipflop = simulate(A, {
    seconds: 400,
    cost: (r) => (r.dpr >= 2 ? 17.5 : r.dpr >= 1.75 ? 10.4 : 8),
  });
  check(
    'unit: rung that keeps failing after a probe → retried at most 3× (exponential back-off)',
    S.flipflop.changes <= 1 + 2 * 3 && S.flipflop.lastChange < 300,
    `${S.flipflop.changes} changes, last at ${S.flipflop.lastChange}s, final ${S.flipflop.final}`,
  );

  report.unit = Object.fromEntries(Object.entries(S).map(([k, v]) => [k, { changes: v.changes, lastChange: v.lastChange, final: v.final, probes: v.probes, rateLimitMs: v.rateLimitMs, decisions: v.log.slice(0, 24).map((d) => `${d.wall}s ${d.kind}×${d.steps} ${d.reason}: ${d.from} → ${d.to} (iv ${d.ema}, work ${d.work})`), notes: v.notes.slice(-4) }]));
}
function dprRung(label) {
  const m = label.match(/dpr ([\d.]+)/);
  return { dpr: m ? Number(m[1]) : 1, bgScale: /bg 0\.5/.test(label) ? 0.5 : /bg 0\.75/.test(label) ? 0.75 : 1, bloom: !/no bloom/.test(label) };
}

// ------------------------------------------------------------------------------------------------------------
// 2. Live tests
// ------------------------------------------------------------------------------------------------------------
let browser;
let baseUrl = '';

async function openPage(query, { width = 1280, height = 800, dpr = 2, scheme = 'dark' } = {}) {
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: dpr, colorScheme: scheme, reducedMotion: 'no-preference' });
  const page = await context.newPage();
  const log = { errors: [], warnings: [], info: [] };
  page.on('console', (m) => {
    const t = m.type();
    const x = m.text();
    if (t === 'error') log.errors.push(x);
    else if (t === 'warning') log.warnings.push(x);
    else if (x.includes('[eclipse:quality]')) log.info.push(x);
    if (VERBOSE) console.error(`  [page:${t}] ${x}`);
  });
  page.on('pageerror', (e) => log.errors.push(`pageerror: ${e.stack || e.message}`));
  await page.route('**/favicon.ico', (r) => r.fulfill({ status: 204, body: '' }));
  const q = new URLSearchParams(query);
  if (SOLO) q.set('solo', SOLO);
  await page.goto(`${baseUrl}?${q.toString()}`, { waitUntil: 'load', timeout: 60000 });
  await page.waitForFunction(() => window.__app && window.__app.ready === true, null, { timeout: 90000 });
  return { context, page, log };
}
const qstats = (page) => page.evaluate(() => window.__app.ctx.modules.get('quality')?.stats?.() ?? null);
const frameNo = (page) => page.evaluate(() => window.__app.app.frameNo);
const rafs = (page, n = 2) => page.evaluate((k) => new Promise((res) => { let i = 0; const f = () => (++i >= k ? res() : requestAnimationFrame(f)); requestAnimationFrame(f); }), n);
const memory = (page) =>
  page.evaluate(() => {
    if (window.gc) window.gc();
    const i = window.__app.ctx.renderer.info;
    return { geometries: i.memory.geometries, textures: i.memory.textures, programs: i.programs ? i.programs.length : 0, heapMB: performance.memory ? Math.round((performance.memory.usedJSHeapSize / 1048576) * 10) / 10 : -1 };
  });
async function fpsOver(page, ms) {
  const a = await frameNo(page);
  const t0 = Date.now();
  await sleep(ms);
  const b = await frameNo(page);
  return r2(((b - a) * 1000) / (Date.now() - t0));
}
function meanLuma(file) {
  const r = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-i', file, '-vf', 'scale=96:-2,format=gray', '-f', 'rawvideo', '-'], { maxBuffer: 1 << 24 });
  const b = r.stdout;
  if (!b || !b.length) return -1;
  let s = 0;
  for (const v of b) s += v;
  return r2(s / b.length);
}
const qualityErrors = (log) => log.errors.filter((e) => /quality/i.test(e));
const hudCrop = (h) => ({ x: 0, y: h - 250, width: 300, height: 250 });

async function liveStability() {
  const W = 1280;
  const H = 800;
  const { context, page, log } = await openPage('stats&qidle=3', { width: W, height: H });
  const out = {};
  await sleep(2500);
  out.fps = await fpsOver(page, 1500);
  let s = await qstats(page);
  out.initial = { tier: s.tier, detected: s.detected, gpuClass: s.gpuClass, renderer: s.renderer, quality: s.quality, gpuTimer: s.gpuTimer, adaptive: s.adaptive };
  check('live: quality module loaded, adaptive, tier detected from the renderer', s && s.adaptive && s.managed, `${s.renderer} → ${s.detected} (${s.reasons.join(', ')}); dpr ${s.quality.dpr}/${s.quality.maxDpr}; GPU timer ${s.gpuTimer ? 'yes' : 'no'}`);
  check('live: renders continuously', out.fps > 20, `${out.fps} fps (headless Chrome, ${W}×${H} @2)`);
  const hudText = await page.evaluate(() => document.querySelector('.eq-hud')?.innerText ?? '');
  check('live: ?stats HUD present with live numbers', /fps/i.test(hudText) && /calls/i.test(hudText) && !/^--/.test(hudText.trim()), hudText.replace(/\s+/g, ' ').slice(0, 160));
  await page.screenshot({ path: path.join(outDir, 'live-hud-dark.png'), clip: hudCrop(H) });
  await page.screenshot({ path: path.join(outDir, 'live-dark.png') });

  // Idle: no input since load → after qidle=3 s at rest, frameSkip must be on.
  await sleep(2600);
  s = await qstats(page);
  out.idle = { frameSkip: s.frameSkip, idle: s.idle, fps: await fpsOver(page, 1200) };
  check('live: idle at rest → frameSkip ≥ 1 (~30 fps)', s.frameSkip >= 1 && s.idle, `frameSkip ${s.frameSkip}, ${out.idle.fps} fps while idle`);
  await page.mouse.move(W * 0.3, H * 0.4);
  const skipAfterMove = await page.evaluate(() => window.__app.ctx.loop.frameSkip);
  out.wakeFps = await fpsOver(page, 1000);
  check('live: pointer input restores full rate instantly', skipAfterMove === 0, `frameSkip ${skipAfterMove} right after the event, ${out.wakeFps} fps after`);

  // Toggle: transition at full rate, then idle again.
  await page.evaluate(() => window.__app.toggle('test'));
  await sleep(120);
  const skipInTransition = await page.evaluate(() => window.__app.ctx.loop.frameSkip);
  check('live: transition runs at full rate', skipInTransition === 0, `frameSkip ${skipInTransition} during the transition`);
  await sleep(2400);
  await page.screenshot({ path: path.join(outDir, 'live-hud-light.png'), clip: hudCrop(H) });
  await page.screenshot({ path: path.join(outDir, 'live-light.png') });
  await sleep(3800);
  s = await qstats(page);
  check('live: idle again after the transition settles', s.frameSkip >= 1, `frameSkip ${s.frameSkip}`);
  out.final = { quality: s.quality, changes: s.controller.changes, decisions: s.decisions, ema: s.controller.ema, vsync: s.controller.vsyncMs, gpuMs: s.gpuMs, cpuMs: r2(s.cpuMs), calls: s.calls, triangles: s.triangles };
  out.timer = { supported: s.gpuTimer, trust: s.timerTrust, timerMs: r2(s.gpuMs), lastProbe: s.lastProbe };
  check('live: timer query validated against a sync probe (trust decided)', !s.gpuTimer || s.timerTrust !== 'unknown', `timer ${s.gpuTimer ? `${r2(s.gpuMs)} ms → ${s.timerTrust}` : 'unsupported'}; probe work ${s.lastProbe ? r2(s.lastProbe.workMs) : 'n/a'} ms; ${s.controller.ema} ms interval`);
  check('live: no quality oscillation on this machine', s.controller.changes <= 2, `${s.controller.changes} changes; interval EMA ${s.controller.ema} ms; GPU ${r2(s.gpuMs)} ms`);
  check('live: no quality-module errors', qualityErrors(log).length === 0, qualityErrors(log).slice(0, 3));
  out.otherErrors = log.errors.filter((e) => !/quality/i.test(e)).slice(0, 5);
  out.warnings = log.warnings.slice(0, 5);
  out.qualityLog = log.info.slice(0, 10);
  await context.close();
  return out;
}

async function liveResizeAndContext() {
  const W = 1280;
  const H = 800;
  const { context, page, log } = await openPage('stats&qidle=0', { width: W, height: H });
  const out = {};
  await sleep(2000);
  const m0 = await memory(page);
  const s0 = await qstats(page);
  out.baseline = m0;

  const sizes = [[960, 640], [1600, 1000], [390, 844], [2560, 1440], [1440, 900], [800, 1200], [1920, 1080], [1280, 800]];
  let capAt5k = null;
  const emits0 = s0.emits;
  const n = QUICK ? 16 : 40;
  for (let i = 0; i < n; i++) {
    const [w, h] = sizes[i % sizes.length];
    await page.setViewportSize({ width: w, height: h });
    await rafs(page, 2);
    if (w === 2560 && capAt5k === null) {
      await rafs(page, 2);
      const s = await qstats(page);
      const size = await page.evaluate(() => ({ ...window.__app.ctx.size }));
      capAt5k = { cap: s.cap, dpr: s.quality.dpr, pixels: `${size.pixelWidth}×${size.pixelHeight}` };
    }
    await sleep(40);
  }
  await page.setViewportSize({ width: W, height: H });
  await rafs(page, 4);
  await sleep(1500);
  const m1 = await memory(page);
  const s1 = await qstats(page);
  const size = await page.evaluate(() => ({ ...window.__app.ctx.size }));
  out.afterResize = { memory: m1, size, emits: s1.emits - emits0, capAt5k };
  check('live: 5K-class viewport (2560×1440 @2) starts at the pixel-budget DPR', capAt5k && capAt5k.cap === 1.5, capAt5k);
  check('live: back to 1280×800 → full DPR again', s1.quality.dpr === 2 && size.pixelWidth === 2560 && size.pixelHeight === 1600, `dpr ${s1.quality.dpr}, buffer ${size.pixelWidth}×${size.pixelHeight}`);
  // (no growth: render targets re-created by a resize are only allocated again when first used — e.g. the post
  // passes that run mid-transition, which the boot warm-up had initialised — so the count may drop)
  check(`live: ${n} resizes → GPU resources flat`, m1.textures <= m0.textures && m1.geometries === m0.geometries && m1.programs === m0.programs, `textures ${m0.textures}→${m1.textures}, geometries ${m0.geometries}→${m1.geometries}, programs ${m0.programs}→${m1.programs}`);
  check(`live: ${n} resizes → JS heap flat`, m0.heapMB < 0 || m1.heapMB - m0.heapMB < 4, `heap ${m0.heapMB} → ${m1.heapMB} MB`);
  check('live: quality re-evaluated per resize without runaway emits', s1.emits - emits0 <= n * 2, `${s1.emits - emits0} 'quality' emits for ${n} resizes`);

  // Context loss / restore cycles
  const before = path.join(outDir, 'context-before.png');
  await page.screenshot({ path: before });
  const lumaBefore = meanLuma(before);
  const cycles = [];
  for (let c = 0; c < 3; c++) {
    const f0 = await frameNo(page);
    await page.evaluate(() => {
      window.__qtLose = window.__app.ctx.renderer.getContext().getExtension('WEBGL_lose_context');
      window.__qtLose.loseContext();
    });
    await sleep(700);
    const lost = await page.evaluate(() => window.__app.ctx.renderer.getContext().isContextLost());
    const f1 = await frameNo(page);
    const sLost = await qstats(page);
    await page.evaluate(() => window.__qtLose.restoreContext());
    await sleep(2200);
    const f2 = await frameNo(page);
    const sBack = await qstats(page);
    const mem = await memory(page);
    cycles.push({ lost, pausedFrames: f1 - f0, resumedFrames: f2 - f1, moduleSawLoss: sLost.contextLost, moduleRecovered: !sBack.contextLost, gpuTimer: sBack.gpuTimer, memory: mem });
  }
  const after = path.join(outDir, 'context-after.png');
  await page.screenshot({ path: after });
  const lumaAfter = meanLuma(after);
  out.context = { cycles, lumaBefore, lumaAfter };
  check('live: context loss pauses rendering and the module notices', cycles.every((c) => c.lost && c.pausedFrames <= 3 && c.moduleSawLoss), cycles.map((c) => `paused ${c.pausedFrames}f`).join(', '));
  check('live: context restore resumes rendering (3 cycles)', cycles.every((c) => c.resumedFrames > 20 && c.moduleRecovered), cycles.map((c) => `+${c.resumedFrames}f`).join(', '));
  check('live: image after restore matches before (not black)', lumaAfter > 3 && Math.abs(lumaAfter - lumaBefore) <= Math.max(6, lumaBefore * 0.25), `mean luma ${lumaBefore} → ${lumaAfter}`);
  const cm = cycles.map((c) => c.memory);
  check('live: memory flat across loss/restore cycles', cm.every((m) => m.textures === cm[0].textures && m.geometries === cm[0].geometries) && cm[0].textures <= m1.textures, cm.map((m) => `tex ${m.textures} geo ${m.geometries} heap ${m.heapMB}`).join(' | '));
  check('live: GPU timer state re-acquired after restore', cycles.every((c) => c.gpuTimer === s0.gpuTimer), `timer ${s0.gpuTimer ? 'available' : 'unavailable'} before and after`);

  // Visibility pause / resume (simulated)
  const setHidden = (hidden) =>
    page.evaluate((h) => {
      if (h) {
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
      } else {
        delete document.hidden;
        delete document.visibilityState;
      }
      document.dispatchEvent(new Event('visibilitychange'));
    }, hidden);
  await setHidden(true);
  const v0 = await frameNo(page);
  await sleep(600);
  const v1 = await frameNo(page);
  await setHidden(false);
  const phase = (await qstats(page)).controller.phase;
  await sleep(800);
  const v2 = await frameNo(page);
  out.visibility = { hiddenFrames: v1 - v0, resumedFrames: v2 - v1, phaseAfterVisible: phase };
  check('live: hidden → paused; visible → resumes with a fresh warm-up', v1 - v0 <= 2 && v2 - v1 > 20 && phase === 'warmup', out.visibility);

  out.errors = log.errors.slice(0, 6);
  check('live: no quality-module errors during resize/context/visibility', qualityErrors(log).length === 0, qualityErrors(log).slice(0, 3));
  await context.close();
  return out;
}

/**
 * Find a load-fixture size that makes a 2560×1600 frame cost ~26–60 ms of real work, measured with sync probes
 * (frame start → GPU idle) and the delivered frame rate — not the timer query, which over-reports on ANGLE-Metal.
 * Forced tier while measuring, so the DPR stays at 2.
 */
async function measureLoad(iter) {
  const { context, page } = await openPage(`q=high&stats&qidle=0&qload=${iter}`);
  await sleep(2000);
  const probes = [];
  for (let i = 0; i < 3; i++) probes.push(await page.evaluate(() => window.__app.ctx.modules.get('quality').probeNow()));
  const fps = await fpsOver(page, 1200);
  const s = await qstats(page);
  await context.close();
  const work = median(probes.filter(Boolean).map((p) => p.workMs));
  return { iter, work: r2(work), fps, interval: s.controller.ema, timer: r2(s.gpuMs), timerTrust: s.timerTrust };
}
async function calibrateLoad() {
  const base = await measureLoad(1);
  const steps = [base];
  let iter = 64;
  let best = null;
  for (let k = 0; k < 7; k++) {
    best = await measureLoad(iter);
    steps.push(best);
    if (VERBOSE) console.error('  calibrate', best);
    if (best.work >= 26 && best.work <= 60) break;
    const load = Math.max(0.5, best.work - base.work);
    const want = 34 - base.work;
    iter = Math.min(4096, Math.max(4, Math.round(iter * Math.min(4, Math.max(0.3, want / load)))));
  }
  return { ...best, base: base.work, steps };
}

async function liveLoad(iter, noTimer) {
  const { context, page, log } = await openPage(`stats&qidle=0&qload=${iter}${noTimer ? '&qnotimer' : ''}`);
  const samples = [];
  const total = QUICK ? 16 : 26;
  for (let t = 0; t < total; t += 2) {
    await sleep(2000);
    const s = await qstats(page);
    samples.push({ t: t + 2, label: s.label, ema: s.controller.ema, work: s.controller.work, phase: s.controller.phase });
  }
  const s = await qstats(page);
  const fps = await fpsOver(page, 1500);
  await page.screenshot({ path: path.join(outDir, `load-${noTimer ? 'probe' : 'timer'}-hud.png`), clip: hudCrop(800) });
  await context.close();
  const late = s.decisions.filter((d) => d.t > s.controller.t - 8);
  const settledMs = median(samples.slice(-4).map((x) => x.ema)); // robust to a single blip at the sampling instant
  return {
    settledMs, iter, path: noTimer ? 'sync probes' : s.gpuTimer ? `timer ${s.timerTrust} + probes` : 'sync probes (no timer ext)', timerTrust: s.timerTrust, final: s.label, quality: s.quality, changes: s.controller.changes, lateChanges: late.length, probes: s.probes, fps, ema: s.controller.ema, decisions: s.decisions.map((d) => `${d.t}s ${d.kind}×${d.steps} ${d.reason}: ${d.from} → ${d.to} (iv ${d.ema}, work ${d.work})`), samples, notes: s.notes, errors: qualityErrors(log) };
}

async function liveModes() {
  const out = {};
  {
    const { context, page, log } = await openPage('q=low&stats&qidle=0');
    await sleep(3500);
    const s = await qstats(page);
    out.forcedLow = { quality: s.quality, changes: s.controller.changes, emits: s.emits };
    check('live: ?q=low forces the low preset, no adaptation', s.quality.tier === 'low' && s.quality.bgScale === 0.75 && s.quality.bloom === false && s.quality.adaptive === false && s.controller.changes === 0 && s.quality.dpr <= 1.25, s.quality);
    check('live: ?q=low no quality errors', qualityErrors(log).length === 0, qualityErrors(log).slice(0, 2));
    await context.close();
  }
  {
    const { context, page, log } = await openPage('capture=1&stats&p=0');
    await page.evaluate(() => window.__app.render({ p: 0, t: 4 }));
    const s = await qstats(page);
    const skip = await page.evaluate(() => window.__app.ctx.loop.frameSkip);
    out.capture = { quality: s.quality, emits: s.emits, frameSkip: skip };
    const q = s.quality;
    check('live: capture mode keeps core defaults (deterministic screenshots)', q.tier === 'high' && q.maxDpr === 2 && q.dpr === 2 && q.bgScale === 1 && q.bloom === true && q.adaptive === false && s.emits === 0 && skip === 0, out.capture);
    check('live: capture no quality errors', qualityErrors(log).length === 0, qualityErrors(log).slice(0, 2));
    await context.close();
  }
  return out;
}

// ------------------------------------------------------------------------------------------------------------
// Audit (--audit): per-module cost
// ------------------------------------------------------------------------------------------------------------
async function measureScene(solo, p) {
  const q = `q=high&stats&qidle=0${solo ? `&solo=${solo}` : ''}`;
  const { context, page, log } = await openPage(q);
  if (p > 0) await page.evaluate((pp) => window.__app.ctx.api.scrub({ p: pp }), p);
  await sleep(1800);
  const probes = [];
  for (let i = 0; i < 8; i++) {
    const r = await page.evaluate(() => window.__app.ctx.modules.get('quality').probeNow());
    if (r) probes.push(r.workMs);
    await sleep(60);
  }
  const fps = await fpsOver(page, 800);
  const st = await qstats(page);
  await context.close();
  // Contention from other processes only ever adds time: the minimum is the best estimate of the scene's own cost.
  return { work: r2(Math.min(...probes)), median: r2(median(probes)), fps, timer: r2(st.gpuMs), calls: st.calls, errors: log.errors.length };
}
async function audit() {
  const budgets = { silk: 2.5, post: 2, lightplay: 1, track: 1, celestial: 1, knob: 1 };
  const out = { size: '2560×1600 (1280×800 @2)', note: 'sync-probe work = frame start → GPU idle, serialised (no overlap): an upper bound on throughput cost; machine shared with other headless captures, so ±1–2 ms noise', poses: {} };
  for (const [pose, p] of [['rest (p 0)', 0], ['totality (p 0.47)', 0.47]]) {
    const b1 = await measureScene('quality', p);
    const rows = [];
    const mods = [];
    for (const m of Object.keys(budgets)) mods.push([m, await measureScene(`quality,${m}`, p)]);
    const all = await measureScene('', p);
    const b2 = await measureScene('quality', p);
    const base = Math.min(b1.work, b2.work);
    rows.push({ module: 'core pipeline (no modules)', work: r2(base), delta: r2(base), budget: '—', fps: b1.fps, spread: `${b1.work}/${b2.work}` });
    for (const [m, r] of mods) rows.push({ module: m, work: r.work, delta: r2(r.work - base), budget: budgets[m], fps: r.fps, median: r.median, over: r.work - base > budgets[m] });
    rows.push({ module: 'full scene (all modules)', work: all.work, delta: r2(all.work - base), budget: 8, fps: all.fps, median: all.median, over: all.work > 8 });
    out.poses[pose] = rows;
    console.log(`\n${pose} — ${out.size}`);
    for (const r of rows) console.log(`  ${r.module.padEnd(28)} work ${String(r.work).padStart(6)} ms   Δ ${String(r.delta).padStart(6)} ms   budget ${String(r.budget).padStart(4)}   ${r.fps} fps${r.over ? '   ← over budget' : ''}`);
  }
  const auditDir = path.join(root, '.shots', 'quality', 'audit');
  mkdirSync(auditDir, { recursive: true });
  writeFileSync(path.join(auditDir, 'audit.json'), JSON.stringify(out, null, 2));
  console.log(`\n→ ${path.relative(root, path.join(auditDir, 'audit.json'))}`);
}

let server;
const cacheDir = path.join(root, 'node_modules', '.vite-quality-test', String(process.pid));
const port = 20000 + Math.floor(Math.random() * 20000);
try {
  if (!AUDIT) rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  server = await createServer({
    root,
    configFile: path.join(root, 'vite.config.ts'),
    cacheDir,
    logLevel: 'error',
    clearScreen: false,
    server: { host: '127.0.0.1', port, strictPort: false, hmr: false, watch: null },
  });
  await server.listen();
  baseUrl = server.resolvedUrls?.local?.[0] ?? `http://127.0.0.1:${port}/`;

  if (!AUDIT) {
    console.log('— unit —');
    await unitTests(server);
  }

  if (AUDIT) {
    browser = await chromium.launch({ channel: 'chrome', headless: true, args: CHROME_ARGS });
    await audit();
    throw Object.assign(new Error('audit only'), { skip: true });
  }
  if (UNIT_ONLY) throw Object.assign(new Error('unit only'), { skip: true });
  console.log('— live —');
  browser = await chromium.launch({ channel: 'chrome', headless: true, args: CHROME_ARGS });
  report.live.stability = await liveStability();
  report.live.resizeContext = await liveResizeAndContext();
  report.live.modes = await liveModes();
  if (!QUICK || arg('load')) {
    const cal = await calibrateLoad();
    report.live.calibration = cal;
    if (cal && cal.work >= 22) {
      const timerRun = await liveLoad(cal.iter, false);
      report.live.loadTimer = timerRun;
      check(
        `live: synthetic load (${cal.work} ms/frame @2×, probe-measured) → steps down and settles [${timerRun.path}]`,
        timerRun.changes >= 1 && timerRun.lateChanges <= 1 && timerRun.settledMs < 18 && timerRun.errors.length === 0,
        `${timerRun.changes} changes → ${timerRun.final}; settled interval ${timerRun.settledMs} ms, ${timerRun.fps} fps; ${timerRun.lateChanges} change(s) in the last 8 s`,
      );
      const probeRun = await liveLoad(cal.iter, true);
      report.live.loadProbe = probeRun;
      check(
        `live: same load with sync probes only (no timer query) → steps down and settles`,
        probeRun.changes >= 1 && probeRun.lateChanges <= 1 && probeRun.settledMs < 18 && probeRun.probes >= 1 && probeRun.errors.length === 0,
        `${probeRun.changes} changes → ${probeRun.final}; ${probeRun.probes} probe(s); settled interval ${probeRun.settledMs} ms, ${probeRun.fps} fps`,
      );
    } else check('live: load calibration reached ≥ 20 ms/frame', false, cal);
  }
} catch (err) {
  if (!err?.skip) {
    report.errors.push(String(err?.stack || err));
    check('test harness', false, String(err?.message || err));
  }
} finally {
  await browser?.close().catch(() => {});
  await server?.close().catch(() => {});
  rmSync(cacheDir, { recursive: true, force: true });
  try {
    rmdirSync(path.dirname(cacheDir)); // only succeeds when no other run is using it
  } catch {
    /* another run still active */
  }
}
const failed = report.checks.filter((c) => !c.ok);
report.summary = { passed: report.checks.length - failed.length, failed: failed.length };
if (!AUDIT) {
  writeFileSync(path.join(outDir, 'report.json'), JSON.stringify(report, null, 2));
  console.log(`\n${report.summary.passed}/${report.checks.length} checks passed → ${path.relative(root, path.join(outDir, 'report.json'))}`);
}
process.exit(failed.length ? 1 : 0);