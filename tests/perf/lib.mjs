/**
 * Node-side helpers for the Eclipse perf harness: a private Vite dev server, headless Chrome on the real GPU
 * (ANGLE → Metal on Apple Silicon; SwiftShader is refused), page setup, GPU-contention checks and statistics.
 * Never touches the user's browser: playwright-core launches the installed Chrome headless with a temporary profile.
 */
import { createServer } from 'vite';
import { chromium } from 'playwright-core';
import { rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { installPerf } from './inpage.mjs';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** Real-GPU flags. On Apple Silicon headless Chrome already picks ANGLE-Metal; these make it explicit. */
export const GPU_ARGS = [
  '--use-angle=metal',
  '--enable-gpu',
  '--ignore-gpu-blocklist',
  '--disable-background-timer-throttling',
  '--disable-renderer-backgrounding',
  '--disable-backgrounding-occluded-windows',
  '--mute-audio',
  '--hide-scrollbars',
];
/** Uncapped rAF (no vsync / frame-rate limit): rAF intervals then measure real throughput instead of 16.7 ms. */
export const UNTHROTTLED_ARGS = ['--disable-gpu-vsync', '--disable-frame-rate-limit'];

/** @typedef {{ base: string, close: () => Promise<void> }} Server */

/** Private Vite dev server (random port, own dep cache, no HMR / watcher). */
export async function startServer() {
  const cacheDir = path.join(ROOT, 'node_modules', '.vite-perf', String(process.pid));
  const port = 20000 + Math.floor(Math.random() * 20000);
  const server = await createServer({
    root: ROOT,
    configFile: path.join(ROOT, 'vite.config.ts'),
    cacheDir,
    logLevel: 'error',
    clearScreen: false,
    // Cross-origin isolation gives performance.now() 5 µs resolution instead of 100 µs (main-thread CPU per module).
    // The app loads nothing cross-origin, so COEP blocks nothing.
    server: {
      host: '127.0.0.1',
      port,
      strictPort: false,
      hmr: false,
      watch: null,
      headers: { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' },
    },
  });
  // Last resort: the dep optimizer can still be writing into the cache dir while the server closes on Ctrl-C.
  process.on('exit', () => rmSync(cacheDir, { recursive: true, force: true }));
  await server.listen();
  const base = server.resolvedUrls?.local?.[0] ?? `http://127.0.0.1:${port}/`;
  return {
    base,
    close: async () => {
      await server.close().catch(() => {});
      rmSync(cacheDir, { recursive: true, force: true });
    },
  };
}

/** @param {{ unthrottled?: boolean, extraArgs?: string[] }} [o] */
export async function launchBrowser(o = {}) {
  const args = [...GPU_ARGS, ...(o.unthrottled ? UNTHROTTLED_ARGS : []), ...(o.extraArgs ?? [])];
  return chromium.launch({ channel: 'chrome', headless: true, args });
}

/**
 * @typedef {{ page: import('playwright-core').Page, url: string, errors: string[], warnings: string[], info: any,
 *   ev: (fn: string | Function, arg?: any) => Promise<any>, close: () => Promise<void> }} AppPage
 */

/**
 * Open the app (live mode, ?q=high unless overridden), wait for `__app.ready`, install `window.__perf`.
 * @param {import('playwright-core').Browser} browser
 * @param {string} base
 * @param {{ size?: string, dpr?: number, query?: string, pause?: boolean, requireGpu?: boolean }} [o]
 * @returns {Promise<AppPage>}
 */
export async function openApp(browser, base, o = {}) {
  const [vw, vh] = String(o.size ?? '1440x900').split('x').map(Number);
  const context = await browser.newContext({
    viewport: { width: vw, height: vh },
    deviceScaleFactor: o.dpr ?? 2,
    reducedMotion: 'no-preference',
    colorScheme: 'dark',
  });
  const page = await context.newPage();
  /** @type {string[]} */ const errors = [];
  /** @type {string[]} */ const warnings = [];
  await page.route('**/favicon.ico', (r) => r.fulfill({ status: 204, body: '' }));
  page.on('console', (m) => {
    const ty = m.type();
    if (ty === 'error') errors.push(m.text());
    else if (ty === 'warning') warnings.push(m.text());
  });
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.stack || e.message}`));
  const q = new URLSearchParams(o.query ?? '');
  if (!q.has('q')) q.set('q', 'high');
  const url = `${base}?${q.toString()}`;
  await page.goto(url, { waitUntil: 'load', timeout: 90000 });
  await page.waitForFunction(() => /** @type {any} */ (window).__app && /** @type {any} */ (window).__app.ready === true, null, { timeout: 120000 });
  const info = await page.evaluate(installPerf);
  if (o.requireGpu !== false && (/swiftshader|llvmpipe|software/i.test(String(info.renderer)) || !/apple|metal/i.test(String(info.renderer)))) {
    await context.close().catch(() => {});
    throw new Error(`not on the real GPU: renderer = ${info.renderer}`);
  }
  if (o.pause !== false) await page.evaluate(() => /** @type {any} */ (window).__perf.pause());
  /** @type {AppPage['ev']} */
  const ev = (fn, arg) => page.evaluate(/** @type {any} */ (fn), arg);
  return { page, url, errors, warnings, info, ev, close: () => context.close().catch(() => {}) };
}

// ------------------------------------------------------------------------------------------ environment
/** Other headless Chrome browsers (e.g. other agents' captures) compete for the GPU and skew timings. */
export function headlessChromes() {
  const r = spawnSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' });
  if (r.status !== 0) return -1;
  return r.stdout
    .split('\n')
    .filter((l) => /Google Chrome\.app\/Contents\/MacOS\/Google Chrome /.test(l) && /--headless/.test(l)).length;
}

/** Apple GPU "Device Utilization %" (IOAccelerator PerformanceStatistics), or -1 when unavailable. */
export function gpuUtilisation() {
  const r = spawnSync('ioreg', ['-r', '-d', '1', '-w', '0', '-c', 'IOAccelerator'], { encoding: 'utf8' });
  if (r.status !== 0) return -1;
  const m = /"Device Utilization %"=(\d+)/.exec(r.stdout);
  return m ? Number(m[1]) : -1;
}

/** Average GPU utilisation over ~`ms` (sampled every 100 ms). */
export async function sampleGpuUtilisation(ms = 800) {
  /** @type {number[]} */
  const v = [];
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const u = gpuUtilisation();
    if (u >= 0) v.push(u);
    await new Promise((r) => setTimeout(r, 100));
  }
  return v.length ? Math.round(v.reduce((a, b) => a + b, 0) / v.length) : -1;
}

/**
 * Wait (up to maxMs) until no other headless Chrome runs. Returns what it saw (+ GPU utilisation when o.util).
 * @param {{ maxMs?: number, mine?: number, util?: boolean, log?: (s: string) => void }} [o]
 */
export async function waitQuiet(o = {}) {
  const maxMs = o.maxMs ?? 0;
  const mine = o.mine ?? 0;
  const t0 = Date.now();
  let others = headlessChromes() - mine;
  let logged = 0;
  while (maxMs > 0 && others > 0 && Date.now() - t0 < maxMs) {
    if (Date.now() - logged > 20000) {
      o.log?.(`[perf] waiting for a quiet GPU (${others} other headless Chrome) …`);
      logged = Date.now();
    }
    await new Promise((r) => setTimeout(r, 1500));
    others = headlessChromes() - mine;
  }
  const util = o.util ? await sampleGpuUtilisation(400) : -1;
  return { others: Math.max(0, others), gpuUtil: util, waitedMs: Date.now() - t0 };
}

// ------------------------------------------------------------------------------------------ statistics
/** @param {number[]} a */
export const finite = (a) => a.filter((x) => Number.isFinite(x));
/** @param {number[]} a @param {number} q */
export function quantile(a, q) {
  const s = finite(a).sort((x, y) => x - y);
  if (!s.length) return NaN;
  const i = (s.length - 1) * q;
  const lo = Math.floor(i);
  const hi = Math.ceil(i);
  return s[lo] + (s[hi] - s[lo]) * (i - lo);
}
/** @param {number[]} a */
export const median = (a) => quantile(a, 0.5);
/** @param {number[]} a */
export const mean = (a) => {
  const f = finite(a);
  return f.length ? f.reduce((x, y) => x + y, 0) / f.length : NaN;
};
/** @param {number} x @param {number} [d] */
export const r3 = (x, d = 3) => (Number.isFinite(x) ? Number(x.toFixed(d)) : null);
/** @param {number[]} a */
export function summary(a) {
  const f = finite(a);
  return { n: f.length, med: r3(median(f)), mean: r3(mean(f)), p10: r3(quantile(f, 0.1)), p90: r3(quantile(f, 0.9)), min: r3(Math.min(...f)), max: r3(Math.max(...f)) };
}
/** Per-key median over a list of maps. @param {Record<string, number>[]} list */
export function medianByKey(list) {
  /** @type {Record<string, number[]>} */
  const acc = {};
  for (const m of list) for (const [k, v] of Object.entries(m ?? {})) (acc[k] ??= []).push(v);
  /** @type {Record<string, number | null>} */
  const o = {};
  for (const [k, v] of Object.entries(acc)) o[k] = r3(median(v));
  return o;
}
/** Per-key mean over a list of maps (missing keys count as 0 — e.g. stages that only run on some frames). */
export function meanByKey(/** @type {Record<string, number>[]} */ list) {
  /** @type {Record<string, number>} */
  const acc = {};
  for (const m of list) for (const [k, v] of Object.entries(m ?? {})) if (Number.isFinite(v)) acc[k] = (acc[k] ?? 0) + v;
  /** @type {Record<string, number | null>} */
  const o = {};
  for (const [k, v] of Object.entries(acc)) o[k] = r3(v / Math.max(1, list.length));
  return o;
}

/** Clean shutdown of everything we started, also on Ctrl-C / errors. */
export function onExit(/** @type {() => Promise<void>} */ cleanup) {
  let done = false;
  const run = async (/** @type {number} */ code) => {
    if (done) return;
    done = true;
    await cleanup().catch(() => {});
    process.exit(code);
  };
  process.on('SIGINT', () => void run(130));
  process.on('SIGTERM', () => void run(143));
  process.on('uncaughtException', (e) => {
    console.error(e);
    void run(1);
  });
  return run;
}