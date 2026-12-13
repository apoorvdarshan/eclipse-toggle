#!/usr/bin/env node
/**
 * Controller behaviour test (live mode, real input through headless Chrome).
 *   node src/modules/controller/test.mjs
 * Checks: accessible switch, click/tap, keyboard (Tab/Space/Enter/arrows/D), drag scrub + commit, rubber band,
 * flick, slow-drag revert, Escape revert, rapid clicks, persistence, system scheme, reduced motion, hover/pointer,
 * touch, scrub/api hooks, and console errors. Writes .shots/controller/test/{results.json,*.png}.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { ROOT, startHarness, installRecorder, geometry, state } from './harness.mjs';

const OUT = path.join(ROOT, '.shots/controller/test');
mkdirSync(OUT, { recursive: true });
const SOLO = process.env.CTRL_SOLO ?? 'silk,track,knob,controller';
const VIEWPORT = { width: 1200, height: 750 };

const results = [];
const errors = [];
let h;

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}
const near = (a, b, eps) => Math.abs(a - b) <= eps;
const r3 = (x) => Math.round(x * 1000) / 1000;

const ONLY = process.env.CTRL_ONLY ? process.env.CTRL_ONLY.split(',') : null;

async function test(name, fn) {
  if (ONLY && !ONLY.some((o) => name.includes(o))) return;
  const t0 = Date.now();
  try {
    const info = await fn();
    results.push({ name, ok: true, ms: Date.now() - t0, ...(info ? { info } : {}) });
    console.error(`  ✓ ${name}`);
  } catch (err) {
    results.push({ name, ok: false, ms: Date.now() - t0, error: String(err?.message ?? err).split('\n')[0] });
    console.error(`  ✗ ${name}: ${String(err?.message ?? err).split('\n')[0]}`);
  }
}

function newContext(opts = {}) {
  return h.browser.newContext({
    viewport: VIEWPORT,
    deviceScaleFactor: 1,
    colorScheme: opts.scheme ?? 'dark',
    reducedMotion: opts.reduced ? 'reduce' : 'no-preference',
    hasTouch: !!opts.touch,
  });
}

async function waitReady(page) {
  await page.waitForFunction(() => window.__app && window.__app.ready === true, null, { timeout: 90000 });
  await installRecorder(page);
  await page.waitForTimeout(150); // a few live frames: layout computed, switch placed
}

async function open(context, query = '') {
  const page = await context.newPage();
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.stack || e.message}`));
  await page.route('**/favicon.ico', (r) => r.fulfill({ status: 204, body: '' }));
  await page.goto(`${h.base}?solo=${SOLO}&q=low${query}`, { waitUntil: 'load', timeout: 60000 });
  await waitReady(page);
  return page;
}

const until = (page, fn, arg, timeout = 15000) => page.waitForFunction(fn, arg, { timeout, polling: 16 });
const settled = (page, target, timeout = 15000) =>
  until(page, (t) => {
    const s = window.__app.ctx.state;
    return s.p === t && s.target === t && !s.dragging;
  }, target, timeout);
const events = (page) => page.evaluate(() => window.__ctl.events.slice());
const toggles = async (page) => (await events(page)).filter((e) => e.type === 'toggle');
const frames = (page) => page.evaluate(() => window.__ctl.frames.slice());
const clearLog = (page) =>
  page.evaluate(() => {
    window.__ctl.events.length = 0;
    window.__ctl.frames.length = 0;
  });
const aria = (page) => page.getAttribute('[data-eclipse-switch]', 'aria-checked');
const stored = (page) => page.evaluate(() => localStorage.getItem('eclipse-theme'));
async function resetTo(page, theme) {
  await page.evaluate((t) => window.__app.ctx.api.setTarget(t, { instant: true, source: 'test' }), theme);
  await page.waitForTimeout(120);
  await clearLog(page);
}
async function blur(page) {
  await page.evaluate(() => document.activeElement instanceof HTMLElement && document.activeElement.blur());
}

