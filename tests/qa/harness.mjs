/**
 * Eclipse QA harness — interaction + accessibility tests for the full app in live mode.
 *
 * A private Vite dev server (random port, own cache dir under node_modules/.vite-upqa) and the installed Google
 * Chrome in headless mode via playwright-core (temporary profile; never the user's browser). Everything is torn
 * down in close(), on SIGINT/SIGTERM and by a watchdog, so no process outlives a run.
 */
import { createServer } from 'vite';
import { chromium } from 'playwright-core';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

export const CHROME_ARGS = [
  '--ignore-gpu-blocklist',
  '--enable-unsafe-swiftshader',
  '--disable-background-timer-throttling',
  '--disable-renderer-backgrounding',
  '--disable-backgrounding-occluded-windows',
  '--mute-audio',
  '--hide-scrollbars',
  '--enable-precise-memory-info',
];

/** Starts Vite + headless Chrome. `watchdogMs` force-closes everything if a run hangs. */
export async function startHarness(tag = 'qa', { watchdogMs = 20 * 60 * 1000 } = {}) {
  const cacheDir = path.join(ROOT, 'node_modules', '.vite-upqa', `${tag}-${process.pid}`);
  const port = 20000 + Math.floor(Math.random() * 20000);
  const server = await createServer({
    root: ROOT,
    configFile: path.join(ROOT, 'vite.config.ts'),
    cacheDir,
    logLevel: 'error',
    clearScreen: false,
    server: { host: '127.0.0.1', port, strictPort: false, hmr: false, watch: null },
  });
  let browser = null;
  let closed = false;
  let watchdog = null;
  const close = async () => {
    if (closed) return;
    closed = true;
    if (watchdog) clearTimeout(watchdog);
    await browser?.close().catch(() => {});
    await server.close().catch(() => {});
    rmSync(cacheDir, { recursive: true, force: true });
  };
  const onSignal = (sig) => {
    close().finally(() => process.exit(sig === 'SIGINT' ? 130 : 143));
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  watchdog = setTimeout(() => {
    console.error(`[qa] watchdog: run exceeded ${Math.round(watchdogMs / 1000)} s, tearing down`);
    close().finally(() => process.exit(3));
  }, watchdogMs);
  watchdog.unref?.();
  try {
    await server.listen();
    browser = await chromium.launch({ channel: 'chrome', headless: true, args: CHROME_ARGS });
  } catch (err) {
    await close();
    throw err;
  }
  const base = server.resolvedUrls?.local?.[0] ?? `http://127.0.0.1:${port}/`;
  return { base, browser, server, close };
}

/** Browser context with sensible defaults. */
export function newContext(h, o = {}) {
  return h.browser.newContext({
    viewport: o.viewport ?? { width: 1200, height: 750 },
    deviceScaleFactor: o.dpr ?? 1,
    colorScheme: o.scheme ?? 'dark',
    reducedMotion: o.reduced ? 'reduce' : 'no-preference',
    hasTouch: !!o.touch,
    isMobile: !!o.mobile,
    ...(o.storage ? { storageState: o.storage } : {}),
  });
}

/**
 * Opens the app (live mode: no `capture`) and waits until it is ready and the accessible switch is placed.
 * Console errors/warnings and page errors are collected into `sink` ({ errors: [], warnings: [] }).
 */
export async function openApp(h, context, { query = '', sink, recorder = true, initScript = null, fade = false } = {}) {
  const page = await context.newPage();
  attachSink(page, sink);
  await page.route('**/favicon.ico', (r) => r.fulfill({ status: 204, body: '' }));
  if (initScript) await page.addInitScript(initScript);
  const q = query.replace(/^[?&]+/, '');
  await page.goto(`${h.base}${q ? `?${q}` : ''}`, { waitUntil: 'load', timeout: 60000 });
  await waitReady(page, { recorder });
  if (fade) await waitBootFade(page);
  return page;
}

/** Waits until the boot fade-in (canvas + page chrome CSS transitions, wall-clock) has finished. */
export async function waitBootFade(page, timeout = 8000) {
  await page.waitForFunction(
    () => {
      const cv = document.querySelector('.eclipse > canvas');
      const ch = document.querySelector('.ec-chrome');
      return (!cv || getComputedStyle(cv).opacity === '1') && (!ch || getComputedStyle(ch).opacity === '1');
    },
    null,
    { timeout, polling: 50 },
  );
}

export function attachSink(page, sink) {
  page.on('console', (m) => {
    const ty = m.type();
    if (ty === 'error') sink?.errors.push(m.text());
    else if (ty === 'warning') sink?.warnings.push(m.text());
  });
  page.on('pageerror', (e) => sink?.errors.push(`pageerror: ${e.stack || e.message}`));
  page.on('crash', () => sink?.errors.push('page crashed'));
}

export async function waitReady(page, { recorder = true } = {}) {
  await page.waitForFunction(() => window.__app && window.__app.ready === true, null, { timeout: 90000 });
  if (!(await page.evaluate(() => !!window.__app.ctx))) return; // no-WebGL fallback
  await page.waitForFunction(
    () => {
      const L = window.__app.ctx.layout;
      const b = document.querySelector('[data-eclipse-switch]');
      return L.trackRectCss.w > 10 && b && b.getBoundingClientRect().width > 10;
    },
    null,
    { timeout: 15000, polling: 50 },
  );
  if (recorder) await installRecorder(page);
}

/**
 * In-page recorder: toggle/settle events and a bounded ring of per-frame state/channel samples (scene time).
 * `light` mode only counts frames (no per-frame objects) so it doesn't disturb memory measurements.
 */
export async function installRecorder(page, { light = false, cap = 6000 } = {}) {
  await page.evaluate(
    ({ light, cap }) => {
      if (window.__qa) return;
      const app = window.__app;
      const log = { events: [], frames: [], frameCount: 0, renders: 0, light, cap };
      window.__qa = log;
      const push = (e) => {
        log.events.push(e);
        if (log.events.length > 2000) log.events.splice(0, 1000);
      };
      app.ctx.events.on('toggle', (e) => push({ type: 'toggle', target: e.target, source: e.source, t: app.ctx.time(), wall: performance.now() }));
      app.ctx.events.on('settle', (e) => push({ type: 'settle', theme: e.theme, t: app.ctx.time(), wall: performance.now() }));
      app.ctx.events.on('quality', (q) => push({ type: 'quality', dpr: q.dpr, bgScale: q.bgScale, bloom: q.bloom, t: app.ctx.time(), wall: performance.now() }));
      app.ctx.events.on('error', (e) => push({ type: 'error', module: e.module, msg: String(e.error && e.error.message ? e.error.message : e.error), t: app.ctx.time() }));
      const inst = app.app;
      const orig = inst.frame.bind(inst);
      inst.frame = (dt, opts) => {
        orig(dt, opts);
        log.frameCount++;
        if (!opts || opts.render !== false) log.renders++;
        if (log.light) return;
        const s = app.ctx.state;
        const c = app.ctx.ch;
        const L = app.ctx.layout;
        log.frames.push({
          t: app.ctx.time(),
          wall: performance.now(),
          dt,
          p: s.p,
          pVel: s.pVel,
          knob: s.knob,
          knobVel: s.knobVel,
          target: s.target,
          press: s.press,
          hover: s.hover,
          focus: s.focus,
          dragging: s.dragging,
          active: s.pointerActive,
          theme: c.theme,
          wave: c.wave,
          eclipse: c.eclipse,
          flare: c.flare,
          glow: c.glow,
          energy: c.energy,
          kx: L.knobCenter.x,
          kw: L.knobSize.x,
          kh: L.knobSize.y,
          tiltX: L.tilt.x,
          tiltY: L.tilt.y,
          lift: L.lift,
          w: app.ctx.size.width,
          h: app.ctx.size.height,
        });
        if (log.frames.length > log.cap) log.frames.splice(0, log.frames.length - log.cap);
      };
    },
    { light, cap },
  );
}

export const events = (page) => page.evaluate(() => window.__qa.events.slice());
export const frames = (page) => page.evaluate(() => window.__qa.frames.slice());
export const clearLog = (page) =>
  page.evaluate(() => {
    window.__qa.events.length = 0;
    window.__qa.frames.length = 0;
  });
export const toggles = async (page) => (await events(page)).filter((e) => e.type === 'toggle');

export function state(page) {
  return page.evaluate(() => {
    const s = window.__app.ctx.state;
    return { ...s, pointer: { ...s.pointer }, ch: { ...window.__app.ctx.ch } };
  });
}

/** Screen-space geometry of the toggle (CSS px, origin top-left), projected from the live layout. */
export function geometry(page) {
  return page.evaluate(() => {
    const ctx = window.__app.ctx;
    const L = ctx.layout;
    const S = ctx.size;
    const cam = ctx.cameras.main;
    const V = cam.position.constructor;
    const proj = (x, y) => {
      const v = new V(x, y, 0).applyMatrix4(L.matrix).project(cam);
      return { x: (v.x * 0.5 + 0.5) * S.width, y: (0.5 - v.y * 0.5) * S.height };
    };
    return {
      knob: proj(L.knobCenter.x, L.knobCenter.y),
      center: proj(0, 0),
      sun: proj(-L.knobTravel, 0),
      moon: proj(L.knobTravel, 0),
      rect: { ...L.trackRectCss },
      perUnit: L.cssPxPerUnit,
      travel: L.knobTravel,
      dims: { ...L.dims },
      tilt: { x: L.tilt.x, y: L.tilt.y },
      lift: L.lift,
      size: { w: S.width, h: S.height, dpr: S.dpr, pw: S.pixelWidth, ph: S.pixelHeight },
    };
  });
}

export const until = (page, fn, arg, timeout = 15000) => page.waitForFunction(fn, arg, { timeout, polling: 16 });

/** p, target and knob at rest on `t` (and not dragging). */
export const settled = (page, t, timeout = 20000) =>
  until(
    page,
    (t) => {
      const s = window.__app.ctx.state;
      return s.p === t && s.target === t && !s.dragging && s.pVel === 0;
    },
    t,
    timeout,
  );

/** Makes the pointer inactive (as if it left the window) so tilt/hover/lean relax to their rest values. */
export async function pointerAway(page) {
  await page.evaluate(() =>
    document.documentElement.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, relatedTarget: null, pointerType: 'mouse' })),
  );
}

