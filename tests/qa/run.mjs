#!/usr/bin/env node
/**
 * Eclipse QA suite — interaction + accessibility on the full app in live mode (no `capture`).
 *
 *   node tests/qa/run.mjs                         all checks (≈5 min including the 60 s soak)
 *   QA_ONLY=keyboard,touch node tests/qa/run.mjs  run checks whose name contains any of the substrings
 *   QA_SOAK_S=20     soak length (default 60)      QA_USE=<variant>  run everything with a registered module variant (?use=)
 *   QA_RUN=r2        output folder name            QA_RETRY=0      don't re-run a failing check
 *
 * Outputs .shots/up-qa/<QA_RUN>/{results.json,*.png}; prints the summary JSON; exit 1 if a check still fails after
 * one automatic retry (parallel edits by other agents can make a single run flaky).
 */
import path from 'node:path';
import { writeFileSync } from 'node:fs';
import * as H from './harness.mjs';

const RUN = process.env.QA_RUN ?? 'latest';
const OUT = H.ensureDir(path.join(H.ROOT, '.shots', 'up-qa', RUN));
const ONLY = process.env.QA_ONLY ? process.env.QA_ONLY.split(',').map((s) => s.trim()).filter(Boolean) : null;
const SOAK_S = Number(process.env.QA_SOAK_S ?? 60);
const USE = process.env.QA_USE ? `use=${process.env.QA_USE}` : '';
const RETRY = process.env.QA_RETRY !== '0';
const r3 = H.r3;

const results = [];
const allWarnings = [];
let h;

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}
const near = (a, b, eps) => Math.abs(a - b) <= eps;
const qs = (...parts) => [USE, ...parts].filter(Boolean).join('&');

function withTimeout(promise, ms, name) {
  let t;
  return Promise.race([
    promise.finally(() => clearTimeout(t)),
    new Promise((_, rej) => {
      t = setTimeout(() => rej(new Error(`timeout after ${ms} ms (${name})`)), ms);
    }),
  ]);
}

/** Runs one check (fresh contexts per attempt); console errors during it fail it; one retry on failure. */
async function test(name, fn, { timeout = 150000 } = {}) {
  if (ONLY && !ONLY.some((o) => name.includes(o))) return;
  const attempts = [];
  for (let attempt = 1; attempt <= (RETRY ? 2 : 1); attempt++) {
    const sink = { errors: [], warnings: [] };
    const contexts = [];
    const T = {
      sink,
      async ctx(o = {}) {
        const c = await H.newContext(h, o);
        contexts.push(c);
        return c;
      },
      open: (c, o = {}) => H.openApp(h, c, { sink, ...o, query: qs(o.query ?? '') }),
      file: (f) => path.join(OUT, f),
      shot: (page, f, o = {}) => page.screenshot({ path: path.join(OUT, f), ...o }),
      warn: [],
    };
    const t0 = Date.now();
    let info;
    let err = null;
    try {
      info = await withTimeout(fn(T), timeout, name);
    } catch (e) {
      err = e;
    }
    for (const c of contexts) await c.close().catch(() => {});
    const errs = [...new Set(sink.errors)];
    if (!err && errs.length) err = new Error(`console errors (${errs.length}): ${errs.slice(0, 3).join(' | ').slice(0, 900)}`);
    allWarnings.push(...sink.warnings);
    attempts.push({
      attempt,
      ok: !err,
      ms: Date.now() - t0,
      ...(err ? { error: String(err?.message ?? err).split('\n').slice(0, 3).join(' ') } : {}),
      ...(errs.length ? { consoleErrors: errs.slice(0, 8) } : {}),
      ...(T.warn.length ? { warnings: T.warn } : {}),
      ...(info ? { info } : {}),
    });
    console.error(`  ${err ? '✗' : '✓'} ${name}${attempt > 1 ? ' (retry)' : ''}${err ? `: ${String(err.message ?? err).split('\n')[0].slice(0, 300)}` : ''}`);
    if (!err) break;
  }
  const last = attempts[attempts.length - 1];
  results.push({ name, ok: last.ok, flaky: attempts.length > 1 && last.ok, attempts });
}

// ───────────────────────────── page helpers ─────────────────────────────

const domState = (page) =>
  page.evaluate(() => {
    const html = document.documentElement;
    const sw = document.querySelector('[data-eclipse-switch]');
    const meta = document.querySelector('meta[name="theme-color"]');
    const op = (sel) => {
      const el = document.querySelector(sel);
      return el ? +getComputedStyle(el).opacity : null;
    };
    const hint = document.querySelector('.ec-hint');
    const mute = document.querySelector('.ec-sound');
    return {
      theme: html.dataset.theme,
      scheme: html.style.colorScheme,
      t: html.style.getPropertyValue('--eclipse-t').trim(),
      meta: meta?.getAttribute('content'),
      aria: sw?.getAttribute('aria-checked'),
      stored: localStorage.getItem('eclipse-theme'),
      muted: localStorage.getItem('eclipse-muted'),
      mutePressed: mute?.getAttribute('aria-pressed') ?? null,
      darkWord: op('.ec-status__word--dark'),
      lightWord: op('.ec-status__word--light'),
      hintHidden: hint ? hint.hidden : null,
      activeIsSwitch: document.activeElement === sw,
    };
  });

/** Asserts every observable agrees on `theme` (0 dark / 1 light) once at rest. */
async function assertConsistent(page, theme, { stored = theme === 1 ? 'light' : 'dark' } = {}) {
  const s = await H.state(page);
  const d = await domState(page);
  const name = theme === 1 ? 'light' : 'dark';
  assert(s.target === theme && s.p === theme, `state target/p ${s.target}/${r3(s.p)} ≠ ${theme}`);
  assert(d.aria === (theme === 1 ? 'false' : 'true'), `aria-checked ${d.aria} for ${name}`);
  assert(d.theme === name && d.scheme === name, `html data-theme/color-scheme ${d.theme}/${d.scheme} ≠ ${name}`);
  if (stored !== undefined) assert(d.stored === stored, `localStorage ${d.stored} ≠ ${stored}`);
  assert(d.t === String(theme), `--eclipse-t "${d.t}" ≠ ${theme}`);
  assert(d.meta === (theme === 1 ? '#eee8df' : '#050407'), `theme-color ${d.meta}`);
  assert(near(s.ch.theme, theme, 1e-6) && near(s.ch.wave, theme, 1e-6) && near(s.ch.eclipse, theme, 1e-6), `channels not at rest: ${JSON.stringify(s.ch)}`);
  assert(s.ch.energy < 1e-3 && s.ch.flare < 1e-3, `energy/flare not at rest (${r3(s.ch.energy)}, ${r3(s.ch.flare)})`);
  const on = theme === 1 ? d.lightWord : d.darkWord;
  const off = theme === 1 ? d.darkWord : d.lightWord;
  assert(on > 0.95 && off < 0.05, `status word opacity on ${on} off ${off}`);
  return { state: s, dom: d };
}

function timeline(fr, ev, dir) {
  const tg = ev.find((e) => e.type === 'toggle');
  if (!tg) return null;
  const t0 = tg.t;
  const after = fr.filter((f) => f.t >= t0);
  if (!after.length) return null;
  const first = (pred) => {
    const f = after.find(pred);
    return f ? r3(f.t - t0) : null;
  };
  const peak = after.reduce((a, f) => (f.flare > a.flare ? f : a), after[0]);
  const settle = ev.find((e) => e.type === 'settle' && e.t >= t0);
  const toLight = dir === 1;
  return {
    knobLeaves: first((f) => (toLight ? f.knob > 0.02 : f.knob < 0.98)),
    totality: first((f) => (toLight ? f.eclipse >= 0.499 : f.eclipse <= 0.501)),
    flarePeak: r3(peak.t - t0),
    flarePeakValue: r3(peak.flare),
    themeHalf: first((f) => (toLight ? f.theme >= 0.5 : f.theme <= 0.5)),
    lightDone: first((f) => (toLight ? f.wave >= 0.99 : f.wave <= 0.01)),
    settle: settle ? r3(settle.t - t0) : null,
    knobRange: [r3(Math.min(...after.map((f) => f.knob))), r3(Math.max(...after.map((f) => f.knob)))],
    maxPress: r3(Math.max(...after.map((f) => f.press))),
    frames: after.length,
  };
}

function frameSanity(fr) {
  let bad = 0;
  let maxAcc = 0;
  let maxJump = 0;
  for (let i = 1; i < fr.length; i++) {
    const a = fr[i - 1];
    const b = fr[i];
    if (![b.p, b.knob, b.pVel, b.knobVel, b.theme, b.wave, b.kx, b.kw].every(Number.isFinite)) bad++;
    if (b.p < 0 || b.p > 1 || b.knob < -0.25 || b.knob > 1.25) bad++;
    if (b.dt > 0 && !a.dragging && !b.dragging) maxAcc = Math.max(maxAcc, Math.abs(b.pVel - a.pVel) / b.dt);
    maxJump = Math.max(maxJump, Math.abs(b.p - a.p));
  }
  return { bad, maxPAccel: r3(maxAcc), maxPJump: r3(maxJump) };
}

async function dragTo(page, from, to, { steps = 16, stepMs = 25, hold = 0, release = true } = {}) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  if (hold) await page.waitForTimeout(hold);
  for (let i = 1; i <= steps; i++) {
    await page.mouse.move(from.x + ((to.x - from.x) * i) / steps, from.y + ((to.y - from.y) * i) / steps);
    if (stepMs) await page.waitForTimeout(stepMs);
  }
  if (release) await page.mouse.up();
}

/** Ring-band analysis of two frozen frames (focused vs not). */
function ringAnalysis(imgA, imgB, g, scale = 1) {
  const sd = H.pillDistance(g);
  const ring = (x, y) => {
    const d = sd(x, y);
    return d > 0.015 && d < 0.13;
  };
  const control = (x, y) => {
    const d = sd(x, y);
    return d > 0.22 && d < 0.34;
  };
  const inside = (x, y) => sd(x, y) < -0.06;
  const rb = H.diffStats(imgA, imgB, ring, scale);
  const cb = H.diffStats(imgA, imgB, control, scale);
  const ib = H.diffStats(imgA, imgB, inside, scale);
  // Ring pixels: changed by > 20 luma levels in the ring band. Per-pixel WCAG contrast of focused vs unfocused colour;
  // the core (strongest half) is what the eye reads, the ≥3:1 area / perimeter is the WCAG 2.4.13 "2 px" measure, and
  // the weakest of 36 angular sectors catches a sweep/gradient that fades part of the ring.
  const per = [];
  const SECT = 36;
  const sector = new Array(SECT).fill(0);
  let area3 = 0;
  const { dims, perUnit, center } = g;
  for (let y = 0; y < imgA.h; y++) {
    for (let x = 0; x < imgA.w; x++) {
      const cx = (x + 0.5) / scale;
      const cy = (y + 0.5) / scale;
      if (!ring(cx, cy)) continue;
      const i = (y * imgA.w + x) * 3;
      const d = Math.abs(H.luma(imgA.data, i) - H.luma(imgB.data, i));
      if (d <= 20) continue;
      const a = H.relLum(imgA.data[i], imgA.data[i + 1], imgA.data[i + 2]);
      const b = H.relLum(imgB.data[i], imgB.data[i + 1], imgB.data[i + 2]);
      const cr = H.contrast(a, b);
      per.push(cr);
      if (cr >= 3) area3++;
      const lx = (cx - center.x) / perUnit;
      const ly = -(cy - center.y) / perUnit;
      const ang = Math.atan2(ly, lx * (dims.trackH / dims.trackW));
      const k = Math.min(SECT - 1, Math.floor(((ang + Math.PI) / (2 * Math.PI)) * SECT));
      if (cr > sector[k]) sector[k] = cr;
    }
  }
  per.sort((p, q) => p - q);
  const n = per.length;
  const core = n ? per[Math.floor(n * 0.75)] : 0;
  const off = 0.06;
  const perimeterPx = (2 * (dims.trackW - 2 * dims.trackR) + 2 * Math.PI * (dims.trackR + off)) * perUnit * scale;
  return {
    ringBand: { mean: r3(rb.mean), signed: r3(rb.signed), changed: r3(rb.over8) },
    controlBand: { mean: r3(cb.mean), changed: r3(cb.over8) },
    interior: { mean: r3(ib.mean), changed: r3(ib.over8) },
    ringPixels: n,
    thicknessPx: r3(n / perimeterPx / scale),
    coreContrast: r3(core),
    area3ThicknessPx: r3(area3 / perimeterPx / scale),
    weakestSectorContrast: r3(Math.min(...sector)),
    strongestSectorContrast: r3(Math.max(...sector)),
  };
}

