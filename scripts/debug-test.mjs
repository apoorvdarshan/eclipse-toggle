#!/usr/bin/env node
/**
 * Live-mode test of the ?debug tooling (not capture mode): starts a private Vite server + headless Chrome (temporary
 * profile, like scripts/shot.mjs), opens /?debug and drives the panel like a person would:
 *   panel + plot present · tweak folders mirror ctx.tweaks · light/dark/toggle buttons · plot drag scrubs and holds,
 *   double-click releases · slow motion (×0.25) and pause scale scene time · replay buttons · layer toggles hide and
 *   restore · copy settings puts valid JSON on the clipboard (and paste/apply round-trips) · ` hides the UI ·
 *   no console errors. Screenshots → <out>/*.png, JSON report on stdout, exit 1 on any failure.
 *
 * Usage: node scripts/debug-test.mjs [--out .shots/debug/live] [--solo a,b] [--size 1440x900]
 */
import { createServer } from 'vite';
import { chromium } from 'playwright-core';
import { mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const arg = (k, d) => {
  const i = argv.indexOf(`--${k}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d;
};
const outDir = path.resolve(root, arg('out', '.shots/debug/live'));
mkdirSync(outDir, { recursive: true });
const [vw, vh] = arg('size', '1440x900').split('x').map(Number);
const solo = arg('solo', '');

const results = [];
const errors = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok), detail });
  if (!ok) console.error(`✗ ${name} ${detail}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const cacheDir = path.join(root, 'node_modules', '.vite-debugtest', String(process.pid));
let server;
let browser;
try {
  server = await createServer({
    root,
    configFile: path.join(root, 'vite.config.ts'),
    cacheDir,
    logLevel: 'error',
    clearScreen: false,
    server: { host: '127.0.0.1', port: 20000 + Math.floor(Math.random() * 20000), strictPort: false, hmr: false, watch: null },
  });
  await server.listen();
  const baseUrl = server.resolvedUrls?.local?.[0];
  browser = await chromium.launch({
    channel: 'chrome',
    headless: true,
    args: ['--ignore-gpu-blocklist', '--enable-unsafe-swiftshader', '--mute-audio', '--disable-background-timer-throttling', '--disable-renderer-backgrounding'],
  });
  const context = await browser.newContext({ viewport: { width: vw, height: vh }, deviceScaleFactor: 1, colorScheme: 'dark' });
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(baseUrl).origin });
  const page = await context.newPage();
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  await page.goto(`${baseUrl}?debug=1${solo ? `&solo=${solo}` : ''}`, { waitUntil: 'load' });
  await page.waitForFunction(() => window.__app?.ready === true, null, { timeout: 90000 });
  await sleep(600);

  const st = () => page.evaluate(() => {
    const c = window.__app.ctx;
    return { p: c.state.p, target: c.state.target, knob: c.state.knob, time: c.time(), wave: c.ch.wave, flare: c.ch.flare };
  });
  const waitFor = async (pred, ms = 5000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      if (await page.evaluate(pred)) return true;
      await sleep(50);
    }
    return false;
  };
  const button = (label) => page.locator('.eclipse-debug .ed-row button', { hasText: label }).first();

  // 1. Panel + plot.
  check('panel present', await page.locator('.eclipse-debug .lil-gui.lil-root').count() === 1);
  check('plot present', await page.locator('.eclipse-debug-plot canvas').count() === 1);
  const folderInfo = await page.evaluate(() => {
    const titles = [...document.querySelectorAll('.eclipse-debug .lil-gui.lil-root > .lil-children > .lil-gui > .lil-title')].map((e) => e.textContent.trim());
    const roots = [...new Set(window.__app.ctx.tweaks.list.map((t) => t.folder.split('/')[0]))];
    return { titles, roots, entries: window.__app.ctx.tweaks.list.length };
  });
  const pretty = (s) => (s === 'choreo' ? 'Choreography' : s.charAt(0).toUpperCase() + s.slice(1));
  const missing = folderInfo.roots.filter((r) => !folderInfo.titles.includes(pretty(r)));
  check('every tweak folder rendered', missing.length === 0, `titles=${folderInfo.titles.join('|')} missing=${missing.join(',')}`);
  check('timeline/layers/settings folders', ['Timeline', 'Layers', 'Settings'].every((t) => folderInfo.titles.includes(t)), folderInfo.titles.join('|'));
  const order = folderInfo.titles;
  check('layers + settings stay last', order.indexOf('Layers') === order.length - 2 && order.indexOf('Settings') === order.length - 1, order.join('|'));
  await page.screenshot({ path: path.join(outDir, '01-panel.png') });

  // 2. Light / dark buttons.
  const s0 = await st();
  await button('light ▶').click();
  const toLight = await waitFor(() => window.__app.ctx.state.target === 1 && window.__app.ctx.state.p > 0.995, 6000);
  check('light ▶ animates to light', toLight, JSON.stringify(await st()));
  const beatsText = await page.locator('.eclipse-debug .ed-beats').textContent();
  check('beats measured for the live transition', /→ light/.test(beatsText) && /diamond/.test(beatsText) && /totality/.test(beatsText), beatsText);
  await page.screenshot({ path: path.join(outDir, '02-light.png') });
  await button('◀ dark').click();
  check('◀ dark animates to dark', await waitFor(() => window.__app.ctx.state.target === 0 && window.__app.ctx.state.p < 0.005, 6000), JSON.stringify(await st()));
  void s0;

  // 3. Plot drag scrubs + holds; dbl-click releases.
  const box = await page.locator('.eclipse-debug-plot canvas').boundingBox();
  const px = (p) => box.x + 34 + p * 306;
  const py = box.y + 32 + 75;
  await page.mouse.move(px(0.2), py);
  await page.mouse.down();
  await page.mouse.move(px(0.35), py, { steps: 4 });
  await page.mouse.move(px(0.47), py, { steps: 4 });
  await page.mouse.up();
  await sleep(400);
  const held = await st();
  check('plot drag scrubs p', Math.abs(held.p - 0.47) < 0.01, JSON.stringify(held));
  await sleep(500);
  const held2 = await st();
  // held: p and the knob stay put (the pose is the full ring, just before Baily's beads)
  check('scrub pose is held', Math.abs(held2.p - 0.47) < 0.01 && Math.abs(held2.knob - held.knob) < 0.01, JSON.stringify({ held, held2 }));
  const holdBox = await page.locator('.eclipse-debug .lil-controller', { hasText: 'hold pose' }).locator('input').isChecked();
  check('hold checkbox reflects the hold', holdBox === true);
  await page.screenshot({ path: path.join(outDir, '03-scrub-0.47.png') });
  await page.mouse.dblclick(px(0.47), py);
  check('double-click releases (p returns to target)', await waitFor(() => window.__app.ctx.state.p < 0.01, 5000), JSON.stringify(await st()));

  // 4. Slow motion + pause.
  const hasScale = (await button('×0.25').count()) > 0;
  check('time-scale controls present (live)', hasScale);
  if (hasScale) {
    await button('×0.25').click();
    const a = await st();
    await sleep(1000);
    const b = await st();
    const rate = (b.time - a.time) / 1.0;
    check('×0.25 slows scene time', rate > 0.15 && rate < 0.35, `rate=${rate.toFixed(3)}`);
    await button('toggle').click();
    await sleep(1200);
    const mid = await st();
    check('slow-motion transition is mid-flight after 1.2 s wall', mid.p > 0.05 && mid.p < 0.9, JSON.stringify(mid));
    await page.screenshot({ path: path.join(outDir, '04-slowmo.png') });
    await button('pause').click();
    const c1 = await st();
    await sleep(600);
    const c2 = await st();
    check('pause freezes scene time and p', c2.time === c1.time && c2.p === c1.p, `${c1.time}/${c2.time} p ${c1.p}/${c2.p}`);
    await button('×1').click();
    check('×1 resumes and finishes', await waitFor(() => Math.abs(window.__app.ctx.state.p - window.__app.ctx.state.target) < 0.003, 6000), JSON.stringify(await st()));
  }

  // 5. Replays.
  await button('replay → dark').click();
  await sleep(150);
  const rd = await st();
  check('replay → dark starts from light', rd.target === 0 && rd.p > 0.85, JSON.stringify(rd));
  check('replay → dark lands dark', await waitFor(() => window.__app.ctx.state.p < 0.003, 6000));
  await button('replay → light').click();
  await sleep(150);
  const rl = await st();
  check('replay → light starts from dark', rl.target === 1 && rl.p < 0.15, JSON.stringify(rl));
  check('replay → light lands light', await waitFor(() => window.__app.ctx.state.p > 0.997, 6000));

  // 6. Layers.
  await page.locator('.eclipse-debug .lil-title', { hasText: /^Layers$/ }).click();
  const glassToggle = page.locator('.eclipse-debug .lil-controller', { hasText: 'glass (knob)' }).locator('input');
  await glassToggle.uncheck();
  await sleep(200);
  const glassHidden = await page.evaluate(() => window.__app.ctx.roots.glass.visible === false);
  check('layer toggle hides the knob glass', glassHidden);
  await page.screenshot({ path: path.join(outDir, '05-no-glass.png') });
  await glassToggle.check();
  await sleep(200);
  check('layer toggle restores visibility', await page.evaluate(() => window.__app.ctx.roots.glass.visible === true));
  await page.locator('.eclipse-debug .lil-title', { hasText: /^Layers$/ }).click();

  // 7. Copy settings → clipboard JSON; paste round trip via tweaks.apply.
  await page.locator('.eclipse-debug .lil-title', { hasText: /^Settings$/ }).click();
  await button('copy settings').click();
  await sleep(300);
  const clip = await page.evaluate(() => navigator.clipboard.readText().catch((e) => `ERR ${e}`));
  let snap = null;
  try {
    snap = JSON.parse(clip);
  } catch {
    /* invalid */
  }
  check('copy settings → valid JSON on the clipboard', snap && typeof snap === 'object', clip.slice(0, 120));
  check('snapshot includes choreography', snap && snap['choreo/timing'] && typeof snap['choreo/timing']['knob ω'] === 'number' && snap['choreo/pace'], snap ? Object.keys(snap).join(',') : '');
  const roundTrip = await page.evaluate((s) => {
    const t = window.__app.ctx.tweaks;
    const before = t.snapshot();
    const n = t.apply(before);
    const after = t.snapshot();
    const diffs = [];
    for (const [f, vals] of Object.entries(before))
      for (const [k, v] of Object.entries(vals)) if (JSON.stringify(v) !== JSON.stringify(after[f]?.[k])) diffs.push(`${f}/${k}: ${JSON.stringify(v)} → ${JSON.stringify(after[f]?.[k])}`);
    const nClip = Object.values(s).reduce((a, x) => a + Object.keys(x).length, 0);
    return { n, nClip, diffs: diffs.slice(0, 8), nDiffs: diffs.length };
  }, snap ?? {});
  check('snapshot re-applies cleanly (idempotent)', roundTrip.n > 0 && roundTrip.nDiffs === 0, JSON.stringify(roundTrip));
  const toastShown = await page.locator('.eclipse-debug-toast.ed-show').count();
  check('copy shows a toast', toastShown === 1);

  // 8. Backquote hides / shows.
  await page.mouse.click(5, vh - 5);
  await page.keyboard.press('Backquote');
  await sleep(100);
  const hidden = await page.evaluate(() => document.querySelector('.eclipse-debug').hidden && document.querySelector('.eclipse-debug-plot').hidden);
  check('` hides the debug UI', hidden);
  await page.keyboard.press('Backquote');
  await sleep(100);
  check('` shows it again', await page.evaluate(() => !document.querySelector('.eclipse-debug').hidden));

  // 9. Live history strip after motion.
  await button('toggle').click();
  await sleep(900);
  await page.screenshot({ path: path.join(outDir, '06-live-history.png') });
  await waitFor(() => Math.abs(window.__app.ctx.state.p - window.__app.ctx.state.target) < 0.003, 6000);
} catch (err) {
  errors.push(`test: ${err?.stack || err}`);
} finally {
  await browser?.close().catch(() => {});
  await server?.close().catch(() => {});
  rmSync(cacheDir, { recursive: true, force: true });
}
const failed = results.filter((r) => !r.ok);
const summary = { ok: failed.length === 0 && errors.length === 0, passed: results.length - failed.length, failed: failed.length, results, errors: [...new Set(errors)].slice(0, 20), out: outDir };
console.log(JSON.stringify(summary, null, 2));
process.exit(summary.ok ? 0 : 1);