/**
 * Deterministic still from the live app: pause the rAF loop, optionally advance the simulation, pin the scene
 * clock to `t`, render one frame without advancing, screenshot. Call resumeLoop() afterwards.
 */
export async function frozenShot(page, { t, warm = 0, file = null } = {}) {
  await page.evaluate(
    async ({ t, warm }) => {
      const A = window.__app;
      A.app.pause('qa');
      if (warm > 0) await A.step(1 / 60, warm);
      if (t !== undefined) A.setTime(t);
      await A.step(0, 1);
    },
    { t, warm },
  );
  return page.screenshot(file ? { path: file } : {});
}

export const resumeLoop = (page) => page.evaluate(() => window.__app.app.resume('qa'));

// ───────────────────────────── images (ffmpeg decode, no npm deps) ─────────────────────────────

/** Decodes a PNG/JPEG buffer to raw RGB24 via ffmpeg. */
export function decodeImage(buf) {
  const r = spawnSync('ffmpeg', ['-v', 'error', '-i', 'pipe:0', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], {
    input: buf,
    maxBuffer: 1 << 30,
  });
  if (r.status !== 0) throw new Error(`ffmpeg decode failed: ${r.stderr?.toString()}`);
  const { w, h } = imageSize(buf);
  if (r.stdout.length !== w * h * 3) throw new Error(`decode size mismatch ${r.stdout.length} vs ${w}x${h}`);
  return { w, h, data: r.stdout };
}