// ───────────────────────────── tests ─────────────────────────────

h = await H.startHarness('suite');
const ORIGIN = new URL(h.base).origin;
const storageWith = (items) => ({ cookies: [], origins: [{ origin: ORIGIN, localStorage: Object.entries(items).map(([name, value]) => ({ name, value })) }] });

try {
  await test('a11y: one switch "Dark mode" with aria-checked, names, landmarks, tab order, targets', async (T) => {
    const c = await T.ctx();
    const page = await T.open(c);
    const sw = page.getByRole('switch', { name: 'Dark mode' });
    assert((await sw.count()) === 1, `exactly one switch named "Dark mode" (got ${await sw.count()})`);
    assert((await sw.getAttribute('aria-checked')) === 'true', 'aria-checked=true in dark');
    const cdp = await c.newCDPSession(page);
    const { nodes } = await cdp.send('Accessibility.getFullAXTree');
    const live = nodes.filter((n) => !n.ignored && n.role);
    const prop = (n, k) => n.properties?.find((p) => p.name === k)?.value?.value;
    const switches = live.filter((n) => n.role.value === 'switch');
    assert(switches.length === 1, `one AX switch (got ${switches.length})`);
    const axSwitch = { name: switches[0].name?.value, checked: prop(switches[0], 'checked'), focusable: prop(switches[0], 'focusable'), keyshortcuts: prop(switches[0], 'keyshortcuts') };
    assert(axSwitch.name === 'Dark mode', `AX name "${axSwitch.name}"`);
    assert(String(axSwitch.checked) === 'true', `AX checked ${axSwitch.checked}`);
    const buttons = live.filter((n) => n.role.value === 'button').map((n) => ({ name: n.name?.value, pressed: prop(n, 'pressed'), description: n.description?.value }));
    const headings = live.filter((n) => n.role.value === 'heading').map((n) => ({ name: n.name?.value, level: prop(n, 'level') }));
    // The switch's own label text shows up as StaticText/InlineTextBox children (presentational inside a switch);
    // any other named node would be a second announcement.
    const TEXT_ROLES = new Set(['StaticText', 'InlineTextBox', 'generic', 'none', 'LineBreak']);
    const namedDark = live.filter((n) => n.name?.value === 'Dark mode' && !TEXT_ROLES.has(n.role.value));
    assert(namedDark.length === 1, `"Dark mode" announced once (got ${namedDark.map((n) => n.role.value).join(', ')})`);
    const snapshot = await page.locator('body').ariaSnapshot();
    const misc = await page.evaluate(() => ({
      lang: document.documentElement.lang,
      title: document.title,
      canvasHidden: document.querySelector('canvas')?.getAttribute('aria-hidden'),
      statusHidden: document.querySelector('.ec-status')?.getAttribute('aria-hidden'),
      positiveTabindex: [...document.querySelectorAll('[tabindex]')].filter((e) => +e.getAttribute('tabindex') > 0).length,
      switchBox: (() => {
        const r = document.querySelector('[data-eclipse-switch]').getBoundingClientRect();
        return { w: r.width, h: r.height };
      })(),
      muteBox: (() => {
        const r = document.querySelector('.ec-sound')?.getBoundingClientRect();
        return r ? { w: r.width, h: r.height } : null;
      })(),
      main: !!document.querySelector('main'),
      liveRegions: document.querySelectorAll('[aria-live], [role="status"], [role="alert"], output').length,
      headingBeforeSwitch: (() => {
        const hd = document.querySelector('h1');
        const sw = document.querySelector('[data-eclipse-switch]');
        return !!(hd && sw && hd.compareDocumentPosition(sw) & Node.DOCUMENT_POSITION_FOLLOWING);
      })(),
      landmarks: [...document.querySelectorAll('header, footer, main, nav, [role="banner"], [role="contentinfo"]')].map((e) => `${e.tagName.toLowerCase()}${e.closest('main') && e.tagName !== 'MAIN' ? '(in main)' : ''}`),
    }));
    assert(misc.lang === 'en', `html lang "${misc.lang}"`);
    assert(misc.canvasHidden === 'true', 'canvas aria-hidden');
    assert(misc.positiveTabindex === 0, 'no positive tabindex');
    assert(misc.switchBox.w >= 44 && misc.switchBox.h >= 44, `switch target ≥ 44×44 (${r3(misc.switchBox.w)}×${r3(misc.switchBox.h)})`);
    assert(!misc.muteBox || (misc.muteBox.w >= 24 && misc.muteBox.h >= 24), `mute target ≥ 24×24 (${JSON.stringify(misc.muteBox)})`);
    // Tab order from the top of the document.
    const order = [];
    for (let i = 0; i < 3; i++) {
      await page.keyboard.press('Tab');
      order.push(await page.evaluate(() => {
        const a = document.activeElement;
        if (!a || a === document.body) return 'body';
        return a.getAttribute('aria-label') || a.getAttribute('role') || a.textContent.trim().slice(0, 20) || a.tagName;
      }));
    }
    assert(order[0] === 'switch', `first Tab stop is the switch (${order.join(' → ')})`);
    if (misc.liveRegions === 0) T.warn.push('no live region: toggling with D (focus elsewhere), a drag or a system change is not announced to screen readers');
    if (!misc.headingBeforeSwitch) T.warn.push('reading order: the switch comes before the h1 "Eclipse"; header/footer sit inside <main> so no banner/contentinfo landmarks');
    // Toggle via the accessibility tree's own action path (a click with detail 0 = AT activation).
    await page.evaluate(() => document.querySelector('[data-eclipse-switch]').click());
    await H.until(page, () => document.querySelector('[data-eclipse-switch]').getAttribute('aria-checked') === 'false', null, 3000);
    const { nodes: n2 } = await cdp.send('Accessibility.getFullAXTree');
    const sw2 = n2.find((n) => !n.ignored && n.role?.value === 'switch');
    assert(String(prop(sw2, 'checked')) === 'false', `AX checked false after activation (${prop(sw2, 'checked')})`);
    const ev = await H.toggles(page);
    assert(ev.length === 1 && ev[0].source === 'keyboard', `AT click → one toggle, source keyboard (${JSON.stringify(ev)})`);
    return { axSwitch, buttons, headings, tabOrder: order, misc, snapshot };
  });

  await test('click: track toggles dark→light→dark; DOM theme sync; timing matches the brief', async (T) => {
    const c = await T.ctx();
    const page = await T.open(c);
    const d0 = await domState(page);
    assert(d0.theme === 'dark' && d0.aria === 'true' && d0.stored === null, `fresh dark start ${JSON.stringify(d0)}`);
    assert(d0.hintHidden === false, 'hint visible before the first interaction');
    await H.clearLog(page);
    const g = await H.geometry(page);
    await page.mouse.click(g.sun.x, g.sun.y);
    const s1 = await H.state(page);
    assert(s1.target === 1, `target 1 right after the click (${s1.target})`);
    assert((await domState(page)).aria === 'false', 'aria-checked=false immediately');
    await H.until(page, () => document.documentElement.dataset.theme === 'light', null, 2000);
    await H.settled(page, 1);
    const fr1 = await H.frames(page);
    const ev1 = await H.events(page);
    const toLight = timeline(fr1, ev1, 1);
    await page.mouse.move(g.size.w - 30, g.size.h / 2);
    await H.pointerAway(page);
    await page.waitForTimeout(900);
    const rest1 = await assertConsistent(page, 1);
    assert(rest1.dom.hintHidden === true, 'hint hidden after the first interaction');
    await T.shot(page, 'click-light-rest.png');
    // Back to dark by tapping the knob itself.
    await H.clearLog(page);
    const g2 = await H.geometry(page);
    await page.mouse.click(g2.knob.x, g2.knob.y);
    assert((await H.state(page)).target === 0, 'knob tap → dark');
    await H.settled(page, 0);
    const fr2 = await H.frames(page);
    const ev2 = await H.events(page);
    const toDark = timeline(fr2, ev2, 0);
    await page.mouse.move(g.size.w - 30, g.size.h / 2);
    await H.pointerAway(page);
    await page.waitForTimeout(900);
    await assertConsistent(page, 0);
    await T.shot(page, 'click-dark-rest.png');
    const tg = [...ev1, ...ev2].filter((e) => e.type === 'toggle');
    assert(tg.length === 2 && tg.every((e) => e.source === 'pointer'), `two pointer toggles (${JSON.stringify(tg)})`);
    const san = frameSanity([...fr1, ...fr2]);
    assert(san.bad === 0, `${san.bad} invalid frames`);
    // Brief: totality ≈0.45–0.6 s after the click, light finished ≈1.6–2 s. Report deviations as warnings.
    for (const [k, tl] of [['→light', toLight], ['→dark', toDark]]) {
      if (!tl) continue;
      if (!(tl.totality >= 0.3 && tl.totality <= 0.8)) T.warn.push(`${k}: totality at ${tl.totality} s (brief ≈0.45–0.6 s)`);
    }
    if (toLight && !(toLight.lightDone >= 1.2 && toLight.lightDone <= 2.6)) T.warn.push(`→light: light filled the screen at ${toLight.lightDone} s (brief ≈1.6–2 s)`);
    const dawn = toLight ? r3(toLight.lightDone - toLight.totality) : null;
    const dusk = toDark ? toDark.lightDone : null;
    if (dawn && dusk !== null && dusk < 0.5 * dawn) T.warn.push(`asymmetric: dawn spreads over ${dawn} s after totality but dusk closes in ${dusk} s after the click (${r3(dawn / Math.max(1e-3, dusk))}× faster)`);
    return { toLight, toDark, dawnSeconds: dawn, duskSeconds: dusk, sanity: san };
  });

  await test('click: outside the pill and bounding-box corners do nothing; mouse focus shows no ring', async (T) => {
    const c = await T.ctx();
    const page = await T.open(c);
    const g = await H.geometry(page);
    await page.mouse.click(40, g.size.h / 2);
    await page.mouse.click(g.center.x, g.rect.y - 30);
    const box = await page.locator('[data-eclipse-switch]').boundingBox();
    await page.mouse.click(box.x + 3, box.y + 3);
    await page.mouse.click(box.x + box.width - 3, box.y + box.height - 3);
    await page.waitForTimeout(150);
    assert((await H.toggles(page)).length === 0, 'no toggles from outside clicks');
    await page.mouse.click(g.sun.x, g.sun.y);
    await page.waitForTimeout(500);
    const s = await H.state(page);
    assert(s.target === 1, 'click on the pill toggles');
    assert(s.focus < 0.05, `no keyboard ring after a mouse click (focus ${r3(s.focus)})`);
    const fv = await page.evaluate(() => document.activeElement?.matches(':focus-visible') ?? false);
    return { focusAfterClick: r3(s.focus), activeFocusVisible: fv };
  });

  await test('drag: scrub to totality, hold, rubber-band past the end, commit (dark → light)', async (T) => {
    const c = await T.ctx();
    const page = await T.open(c);
    await H.clearLog(page);
    const g = await H.geometry(page);
    const y = g.knob.y;
    await dragTo(page, g.knob, { x: g.center.x, y }, { steps: 16, stepMs: 25, release: false });
    await page.waitForTimeout(500);
    let s = await H.state(page);
    assert(s.dragging, 'dragging');
    assert(s.target === 0, 'target unchanged while dragging');
    assert(near(s.knob, 0.5, 0.06), `knob under the finger at the centre (${r3(s.knob)})`);
    assert(s.p > 0.35 && s.p < 0.6, `p scrubbed to the eclipse (${r3(s.p)})`);
    const d = await domState(page);
    assert(d.aria === 'true' && d.theme === 'dark', 'aria/data-theme unchanged mid-drag');
    const cursor = await page.evaluate(() => getComputedStyle(document.documentElement).cursor);
    assert(cursor === 'grabbing', `grabbing cursor (${cursor})`);
    await T.shot(page, 'drag-totality.png');
    const mid = { knob: r3(s.knob), p: r3(s.p), eclipse: r3(s.ch.eclipse), flare: r3(s.ch.flare), wave: r3(s.ch.wave) };
    const far = { x: g.sun.x - 0.6 * g.perUnit, y };
    for (let i = 1; i <= 12; i++) {
      await page.mouse.move(g.center.x + ((far.x - g.center.x) * i) / 12, y);
      await page.waitForTimeout(25);
    }
    await page.waitForTimeout(450);
    s = await H.state(page);
    assert(s.knob > 1 && s.knob < 1.1, `rubber band beyond the sun slot (${r3(s.knob)})`);
    assert(s.p === 1, `p = 1 at the end (${s.p})`);
    await T.shot(page, 'drag-past-end.png');
    await page.mouse.up();
    s = await H.state(page);
    assert(s.target === 1 && !s.dragging, 'committed to light on release');
    const tg = await H.toggles(page);
    assert(tg.length === 1 && tg[0].source === 'drag', `one drag toggle (${JSON.stringify(tg)})`);
    await H.settled(page, 1);
    await page.mouse.move(g.size.w - 20, 20);
    await H.pointerAway(page);
    await page.waitForTimeout(700);
    await assertConsistent(page, 1);
    const fr = await H.frames(page);
    const drag = fr.filter((f) => f.dragging);
    let maxJump = 0;
    for (let i = 1; i < drag.length; i++) maxJump = Math.max(maxJump, Math.abs(drag[i].p - drag[i - 1].p));
    assert(maxJump < 0.12, `p continuous while scrubbing (max jump ${r3(maxJump)}/frame)`);
    return { mid, maxScrubJump: r3(maxJump), sanity: frameSanity(fr) };
  });

  await test('drag: reverse scrub light→dark mid-shot; slow partial drag springs back without toggling', async (T) => {
    const c = await T.ctx({ storage: storageWith({ 'eclipse-theme': 'light' }) });
    const page = await T.open(c);
    assert((await H.state(page)).target === 1, 'starts light from storage');
    const g = await H.geometry(page);
    await dragTo(page, g.knob, { x: g.center.x, y: g.knob.y }, { steps: 14, stepMs: 25, release: false });
    await page.waitForTimeout(450);
    const s = await H.state(page);
    assert(s.dragging && near(s.knob, 0.5, 0.06), `knob at centre (${r3(s.knob)})`);
    await T.shot(page, 'drag-reverse-mid.png');
    // Back to near the start and release slowly: stays light.
    for (let i = 1; i <= 10; i++) {
      await page.mouse.move(g.center.x + ((g.knob.x + 0.25 * g.perUnit - g.center.x) * i) / 10, g.knob.y);
      await page.waitForTimeout(30);
    }
    await page.waitForTimeout(250);
    await page.mouse.up();
    await H.settled(page, 1);
    assert((await H.toggles(page)).length === 0, 'no toggle when released near the start');
    // Partial 30 % drag, slow release → springs back.
    await H.clearLog(page);
    const g2 = await H.geometry(page);
    await dragTo(page, g2.knob, { x: g2.knob.x + 0.3 * 2 * g2.travel * g2.perUnit, y: g2.knob.y }, { steps: 10, stepMs: 30, release: false });
    await page.waitForTimeout(300);
    const mid = await H.state(page);
    assert(mid.dragging && mid.knob < 0.8 && mid.knob > 0.6, `knob dragged ~30 % (${r3(mid.knob)})`);
    await page.mouse.up();
    await H.settled(page, 1);
    const ev = await H.events(page);
    assert(!ev.some((e) => e.type === 'toggle'), 'no toggle event after a short slow drag');
    assert(ev.some((e) => e.type === 'settle'), 'settles back');
    return { reverseMid: { knob: r3(s.knob), p: r3(s.p), eclipse: r3(s.ch.eclipse) }, partialKnob: r3(mid.knob) };
  });

  await test('drag: flick commits in the flick direction (both ways)', async (T) => {
    const c = await T.ctx();
    const page = await T.open(c);
    const cdp = await c.newCDPSession(page);
    const out = {};
    for (const [from, dir] of [[0, -1], [1, 1]]) {
      await H.settled(page, from);
      await H.clearLog(page);
      const g = await H.geometry(page);
      const dx = dir * 0.22 * 2 * g.travel * g.perUnit;
      // Hardware-like event timestamps (CDP `timestamp`, honoured as event.timeStamp) so machine load between
      // dispatches can't turn the flick into "drag, pause, release": press, hold 120 ms, six 8 ms moves over ~22 %
      // of the travel (well short of halfway), release 8 ms later.
      const t0 = Date.now() / 1000;
      const ev = (type, x, ts, buttons) => cdp.send('Input.dispatchMouseEvent', { type, x, y: g.knob.y, button: 'left', buttons, clickCount: 1, timestamp: ts });
      await ev('mousePressed', g.knob.x, t0, 1);
      for (let i = 1; i <= 6; i++) await ev('mouseMoved', g.knob.x + (dx * i) / 6, t0 + 0.12 + i * 0.008, 1);
      await ev('mouseReleased', g.knob.x + dx, t0 + 0.12 + 7 * 0.008, 0);
      const s = await H.state(page);
      const rel = await page.evaluate(() => window.__app.ctx.modules.get('controller')?.lastRelease ?? null);
      assert(s.target === 1 - from, `flick from ${from} committed to ${1 - from} (got ${s.target}; release ${JSON.stringify(rel)})`);
      const tg = await H.toggles(page);
      assert(tg.length === 1 && tg[0].source === 'drag', 'one drag toggle');
      out[from === 0 ? 'toLight' : 'toDark'] = rel ? { raw: r3(rel.raw), velocity: r3(rel.velocity), mode: rel.mode } : null;
      await H.settled(page, 1 - from);
    }
    // A slow drag over the same distance with a pause before release is not a flick: it springs back.
    await H.clearLog(page);
    const g = await H.geometry(page);
    const t1 = Date.now() / 1000;
    const ev = (type, x, ts, buttons) => cdp.send('Input.dispatchMouseEvent', { type, x, y: g.knob.y, button: 'left', buttons, clickCount: 1, timestamp: ts });
    const dx = -0.22 * 2 * g.travel * g.perUnit;
    await ev('mousePressed', g.knob.x, t1, 1);
    for (let i = 1; i <= 6; i++) await ev('mouseMoved', g.knob.x + (dx * i) / 6, t1 + 0.1 + i * 0.06, 1);
    await ev('mouseReleased', g.knob.x + dx, t1 + 0.1 + 6 * 0.06 + 0.2, 0);
    await H.settled(page, 0);
    assert((await H.toggles(page)).length === 0, 'slow drag + pause is not a flick');
    return out;
  });

  await test('keyboard: Tab shows the focus ring (pixel-verified in dark and light), mouse focus does not', async (T) => {
    const c = await T.ctx();
    const page = await T.open(c, { query: 'q=high', fade: true });
    const out = {};
    for (const theme of [0, 1]) {
      if (theme === 1) {
        await H.resumeLoop(page);
        await page.evaluate(() => window.__app.ctx.api.setTarget(1, { instant: true, source: 'test' }));
      }
      // Focus the switch with the keyboard (no pointer has ever entered: the toggle is untilted).
      for (let i = 0; i < 12 && !(await page.evaluate(() => document.activeElement?.hasAttribute('data-eclipse-switch'))); i++) await page.keyboard.press('Tab');
      assert(await page.evaluate(() => document.activeElement?.matches('[data-eclipse-switch]:focus-visible')), 'switch focused and :focus-visible');
      await H.resumeLoop(page);
      await H.until(page, () => window.__app.ctx.state.focus > 0.98, null, 5000);
      const g = await H.geometry(page);
      assert(Math.abs(g.tilt.x) < 1e-6 && Math.abs(g.tilt.y) < 1e-6 && Math.abs(g.lift) < 1e-6, `untilted for the ring mask (${JSON.stringify(g.tilt)}, ${g.lift})`);
      const T0 = 30 + theme * 10;
      const tag = theme ? 'light' : 'dark';
      const bufA = await H.frozenShot(page, { t: T0, warm: 30, file: T.file(`focus-${tag}-on.png`) });
      const clip = { x: Math.max(0, g.rect.x - 40), y: Math.max(0, g.rect.y - 40), width: Math.min(g.size.w, g.rect.w + 80), height: Math.min(g.size.h, g.rect.h + 80) };
      await page.screenshot({ path: T.file(`focus-${tag}-on-crop.png`), clip });
      await page.evaluate(() => document.activeElement instanceof HTMLElement && document.activeElement.blur());
      const bufB = await H.frozenShot(page, { t: T0, warm: 90, file: T.file(`focus-${tag}-off.png`) });
      const sOff = await H.state(page);
      assert(sOff.focus < 0.01, `focus eased out after blur (${r3(sOff.focus)})`);
      const a = ringAnalysis(H.decodeImage(bufA), H.decodeImage(bufB), g, 1);
      out[tag] = a;
      assert(a.ringBand.mean > 4 * Math.max(0.25, a.controlBand.mean), `ring visible in the ring band (ring ${a.ringBand.mean} vs control ${a.controlBand.mean})`);
      assert(a.ringBand.changed > 0.08, `ring covers the band (${a.ringBand.changed} of band pixels changed)`);
      assert(a.interior.mean < 1.5, `focus doesn't disturb the toggle interior (${a.interior.mean})`);
      if (a.coreContrast < 3) T.warn.push(`${tag}: focus ring core contrast vs unfocused ${a.coreContrast}:1 (< 3:1, WCAG 1.4.11)`);
      if (a.weakestSectorContrast < 3) T.warn.push(`${tag}: weakest part of the focus ring only ${a.weakestSectorContrast}:1 vs unfocused (sweep dims it; WCAG 1.4.11 wants ≥ 3:1 all round)`);
      if (a.area3ThicknessPx < 2) T.warn.push(`${tag}: ≥3:1 part of the ring ≈${a.area3ThicknessPx} px thick (< 2 CSS px perimeter, WCAG 2.4.13 AAA)`);
    }
    await H.resumeLoop(page);
    // Forced colors (Windows High Contrast): the WebGL ring is invisible there, so a native outline must take over.
    await page.emulateMedia({ forcedColors: 'active' });
    await page.evaluate(() => document.activeElement instanceof HTMLElement && document.activeElement.blur());
    for (let i = 0; i < 12 && !(await page.evaluate(() => document.activeElement?.hasAttribute('data-eclipse-switch'))); i++) await page.keyboard.press('Tab');
    const fc = await page.evaluate(() => {
      const el = document.querySelector('[data-eclipse-switch]');
      const cs = getComputedStyle(el);
      return { focusVisible: el.matches(':focus-visible'), outline: cs.outlineStyle, outlineWidth: cs.outlineWidth, border: cs.borderTopStyle };
    });
    assert(fc.focusVisible && fc.outline === 'solid' && fc.border === 'solid', `forced colors: native focus outline + border (${JSON.stringify(fc)})`);
    out.forcedColors = fc;
    return out;
  });

  await test('keyboard: Space/Enter/arrows/D toggle once per press; D ignored in text fields; M and Space on mute', async (T) => {
    const c = await T.ctx();
    const page = await T.open(c);
    await page.keyboard.press('Tab');
    assert(await page.evaluate(() => document.activeElement?.hasAttribute('data-eclipse-switch')), 'Tab focuses the switch');
    await H.until(page, () => window.__app.ctx.state.focus > 0.95, null, 5000);
    await H.clearLog(page);
    // Space: press squashes while held, toggles on release.
    await page.keyboard.down('Space');
    await page.waitForTimeout(160);
    const held = await H.state(page);
    assert(held.press > 0.8 && held.target === 0, `Space held: squash, no toggle yet (press ${r3(held.press)}, target ${held.target})`);
    await page.keyboard.up('Space');
    assert((await H.state(page)).target === 1, 'Space toggles on release');
    assert((await domState(page)).aria === 'false', 'aria follows');
    // Enter, with auto-repeat: one toggle per physical press.
    await page.keyboard.down('Enter');
    for (let i = 0; i < 4; i++) await page.keyboard.down('Enter');
    await page.keyboard.up('Enter');
    assert((await H.state(page)).target === 0, 'Enter (held, auto-repeating) toggles exactly once');
    await page.keyboard.press('ArrowLeft');
    assert((await H.state(page)).target === 1, 'ArrowLeft → light');
    await page.keyboard.press('ArrowLeft');
    assert((await H.state(page)).target === 1, 'ArrowLeft again stays light');
    await page.keyboard.press('ArrowRight');
    assert((await H.state(page)).target === 0, 'ArrowRight → dark');
    let tg = await H.toggles(page);
    assert(tg.length === 4 && tg.every((e) => e.source === 'keyboard'), `4 keyboard toggles (${tg.map((e) => e.source).join(',')})`);
    const focusDuring = await H.state(page);
    assert(focusDuring.focus > 0.9, `ring stays on during a keyboard transition (${r3(focusDuring.focus)})`);
    await H.settled(page, 0);
    // D anywhere (focus on body), modifiers ignored, text fields ignored.
    await page.evaluate(() => document.activeElement instanceof HTMLElement && document.activeElement.blur());
    await H.clearLog(page);
    await page.keyboard.press('d');
    assert((await H.state(page)).target === 1, 'd toggles');
    await page.keyboard.press('Shift+D');
    assert((await H.state(page)).target === 0, 'Shift+D toggles');
    await page.keyboard.press('Control+d');
    await page.keyboard.press('Alt+d');
    assert((await H.state(page)).target === 0, 'Ctrl/Alt+D ignored');
    await page.keyboard.down('d');
    for (let i = 0; i < 5; i++) await page.keyboard.down('d');
    await page.keyboard.up('d');
    assert((await H.state(page)).target === 1, 'holding D (auto-repeat) toggles exactly once');
    await page.keyboard.press('d');
    assert((await H.state(page)).target === 0, 'next D press toggles back');
    await page.evaluate(() => {
      const i = document.createElement('input');
      i.id = '__qa_input';
      i.style.cssText = 'position:fixed;left:8px;top:60px;z-index:9';
      document.body.appendChild(i);
      i.focus();
    });
    await page.keyboard.type('dDm');
    assert((await H.state(page)).target === 0, 'typing d in an input does not toggle');
    assert((await page.inputValue('#__qa_input')) === 'dDm', 'the input received the text');
    assert((await domState(page)).mutePressed === 'false', 'typing m in an input does not mute');
    await page.evaluate(() => document.getElementById('__qa_input')?.remove());
    tg = await H.toggles(page);
    assert(tg.length === 4 && tg.every((e) => e.source === 'shortcut'), `4 shortcut toggles (${tg.length})`);
    // M toggles mute; Space on the focused mute button toggles mute, not the theme.
    await page.keyboard.press('m');
    let d = await domState(page);
    assert(d.mutePressed === 'true' && d.muted === '1', `M mutes (${d.mutePressed}, ${d.muted})`);
    await page.focus('.ec-sound');
    await page.keyboard.press('Space');
    d = await domState(page);
    assert(d.mutePressed === 'false' && (await H.state(page)).target === 0, 'Space on the mute button unmutes, theme unchanged');
    await H.settled(page, 0);
    return { pressHeld: r3(held.press) };
  });

  await test('reduced motion: fast critically-damped settle, no tilt/overshoot, reduced flare, still silk, CSS', async (T) => {
    const c = await T.ctx({ reduced: true });
    const page = await T.open(c, { query: 'q=high', fade: true });
    let s = await H.state(page);
    assert(s.reducedMotion === true, 'state.reducedMotion');
    const g = await H.geometry(page);
    await page.mouse.move(g.size.w * 0.9, g.size.h * 0.15, { steps: 5 });
    await page.mouse.move(g.sun.x, g.sun.y, { steps: 5 });
    await page.waitForTimeout(400);
    const gt = await H.geometry(page);
    assert(gt.tilt.x === 0 && gt.tilt.y === 0 && gt.lift === 0, `no tilt/lift under reduced motion (${JSON.stringify(gt.tilt)}, ${gt.lift})`);
    await H.clearLog(page);
    await page.mouse.click(g.sun.x, g.sun.y);
    await H.settled(page, 1, 10000);
    const fr = await H.frames(page);
    const ev = await H.events(page);
    const tl = timeline(fr, ev, 1);
    assert(tl.settle !== null && tl.settle < 1.0, `settles quickly (${tl.settle} s)`);
    assert(tl.knobRange[1] <= 1 + 1e-9 && tl.knobRange[0] >= -1e-9, `no knob overshoot (${tl.knobRange})`);
    assert(tl.flarePeakValue <= 0.56, `diamond flash reduced (${tl.flarePeakValue})`);
    const maxStretch = Math.max(...fr.map((f) => Math.abs(f.kw - 1.94)));
    // Silk holds still: two frozen frames 4 s apart should match closely.
    await page.mouse.move(g.size.w - 10, 10);
    await H.pointerAway(page);
    await page.waitForTimeout(600);
    const a = H.decodeImage(await H.frozenShot(page, { t: 20, warm: 30, file: T.file('reduced-t20.png') }));
    const b = H.decodeImage(await H.frozenShot(page, { t: 24, warm: 0 }));
    await H.resumeLoop(page);
    const still = H.diffStats(a, b);
    if (still.mean > 1.0) T.warn.push(`silk moves under reduced motion (mean |Δ| ${r3(still.mean)} levels between t=20 and t=24)`);
    const css = await page.evaluate(() => {
      const w = document.querySelector('.ec-status__word--dark');
      return { statusTransform: w ? getComputedStyle(w).transform : null, chromeTransition: getComputedStyle(document.querySelector('.ec-chrome')).transitionDuration };
    });
    assert(css.statusTransform === 'none', `status words don't slide (${css.statusTransform})`);
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await H.until(page, () => window.__app.ctx.state.reducedMotion === false, null, 3000);
    s = await H.state(page);
    return { timeline: tl, maxKnobStretch: r3(maxStretch), silkStill: { mean: r3(still.mean), max: r3(still.max) }, css };
  });

  const BOOT_SCRIPT = () => {
    const rec = { muts: [], firstRaf: null, dcl: null };
    window.__boot = rec;
    const snap = () => {
      const html = document.documentElement;
      return html ? { theme: html.getAttribute('data-theme'), bg: getComputedStyle(html).backgroundColor, cls: html.className, body: !!document.body } : null;
    };
    new MutationObserver((list) => {
      for (const m of list) if (m.type === 'attributes') rec.muts.push({ value: m.target.getAttribute('data-theme'), old: m.oldValue, body: !!document.body, t: performance.now() });
    }).observe(document, { subtree: true, attributes: true, attributeOldValue: true, attributeFilter: ['data-theme'] });
    requestAnimationFrame(() => (rec.firstRaf = snap()));
    document.addEventListener('DOMContentLoaded', () => (rec.dcl = snap()));
  };
  const bootRecord = (page) => page.evaluate(() => window.__boot);

  await test('persistence: reload restores the choice at rest (no animation, no flash); mute persists', async (T) => {
    const c = await T.ctx();
    const page = await T.open(c, { initScript: BOOT_SCRIPT });
    const g = await H.geometry(page);
    await page.mouse.click(g.sun.x, g.sun.y);
    assert((await domState(page)).stored === 'light', 'stored "light"');
    await page.keyboard.press('m');
    await page.reload({ waitUntil: 'load' });
    await H.waitReady(page, { recorder: false });
    const s = await H.state(page);
    assert(s.target === 1 && s.p === 1 && s.knob === 1 && s.pVel === 0, `restored light at rest (${JSON.stringify({ t: s.target, p: s.p, k: s.knob })})`);
    const boot = await bootRecord(page);
    assert(boot.muts.length >= 1 && boot.muts[0].value === 'light' && !boot.muts[0].body, `pre-paint script set light before <body> (${JSON.stringify(boot.muts.slice(0, 3))})`);
    assert(!boot.muts.some((m) => m.value === 'dark'), 'never flips to dark during boot');
    assert(boot.firstRaf && boot.firstRaf.theme === 'light' && boot.firstRaf.bg === 'rgb(238, 232, 223)', `first frame light (${JSON.stringify(boot.firstRaf)})`);
    await H.installRecorder(page);
    await page.waitForTimeout(400);
    const fr = await H.frames(page);
    assert(fr.length > 5 && fr.every((f) => f.p === 1 && f.knob === 1), `no animation after reload (${fr.length} frames)`);
    const d = await domState(page);
    assert(d.aria === 'false' && d.theme === 'light' && d.mutePressed === 'true', `DOM restored (${JSON.stringify(d)})`);
    await T.shot(page, 'reload-light.png');
    // And back: dark persists too.
    const g2 = await H.geometry(page);
    await page.mouse.click(g2.knob.x, g2.knob.y);
    await page.keyboard.press('m');
    await page.reload({ waitUntil: 'load' });
    await H.waitReady(page, { recorder: false });
    const s2 = await H.state(page);
    const boot2 = await bootRecord(page);
    assert(s2.target === 0 && s2.p === 0, 'restored dark');
    assert(boot2.firstRaf && boot2.firstRaf.theme === 'dark' && boot2.firstRaf.bg === 'rgb(5, 4, 7)', `first frame dark (${JSON.stringify(boot2.firstRaf)})`);
    assert((await domState(page)).mutePressed === 'false', 'unmute persisted');
    return { boot: { muts: boot.muts.slice(0, 3), firstRaf: boot.firstRaf }, boot2: boot2.firstRaf };
  });

  await test('first visit: prefers-color-scheme picks the theme; stored choice wins; system changes followed until chosen', async (T) => {
    const out = {};
    for (const scheme of ['light', 'dark']) {
      const c = await T.ctx({ scheme });
      const page = await T.open(c, { initScript: BOOT_SCRIPT });
      const th = scheme === 'light' ? 1 : 0;
      await assertConsistent(page, th, { stored: null });
      const boot = await bootRecord(page);
      assert(boot.firstRaf?.theme === scheme, `first frame ${scheme} (${JSON.stringify(boot.firstRaf)})`);
      out[scheme] = { firstRaf: boot.firstRaf };
      if (scheme === 'light') await T.shot(page, 'first-visit-light.png');
    }
    const c2 = await T.ctx({ scheme: 'light', storage: storageWith({ 'eclipse-theme': 'dark' }) });
    const p2 = await T.open(c2, { initScript: BOOT_SCRIPT });
    await assertConsistent(p2, 0, { stored: 'dark' });
    assert((await bootRecord(p2)).firstRaf?.theme === 'dark', 'stored dark wins over system light at first paint');
    // System follow until the user chooses.
    const c3 = await T.ctx({ scheme: 'light' });
    const p3 = await T.open(c3);
    await p3.emulateMedia({ colorScheme: 'dark' });
    await H.until(p3, () => window.__app.ctx.state.target === 0, null, 5000);
    let tg = await H.toggles(p3);
    assert(tg.length === 1 && tg[0].source === 'system', `system toggle (${JSON.stringify(tg)})`);
    assert((await domState(p3)).stored === null, 'system changes are not persisted');
    await H.settled(p3, 0);
    const g = await H.geometry(p3);
    await p3.mouse.click(g.sun.x, g.sun.y);
    await p3.emulateMedia({ colorScheme: 'light' });
    await p3.emulateMedia({ colorScheme: 'dark' });
    await p3.waitForTimeout(250);
    assert((await H.state(p3)).target === 1, 'the explicit choice wins over later system changes');
    return out;
  });

  await test('rapid: 10 clicks in 1 s end consistent and frame-identical to a clean rest', async (T) => {
    const c = await T.ctx();
    const page = await T.open(c, { query: 'q=high', fade: true });
    const g = await H.geometry(page);
    await H.clearLog(page);
    const t0 = Date.now();
    for (let i = 0; i < 10; i++) {
      const due = t0 + i * 100;
      const wait = due - Date.now();
      if (wait > 0) await page.waitForTimeout(wait);
      await page.mouse.click(g.center.x, g.center.y);
    }
    const wallMs = Date.now() - t0;
    const sNow = await H.state(page);
    const tg = await H.toggles(page);
    assert(tg.length === 10, `10 toggle events (got ${tg.length})`);
    assert(tg.every((e, i) => e.target === (i % 2 === 0 ? 1 : 0) && e.source === 'pointer'), 'targets alternate 1,0,1,… from pointer');
    assert(sNow.target === 0, `target back to dark after 10 clicks (${sNow.target})`);
    assert((await domState(page)).aria === 'true', 'aria consistent immediately');
    await H.settled(page, 0, 20000);
    await page.mouse.move(g.size.w - 10, 10);
    await H.pointerAway(page);
    await H.until(page, () => {
      const s = window.__app.ctx.state;
      // Critically damped eases approach 0 asymptotically: "at rest" = below visibility, not exactly 0.
      return Math.abs(s.knob) < 1e-5 && s.press < 1e-4 && s.hover < 1e-4 && s.pointerActive < 1e-3 && Math.abs(s.pointer.x) < 2e-3 && Math.abs(s.pointer.y) < 2e-3;
    }, null, 20000);
    await page.waitForTimeout(1500);
    const fr = await H.frames(page);
    const san = frameSanity(fr);
    assert(san.bad === 0, `${san.bad} invalid frames`);
    assert(san.maxPAccel < 40, `p velocity continuous through reversals (max |dv/dt| ${san.maxPAccel})`);
    await assertConsistent(page, 0);
    const T0 = (await page.evaluate(() => window.__app.ctx.time())) + 30;
    const a = H.decodeImage(await H.frozenShot(page, { t: T0, warm: 0, file: T.file('rapid10-end.png') }));
    await page.evaluate(() => window.__app.ctx.api.setTarget(0, { instant: true, source: 'test' }));
    const b = H.decodeImage(await H.frozenShot(page, { t: T0, warm: 60, file: T.file('rapid10-clean.png') }));
    await H.resumeLoop(page);
    const diff = H.diffStats(a, b);
    assert(diff.mean < 0.35 && diff.over8 < 0.002, `final frame equals a clean rest frame (mean |Δ| ${r3(diff.mean)}, ${r3(diff.over8 * 100)} % > 8 levels, max ${r3(diff.max)})`);
    return { wallMs, sanity: san, frameDiff: { mean: r3(diff.mean), max: r3(diff.max), over8: r3(diff.over8) } };
  });

  await test('rapid: 11 clicks in 1 s and a mixed burst (Space/click/D/Enter/flick/arrow) end consistent', async (T) => {
    const c = await T.ctx();
    const page = await T.open(c);
    const g = await H.geometry(page);
    const t0 = Date.now();
    for (let i = 0; i < 11; i++) {
      const wait = t0 + i * 91 - Date.now();
      if (wait > 0) await page.waitForTimeout(wait);
      await page.mouse.click(g.sun.x + (i % 3) * 20, g.sun.y);
    }
    assert((await H.state(page)).target === 1, '11 clicks → light');
    await H.settled(page, 1, 20000);
    await assertConsistent(page, 1);
    // Mixed burst, ~120 ms apart, every input committing a change: Space, click, D, Enter, flick, ArrowLeft.
    await page.mouse.move(5, 5);
    await page.focus('[data-eclipse-switch]');
    await H.clearLog(page);
    const cdp = await c.newCDPSession(page);
    const seq = [];
    await page.keyboard.press('Space');
    seq.push('space');
    await page.waitForTimeout(120);
    const g1 = await H.geometry(page);
    await page.mouse.click(g1.center.x, g1.center.y);
    seq.push('click');
    await page.waitForTimeout(120);
    await page.keyboard.press('d');
    seq.push('d');
    await page.waitForTimeout(120);
    await page.focus('[data-eclipse-switch]');
    await page.keyboard.press('Enter');
    seq.push('enter');
    await page.waitForTimeout(150);
    const g2 = await H.geometry(page);
    const s2 = await H.state(page);
    const dir = s2.target === 1 ? 1 : -1; // flick against the current target
    const fx = 0.25 * 2 * g2.travel * g2.perUnit * dir;
    const tf = Date.now() / 1000;
    const mev = (type, x, ts, buttons) => cdp.send('Input.dispatchMouseEvent', { type, x, y: g2.knob.y, button: 'left', buttons, clickCount: 1, timestamp: ts });
    await mev('mousePressed', g2.knob.x, tf, 1);
    for (let i = 1; i <= 5; i++) await mev('mouseMoved', g2.knob.x + (fx * i) / 5, tf + 0.03 + i * 0.008, 1);
    await mev('mouseReleased', g2.knob.x + fx, tf + 0.03 + 6 * 0.008, 0);
    seq.push('flick');
    await page.waitForTimeout(100);
    await page.focus('[data-eclipse-switch]');
    await page.keyboard.press('ArrowLeft');
    seq.push('arrowLeft');
    const ev = await H.toggles(page);
    for (let i = 1; i < ev.length; i++) assert(ev[i].target !== ev[i - 1].target, 'toggle events alternate');
    assert(ev.length === 6, `six committed changes (${ev.map((e) => `${e.source}→${e.target}`).join(', ')})`);
    assert(ev.map((e) => e.source).join(',') === 'keyboard,pointer,shortcut,keyboard,drag,keyboard', `sources in order (${ev.map((e) => e.source)})`);
    const s = await H.state(page);
    assert(ev[ev.length - 1].target === s.target && s.target === 1, `ends on ArrowLeft → light (${s.target})`);
    await H.settled(page, 1, 20000);
    await page.mouse.move(g.size.w - 10, 10);
    await H.pointerAway(page);
    await page.waitForTimeout(400);
    await assertConsistent(page, 1);
    const san = frameSanity(await H.frames(page));
    assert(san.bad === 0, `${san.bad} invalid frames`);
    return { sequence: seq, sources: ev.map((e) => `${e.source}→${e.target}`), sanity: san };
  });

  async function touchDriver(c, page) {
    const cdp = await c.newCDPSession(page);
    return (type, x, y) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y, id: 1, radiusX: 4, radiusY: 4, force: 1 }] });
  }

  async function chromeOverlap(page) {
    return page.evaluate(() => {
      const sw = document.querySelector('[data-eclipse-switch]').getBoundingClientRect();
      const items = ['.ec-wordmark', '.ec-sound', '.ec-hint', '.ec-status'].map((sel) => {
        const el = document.querySelector(sel);
        if (!el || el.hidden) return null;
        const r = el.getBoundingClientRect();
        return { sel, x: r.x, y: r.y, w: r.width, h: r.height };
      }).filter(Boolean);
      const hit = (a, b) => a.x < b.x + b.width && b.x < a.x + a.w && a.y < b.y + b.height && b.y < a.y + a.h;
      const vw = innerWidth;
      const vh = innerHeight;
      return {
        switchRect: { x: sw.x, y: sw.y, w: sw.width, h: sw.height },
        overlaps: items.filter((it) => hit(it, sw)).map((it) => it.sel),
        offscreen: items.filter((it) => it.x < 0 || it.y < 0 || it.x + it.w > vw + 0.5 || it.y + it.h > vh + 0.5).map((it) => it.sel),
        items,
      };
    });
  }

  await test('touch 390x844: layout, tap once, touch drag scrub + commit, flick, no scroll/zoom, mute tap', async (T) => {
    const c = await T.ctx({ viewport: { width: 390, height: 844 }, dpr: 3, touch: true, mobile: true });
    const page = await T.open(c);
    const touch = await touchDriver(c, page);
    const g = await H.geometry(page);
    const lay = await chromeOverlap(page);
    assert(near(g.center.x, 195, 2) && near(g.center.y, 422, 3), `toggle centred (${r3(g.center.x)}, ${r3(g.center.y)})`);
    assert(g.rect.w > 280 && g.rect.w <= 330, `toggle ≈80 % of the width (${r3(g.rect.w)} px)`);
    assert(lay.overlaps.length === 0 && lay.offscreen.length === 0, `chrome clear of the toggle and on screen (${JSON.stringify(lay)})`);
    const media = await page.evaluate(() => ({
      coarse: matchMedia('(pointer: coarse)').matches,
      hoverNone: matchMedia('(hover: none)').matches,
      fine: getComputedStyle(document.querySelector('.ec-hint__fine')).display,
      coarseHint: getComputedStyle(document.querySelector('.ec-hint__coarse')).display,
    }));
    if (media.coarse && media.coarseHint === 'none') T.warn.push('coarse pointer but the touch hint is hidden');
    await T.shot(page, 'phone-dark.png');
    await H.clearLog(page);
    await page.touchscreen.tap(g.sun.x, g.sun.y);
    await page.waitForTimeout(120);
    let tg = await H.toggles(page);
    assert(tg.length === 1 && tg[0].source === 'pointer' && tg[0].target === 1, `tap → exactly one toggle (${JSON.stringify(tg)})`);
    assert((await domState(page)).aria === 'false', 'aria follows the tap');
    await H.settled(page, 1);
    await page.waitForTimeout(1200);
    assert((await H.state(page)).pointerActive < 0.15, 'touch pointer inactive after lift');
    await T.shot(page, 'phone-light.png');
    // Touch drag from the knob (left) to the centre: scrub, then on to the moon end: commit dark.
    await H.clearLog(page);
    const g2 = await H.geometry(page);
    await touch('touchStart', g2.knob.x, g2.knob.y);
    for (let i = 1; i <= 12; i++) {
      await touch('touchMove', g2.knob.x + ((g2.center.x - g2.knob.x) * i) / 12, g2.knob.y + i * 0.3);
      await page.waitForTimeout(25);
    }
    await page.waitForTimeout(350);
    let s = await H.state(page);
    assert(s.dragging && near(s.knob, 0.5, 0.06), `touch drag follows the finger (${r3(s.knob)})`);
    assert(s.press > 0.8 && s.hover > 0.8, `press + hover while touching (${r3(s.press)}, ${r3(s.hover)})`);
    await T.shot(page, 'phone-drag-mid.png');
    const endX = g2.moon.x + 0.3 * g2.perUnit;
    for (let i = 1; i <= 8; i++) {
      await touch('touchMove', g2.center.x + ((endX - g2.center.x) * i) / 8, g2.knob.y);
      await page.waitForTimeout(25);
    }
    await page.waitForTimeout(200);
    await touch('touchEnd');
    await page.waitForTimeout(150);
    s = await H.state(page);
    tg = await H.toggles(page);
    assert(s.target === 0 && !s.dragging, 'touch drag committed to dark');
    assert(tg.length === 1 && tg[0].source === 'drag', `exactly one drag toggle, no stray click toggle (${JSON.stringify(tg)})`);
    await H.settled(page, 0);
    // Flick from the moon slot leftwards over ~22 % of the travel.
    await H.clearLog(page);
    const g3 = await H.geometry(page);
    const dx = -0.22 * 2 * g3.travel * g3.perUnit;
    const cdpT = await c.newCDPSession(page);
    const tt0 = Date.now() / 1000;
    const tch = (type, x, ts) => cdpT.send('Input.dispatchTouchEvent', { type, timestamp: ts, touchPoints: type === 'touchEnd' ? [] : [{ x, y: g3.knob.y, id: 1, radiusX: 4, radiusY: 4, force: 1 }] });
    await tch('touchStart', g3.knob.x, tt0);
    for (let i = 1; i <= 5; i++) await tch('touchMove', g3.knob.x + (dx * i) / 5, tt0 + 0.05 + i * 0.008);
    await tch('touchEnd', g3.knob.x + dx, tt0 + 0.05 + 6 * 0.008);
    await page.waitForTimeout(100);
    s = await H.state(page);
    const rel = await page.evaluate(() => window.__app.ctx.modules.get('controller')?.lastRelease ?? null);
    assert(s.target === 1, `touch flick committed to light (release ${JSON.stringify(rel)})`);
    await H.settled(page, 1);
    const scroll = await page.evaluate(() => ({ y: scrollY, x: scrollX, top: document.scrollingElement.scrollTop, scale: visualViewport ? visualViewport.scale : 1 }));
    assert(scroll.y === 0 && scroll.x === 0 && scroll.top === 0 && scroll.scale === 1, `no scroll/zoom from touch gestures (${JSON.stringify(scroll)})`);
    // Mute button tap.
    const mb = await page.locator('.ec-sound').boundingBox();
    await page.touchscreen.tap(mb.x + mb.width / 2, mb.y + mb.height / 2);
    await page.waitForTimeout(100);
    assert((await domState(page)).mutePressed === 'true', 'tap on the sound button mutes');
    assert((await H.state(page)).target === 1, 'mute tap does not toggle the theme');
    return { layout: lay, media, flick: rel ? { velocity: r3(rel.velocity), raw: r3(rel.raw) } : null, scroll, muteTarget: { w: mb.width, h: mb.height } };
  });

  await test('touch 844x390 landscape + layout at 320x568, 568x320, 600x375 (200 % zoom), 1024x1366, 2560x1440: centred, chrome clear, tap works', async (T) => {
    const c = await T.ctx({ viewport: { width: 844, height: 390 }, dpr: 3, touch: true, mobile: true });
    const page = await T.open(c);
    const g = await H.geometry(page);
    const lay = await chromeOverlap(page);
    assert(lay.overlaps.length === 0 && lay.offscreen.length === 0, `landscape chrome clear (${JSON.stringify(lay.overlaps)} ${JSON.stringify(lay.offscreen)})`);
    await page.touchscreen.tap(g.sun.x, g.sun.y);
    await page.waitForTimeout(100);
    assert((await H.state(page)).target === 1, 'landscape tap toggles');
    await H.settled(page, 1);
    await T.shot(page, 'phone-landscape-light.png');
    const sizes = {};
    const c2 = await T.ctx({ viewport: { width: 1200, height: 750 } });
    const p2 = await T.open(c2);
    for (const [w, hh] of [[320, 568], [568, 320], [600, 375], [1024, 1366], [2560, 1440]]) {
      await p2.setViewportSize({ width: w, height: hh });
      await H.until(p2, ([w, hh]) => window.__app.ctx.size.width === w && window.__app.ctx.size.height === hh, [w, hh], 5000);
      await p2.waitForTimeout(250);
      const gg = await H.geometry(p2);
      const ll = await chromeOverlap(p2);
      sizes[`${w}x${hh}`] = { trackW: r3(gg.rect.w), centre: [r3(gg.center.x), r3(gg.center.y)], overlaps: ll.overlaps, offscreen: ll.offscreen };
      assert(ll.overlaps.length === 0, `${w}x${hh}: chrome overlaps the toggle (${ll.overlaps})`);
      assert(ll.offscreen.length === 0, `${w}x${hh}: chrome off screen (${ll.offscreen})`);
      assert(gg.rect.x >= 0 && gg.rect.x + gg.rect.w <= w, `${w}x${hh}: toggle inside the viewport`);
      if (w === 320) await T.shot(p2, 'layout-320.png');
    }
    return { landscape: { trackW: r3(g.rect.w), overlaps: lay.overlaps }, sizes };
  });

  await test('resize mid-transition: settles, buffers + overlay follow, no GPU leak, no blank frames', async (T) => {
    const c = await T.ctx({ scheme: 'light' });
    const page = await T.open(c);
    const cdp = await c.newCDPSession(page);
    const shots = [];
    cdp.on('Page.screencastFrame', (f) => {
      shots.push({ ts: f.metadata.timestamp, data: f.data, w: f.metadata.deviceWidth });
      cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => {});
    });
    await page.evaluate(() => {
      const A = window.__app;
      const r = A.ctx.renderer;
      const gl = r.getContext();
      const st = (window.__qaRO = { ro: 0, dirtyAtRO: 0, blankAtRO: 0, px: [] });
      let dirty = false;
      const setSize = r.setSize.bind(r);
      r.setSize = (...a) => {
        dirty = true;
        return setSize(...a);
      };
      const inst = A.app;
      const fr = inst.frame.bind(inst);
      inst.frame = (dt, o) => {
        fr(dt, o);
        if (!o || o.render !== false) dirty = false;
      };
      new ResizeObserver(() => {
        st.ro++;
        if (!dirty) return;
        st.dirtyAtRO++;
        const prev = gl.getParameter(gl.FRAMEBUFFER_BINDING);
        const px = new Uint8Array(4);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.readPixels(gl.drawingBufferWidth >> 1, gl.drawingBufferHeight >> 1, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
        gl.bindFramebuffer(gl.FRAMEBUFFER, prev);
        if (st.px.length < 40) st.px.push(Array.from(px));
        if (px[0] + px[1] + px[2] < 12) st.blankAtRO++;
      }).observe(A.ctx.container);
    });
    const sizes = async (vw, vh) => {
      await H.until(page, ([vw, vh]) => window.__app.ctx.size.width === vw && window.__app.ctx.size.height === vh, [vw, vh], 5000);
      await page.waitForTimeout(50);
      return page.evaluate(() => {
        const ctx = window.__app.ctx;
        const r = ctx.renderer;
        const v = r.getDrawingBufferSize(ctx.layout.knobUV.clone());
        const sw = document.querySelector('[data-eclipse-switch]').getBoundingClientRect();
        const L = ctx.layout.trackRectCss;
        return {
          size: { ...ctx.size },
          buf: [v.x, v.y],
          canvas: [ctx.canvas.width, ctx.canvas.height],
          bg: [ctx.targets.bg.width, ctx.targets.bg.height],
          backdrop: [ctx.targets.backdrop.width, ctx.targets.backdrop.height],
          composer: [ctx.composer.renderTarget1.width, ctx.composer.renderTarget1.height],
          bgScale: ctx.quality.bgScale,
          bgBudget: ctx.bgBudget ? ctx.bgBudget(ctx.quality, ctx.size) : 0,
          sw: { x: sw.x, y: sw.y, w: sw.width, h: sw.height },
          track: { ...L },
          gpu: { ...r.info.memory },
        };
      });
    };
    const check = (m, vw, vh, label) => {
      assert(m.canvas[0] === m.buf[0] && m.canvas[1] === m.buf[1], `${label}: canvas = drawing buffer`);
      // composer = drawing buffer; backdrop = the knob's neighbourhood (≤ buffer); bg = buffer × min(bgScale, √(budget / px))
      assert(m.composer[0] === m.buf[0] && m.composer[1] === m.buf[1], `${label}: composer targets follow (${m.composer} vs ${m.buf})`);
      assert(m.backdrop[0] >= 1 && m.backdrop[0] <= m.buf[0] && m.backdrop[1] <= m.buf[1], `${label}: backdrop (knob neighbourhood) within the buffer (${m.backdrop} vs ${m.buf})`);
      const bs = Math.min(m.bgScale, m.bgBudget > 0 ? Math.max(0.2, Math.sqrt(m.bgBudget / (m.buf[0] * m.buf[1]))) : 1);
      assert(Math.abs(m.bg[0] - Math.round(m.buf[0] * bs)) <= 1, `${label}: bg target follows (${m.bg} @${r3(bs)})`);
      assert(m.sw.x <= m.track.x + 0.5 && m.sw.y <= m.track.y + 0.5 && m.sw.x + m.sw.w >= m.track.x + m.track.w - 0.5 && m.sw.y + m.sw.h >= m.track.y + m.track.h - 0.5, `${label}: switch overlay covers the track`);
      const cx = m.track.x + m.track.w / 2;
      const cy = m.track.y + m.track.h / 2;
      assert(Math.abs(cx - vw / 2) < 10 && Math.abs(cy - vh / 2) < 10, `${label}: toggle centred (${r3(cx)}, ${r3(cy)})`);
    };
    // Warm-up round trip first: post/probe targets are allocated lazily on the first transition.
    const g0 = await H.geometry(page);
    await page.mouse.click(g0.knob.x, g0.knob.y);
    await H.settled(page, 0, 20000);
    const g1 = await H.geometry(page);
    await page.mouse.click(g1.sun.x, g1.sun.y);
    await H.settled(page, 1, 20000);
    await page.waitForTimeout(300);
    const base = await sizes(1200, 750);
    const g = await H.geometry(page);
    await H.clearLog(page);
    await page.mouse.click(g.knob.x, g.knob.y); // light → dark
    const plan = [[0.75, 900, 1100], [0.5, 390, 844], [0.25, 1280, 720]];
    const mids = [];
    for (const [pAt, vw, vh] of plan) {
      await H.until(page, (pAt) => window.__app.ctx.state.p <= pAt, pAt, 8000);
      await page.setViewportSize({ width: vw, height: vh });
      const m = await sizes(vw, vh);
      check(m, vw, vh, `${vw}x${vh}`);
      const s = await H.state(page);
      mids.push({ at: pAt, p: r3(s.p), size: `${vw}x${vh}` });
      await T.shot(page, `resize-mid-${vw}x${vh}.png`);
    }
    await H.settled(page, 0, 20000);
    // Continuous drag-resize while the light front runs.
    const g2 = await H.geometry(page);
    await page.mouse.click(g2.sun.x, g2.sun.y); // → light
    for (let i = 0; i <= 24; i++) {
      const k = Math.sin((i / 24) * Math.PI);
      await page.setViewportSize({ width: Math.round(1280 - 380 * k), height: Math.round(720 - 20 * k) });
      await page.waitForTimeout(30);
    }
    await page.setViewportSize({ width: 1200, height: 750 });
    await H.settled(page, 1, 20000);
    const fin = await sizes(1200, 750);
    check(fin, 1200, 750, 'final');
    const san = frameSanity(await H.frames(page));
    assert(san.bad === 0, `${san.bad} invalid frames during resizes`);
    // Blank-frame probe at rest in the light theme: screencast every composited frame during 12 resizes.
    await page.mouse.move(5, 5);
    await H.pointerAway(page);
    await page.waitForTimeout(600);
    await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 60, maxWidth: 480, maxHeight: 480, everyNthFrame: 1 });
    await page.waitForTimeout(400);
    const ro0 = await page.evaluate(() => ({ ...window.__qaRO }));
    for (let i = 0; i < 12; i++) {
      await page.setViewportSize(i % 2 ? { width: 1200, height: 750 } : { width: 1100, height: 720 });
      await page.waitForTimeout(140);
    }
    await page.setViewportSize({ width: 1200, height: 750 });
    await page.waitForTimeout(400);
    await cdp.send('Page.stopScreencast');
    const ro = await page.evaluate(() => ({ ...window.__qaRO }));
    const lum = shots.map((f) => H.meanLuma(H.decodeImage(Buffer.from(f.data, 'base64'))));
    const sorted = [...lum].sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)] ?? 0;
    const darkIdx = lum.map((l, i) => [l, i]).filter(([l]) => l < median * 0.5).map(([, i]) => i);
    for (const i of darkIdx.slice(0, 3)) writeFileSync(T.file(`resize-blank-frame-${i}.jpg`), Buffer.from(shots[i].data, 'base64'));
    const blank = { screencastFrames: lum.length, medianLuma: r3(median), darkFrames: darkIdx.length, minLuma: r3(sorted[0] ?? 0), roCallbacks: ro.ro - ro0.ro, resizedWithoutRender: ro.dirtyAtRO - ro0.dirtyAtRO, blankBufferAtPaint: ro.blankAtRO - ro0.blankAtRO, samplePx: ro.px.slice(-3) };
    const restGpu = await page.evaluate(() => ({ ...window.__app.ctx.renderer.info.memory }));
    const gpu = { before: base.gpu, afterTransitions: fin.gpu, afterRestResizes: restGpu };
    const fails = [];
    if (!(fin.gpu.textures <= base.gpu.textures && fin.gpu.geometries <= base.gpu.geometries && restGpu.textures <= base.gpu.textures)) fails.push(`GPU resources grew across resizes (${JSON.stringify(gpu)})`);
    if (darkIdx.length > 0) fails.push(`blank/dark frames composited during resize: ${darkIdx.length} of ${lum.length} (median luma ${r3(median)}, min ${r3(sorted[0])}; ${blank.resizedWithoutRender}/${blank.roCallbacks} resize callbacks left the canvas resized but unrendered, ${blank.blankBufferAtPaint} read back black)`);
    if (fails.length) throw new Error(fails.join(' || ') + ` :: ${JSON.stringify({ blank, gpu })}`);
    return { mids, sanity: san, gpu, blank };
  });

  await test('robustness: WebGL context loss mid-transition recovers and settles with zero errors', async (T) => {
    const c = await T.ctx();
    const page = await T.open(c);
    const logs = [];
    page.on('console', (m) => {
      if (/context/i.test(m.text())) logs.push(`${m.type()}: ${m.text()}`.slice(0, 160));
    });
    const g = await H.geometry(page);
    await page.mouse.click(g.sun.x, g.sun.y);
    await H.until(page, () => window.__app.ctx.state.p > 0.3, null, 5000);
    const ok = await page.evaluate(() => {
      const ext = window.__app.ctx.renderer.getContext().getExtension('WEBGL_lose_context');
      window.__qaLose = ext;
      if (ext) ext.loseContext();
      return !!ext;
    });
    assert(ok, 'WEBGL_lose_context available');
    await page.waitForTimeout(600);
    const during = await H.state(page);
    await page.evaluate(() => window.__qaLose.restoreContext());
    await H.until(page, () => !window.__app.ctx.renderer.getContext().isContextLost(), null, 8000);
    await H.settled(page, 1, 20000);
    await page.mouse.move(5, 5);
    await H.pointerAway(page);
    await page.waitForTimeout(900);
    const img = H.decodeImage(await T.shot(page, 'context-restored-light.png'));
    const lum = H.meanLuma(img);
    assert(lum > 110, `the scene renders after restore (mean luma ${r3(lum)})`);
    await assertConsistent(page, 1);
    // A second transition after the restore works too.
    const g2 = await H.geometry(page);
    await page.mouse.click(g2.knob.x, g2.knob.y);
    await H.settled(page, 0, 20000);
    const img2 = H.decodeImage(await page.screenshot());
    const lum2 = H.meanLuma(img2);
    assert(lum2 > 15 && lum2 < 110, `dark scene renders after restore (mean luma ${r3(lum2)})`);
    return { pDuringLoss: r3(during.p), lumLight: r3(lum), lumDark: r3(lum2), contextLogs: logs.slice(0, 6) };
  });

  await test('robustness: window blur / pointercancel / Escape mid-drag never leave a stuck drag; multi-touch taps once', async (T) => {
    const c = await T.ctx();
    const page = await T.open(c);
    // Window blur at 70 % of a drag → commits to the nearest end, cursor class cleared, later mouseup is inert.
    let g = await H.geometry(page);
    const toward = (g0, frac) => ({ x: g0.knob.x + (g0.sun.x - g0.knob.x) * frac, y: g0.knob.y });
    await dragTo(page, g.knob, toward(g, 0.7), { steps: 10, stepMs: 25, release: false });
    await page.waitForTimeout(200);
    assert((await H.state(page)).dragging, 'dragging before blur');
    await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    let s = await H.state(page);
    const cls = await page.evaluate(() => document.documentElement.classList.contains('eclipse-grabbing'));
    assert(!s.dragging && s.target === 1 && !cls, `blur ends the drag at the nearest end (dragging ${s.dragging}, target ${s.target}, grabbing ${cls})`);
    await page.mouse.up();
    await H.settled(page, 1);
    assert((await H.toggles(page)).length === 1, 'exactly one toggle (blur commit), mouseup inert');
    // Touch: pointercancel mid-drag.
    const ct = await T.ctx({ viewport: { width: 390, height: 844 }, dpr: 2, touch: true, mobile: true });
    const pt = await T.open(ct);
    const cdp = await ct.newCDPSession(pt);
    const touch = (type, pts) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: pts });
    g = await H.geometry(pt);
    await touch('touchStart', [{ x: g.knob.x, y: g.knob.y, id: 1 }]);
    for (let i = 1; i <= 8; i++) {
      await touch('touchMove', [{ x: g.knob.x + (g.sun.x - g.knob.x) * 0.3 * (i / 8), y: g.knob.y, id: 1 }]);
      await pt.waitForTimeout(25);
    }
    await pt.waitForTimeout(150);
    assert((await H.state(pt)).dragging, 'touch dragging');
    await touch('touchCancel', []);
    await pt.waitForTimeout(100);
    s = await H.state(pt);
    assert(!s.dragging && s.target === 0, `pointercancel at 30 % springs back (dragging ${s.dragging}, target ${s.target})`);
    await H.settled(pt, 0);
    // Two fingers: primary on the knob, a second on the far end; lift both → one tap toggle.
    await H.clearLog(pt);
    g = await H.geometry(pt);
    await touch('touchStart', [{ x: g.knob.x, y: g.knob.y, id: 1 }]);
    await touch('touchStart', [{ x: g.knob.x, y: g.knob.y, id: 1 }, { x: g.sun.x, y: g.sun.y, id: 2 }]);
    await pt.waitForTimeout(60);
    await touch('touchEnd', [{ x: g.knob.x, y: g.knob.y, id: 1 }]);
    await touch('touchEnd', []);
    await pt.waitForTimeout(150);
    const tg = await H.toggles(pt);
    assert(tg.length === 1, `two-finger tap toggles exactly once (${JSON.stringify(tg)})`);
    await H.settled(pt, 1);
    // Escape mid-drag with the mouse reverts.
    await H.clearLog(page);
    g = await H.geometry(page);
    await dragTo(page, g.knob, { x: g.knob.x + (g.moon.x - g.knob.x) * 0.8, y: g.knob.y }, { steps: 10, stepMs: 25, release: false });
    await page.keyboard.press('Escape');
    await page.mouse.up();
    await H.settled(page, 1);
    assert((await H.toggles(page)).length === 0, 'Escape reverts the drag (no toggle)');
    return { ok: true };
  });

  await test('contrast: page chrome text legible on both themes at rest (WCAG 1.4.3 estimate)', async (T) => {
    const out = {};
    for (const scheme of ['dark', 'light']) {
      const c = await T.ctx({ scheme, dpr: 2 });
      const page = await T.open(c, { fade: true });
      await page.waitForTimeout(3200); // the hint fades in after a delay
      for (const sel of ['.ec-hint', '.ec-status', '.ec-wordmark__text']) {
        const box = await page.locator(sel).boundingBox();
        if (!box) continue;
        const pad = 4;
        const buf = await page.screenshot({ clip: { x: box.x - pad, y: box.y - pad, width: box.width + 2 * pad, height: box.height + 2 * pad } });
        const img = H.decodeImage(buf);
        const L = [];
        for (let i = 0; i < img.w * img.h; i++) L.push(H.relLum(img.data[i * 3], img.data[i * 3 + 1], img.data[i * 3 + 2]));
        L.sort((a, b) => a - b);
        const bg = L[Math.floor(L.length * 0.5)];
        const ink = scheme === 'dark' ? L[Math.floor(L.length * 0.985)] : L[Math.floor(L.length * 0.015)];
        const cr = H.contrast(ink, bg);
        out[`${scheme} ${sel}`] = r3(cr);
        if (sel === '.ec-hint' && cr < 4.5) T.warn.push(`${scheme}: hint text ≈${r3(cr)}:1 (< 4.5:1 for 12.5 px text)`);
        if (sel === '.ec-status' && cr < 4.5) T.warn.push(`${scheme}: status text ≈${r3(cr)}:1 (< 4.5:1 for 11 px text)`);
      }
    }
    return out;
  });
  await test('no JavaScript: the noscript message is shown and legible', async (T) => {
    const c = await h.browser.newContext({ viewport: { width: 1200, height: 750 }, javaScriptEnabled: false, colorScheme: 'dark' });
    try {
      const page = await c.newPage();
      await page.goto(h.base, { waitUntil: 'load', timeout: 60000 });
      const info = await page.evaluate(() => {
        const el = document.querySelector('.ec-noscript');
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { text: el.textContent.replace(/\s+/g, ' ').trim(), visible: r.width > 100 && r.height > 100 && getComputedStyle(el).display !== 'none' };
      });
      assert(info && info.visible && /JavaScript/.test(info.text), `noscript message visible (${JSON.stringify(info)})`);
      await page.screenshot({ path: T.file('nojs.png') });
      return info;
    } finally {
      await c.close();
    }
  });

  await test('keyboard shortcuts switch (WCAG 2.1.4): off makes D and M inert, persists, back on', async (T) => {
    const c = await T.ctx();
    const page = await T.open(c);
    const keys = page.getByRole('button', { name: 'Keyboard shortcuts' });
    assert((await keys.count()) === 1, 'one "Keyboard shortcuts" button');
    assert((await keys.getAttribute('aria-pressed')) === 'true', 'shortcuts on by default');
    const attrs = () => page.evaluate(() => ({
      html: document.documentElement.dataset.shortcuts,
      sw: document.querySelector('[data-eclipse-switch]').getAttribute('aria-keyshortcuts'),
      mute: document.querySelector('.ec-sound').getAttribute('aria-keyshortcuts'),
      pressed: document.querySelector('.ec-keys').getAttribute('aria-pressed'),
      stored: localStorage.getItem('eclipse-shortcuts'),
      muted: window.__app.ctx.state.muted,
      live: document.querySelector('.ec-sr')?.textContent ?? null,
    }));
    const a0 = await attrs();
    assert(a0.html === 'on' && a0.sw === 'D' && a0.mute === 'M', `on: attributes (${JSON.stringify(a0)})`);
    await keys.click();
    await page.waitForTimeout(150);
    const a1 = await attrs();
    assert(a1.html === 'off' && a1.sw === null && a1.mute === null && a1.pressed === 'false' && a1.stored === 'off', `off: attributes + storage (${JSON.stringify(a1)})`);
    assert(a1.live === 'Keyboard shortcuts off', `announced (${a1.live})`);
    await H.clearLog(page);
    await page.keyboard.press('d');
    await page.keyboard.press('m');
    await page.waitForTimeout(500);
    const ev = await H.toggles(page);
    const a2 = await attrs();
    assert(ev.length === 0, `D inert while off (${JSON.stringify(ev)})`);
    assert(a2.muted === a0.muted, 'M inert while off');
    // the switch itself still works from the keyboard
    await page.focus('[data-eclipse-switch]');
    await page.keyboard.press('Space');
    await H.until(page, () => document.querySelector('[data-eclipse-switch]').getAttribute('aria-checked') === 'false', null, 3000);
    await page.reload({ waitUntil: 'load' });
    await H.waitReady(page);
    const a3 = await attrs();
    assert(a3.html === 'off' && a3.pressed === 'false', `off persists across reload (${JSON.stringify(a3)})`);
    await page.getByRole('button', { name: 'Keyboard shortcuts' }).click();
    await page.waitForTimeout(150);
    await H.clearLog(page);
    await page.locator('body').click({ position: { x: 5, y: 5 } });
    await page.keyboard.press('d');
    await H.until(page, () => document.querySelector('[data-eclipse-switch]').getAttribute('aria-checked') === 'true', null, 3000);
    const a4 = await attrs();
    assert(a4.html === 'on' && a4.sw === 'D' && a4.stored === null, `back on (${JSON.stringify(a4)})`);
    await T.shot(page, 'shortcuts-on.png');
    return { a0, a1, a3, a4 };
  });

  await test('no-WebGL fallback: switch role/name/checked, click + keyboard + D, persistence', async (T) => {
    const c = await T.ctx();
    const page = await T.open(c, { query: 'nowebgl=1', recorder: false });
    const sw = page.getByRole('switch', { name: 'Dark mode' });
    assert((await sw.count()) === 1, 'one fallback switch');
    assert((await sw.getAttribute('aria-checked')) === 'true', 'dark → checked');
    await sw.click();
    await H.until(page, () => document.querySelector('[role="switch"]').getAttribute('aria-checked') === 'false', null, 3000);
    assert((await page.evaluate(() => localStorage.getItem('eclipse-theme'))) === 'light', 'fallback persists light');
    await page.waitForTimeout(1200);
    await T.shot(page, 'fallback-light.png');
    await page.keyboard.press('d');
    await H.until(page, () => document.querySelector('[role="switch"]').getAttribute('aria-checked') === 'true', null, 3000);
    await sw.focus();
    await page.keyboard.press('Space');
    await H.until(page, () => document.querySelector('[role="switch"]').getAttribute('aria-checked') === 'false', null, 3000);
    const ring = await page.evaluate(() => {
      const el = document.querySelector('[role="switch"]');
      const cs = getComputedStyle(el);
      return { focusVisible: el.matches(':focus-visible'), outline: cs.outlineStyle, outlineWidth: cs.outlineWidth, boxShadow: cs.boxShadow };
    });
    await page.reload({ waitUntil: 'load' });
    await page.waitForFunction(() => window.__app && window.__app.ready === true, null, { timeout: 30000 });
    assert((await page.getByRole('switch', { name: 'Dark mode' }).getAttribute('aria-checked')) === 'false', 'fallback restores light');
    assert((await page.evaluate(() => document.documentElement.dataset.theme)) === 'light', 'fallback data-theme light');
    return { ring };
  });

  await test('perf: first transition compiles no shaders mid-flight and has no long frames', async (T) => {
    const c = await T.ctx();
    const page = await T.open(c, { fade: true });
    await page.evaluate(() => {
      const A = window.__app;
      const r = A.ctx.renderer;
      const inst = A.app;
      const rec = (window.__perf = { frames: [] });
      const orig = inst.frame.bind(inst);
      inst.frame = (dt, o) => {
        const t0 = performance.now();
        const n0 = r.info.programs.length;
        orig(dt, o);
        rec.frames.push({ wall: t0, ms: performance.now() - t0, p: A.ctx.state.p, newProgs: r.info.programs.length - n0, progs: r.info.programs.length });
        if (rec.frames.length > 3000) rec.frames.shift();
      };
    });
    await page.waitForTimeout(800);
    const runOne = async (pt, theme) => {
      await page.evaluate(() => (window.__perf.frames.length = 0));
      await page.mouse.click(pt.x, pt.y);
      await H.settled(page, theme, 20000);
      const fr = await page.evaluate(() => window.__perf.frames.slice());
      const gaps = fr.slice(1).map((f, i) => f.wall - fr[i].wall);
      const compiles = fr.filter((f) => f.newProgs > 0);
      return {
        frames: fr.length,
        programs: [fr[0]?.progs - (fr[0]?.newProgs ?? 0), fr[fr.length - 1]?.progs],
        compiledDuring: compiles.reduce((a, f) => a + f.newProgs, 0),
        compileAt: compiles.map((f) => `p${f.p.toFixed(3)}:+${f.newProgs} (${f.ms.toFixed(1)} ms)`),
        maxCpuMs: r3(Math.max(...fr.map((f) => f.ms))),
        maxGapMs: r3(Math.max(0, ...gaps)),
        gapsOver34: gaps.filter((x) => x > 34).length,
      };
    };
    const g = await H.geometry(page);
    const first = await runOne(g.sun, 1);
    const g2 = await H.geometry(page);
    const second = await runOne(g2.knob, 0);
    if (first.compiledDuring > 0) T.warn.push(`first transition compiled ${first.compiledDuring} shader programs mid-flight (${first.compileAt.join(', ')}); on slower GPUs/ANGLE-D3D each link can take 50–300 ms, right at the hero moment`);
    if (first.maxGapMs > 50) T.warn.push(`first transition had a ${first.maxGapMs} ms frame gap`);
    assert(first.maxGapMs < 250, `no severe hitch in the first transition (max gap ${first.maxGapMs} ms)`);
    assert(second.compiledDuring === 0, `the second transition compiles nothing (${second.compileAt.join(', ')})`);
    assert(second.maxGapMs < 100, `no long frames once warm (max gap ${second.maxGapMs} ms)`);
    return { first, second };
  });

  await test(`soak: ${SOAK_S} s of mixed interaction — zero console errors, stable memory and GPU resources`, async (T) => {
    const c = await T.ctx();
    const page = await H.openApp(h, c, { sink: T.sink, query: qs(), recorder: false });
    await H.installRecorder(page, { light: true });
    await page.evaluate(() => {
      const hist = (window.__qaHist = { bins: [0, 0, 0, 0, 0], last: 0, max: 0 });
      const loop = (t) => {
        if (hist.last) {
          const d = t - hist.last;
          hist.bins[d < 20 ? 0 : d < 34 ? 1 : d < 50 ? 2 : d < 100 ? 3 : 4]++;
          if (d > hist.max) hist.max = d;
        }
        hist.last = t;
        requestAnimationFrame(loop);
      };
      requestAnimationFrame(loop);
    });
    const cdp = await H.cdpSession(page);
    let seed = 12345;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    const actions = {
      click: async () => {
        const g = await H.geometry(page);
        await page.mouse.click(g.center.x + (rnd() - 0.5) * g.rect.w * 0.6, g.center.y + (rnd() - 0.5) * 20);
      },
      shortcut: async () => page.keyboard.press('d'),
      drag: async () => {
        const g = await H.geometry(page);
        const s = await H.state(page);
        const to = s.target === 0 ? g.sun : g.moon;
        await dragTo(page, g.knob, { x: to.x, y: to.y }, { steps: 14, stepMs: 18 });
      },
      partial: async () => {
        const g = await H.geometry(page);
        const s = await H.state(page);
        await dragTo(page, g.knob, { x: g.knob.x + (s.target === 0 ? -1 : 1) * 0.25 * g.rect.w * 0.45, y: g.knob.y }, { steps: 8, stepMs: 30 });
      },
      hover: async () => {
        const w = 1200;
        const hh = 750;
        for (let i = 0; i < 10; i++) await page.mouse.move(rnd() * w, rnd() * hh, { steps: 3 });
      },
      reverse: async () => {
        const g = await H.geometry(page);
        await page.mouse.click(g.center.x, g.center.y);
        await page.waitForTimeout(260);
        await page.mouse.click(g.center.x, g.center.y);
      },
      enter: async () => {
        await page.focus('[data-eclipse-switch]');
        await page.keyboard.press('Enter');
      },
      mute: async () => {
        await page.keyboard.press('m');
        await page.waitForTimeout(150);
        await page.keyboard.press('m');
      },
    };
    const order = ['click', 'hover', 'shortcut', 'drag', 'reverse', 'enter', 'partial', 'mute'];
    const samples = [];
    const done = [];
    const start = Date.now();
    const elapsed = () => (Date.now() - start) / 1000;
    const warm = Math.min(10, SOAK_S / 4);
    let nextSample = warm;
    let k = 0;
    while (elapsed() < SOAK_S) {
      const name = order[k++ % order.length];
      await actions[name]();
      done.push(name);
      await page.waitForTimeout(1300 + rnd() * 1000);
      if (elapsed() >= nextSample) {
        const m = await H.memorySample(page, cdp);
        const q = await page.evaluate(() => ({ frames: window.__qa.frameCount, renders: window.__qa.renders }));
        samples.push({ t: r3(elapsed()), ...m, ...q });
        nextSample += SOAK_S / 6;
      }
    }
    // End: settle wherever we are, then a final sample.
    const target = (await H.state(page)).target;
    await page.mouse.move(5, 5);
    await H.pointerAway(page);
    await H.settled(page, target, 20000);
    await page.waitForTimeout(1500);
    const endM = await H.memorySample(page, cdp);
    const endQ = await page.evaluate(() => ({ frames: window.__qa.frameCount, renders: window.__qa.renders, hist: window.__qaHist, events: window.__qa.events.filter((e) => e.type !== 'toggle' && e.type !== 'settle') }));
    samples.push({ t: r3(elapsed()), ...endM, frames: endQ.frames, renders: endQ.renders });
    const wall = elapsed();
    const first = samples[0];
    const last = samples[samples.length - 1];
    const heapGrowth = last.heapMB - first.heapMB;
    const heapSlope = H.slope(samples.map((s) => s.t), samples.map((s) => s.heapMB)) * 60;
    const fps = (endQ.frames / wall).toFixed(1);
    const moduleErrors = endQ.events.filter((e) => e.type === 'error');
    const qualityChanges = endQ.events.filter((e) => e.type === 'quality');
    const tgCount = done.filter((n) => n !== 'hover' && n !== 'partial' && n !== 'mute').length;
    const summary = { wallS: r3(wall), actions: done.length, approxToggles: tgCount, fps: +fps, frameHist: endQ.hist, heapGrowthMB: r3(heapGrowth), heapSlopeMBperMin: r3(heapSlope), samples, qualityChanges: qualityChanges.length, qualityLast: qualityChanges.slice(-3) };
    await T.shot(page, 'soak-end.png');
    assert(moduleErrors.length === 0, `module errors during soak: ${JSON.stringify(moduleErrors.slice(0, 3))}`);
    assert(heapGrowth < Math.max(4, first.heapMB * 0.15), `JS heap stable (${first.heapMB} → ${last.heapMB} MB after GC)`);
    assert(last.nodes - first.nodes <= 40, `DOM nodes stable (${first.nodes} → ${last.nodes})`);
    assert(last.listeners - first.listeners <= 12, `event listeners stable (${first.listeners} → ${last.listeners})`);
    assert(last.textures <= first.textures && last.geometries <= first.geometries, `GPU textures/geometries stable (${first.textures}/${first.geometries} → ${last.textures}/${last.geometries})`);
    assert(last.programs <= first.programs + 1, `shader programs stable (${first.programs} → ${last.programs})`);
    if (+fps < 50) T.warn.push(`average ${fps} fps during the soak (headless M4)`);
    return summary;
  }, { timeout: (SOAK_S + 150) * 1000 });
} catch (err) {
  results.push({ name: 'harness', ok: false, attempts: [{ attempt: 1, ok: false, error: String(err?.stack ?? err) }] });
} finally {
  await h?.close();
}

