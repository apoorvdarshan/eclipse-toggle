/**
 * Shared harness for the controller's headless scripts: a private Vite dev server (random port, own cache dir)
 * and the installed Google Chrome in headless mode via playwright-core (temporary profile; never the user's browser).
 */
import { createServer } from 'vite';
import { chromium } from 'playwright-core';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

export const CHROME_ARGS = [
  '--ignore-gpu-blocklist',
  '--enable-unsafe-swiftshader',
  '--disable-background-timer-throttling',
  '--disable-renderer-backgrounding',
  '--disable-backgrounding-occluded-windows',
  '--mute-audio',
  '--hide-scrollbars',
];

export async function startHarness(tag = 'controller') {
  const cacheDir = path.join(ROOT, 'node_modules', '.vite-controller', `${tag}-${process.pid}`);
  const port = 20000 + Math.floor(Math.random() * 20000);
  const server = await createServer({
    root: ROOT,
    configFile: path.join(ROOT, 'vite.config.ts'),
    cacheDir,
    logLevel: 'error',
    clearScreen: false,
    server: { host: '127.0.0.1', port, strictPort: false, hmr: false, watch: null },
  });
  await server.listen();
  const base = server.resolvedUrls?.local?.[0] ?? `http://127.0.0.1:${port}/`;
  let browser;
  try {
    browser = await chromium.launch({ channel: 'chrome', headless: true, args: CHROME_ARGS });
  } catch (err) {
    await server.close().catch(() => {});
    rmSync(cacheDir, { recursive: true, force: true });
    throw err;
  }
  return {
    base,
    browser,
    server,
    async close() {
      await browser.close().catch(() => {});
      await server.close().catch(() => {});
      rmSync(cacheDir, { recursive: true, force: true });
    },
  };
}

/** Installs an in-page recorder: toggle/settle events and the state after every frame (scene time). */
export async function installRecorder(page) {
  await page.evaluate(() => {
    if (window.__ctl) return;
    const app = window.__app;
    const log = { events: [], frames: [] };
    window.__ctl = log;
    app.ctx.events.on('toggle', (e) => log.events.push({ type: 'toggle', target: e.target, source: e.source, t: app.ctx.time() }));
    app.ctx.events.on('settle', (e) => log.events.push({ type: 'settle', theme: e.theme, t: app.ctx.time() }));
    const inst = app.app;
    const orig = inst.frame.bind(inst);
    inst.frame = (dt, opts) => {
      orig(dt, opts);
      const s = app.ctx.state;
      log.frames.push({
        t: app.ctx.time(),
        dt,
        p: s.p,
        pVel: s.pVel,
        knob: s.knob,
        knobVel: s.knobVel,
        press: s.press,
        hover: s.hover,
        focus: s.focus,
        target: s.target,
        dragging: s.dragging,
        px: s.pointer.x,
        py: s.pointer.y,
        active: s.pointerActive,
        eclipse: app.ctx.ch.eclipse,
        flare: app.ctx.ch.flare,
        theme: app.ctx.ch.theme,
        wave: app.ctx.ch.wave,
        kx: app.ctx.layout.knobCenter.x,
        kw: app.ctx.layout.knobSize.x,
      });
      if (log.frames.length > 40000) log.frames.splice(0, 20000);
    };
  });
}

/** Screen-space geometry of the toggle (CSS px), from the live layout. */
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
      proj: { left: proj(-2.6, 0), right: proj(2.6, 0) },
      rect: { ...L.trackRectCss },
      perUnit: L.cssPxPerUnit,
      travel: L.knobTravel,
      size: { w: S.width, h: S.height },
    };
  });
}

export function state(page) {
  return page.evaluate(() => {
    const s = window.__app.ctx.state;
    return { ...s, pointer: { ...s.pointer } };
  });
}