/** Width/height from a PNG IHDR or a JPEG SOF marker. */
export function imageSize(buf) {
  if (buf[0] === 0x89 && buf[1] === 0x50) return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
  let i = 2;
  while (i < buf.length) {
    if (buf[i] !== 0xff) {
      i++;
      continue;
    }
    const m = buf[i + 1];
    const len = buf.readUInt16BE(i + 2);
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { w: buf.readUInt16BE(i + 7), h: buf.readUInt16BE(i + 5) };
    i += 2 + len;
  }
  throw new Error('unknown image format');
}

const lin = (c) => {
  const v = c / 255;
  return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
};
/** WCAG relative luminance of an sRGB pixel. */
export const relLum = (r, g, b) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
export const contrast = (a, b) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
/** Fast perceptual-ish luma 0..255 (Rec. 709 weights on sRGB values). */
export const luma = (d, i) => 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];

/** Mean luma of an image (optionally a CSS-px rect scaled by `scale`). */
export function meanLuma(img, rect = null, scale = 1) {
  const x0 = rect ? Math.max(0, Math.floor(rect.x * scale)) : 0;
  const y0 = rect ? Math.max(0, Math.floor(rect.y * scale)) : 0;
  const x1 = rect ? Math.min(img.w, Math.ceil((rect.x + rect.w) * scale)) : img.w;
  const y1 = rect ? Math.min(img.h, Math.ceil((rect.y + rect.h) * scale)) : img.h;
  let s = 0;
  let n = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      s += luma(img.data, (y * img.w + x) * 3);
      n++;
    }
  }
  return n ? s / n : 0;
}