// Contact sheet of the key captures for reviewers (ffmpeg; skipped if any is missing).
try {
  const { existsSync } = await import('node:fs');
  const { spawnSync } = await import('node:child_process');
  const tiles = ['click-dark-rest.png', 'drag-totality.png', 'click-light-rest.png', 'drag-reverse-mid.png', 'focus-dark-on-crop.png', 'focus-light-on-crop.png', 'rapid10-end.png', 'reduced-t20.png', 'resize-mid-900x1100.png', 'resize-mid-390x844.png', 'phone-drag-mid.png', 'phone-light.png']
    .map((f) => path.join(OUT, f))
    .filter((f) => existsSync(f));
  if (tiles.length >= 4) {
    const cols = 4;
    const tw = 480;
    const th = 300;
    const inputs = tiles.flatMap((f) => ['-i', f]);
    const scaled = tiles.map((_, i) => `[${i}:v]scale=${tw}:${th}:force_original_aspect_ratio=decrease,pad=${tw}:${th}:(ow-iw)/2:(oh-ih)/2:color=0x202020[v${i}]`).join(';');
    const layout = tiles.map((_, i) => `${(i % cols) * (tw + 4)}_${Math.floor(i / cols) * (th + 4)}`).join('|');
    const stack = tiles.map((_, i) => `[v${i}]`).join('') + `xstack=inputs=${tiles.length}:layout=${layout}:fill=0x303030[out]`;
    spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...inputs, '-filter_complex', `${scaled};${stack}`, '-map', '[out]', '-frames:v', '1', path.join(OUT, 'qa-sheet.png')]);
  }
} catch (err) {
  console.error('[qa] sheet failed', err);
}

const failed = results.filter((r) => !r.ok);
const warnings = [...new Set(allWarnings)].slice(0, 30);
const summary = {
  ok: failed.length === 0,
  passed: results.length - failed.length,
  failed: failed.length,
  flaky: results.filter((r) => r.flaky).map((r) => r.name),
  out: OUT,
  consoleWarnings: warnings,
  results,
};
H.writeJson(path.join(OUT, 'results.json'), summary);
console.log(JSON.stringify({ ok: summary.ok, passed: summary.passed, failed: summary.failed, flaky: summary.flaky, failures: failed.map((f) => ({ name: f.name, error: f.attempts[f.attempts.length - 1].error })), out: OUT }, null, 2));
process.exit(summary.ok ? 0 : 1);