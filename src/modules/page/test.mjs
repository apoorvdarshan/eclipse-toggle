#!/usr/bin/env node
/**
 * page module behaviour test (live mode, no capture): canvas fade-in, theme sync (data-theme, color-scheme,
 * --eclipse-t, theme-color), per-element light-front reveal order, mute button + M shortcut + persistence, hint
 * dismissal, and the no-WebGL fallback (click, D shortcut, keyboard, drag, persistence, theme sync).
 * Private Vite server (random port, own cache dir) + installed Chrome headless via playwright-core (temp profile).
 *   node src/modules/page/test.mjs
 */
import { createServer } from 'vite';
import { chromium } from 'playwright-core';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const CHROME_ARGS = ['--ignore-gpu-blocklist', '--enable-unsafe-swiftshader', '--disable-background-timer-throttling',
  '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows', '--mute-audio', '--hide-scrollbars'];

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const cacheDir = path.join(ROOT, 'node_modules', `.vite-page-test-${process.pid}`);
const port = 20000 + Math.floor(Math.random() * 20000);
let server;
let browser;
try {
  server = await createServer({
    root: ROOT, configFile: path.join(ROOT, 'vite.config.ts'), cacheDir, logLevel: 'error', clearScreen: false,
    server: { host: '127.0.0.1', port, strictPort: false, hmr: false, watch: null },
  });
  await server.listen();
  const base = server.resolvedUrls?.local?.[0] ?? `http://127.0.0.1:${port}/`;
  browser = await chromium.launch({ channel: 'chrome', headless: true, args: CHROME_ARGS });

  // ───────────────────────── WebGL page ─────────────────────────
  {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: 'dark' });
    // Count AudioContext constructions: nothing may be created before a user gesture.
    await context.addInitScript(() => {
      window.__acCount = 0;
      const AC = window.AudioContext;
      if (AC) {
        window.AudioContext = class extends AC {
          constructor(...a) {
            super(...a);
            window.__acCount++;
          }
        };
      }
    });
    const page = await context.newPage();
    const errors = [];
    page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(base, { waitUntil: 'load' });
    check('pre-paint theme = dark', (await page.evaluate(() => document.documentElement.dataset.theme)) === 'dark');
    check('html.ec-boot set', await page.evaluate(() => document.documentElement.classList.contains('ec-boot')));
    await page.waitForFunction(() => window.__app && window.__app.ready === true, null, { timeout: 60000 });
    await page.waitForFunction(() => document.getElementById('app').classList.contains('is-live'), null, { timeout: 5000 });
    check('container is-live after first frame', true);
    await page.waitForFunction(() => getComputedStyle(document.querySelector('#app > canvas')).opacity === '1', null, { timeout: 5000 });
    check('canvas faded in', true);
    await sleep(600);
    check('no AudioContext before a gesture', (await page.evaluate(() => window.__acCount)) === 0);
    const meta0 = await page.evaluate(() => document.querySelector('meta[name="theme-color"]').content);
    check('theme-color dark', meta0 === '#050407', meta0);
    await sleep(3400);
    const hintOpacity = await page.evaluate(() => Number(getComputedStyle(document.querySelector('.ec-hint')).opacity));
    check('hint visible after intro', hintOpacity > 0.5, String(hintOpacity));

    // Mute: click, M shortcut, persistence.
    await page.click('.ec-sound');
    let st = await page.evaluate(() => ({ pressed: document.querySelector('.ec-sound').getAttribute('aria-pressed'), muted: window.__app.ctx.state.muted, ls: localStorage.getItem('eclipse-muted') }));
    check('mute click → muted', st.pressed === 'true' && st.muted === true && st.ls === '1', JSON.stringify(st));
    await page.keyboard.press('m');
    st = await page.evaluate(() => ({ pressed: document.querySelector('.ec-sound').getAttribute('aria-pressed'), muted: window.__app.ctx.state.muted, ls: localStorage.getItem('eclipse-muted') }));
    check('M → unmuted', st.pressed === 'false' && st.muted === false && st.ls === '0', JSON.stringify(st));
    await page.keyboard.press('m');

    // Record per-frame reveal values during a toggle.
    await page.evaluate(() => {
      const rec = (window.__pageRec = []);
      const q = (s) => document.querySelector(s);
      const tick = () => {
        rec.push({
          t: performance.now(),
          theme: document.documentElement.dataset.theme,
          et: getComputedStyle(document.documentElement).getPropertyValue('--eclipse-t').trim(),
          meta: q('meta[name="theme-color"]').content,
          word: q('.ec-wordmark').style.getPropertyValue('--s'),
          hint: q('.ec-hint').style.getPropertyValue('--s'),
          status: q('.ec-status').style.getPropertyValue('--s'),
          sound: q('.ec-sound').style.getPropertyValue('--s'),
        });
        if (rec.length < 600) requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
    const sw = await page.$('.eclipse-switch');
    if (sw) await sw.click();
    else await page.evaluate(() => window.__app.ctx.api.toggle('pointer'));
    await sleep(150);
    check('data-theme follows committed target', (await page.evaluate(() => document.documentElement.dataset.theme)) === 'light');
    check('color-scheme light', (await page.evaluate(() => document.documentElement.style.colorScheme)) === 'light');
    await sleep(3200);
    const rec = await page.evaluate(() => window.__pageRec);
    const last = rec[rec.length - 1];
    check('--eclipse-t reached 1', last.et === '1', last.et);
    check('theme-color reached light', last.meta === '#eee8df', last.meta);
    const firstAbove = (k) => rec.findIndex((r) => Number(r[k] || 0) >= 0.5);
    const order = { hint: firstAbove('hint'), word: firstAbove('word'), status: firstAbove('status'), sound: firstAbove('sound') };
    check('reveal cascades from the knob (hint before far corners)', order.hint >= 0 && order.hint <= order.status && order.hint <= order.sound, JSON.stringify(order));
    const ets = rec.map((r) => Number(r.et)).filter((v) => !Number.isNaN(v));
    const monotonic = ets.every((v, i) => i === 0 || v >= ets[i - 1] - 1e-6);
    check('--eclipse-t monotonic during dark→light', monotonic);
    // Animated, not stepped: several distinct values and no big jump between consecutive frames (the count alone
    // depends on the headless frame rate and on how fast the choreography's theme curve rises).
    const distinct = new Set(rec.map((r) => r.et)).size;
    let maxJump = 0;
    for (let i = 1; i < ets.length; i++) maxJump = Math.max(maxJump, Math.abs(ets[i] - ets[i - 1]));
    const fps = rec.length > 1 ? Math.round(((rec.length - 1) * 1000) / (rec[rec.length - 1].t - rec[0].t)) : 0;
    check('--eclipse-t animated (continuous, no big jumps)', distinct >= 8 && maxJump < 0.3, `${distinct} values, max frame jump ${maxJump.toFixed(3)}, ${fps} fps`);
    const hintHidden = await page.evaluate(() => document.querySelector('.ec-hint').hidden);
    check('hint dismissed after first interaction', hintHidden);
    const statusLight = await page.evaluate(() => Number(getComputedStyle(document.querySelector('.ec-status__word--light')).opacity));
    check('status shows Light', statusLight > 0.99, String(statusLight));

    // Reload: persistence of mute (and the controller persists the theme).
    await page.reload({ waitUntil: 'load' });
    const pre = await page.evaluate(() => document.documentElement.dataset.theme);
    check('pre-paint restores stored theme', pre === 'light', pre);
    await page.waitForFunction(() => window.__app && window.__app.ready === true, null, { timeout: 60000 });
    st = await page.evaluate(() => ({ pressed: document.querySelector('.ec-sound').getAttribute('aria-pressed'), muted: window.__app.ctx.state.muted }));
    check('mute persisted across reload', st.pressed === 'true' && st.muted === true, JSON.stringify(st));
    const meta1 = await page.evaluate(() => document.querySelector('meta[name="theme-color"]').content);
    check('theme-color light after reload', meta1 === '#eee8df', meta1);
    check('no console errors (WebGL page)', errors.length === 0, errors.slice(0, 3).join(' | '));
    await context.close();
  }

  // ───────────────────────── fallback ─────────────────────────
  for (const reduced of [false, true]) {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: 'dark', reducedMotion: reduced ? 'reduce' : 'no-preference' });
    const page = await context.newPage();
    const errors = [];
    page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(base + '?nowebgl=1', { waitUntil: 'load' });
    await page.waitForFunction(() => window.__app && window.__app.ready === true, null, { timeout: 60000 });
    const tag = reduced ? ' [reduced motion]' : '';
    check('fallback rendered' + tag, await page.evaluate(() => !!document.querySelector('.fb .fb-switch')));
    const get = () => page.evaluate(() => ({
      aria: document.querySelector('.fb-switch').getAttribute('aria-checked'),
      ls: localStorage.getItem('eclipse-theme'),
      theme: document.documentElement.dataset.theme,
      et: getComputedStyle(document.documentElement).getPropertyValue('--eclipse-t').trim(),
    }));
    let s = await get();
    check('fallback starts dark' + tag, s.aria === 'true' && s.theme === 'dark', JSON.stringify(s));
    await page.click('.fb-switch');
    await sleep(reduced ? 900 : 2600);
    s = await get();
    check('fallback click → light' + tag, s.aria === 'false' && s.ls === 'light' && s.theme === 'light' && s.et === '1', JSON.stringify(s));
    await page.keyboard.press('d');
    await sleep(reduced ? 900 : 2600);
    s = await get();
    check('fallback D → dark' + tag, s.aria === 'true' && s.ls === 'dark' && s.et === '0', JSON.stringify(s));
    await page.focus('.fb-switch');
    await page.keyboard.press('Space');
    await sleep(reduced ? 900 : 2600);
    s = await get();
    check('fallback Space → light' + tag, s.aria === 'false' && s.ls === 'light', JSON.stringify(s));
    // Drag the knob from the left (light) slot to the right (dark) slot.
    const box = await page.locator('.fb-knob').boundingBox();
    const tr = await page.locator('.fb-switch').boundingBox();
    const y = box.y + box.height / 2;
    await page.mouse.move(box.x + box.width / 2, y);
    await page.mouse.down();
    const steps = 14;
    for (let i = 1; i <= steps; i++) {
      await page.mouse.move(box.x + box.width / 2 + (tr.width * 0.5 * i) / steps, y);
      await sleep(16);
    }
    const mid = await page.evaluate(() => getComputedStyle(document.querySelector('.fb')).getPropertyValue('--kx').trim());
    await page.mouse.up();
    await sleep(reduced ? 900 : 2600);
    s = await get();
    check('fallback drag → dark' + tag, s.aria === 'true' && s.ls === 'dark' && s.et === '0', JSON.stringify(s) + ' kx mid-drag ' + mid);
    await page.reload({ waitUntil: 'load' });
    await page.waitForFunction(() => window.__app && window.__app.ready === true, null, { timeout: 60000 });
    s = await get();
    check('fallback persisted theme' + tag, s.aria === 'true' && s.theme === 'dark', JSON.stringify(s));
    check('no console errors (fallback)' + tag, errors.length === 0, errors.slice(0, 3).join(' | '));
    await context.close();
  }
} catch (err) {
  check('harness', false, err?.stack || String(err));
} finally {
  await browser?.close().catch(() => {});
  await server?.close().catch(() => {});
  rmSync(cacheDir, { recursive: true, force: true });
}
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