h = await startHarness('test');
try {
  await test('unit: springs, knobPose inverse, rubber band, flick estimator (deterministic, via Vite SSR)', async () => {
    const ph = await h.server.ssrLoadModule('/src/modules/controller/physics.ts');
    const ch = await h.server.ssrLoadModule('/src/core/choreo.ts');
    // Exact critically damped step: one big step == many small ones == the analytic solution.
    const [x1, v1] = ph.critStep(0, 0, 1, 3.2, 0.5);
    let x = 0;
    let v = 0;
    for (let i = 0; i < 500; i++) [x, v] = ph.critStep(x, v, 1, 3.2, 0.001);
    assert(Math.abs(x1 - x) < 1e-9 && Math.abs(v1 - v) < 1e-9, 'critStep is step-size independent');
    assert(Math.abs(x1 - (1 - 2.6 * Math.exp(-1.6))) < 1e-12, 'critStep matches 1 − (1 + ωt)e^(−ωt)');
    const [e1, ev] = ph.ease01(0.999, 10, 1, 10, 0.01); // would overshoot to ≈1.09 still moving outward
    assert(e1 === 1 && ev === 0, `ease01 clamps and kills outward velocity at the bound (${e1}, ${ev})`);
    const [e2] = ph.ease01(0.2, 0, 0, 26, 0.05);
    assert(e2 > 0 && e2 < 0.2, 'ease01 eases toward 0 without undershoot');
    // Inverse pose (bisection) against the live choreo curve.
    let worst = 0;
    for (let k = 0.005; k < 1; k += 0.005) worst = Math.max(worst, Math.abs(ch.knobPose(ph.invKnobPose(k)) - k));
    assert(worst < 1e-6, `knobPose(invKnobPose(k)) = k (worst ${worst})`);
    // Drag mapping: exact ends, monotonic, no jumps (the flat anticipation zone is blended).
    let prev = -1;
    let maxStep = 0;
    for (let i = 0; i <= 20000; i++) {
      const p = ph.knobToP(i / 20000);
      assert(p >= prev - 1e-12, 'knobToP is monotonic');
      if (prev >= 0) maxStep = Math.max(maxStep, p - prev);
      prev = p;
    }
    assert(ph.knobToP(0) === 0 && ph.knobToP(1) === 1, 'knobToP ends are exact');
    assert(maxStep < 0.005, `knobToP is continuous (max step ${maxStep} per 5e-5 of travel)`);
    // Rubber band: identity inside, bounded and continuous outside.
    assert(ph.rubberBand(0.37, 0.085) === 0.37, 'identity inside');
    assert(ph.rubberBand(-50, 0.085) > -0.085 && ph.rubberBand(51, 0.085) < 1.085, 'bounded');
    assert(Math.abs(ph.rubberBand(-1e-6, 0.085)) < 1e-5 && Math.abs(ph.rubberBand(1 + 1e-6, 0.085) - 1) < 1e-5, 'continuous at the ends');
    // Flick estimator.
    const steady = Array.from({ length: 12 }, (_, i) => ({ t: 1000 + i * 8, k: 0.2 + i * 0.024 }));
    const vSteady = ph.flickVelocity(steady, 1000 + 88 + 4);
    assert(Math.abs(vSteady - 3) < 0.02, `steady 3/s drag → ${vSteady}`);
    const holdFlick = [{ t: 0, k: 1 }, ...Array.from({ length: 6 }, (_, i) => ({ t: 150 + (i + 1) * 8, k: 1 - ((i + 1) / 6) * 0.22 }))];
    const vHold = ph.flickVelocity(holdFlick, 150 + 48 + 6);
    assert(vHold < -3.5, `press-hold-flick is not diluted by the hold (${vHold})`);
    assert(ph.flickVelocity(steady, 1000 + 88 + 110) === 0, 'a rested pointer is not a flick');
    const vFade = ph.flickVelocity(steady, 1000 + 88 + 66);
    assert(vFade > 0 && vFade < vSteady, `velocity fades with rest (${vFade})`);
    const bunched = [{ t: 0, k: 0.5 }, { t: 30, k: 0.5 }, { t: 30.4, k: 0.42 }, { t: 30.8, k: 0.34 }];
    assert(Number.isFinite(ph.flickVelocity(bunched, 32)) && ph.flickVelocity(bunched, 32) < 0, 'bunched coalesced events stay finite');
    return { vSteady: r3(vSteady), vHoldFlick: r3(vHold), vFaded: r3(vFade), knobToPMaxStep: r3(maxStep), invWorst: worst };
  });

  const ctxA = await newContext();
  const page = await open(ctxA);

  await test('accessible switch: role, name, state, shortcut, placement', async () => {
    const sw = page.getByRole('switch', { name: 'Dark mode' });
    assert((await sw.count()) === 1, 'exactly one switch named "Dark mode"');
    assert((await sw.getAttribute('aria-checked')) === 'true', 'aria-checked=true in dark');
    assert((await sw.getAttribute('aria-keyshortcuts')) === 'D', 'aria-keyshortcuts=D');
    assert((await sw.getAttribute('type')) === 'button', 'type=button');
    const snap = await sw.ariaSnapshot();
    const box = await sw.boundingBox();
    const g = await geometry(page);
    assert(
      box.x <= g.rect.x + 0.5 && box.y <= g.rect.y + 0.5 && box.x + box.width >= g.rect.x + g.rect.w - 0.5 && box.y + box.height >= g.rect.y + g.rect.h - 0.5,
      'switch covers the track rect',
    );
    const style = await sw.evaluate((el) => {
      const cs = getComputedStyle(el);
      return { touchAction: cs.touchAction, background: cs.backgroundColor, outline: cs.outlineStyle };
    });
    assert(style.touchAction === 'none', 'touch-action none');
    assert((await page.evaluate(() => document.querySelector('canvas')?.getAttribute('aria-hidden'))) === 'true', 'canvas aria-hidden');
    return { snap, box: { x: r3(box.x), y: r3(box.y), w: r3(box.width), h: r3(box.height) }, trackRect: g.rect, style };
  });

  await test('click on the track toggles dark → light, persists, settles', async () => {
    await resetTo(page, 0);
    const g = await geometry(page);
    await page.mouse.click(g.sun.x, g.sun.y);
    const s0 = await state(page);
    assert(s0.target === 1, `target 1 right after the click (got ${s0.target})`);
    assert((await aria(page)) === 'false', 'aria-checked=false in light');
    await settled(page, 1);
    const ev = await events(page);
    const tg = ev.filter((e) => e.type === 'toggle');
    assert(tg.length === 1 && tg[0].source === 'pointer' && tg[0].target === 1, `one pointer toggle event (${JSON.stringify(tg)})`);
    const settle = ev.find((e) => e.type === 'settle');
    assert(settle && settle.theme === 1, 'settle event');
    assert((await stored(page)) === 'light', 'persisted "light"');
    const fr = await frames(page);
    const t0 = tg[0].t;
    const at = (v) => fr.find((f) => f.p >= v);
    return {
      tKnobLeaves: r3(fr.find((f) => f.knob > 0.02).t - t0),
      tTotality: r3(at(0.45).t - t0),
      tP95: r3(at(0.95).t - t0),
      tSettle: r3(settle.t - t0),
      maxKnob: r3(Math.max(...fr.map((f) => f.knob))),
      maxPress: r3(Math.max(...fr.map((f) => f.press))),
    };
  });

  await test('tap on the knob toggles light → dark', async () => {
    await resetTo(page, 1);
    const g = await geometry(page);
    await page.mouse.click(g.knob.x, g.knob.y);
    assert((await state(page)).target === 0, 'target 0');
    await settled(page, 0);
    const tg = await toggles(page);
    assert(tg.length === 1 && tg[0].source === 'pointer', 'one pointer toggle');
    assert((await stored(page)) === 'dark', 'persisted "dark"');
  });

  await test('mouse focus does not show the keyboard focus ring', async () => {
    await page.waitForTimeout(300);
    const s = await state(page);
    assert(s.focus < 0.05, `focus ${r3(s.focus)} should stay ~0 after a mouse click`);
  });

  await test('keyboard: Tab → focus-visible; Space, Enter, ArrowLeft/Right', async () => {
    await page.mouse.click(6, VIEWPORT.height - 6); // focus navigation starts from the canvas (before the switch)
    await blur(page);
    await resetTo(page, 0);
    await page.keyboard.press('Tab');
    assert(await page.evaluate(() => document.activeElement?.hasAttribute('data-eclipse-switch')), 'Tab focuses the switch');
    await until(page, () => window.__app.ctx.state.focus > 0.95, null, 5000);
    await page.screenshot({ path: path.join(OUT, 'focus-visible.png') });
    await page.keyboard.press('Space');
    assert((await state(page)).target === 1, 'Space toggles');
    assert((await aria(page)) === 'false', 'aria follows');
    await page.keyboard.press('Enter');
    assert((await state(page)).target === 0, 'Enter toggles back');
    await page.keyboard.press('ArrowLeft');
    assert((await state(page)).target === 1, 'ArrowLeft → light (knob goes left)');
    await page.keyboard.press('ArrowLeft');
    assert((await state(page)).target === 1, 'ArrowLeft again stays light');
    await page.keyboard.press('ArrowRight');
    assert((await state(page)).target === 0, 'ArrowRight → dark');
    const tg = await toggles(page);
    assert(tg.length === 4 && tg.every((e) => e.source === 'keyboard'), `4 keyboard toggles (${tg.map((e) => e.source)})`);
    await page.waitForTimeout(200);
    const maxPress = Math.max(...(await frames(page)).map((f) => f.press));
    assert(maxPress > 0.5, `keyboard toggles squash the knob (max press ${r3(maxPress)})`);
    await settled(page, 0);
    return { maxPress: r3(maxPress) };
  });

  await test('D shortcut toggles anywhere except in text fields', async () => {
    await blur(page);
    await resetTo(page, 0);
    await page.keyboard.press('d');
    assert((await state(page)).target === 1, 'd toggles');
    await page.keyboard.press('Shift+D');
    assert((await state(page)).target === 0, 'Shift+D toggles');
    await page.keyboard.press('Alt+d');
    assert((await state(page)).target === 0, 'Alt+d ignored');
    await page.evaluate(() => {
      const i = document.createElement('input');
      i.id = '__t';
      i.style.cssText = 'position:fixed;left:8px;top:8px;z-index:9';
      document.body.appendChild(i);
      i.focus();
    });
    await page.keyboard.type('dd');
    assert((await state(page)).target === 0, 'typing "d" in an input does not toggle');
    assert((await page.inputValue('#__t')) === 'dd', 'the input received the text');
    await page.evaluate(() => document.getElementById('__t')?.remove());
    const tg = await toggles(page);
    assert(tg.length === 2 && tg.every((e) => e.source === 'shortcut'), `2 shortcut toggles (${tg.length})`);
    await settled(page, 0);
  });

  await test('drag scrubs the eclipse, rubber-bands past the end, commits on release', async () => {
    await resetTo(page, 0);
    const g = await geometry(page);
    const y = g.knob.y;
    await page.mouse.move(g.knob.x, y);
    await page.mouse.down();
    const midX = g.center.x;
    for (let i = 1; i <= 14; i++) {
      await page.mouse.move(g.knob.x + ((midX - g.knob.x) * i) / 14, y);
      await page.waitForTimeout(25);
    }
    await page.waitForTimeout(450);
    let s = await state(page);
    assert(s.dragging, 'dragging');
    assert(s.target === 0, 'target unchanged while dragging');
    assert(near(s.knob, 0.5, 0.06), `knob follows the pointer (${r3(s.knob)})`);
    assert(s.p > 0.35 && s.p < 0.65, `p scrubbed mid-eclipse (${r3(s.p)})`);
    assert((await aria(page)) === 'true', 'aria unchanged while dragging');
    const cursor = await page.evaluate(() => getComputedStyle(document.documentElement).cursor);
    assert(cursor === 'grabbing', `grabbing cursor while dragging (${cursor})`);
    await page.screenshot({ path: path.join(OUT, 'drag-mid.png') });
    const mid = { knob: r3(s.knob), p: r3(s.p) };
    const farX = g.sun.x - 0.7 * g.perUnit;
    for (let i = 1; i <= 10; i++) {
      await page.mouse.move(midX + ((farX - midX) * i) / 10, y);
      await page.waitForTimeout(25);
    }
    await page.waitForTimeout(400);
    s = await state(page);
    assert(s.knob > 1 && s.knob < 1.1, `rubber band beyond the end (${r3(s.knob)})`);
    assert(s.p === 1, `p = 1 at the end (${s.p})`);
    await page.screenshot({ path: path.join(OUT, 'drag-end.png') });
    const end = { knob: r3(s.knob), p: s.p };
    await page.mouse.up();
    s = await state(page);
    assert(s.target === 1 && !s.dragging, 'committed to light on release');
    const tg = await toggles(page);
    assert(tg.length === 1 && tg[0].source === 'drag', `one drag toggle (${JSON.stringify(tg)})`);
    await settled(page, 1);
    await page.mouse.move(8, 8); // leave the pill: no magnetic lean
    await until(page, () => Math.abs(window.__app.ctx.state.knob - 1) < 1e-3, null, 5000);
    const fr = await frames(page);
    let maxJump = 0;
    for (let i = 1; i < fr.length; i++) maxJump = Math.max(maxJump, Math.abs(fr[i].p - fr[i - 1].p));
    return { mid, end, cursor, maxPJumpPerFrame: r3(maxJump), stored: await stored(page) };
  });

  await test('slow partial drag springs back without toggling', async () => {
    await resetTo(page, 1);
    const g = await geometry(page);
    await page.mouse.move(g.knob.x, g.knob.y);
    await page.mouse.down();
    const dx = 0.3 * 2 * g.travel * g.perUnit;
    for (let i = 1; i <= 10; i++) {
      await page.mouse.move(g.knob.x + (dx * i) / 10, g.knob.y);
      await page.waitForTimeout(30);
    }
    await page.waitForTimeout(300);
    const mid = await state(page);
    assert(mid.dragging && mid.knob < 0.8 && mid.knob > 0.6, `knob dragged to ~0.7 (${r3(mid.knob)})`);
    await page.mouse.up();
    assert((await state(page)).target === 1, 'stays light');
    await settled(page, 1);
    const ev = await events(page);
    assert(!ev.some((e) => e.type === 'toggle'), 'no toggle event');
    assert(ev.some((e) => e.type === 'settle'), 'settles back');
    return { knobAtRelease: r3(mid.knob), pAtRelease: r3(mid.p) };
  });

  await test('flick commits in the flick direction', async () => {
    await resetTo(page, 1);
    const g = await geometry(page);
    await page.mouse.move(g.knob.x, g.knob.y);
    await page.mouse.down();
    // Press, hold a beat, then a quick flick over ~22 % of the travel (well short of halfway): the velocity must
    // carry it over (the hold must not dilute the estimate).
    const dx = 0.22 * 2 * g.travel * g.perUnit;
    await page.waitForTimeout(120);
    await page.mouse.move(g.knob.x + dx, g.knob.y, { steps: 6 });
    await page.mouse.up();
    const s = await state(page);
    const fr = await frames(page);
    const lastDrag = [...fr].reverse().find((x) => x.dragging);
    const rel = await page.evaluate(() => window.__app.ctx.modules.get('controller')?.lastRelease ?? null);
    assert(s.target === 0, `flicked to dark (target ${s.target}, knob at release ${lastDrag ? r3(lastDrag.knob) : '?'}, release ${JSON.stringify(rel)})`);
    const tg = await toggles(page);
    assert(tg.length === 1 && tg[0].source === 'drag', 'one drag toggle');
    await settled(page, 0);
    return { knobAtRelease: lastDrag ? r3(lastDrag.knob) : null, pAtRelease: lastDrag ? r3(lastDrag.p) : null, release: rel };
  });

  await test('catching the knob mid-flight holds it in place (no yank)', async () => {
    await resetTo(page, 0);
    const g0 = await geometry(page);
    await page.mouse.click(g0.sun.x, g0.sun.y); // → light: the knob starts gliding left
    await until(page, () => window.__app.ctx.state.knob > 0.15 && window.__app.ctx.state.knob < 0.6, null, 3000);
    const g = await geometry(page);
    await page.mouse.move(g.knob.x, g.knob.y);
    await page.mouse.down();
    await page.mouse.move(g.knob.x - 6, g.knob.y, { steps: 2 });
    await page.waitForTimeout(300);
    const s = await state(page);
    assert(s.dragging, 'dragging');
    const fr = await frames(page);
    const i0 = fr.findIndex((x) => x.dragging);
    const k0 = fr[i0].knob;
    const ks = fr.slice(i0).map((x) => x.knob);
    const excursion = Math.max(...ks.map((k) => Math.abs(k - k0)));
    assert(excursion < 0.06, `held near the catch point (k0 ${r3(k0)}, max excursion ${r3(excursion)})`);
    await page.mouse.up();
    await page.mouse.move(8, 8);
    const t = (await state(page)).target;
    await settled(page, t);
    return { caughtAt: r3(k0), maxExcursion: r3(excursion), committed: t };
  });

  await test('Escape during a drag reverts', async () => {
    await resetTo(page, 0);
    const g = await geometry(page);
    await page.mouse.move(g.knob.x, g.knob.y);
    await page.mouse.down();
    const dx = -0.8 * 2 * g.travel * g.perUnit;
    for (let i = 1; i <= 10; i++) {
      await page.mouse.move(g.knob.x + (dx * i) / 10, g.knob.y);
      await page.waitForTimeout(25);
    }
    await page.waitForTimeout(200);
    assert((await state(page)).p > 0.6, 'scrubbed past halfway');
    await page.keyboard.press('Escape');
    let s = await state(page);
    assert(!s.dragging && s.target === 0, 'Escape cancels the drag, stays dark');
    await page.mouse.up();
    s = await state(page);
    assert(s.target === 0, 'release after Escape does not toggle');
    await settled(page, 0);
    assert(!(await events(page)).some((e) => e.type === 'toggle'), 'no toggle event');
  });

  await test('rapid clicks stay consistent and velocity-continuous', async () => {
    await resetTo(page, 0);
    const g = await geometry(page);
    const N = 9;
    for (let i = 0; i < N; i++) {
      await page.mouse.click(g.center.x, g.center.y);
      await page.waitForTimeout(45);
    }
    const s = await state(page);
    assert(s.target === 1, `target ${s.target} after ${N} clicks (expected 1)`);
    assert((await aria(page)) === 'false', 'aria consistent');
    const tg = await toggles(page);
    assert(tg.length === N, `${N} toggle events (got ${tg.length})`);
    assert((await stored(page)) === 'light', 'persisted the final state');
    await settled(page, 1, 20000);
    const fr = await frames(page);
    let bad = 0;
    let maxAcc = 0;
    let maxKnobAcc = 0;
    for (let i = 1; i < fr.length; i++) {
      const a = fr[i - 1];
      const b = fr[i];
      if (![b.p, b.knob, b.pVel, b.knobVel].every(Number.isFinite)) bad++;
      if (b.p < 0 || b.p > 1 || b.knob < -0.2 || b.knob > 1.2) bad++;
      if (b.dt > 0) {
        maxAcc = Math.max(maxAcc, Math.abs(b.pVel - a.pVel) / b.dt);
        maxKnobAcc = Math.max(maxKnobAcc, Math.abs(b.knobVel - a.knobVel) / b.dt);
      }
    }
    assert(bad === 0, `${bad} invalid frames`);
    // Velocity continuity: the spring's acceleration is bounded (≤ ω²·1 + 2ω·|v| ≈ 18 /s²); a velocity jump would explode this.
    assert(maxAcc < 30, `p velocity is continuous (max |dv/dt| ${r3(maxAcc)})`);
    return { maxPAccel: r3(maxAcc), maxKnobAccel: r3(maxKnobAcc), frames: fr.length };
  });

  await test('held press squashes; release toggles; press eases out', async () => {
    await resetTo(page, 0);
    const g = await geometry(page);
    await page.mouse.move(g.sun.x, g.sun.y);
    await page.mouse.down();
    await page.waitForTimeout(160);
    const held = await state(page);
    assert(held.press > 0.9, `press while held (${r3(held.press)})`);
    assert(held.target === 0, 'no toggle before release');
    await page.mouse.up();
    assert((await state(page)).target === 1, 'toggle on release');
    await page.waitForTimeout(400);
    const after = await state(page);
    assert(after.press < 0.05, `press eased out (${r3(after.press)})`);
    await settled(page, 1);
    return { pressHeld: r3(held.press) };
  });

  await test('pressing then moving off the pill cancels (no toggle)', async () => {
    await resetTo(page, 1);
    const g = await geometry(page);
    await page.mouse.move(g.moon.x, g.moon.y);
    await page.mouse.down();
    await page.mouse.move(g.moon.x + 40, g.moon.y + 2.2 * g.perUnit, { steps: 6 });
    await page.mouse.up();
    await page.waitForTimeout(100);
    const s = await state(page);
    assert(s.target === 1 && !(await toggles(page)).length, 'no toggle after moving off');
    assert(s.press < 0.6, 'press released');
  });

  await test('clicks in the bounding-box corners (outside the pill) are ignored', async () => {
    await resetTo(page, 0);
    const box = await page.locator('[data-eclipse-switch]').boundingBox();
    await page.mouse.click(box.x + 3, box.y + 3);
    await page.mouse.click(box.x + box.width - 3, box.y + box.height - 3);
    await page.waitForTimeout(80);
    assert((await state(page)).target === 0 && !(await toggles(page)).length, 'corner clicks do not toggle');
  });

  await test('api: scrub holds a pose and releases; toggle; setTarget(instant)', async () => {
    await resetTo(page, 0);
    await page.evaluate(() => window.__app.ctx.api.scrub({ p: 0.47 }));
    await page.waitForTimeout(150);
    let s = await state(page);
    assert(s.p === 0.47, `held at 0.47 (${s.p})`);
    await page.evaluate(() => window.__app.ctx.api.scrub(null));
    await settled(page, 0);
    assert((await events(page)).some((e) => e.type === 'settle'), 'settles after release');
    await clearLog(page);
    await page.evaluate(() => window.__app.ctx.api.toggle());
    assert((await state(page)).target === 1, 'api.toggle flips');
    await page.evaluate(() => window.__app.ctx.api.setTarget(0, { instant: true }));
    s = await state(page);
    assert(s.p === 0 && s.target === 0 && s.pVel === 0 && s.knob === 0, 'instant lands at rest');
    const tg = await toggles(page);
    assert(tg.length === 2 && tg.every((e) => e.source === 'api'), 'api toggle events');
  });

  await test('hover, pointer NDC, pointerActive; cursor', async () => {
    await resetTo(page, 0);
    const g = await geometry(page);
    await page.mouse.move(8, VIEWPORT.height / 2);
    await until(page, () => window.__app.ctx.state.hover < 0.02, null, 5000);
    const ndcX = (g.sun.x / g.size.w) * 2 - 1;
    await page.mouse.move(g.sun.x, g.sun.y);
    await until(page, (x) => {
      const s = window.__app.ctx.state;
      return s.hover > 0.95 && s.pointerActive > 0.9 && Math.abs(s.pointer.x - x) < 0.02;
    }, ndcX, 5000);
    let s = await state(page);
    assert(near(s.pointer.x, ndcX, 0.02), `pointer.x ${r3(s.pointer.x)} ≈ ${r3(ndcX)}`);
    const cursor = await page.evaluate(() => getComputedStyle(document.querySelector('[data-eclipse-switch]')).cursor);
    assert(cursor === 'pointer', `pointer cursor over the toggle (${cursor})`);
    await page.screenshot({ path: path.join(OUT, 'hover.png') });
    await page.mouse.move(4, 4);
    await until(page, () => window.__app.ctx.state.hover < 0.05, null, 5000);
    s = await state(page);
    assert(s.pointer.x < -0.8 && s.pointer.y > 0.8, `pointer follows to the corner (${r3(s.pointer.x)}, ${r3(s.pointer.y)})`);
    await page.evaluate(() => document.documentElement.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, relatedTarget: null, pointerType: 'mouse' })));
    await until(page, () => window.__app.ctx.state.pointerActive < 0.1, null, 5000);
    await page.waitForTimeout(1200);
    s = await state(page);
    assert(Math.abs(s.pointer.x) < 0.25 && Math.abs(s.pointer.y) < 0.25, `pointer drifts home after leaving (${r3(s.pointer.x)}, ${r3(s.pointer.y)})`);
    return { cursor };
  });

  await ctxA.close();

  await test('persistence: reload restores the choice at rest, without animation', async () => {
    const ctx = await newContext();
    const p1 = await open(ctx);
    const g = await geometry(p1);
    await p1.mouse.click(g.sun.x, g.sun.y);
    assert((await stored(p1)) === 'light', 'stored "light"');
    await p1.reload({ waitUntil: 'load' });
    await p1.waitForFunction(() => window.__app && window.__app.ready === true, null, { timeout: 90000 });
    const s = await state(p1);
    assert(s.target === 1 && s.p === 1 && s.knob === 1 && s.pVel === 0, `restored light at rest (${JSON.stringify({ t: s.target, p: s.p, k: s.knob })})`);
    assert((await aria(p1)) === 'false', 'aria restored');
    const htmlTheme = await p1.evaluate(() => document.documentElement.dataset.theme);
    await installRecorder(p1);
    await p1.waitForTimeout(300);
    const fr = await frames(p1);
    assert(fr.length > 5 && fr.every((f) => f.p === 1 && f.knob === 1), 'no animation after reload');
    const g2 = await geometry(p1);
    await p1.mouse.click(g2.knob.x, g2.knob.y);
    assert((await stored(p1)) === 'dark', 'stored "dark"');
    await p1.reload({ waitUntil: 'load' });
    await p1.waitForFunction(() => window.__app && window.__app.ready === true, null, { timeout: 90000 });
    const s2 = await state(p1);
    assert(s2.target === 0 && s2.p === 0, 'restored dark');
    await ctx.close();
    return { htmlThemeAfterReload: htmlTheme };
  });

  await test('follows the system colour scheme until the user chooses', async () => {
    const ctx = await newContext({ scheme: 'light' });
    const p1 = await open(ctx);
    let s = await state(p1);
    assert(s.target === 1 && s.p === 1, 'starts light from prefers-color-scheme');
    await p1.emulateMedia({ colorScheme: 'dark' });
    await until(p1, () => window.__app.ctx.state.target === 0, null, 5000);
    const tg = await toggles(p1);
    assert(tg.length === 1 && tg[0].source === 'system', `system toggle event (${JSON.stringify(tg)})`);
    assert((await stored(p1)) === null, 'system changes are not persisted');
    await settled(p1, 0);
    const g = await geometry(p1);
    await p1.mouse.click(g.sun.x, g.sun.y);
    assert((await stored(p1)) === 'light', 'user choice persisted');
    await p1.emulateMedia({ colorScheme: 'light' });
    await p1.emulateMedia({ colorScheme: 'dark' });
    await p1.waitForTimeout(200);
    s = await state(p1);
    assert(s.target === 1, 'the explicit choice wins over later system changes');
    await ctx.close();
  });

  await test('reduced motion: quick, no overshoot, no drag inertia; live media change', async () => {
    const ctx = await newContext({ reduced: true });
    const p1 = await open(ctx);
    assert((await state(p1)).reducedMotion === true, 'state.reducedMotion');
    const g = await geometry(p1);
    await p1.mouse.click(g.sun.x, g.sun.y);
    await settled(p1, 1, 10000);
    const ev = await events(p1);
    const t0 = ev.find((e) => e.type === 'toggle').t;
    const t1 = ev.find((e) => e.type === 'settle').t;
    const fr = await frames(p1);
    const maxKnob = Math.max(...fr.map((f) => f.knob));
    const minKnob = Math.min(...fr.map((f) => f.knob));
    assert(maxKnob <= 1 + 1e-9 && minKnob >= -1e-9, `no knob overshoot (${minKnob}, ${maxKnob})`);
    assert(t1 - t0 < 1.2, `settles quickly (${r3(t1 - t0)} s)`);
    // Drag: the knob is pinned to the finger (clamped, no rubber band) and release carries no inertia.
    await clearLog(p1);
    const g2 = await geometry(p1);
    await p1.mouse.move(g2.knob.x, g2.knob.y);
    await p1.mouse.down();
    const farX = g2.knob.x - 0.6 * g2.perUnit;
    for (let i = 1; i <= 6; i++) {
      await p1.mouse.move(g2.knob.x + ((farX - g2.knob.x) * i) / 6, g2.knob.y);
      await p1.waitForTimeout(20);
    }
    await p1.waitForTimeout(100);
    const ds = await state(p1);
    assert(ds.knob === 1, `no rubber band in reduced motion (${ds.knob})`);
    await p1.mouse.up();
    const rs = await state(p1);
    assert(rs.pVel === 0 || Math.abs(rs.pVel) < 1e-9, 'no inertia on release');
    await p1.emulateMedia({ reducedMotion: 'no-preference' });
    await until(p1, () => window.__app.ctx.state.reducedMotion === false, null, 3000);
    await ctx.close();
    return { settleSeconds: r3(t1 - t0) };
  });

  await test('touch: tap toggles once; pointer goes inactive after lift', async () => {
    const ctx = await newContext({ touch: true });
    const p1 = await open(ctx);
    const g = await geometry(p1);
    await p1.touchscreen.tap(g.sun.x, g.sun.y);
    await p1.waitForTimeout(80);
    assert((await state(p1)).target === 1, 'tap toggles');
    const tg = await toggles(p1);
    assert(tg.length === 1 && tg[0].source === 'pointer', `exactly one toggle (${tg.length})`);
    await p1.waitForTimeout(1500);
    assert((await state(p1)).pointerActive < 0.1, 'touch pointer inactive after lift');
    await ctx.close();
  });

  await test('capture mode is deterministic (same toggle script → identical state)', async () => {
    const ctx = await newContext();
    const p1 = await ctx.newPage();
    p1.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
    await p1.goto(`${h.base}?solo=controller&capture=1&t=0&p=0`, { waitUntil: 'load' });
    await p1.waitForFunction(() => window.__app && window.__app.ready === true, null, { timeout: 90000 });
    const run = () =>
      p1.evaluate(() => {
        const A = window.__app;
        const s = A.ctx.state;
        A.reset(0);
        const out = [];
        for (let i = 0; i < 240; i++) {
          if (i === 20 || i === 47 || i === 140) A.ctx.api.toggle('capture');
          A.app.frame(1 / 30, { render: false });
          out.push([s.p, s.pVel, s.knob, s.knobVel, s.press, s.target].map((v) => Math.round(v * 1e9) / 1e9).join(','));
        }
        return out;
      });
    const a = await run();
    const b = await run();
    const diff = a.findIndex((x, i) => x !== b[i]);
    assert(diff === -1, `runs diverge at frame ${diff}: ${a[diff]} vs ${b[diff]}`);
    await ctx.close();
    return { frames: a.length, last: a[a.length - 1] };
  });

  await test('?demo loops dark ⇄ light (not persisted) until the first interaction', async () => {
    const ctx = await newContext();
    const p1 = await open(ctx, '&demo=1');
    await until(p1, () => window.__ctl.events.some((e) => e.type === 'toggle' && e.source === 'demo'), null, 9000);
    assert((await stored(p1)) === null, 'demo toggles are not persisted');
    await settled(p1, 1);
    const g = await geometry(p1);
    await p1.mouse.click(g.center.x, g.center.y);
    await clearLog(p1);
    await p1.waitForTimeout(6000);
    assert(!(await toggles(p1)).some((e) => e.source === 'demo'), 'demo stops after a user interaction');
    await ctx.close();
  });

  await test('a choice made in another tab syncs (storage event)', async () => {
    const ctx = await newContext();
    const a = await open(ctx);
    const b = await open(ctx);
    const g = await geometry(a);
    await a.mouse.click(g.sun.x, g.sun.y);
    await until(b, () => window.__app.ctx.state.target === 1, null, 5000);
    const tg = await toggles(b);
    assert(tg.length === 1 && tg[0].source === 'storage', `storage toggle in the other tab (${JSON.stringify(tg)})`);
    assert((await aria(b)) === 'false', 'aria synced');
    await ctx.close();
  });

  await test('forced colors: visible border and focus outline', async () => {
    const ctx = await newContext();
    const p1 = await open(ctx);
    await p1.emulateMedia({ forcedColors: 'active' });
    await p1.mouse.click(6, VIEWPORT.height - 6);
    await p1.keyboard.press('Tab');
    const st = await p1.evaluate(() => {
      const cs = getComputedStyle(document.querySelector('[data-eclipse-switch]'));
      return { border: cs.borderTopStyle, outline: cs.outlineStyle, radius: cs.borderTopLeftRadius };
    });
    assert(st.border === 'solid', `border in forced colors (${st.border})`);
    assert(st.outline === 'solid', `focus outline in forced colors (${st.outline})`);
    await ctx.close();
    return st;
  });

  await test('touch drag on a phone viewport scrubs and commits (CDP touch events)', async () => {
    const ctx = await h.browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, hasTouch: true, isMobile: true, colorScheme: 'dark' });
    const p1 = await open(ctx);
    const cdp = await ctx.newCDPSession(p1);
    const g = await geometry(p1);
    const touch = (type, x, y) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y, id: 1, radiusX: 4, radiusY: 4, force: 1 }] });
    const box = await p1.locator('[data-eclipse-switch]').boundingBox();
    assert(box.width > 250 && box.width < 390, `switch sized for the phone (${r3(box.width)} px)`);
    await touch('touchStart', g.knob.x, g.knob.y);
    const x1 = g.center.x;
    for (let i = 1; i <= 12; i++) {
      await touch('touchMove', g.knob.x + ((x1 - g.knob.x) * i) / 12, g.knob.y + i * 0.4);
      await p1.waitForTimeout(25);
    }
    await p1.waitForTimeout(350);
    let s = await state(p1);
    assert(s.dragging && near(s.knob, 0.5, 0.05), `touch drag follows (${r3(s.knob)})`);
    assert(s.hover > 0.9 && s.press > 0.9, 'hover + press while touching');
    const x2 = g.sun.x - 0.3 * g.perUnit;
    for (let i = 1; i <= 8; i++) {
      await touch('touchMove', x1 + ((x2 - x1) * i) / 8, g.knob.y);
      await p1.waitForTimeout(25);
    }
    await p1.waitForTimeout(200);
    await touch('touchEnd');
    s = await state(p1);
    assert(s.target === 1 && !s.dragging, 'committed to light');
    const tg = await toggles(p1);
    assert(tg.length === 1 && tg[0].source === 'drag', `one drag toggle (${JSON.stringify(tg)})`);
    await settled(p1, 1);
    await p1.waitForTimeout(1200);
    assert((await state(p1)).pointerActive < 0.1, 'touch pointer inactive after lift');
    await p1.screenshot({ path: path.join(OUT, 'phone-light.png') });
    await ctx.close();
    return { switchWidth: r3(box.width) };
  });

  await test('no controller errors in the console', async () => {
    const mine = errors.filter((e) => /controller/i.test(e));
    assert(mine.length === 0, mine.slice(0, 3).join(' | '));
    return { otherModuleErrors: errors.filter((e) => !/controller/i.test(e)).slice(0, 5) };
  });
} catch (err) {
  results.push({ name: 'harness', ok: false, error: String(err?.stack ?? err) });
} finally {
  await h?.close();
}

const failed = results.filter((r) => !r.ok);
const summary = { ok: failed.length === 0, passed: results.length - failed.length, failed: failed.length, results };
writeFileSync(path.join(OUT, 'results.json'), JSON.stringify(summary, null, 2));
console.log(JSON.stringify(summary, null, 2));
process.exit(summary.ok ? 0 : 1);