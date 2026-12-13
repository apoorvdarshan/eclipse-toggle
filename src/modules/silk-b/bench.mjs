#!/usr/bin/env node
/**
 * silk-b GPU cost estimate (dev tool). Headless Chrome on the real GPU; each frame is bracketed by a GPU timer query
 * (EXT_disjoint_timer_query_webgl2) when available, else by a readPixels sync (wall clock). Configs are interleaved
 * and repeated; the median per config is reported, cost = config − baseline.
 * Usage: node src/modules/silk-b/bench.mjs [2560x1600] [frames] ["extra=query&params"]
 */
import { createServer } from 'vite';
import { chromium } from 'playwright-core';
import path from 'node:path';
import { rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const [w, h] = String(process.argv[2] ?? '2560x1600').split('x').map(Number);
const frames = Number(process.argv[3] ?? 60);
const extra = process.argv[4] ? '&' + process.argv[4] : '';
const cacheDir = path.join(root, 'node_modules', '.vite-bench', String(process.pid));
const server = await createServer({ root, configFile: path.join(root, 'vite.config.ts'), cacheDir, logLevel: 'error', server: { host: '127.0.0.1', port: 0, hmr: false, watch: null } });
await server.listen();
const base = server.resolvedUrls?.local?.[0];
const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--ignore-gpu-blocklist', '--enable-unsafe-swiftshader'] });
const configs = [
  ['baseline', 'solo=controller'],
  ['night', 'solo=controller,silk-b&use=silk-b' + extra],
  ['day', 'solo=controller,silk-b&use=silk-b&p=1' + extra],
  ['transition', 'solo=controller,silk-b&use=silk-b&p=0.62' + extra],
];
const pages = [];
const res = {};
try {
  for (const [label, q] of configs) {
    const page = await (await browser.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: 1 })).newPage();
    await page.goto(`${base}?capture=1&t=4&${q}`, { waitUntil: 'load' });
    await page.waitForFunction(() => window.__app && window.__app.ready === true, null, { timeout: 60000 });
    pages.push([label, page]);
    res[label] = [];
  }
  let mode = '';
  for (let rep = 0; rep < 5; rep++) {
    for (const [label, page] of pages) {
      const r = await page.evaluate(async (n) => {
        const app = window.__app;
        const gl = app.ctx.renderer.getContext();
        const ext = gl.getExtension('EXT_disjoint_timer_query_webgl2');
        const px = new Uint8Array(4);
        const sync = () => gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
        const p = Number(new URLSearchParams(location.search).get('p') ?? 0);
        await app.render({ p, t: 4 });
        for (let i = 0; i < 5; i++) { app.app.frame(1 / 60, { advance: true }); sync(); }
        if (ext && false) {
          const qs = [];
          for (let i = 0; i < n; i++) {
            const q = gl.createQuery();
            gl.beginQuery(ext.TIME_ELAPSED_EXT, q);
            app.app.frame(1 / 60, { advance: true });
            gl.endQuery(ext.TIME_ELAPSED_EXT);
            qs.push(q);
          }
          sync();
          const deadline = performance.now() + 3000;
          const times = [];
          for (const q of qs) {
            while (!gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE) && performance.now() < deadline) await new Promise((r) => setTimeout(r, 1));
            if (gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE) && !gl.getParameter(ext.GPU_DISJOINT_EXT)) times.push(gl.getQueryParameter(q, gl.QUERY_RESULT) / 1e6);
            gl.deleteQuery(q);
          }
          times.sort((a, b) => a - b);
          return { mode: 'timer', ms: times[Math.floor(times.length / 2)] ?? NaN };
        }
        // throughput: queue n frames back to back, sync once (GPU-bound ⇒ ≈ GPU time per frame)
        const t0 = performance.now();
        for (let i = 0; i < n; i++) app.app.frame(1 / 60, { advance: true });
        sync();
        return { mode: 'throughput', ms: (performance.now() - t0) / n };
      }, frames);
      mode = r.mode;
      res[label].push(r.ms);
    }
  }
  const med = (a) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
  const out = { size: `${w}x${h}`, mode, extra };
  for (const k of Object.keys(res)) out[k] = +med(res[k]).toFixed(3);
  for (const k of ['night', 'day', 'transition']) out[`cost ${k}`] = +(out[k] - out.baseline).toFixed(3);
  console.log(JSON.stringify(out, null, 2));
} finally {
  await browser.close();
  await server.close();
  rmSync(cacheDir, { recursive: true, force: true });
}
