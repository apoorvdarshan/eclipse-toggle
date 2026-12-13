#!/usr/bin/env node
/**
 * Live (non-capture) integration test for the audio module in headless Chrome with a real AudioContext.
 * Private Vite server + temporary browser profile + muted output (like scripts/shot.mjs). Checks:
 *   silent on load · no unlock from non-gesture toggles · unlock on a real pointer gesture over the switch ·
 *   toggle → air + chime (to light) and pad + ping (to dark) · press tick · mute/unmute · hidden tab suspends ·
 *   idle suspend · no console errors.
 *   node src/modules/audio/live-test.mjs [--solo audio] [--quick]
 *   node src/modules/audio/live-test.mjs --full   (all modules: real controller clicks, D shortcut, M mute, knob drag)
 */
import { createServer } from 'vite';
import { chromium } from 'playwright-core';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const argv = process.argv.slice(2);
const soloIdx = argv.indexOf('--solo');
const solo = soloIdx >= 0 ? argv[soloIdx + 1] : 'audio';
const quick = argv.includes('--quick');
const full = argv.includes('--full');
const cacheDir = path.join(root, 'node_modules', '.vite-audio-live', String(process.pid));
const port = 20000 + Math.floor(Math.random() * 20000);
const errors = [];
const checks = [];
const check = (name, ok, detail) => checks.push({ name, ok: !!ok, ...(detail === undefined ? {} : { detail }) });
let server;
let browser;
try {
  server = await createServer({
    root,
    configFile: path.join(root, 'vite.config.ts'),
    cacheDir,
    logLevel: 'error',
    clearScreen: false,
    server: { host: '127.0.0.1', port, strictPort: false, hmr: false, watch: null },
  });
  await server.listen();
  const base = server.resolvedUrls?.local?.[0] ?? `http://127.0.0.1:${port}/`;
  browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--mute-audio', '--ignore-gpu-blocklist', '--enable-unsafe-swiftshader'] });
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.stack || e.message}`));
  await page.goto(full ? `${base}?p=0` : `${base}?solo=${encodeURIComponent(solo)}&p=0`, { waitUntil: 'load', timeout: 60000 });
  await page.waitForFunction(() => window.__app && window.__app.ready === true, null, { timeout: 90000 });
  const inspect = () => page.evaluate(() => window.__app.ctx.modules.get('audio').inspect());
  const types = (s) => s.triggers.map((t) => t.type);
  const wait = (ms) => page.waitForTimeout(ms);

  let s = await inspect();
  check('silent on load (no AudioContext)', !s.created, s.state);
  if (full) {
    await wait(1500); // idle prebuild
    const rect = await page.evaluate(() => window.__app.ctx.layout.trackRectCss);
    const cx = rect.x + rect.w / 2;
    const cy = rect.y + rect.h / 2;
    const unit = rect.w / 4; // toggle-local unit in CSS px (track is 4 units wide)
    // 1. Real click on the track → the controller toggles (source 'pointer').
    await page.mouse.click(cx - unit * 0.5, cy, { delay: 90 });
    await wait(1500);
    s = await inspect();
    check('full: click unlocks', s.created && s.state === 'running', s.state);
    check('full: click → tick + air + chime', ['tick', 'air', 'chime'].every((t) => types(s).includes(t)), types(s));
    await wait(1500);
    // 2. D shortcut → to dark.
    await page.keyboard.press('d');
    await wait(1500);
    s = await inspect();
    check('full: D shortcut → pad + ping', types(s).includes('pad') && types(s).includes('ping'), types(s));
    await wait(1500);
    // 3. M mutes (page module) → no sounds on toggle; M again unmutes with a tick.
    await page.keyboard.press('m');
    await wait(100);
    let n0 = (await inspect()).triggers.length;
    check('full: M mutes', (await inspect()).muted === true);
    await page.keyboard.press('d');
    await wait(1300);
    s = await inspect();
    check('full: muted toggle is silent', s.triggers.slice(n0).every((t) => t.type === 'mute'), s.triggers.slice(n0).map((t) => t.type));
    await page.keyboard.press('m');
    await wait(150);
    s = await inspect();
    check('full: M unmutes with a tick', !s.muted && types(s).slice(-3).includes('tick'), types(s).slice(-3));
    await wait(2500);
    // 4. Drag the knob from wherever it rests across the track and back (scrubs the eclipse).
    const p0 = await page.evaluate(() => window.__app.ctx.state.p);
    const from = p0 > 0.5 ? -0.91 : 0.91;
    const to = -from;
    n0 = (await inspect()).triggers.length;
    await page.mouse.move(cx + from * unit, cy);
    await page.mouse.down();
    for (let i = 1; i <= 40; i++) {
      await page.mouse.move(cx + (from + ((to - from) * i) / 40) * unit, cy);
      await wait(25);
    }
    for (let i = 1; i <= 20; i++) {
      await page.mouse.move(cx + (to + ((from * 0.2 - to) * i) / 20) * unit, cy);
      await wait(25);
    }
    await page.mouse.up();
    await wait(1500);
    s = await inspect();
    const dragTypes = s.triggers.slice(n0).map((t) => t.type);
    check('full: drag → rim + diamond-ring sounds both ways', dragTypes.includes('rim') && dragTypes.includes('chime') && dragTypes.includes('ping'), dragTypes);
    await wait(500);
  } else {
  await page.evaluate(() => window.__app.toggle('demo'));
  await wait(1200);
  s = await inspect();
  check('non-gesture toggle does not unlock', !s.created, s.state);
  await page.evaluate(() => window.__app.reset(0));
  await wait(1500); // let the idle-time asset prebuild finish, as it would before a real first click

  // Real pointer gesture over the switch area.
  const rect = await page.evaluate(() => window.__app.ctx.layout.trackRectCss);
  await page.mouse.move(rect.x + rect.w * 0.75, rect.y + rect.h / 2);
  await page.mouse.down();
  await page.evaluate(() => {
    window.__app.ctx.state.press = 1; // the controller would ease this; no controller in solo mode
  });
  await wait(120);
  await page.mouse.up();
  await page.evaluate(() => {
    window.__app.ctx.state.press = 0;
  });
  await wait(150);
  s = await inspect();
  check('pointer gesture unlocks + runs', s.created && s.state === 'running', s.state);
  // Our own work inside the gesture (the AudioContext constructor itself is browser/device cost, reported apart).
  check('gesture cost small (idle-prebuilt assets)', s.unlockMs - s.contextMs < 8, {
    engineMs: Math.round((s.unlockMs - s.contextMs) * 10) / 10,
    contextMs: Math.round(s.contextMs * 10) / 10,
    prebuilt: s.prebuilt,
  });
  check('press tick', types(s).includes('tick'), types(s));

  await page.evaluate(() => window.__app.toggle('pointer'));
  await wait(1400);
  s = await inspect();
  check('to light: air + chime', types(s).includes('air') && types(s).includes('chime'), types(s));
  const chime = s.triggers.find((t) => t.type === 'chime');
  // Where the flash crosses 0.5 on the *current* curves (the choreography may be retuned at any time).
  const flareOnP = await page.evaluate(async () => {
    const C = await import('/src/core/choreo.ts');
    const st = { ...window.__app.ctx.state, reducedMotion: false };
    const ch = C.createChannels();
    for (let i = 0; i <= 2000; i++) {
      st.p = i / 2000;
      if (C.computeChannels(st, ch).flare >= 0.5) return st.p;
    }
    return -1;
  });
  check('chime at the diamond ring (flare rising through 0.5, within one frame of p)', chime && flareOnP > 0 && Math.abs(chime.p - flareOnP) < 0.035, { chimeP: chime?.p, flareOnP });
  await wait(1500);
  await page.evaluate(() => window.__app.toggle('keyboard'));
  await wait(1400);
  s = await inspect();
  check('to dark: pad + ping', types(s).includes('pad') && types(s).includes('ping'), types(s));
  await wait(1500);

  // Mute (page module emits 'mute' and sets state.muted).
  await page.evaluate(() => {
    const c = window.__app.ctx;
    c.state.muted = true;
    c.events.emit('mute', { muted: true });
  });
  const before = (await inspect()).triggers.length;
  await page.evaluate(() => window.__app.toggle('pointer'));
  await wait(1300);
  s = await inspect();
  const newTypes = s.triggers.slice(before).map((t) => t.type);
  check('muted: no new sounds', newTypes.every((t) => t === 'mute'), newTypes);
  await page.evaluate(() => {
    const c = window.__app.ctx;
    c.state.muted = false;
    c.events.emit('mute', { muted: false });
  });
  await wait(200);
  s = await inspect();
  check('unmute ticks', types(s).slice(-2).includes('tick') && types(s).includes('unmute'), types(s).slice(-3));

  // Hidden tab → suspended.
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { value: true, configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await wait(450);
  s = await inspect();
  check('hidden tab suspends', s.state === 'suspended', s.state);
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { value: false, configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.evaluate(() => window.__app.toggle('keyboard'));
  await wait(900);
  s = await inspect();
  check('wakes on the next transition', s.state === 'running', s.state);

  }
  if (!quick) {
    // Pad tail (≈4.6 s) + reverb (3.6 s) + idle (5 s) ≈ 13 s after the last transition.
    let waited = 0;
    do {
      await wait(1000);
      waited += 1;
      s = await inspect();
    } while (s.state !== 'suspended' && waited < 20);
    check('idle suspend after the tail', s.state === 'suspended', `${s.state} after ${waited + 0.9}s`);
  }
} catch (err) {
  errors.push(`live-test: ${err?.stack || String(err)}`);
} finally {
  await browser?.close().catch(() => {});
  await server?.close().catch(() => {});
  rmSync(cacheDir, { recursive: true, force: true });
}
const ok = errors.length === 0 && checks.every((c) => c.ok);
console.log(JSON.stringify({ ok, solo, checks, errors: [...new Set(errors)].slice(0, 20) }, null, 2));
process.exit(ok ? 0 : 1);