/** Per-pixel |a − b| statistics (luma) for pixels selected by `mask(xCss, yCss)` (null = all). */
export function diffStats(a, b, mask = null, scale = 1) {
  if (a.w !== b.w || a.h !== b.h) throw new Error(`size mismatch ${a.w}x${a.h} vs ${b.w}x${b.h}`);
  let s = 0;
  let n = 0;
  let max = 0;
  let over8 = 0;
  let signed = 0;
  for (let y = 0; y < a.h; y++) {
    for (let x = 0; x < a.w; x++) {
      if (mask && !mask((x + 0.5) / scale, (y + 0.5) / scale)) continue;
      const i = (y * a.w + x) * 3;
      const dd = luma(a.data, i) - luma(b.data, i);
      const d = Math.abs(dd);
      s += d;
      signed += dd;
      n++;
      if (d > max) max = d;
      if (d > 8) over8++;
    }
  }
  return { mean: n ? s / n : 0, signed: n ? signed / n : 0, max, n, over8: n ? over8 / n : 0 };
}

/** 2D rounded-box SDF (negative inside), same as the GLSL/controller helper. */
export function sdRoundBox(px, py, hx, hy, r) {
  const qx = Math.abs(px) - hx + r;
  const qy = Math.abs(py) - hy + r;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

/** Signed distance (toggle units) from a CSS pixel to the pill outline; valid when the toggle is untilted. */
export function pillDistance(g) {
  const { center, perUnit, dims } = g;
  return (x, y) => sdRoundBox((x - center.x) / perUnit, -(y - center.y) / perUnit, dims.trackW / 2, dims.trackH / 2, dims.trackR);
}

// ───────────────────────────── CDP metrics ─────────────────────────────

export async function cdpSession(page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Performance.enable');
  await cdp.send('HeapProfiler.enable');
  return cdp;
}

/** GC, then heap / DOM / listener counters + three.js GPU resource counters. */
export async function memorySample(page, cdp, { gc = true } = {}) {
  if (gc) {
    await cdp.send('HeapProfiler.collectGarbage');
    await cdp.send('HeapProfiler.collectGarbage');
  }
  const { metrics } = await cdp.send('Performance.getMetrics');
  const m = Object.fromEntries(metrics.map((x) => [x.name, x.value]));
  const gl = await page.evaluate(() => {
    const r = window.__app.ctx.renderer;
    const q = window.__app.ctx.quality;
    return {
      geometries: r.info.memory.geometries,
      textures: r.info.memory.textures,
      programs: r.info.programs ? r.info.programs.length : -1,
      calls: r.info.render.calls,
      dpr: q.dpr,
      bgScale: q.bgScale,
      bloom: q.bloom,
      frameSkip: window.__app.ctx.loop.frameSkip,
    };
  });
  return {
    heapMB: +(m.JSHeapUsedSize / 1048576).toFixed(3),
    heapTotalMB: +(m.JSHeapTotalSize / 1048576).toFixed(3),
    nodes: m.Nodes,
    listeners: m.JSEventListeners,
    documents: m.Documents,
    ...gl,
  };
}

/** Least-squares slope of y over x. */
export function slope(xs, ys) {
  const n = xs.length;
  if (n < 2) return 0;
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const my = ys.reduce((a, b) => a + b, 0) / n;
  let num = 0;
  let den = 0;
  for (let i = 0; i < n; i++) {
    num += (xs[i] - mx) * (ys[i] - my);
    den += (xs[i] - mx) ** 2;
  }
  return den ? num / den : 0;
}

export function ensureDir(d) {
  mkdirSync(d, { recursive: true });
  return d;
}

export function writeJson(file, obj) {
  writeFileSync(file, JSON.stringify(obj, null, 2));
}

export const r3 = (x) => (Number.isFinite(x) ? Math.round(x * 1000) / 1000 : x);
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));