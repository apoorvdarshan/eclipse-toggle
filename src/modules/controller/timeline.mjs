#!/usr/bin/env node
/**
 * Controller timeline plots from real input (live mode, headless Chrome):
 *   node src/modules/controller/timeline.mjs  →  .shots/controller/timeline.png
 * Panels: click → light; rapid reversals; drag scrub (slow to the centre, hold, past the end, release);
 * slow partial drag (spring back) then a flick; light → dark click; reduced motion.
 * Curves: p, knob, target, press, knob velocity, eclipse/flare/theme channels, drag spans and events.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { ROOT, startHarness, installRecorder, geometry } from './harness.mjs';

const OUT = path.join(ROOT, '.shots/controller');
mkdirSync(OUT, { recursive: true });
const SOLO = process.env.CTRL_SOLO ?? 'controller';
const VIEWPORT = { width: 1200, height: 750 };

const h = await startHarness('timeline');
const panels = [];
const errors = [];

async function open(opts = {}) {
  const context = await h.browser.newContext({
    viewport: VIEWPORT,
    deviceScaleFactor: 1,
    colorScheme: opts.scheme ?? 'dark',
    reducedMotion: opts.reduced ? 'reduce' : 'no-preference',
  });
  const page = await context.newPage();
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${h.base}?solo=${SOLO}&q=low`, { waitUntil: 'load' });
  await page.waitForFunction(() => window.__app && window.__app.ready === true, null, { timeout: 90000 });
  await installRecorder(page);
  await page.waitForTimeout(200);
  return { context, page };
}

const sceneTime = (page) => page.evaluate(() => window.__app.ctx.time());
async function capture(page, title, run, tail = 0.4) {
  await page.evaluate(() => {
    window.__ctl.events.length = 0;
    window.__ctl.frames.length = 0;
  });
  const t0 = await sceneTime(page);
  await run();
  // wait for settle (+ tail)
  await page.waitForFunction(() => {
    const s = window.__app.ctx.state;
    return s.p === s.target && !s.dragging && Math.abs(s.knobVel) < 1e-3;
  }, null, { timeout: 20000, polling: 16 });
  await page.waitForTimeout(tail * 1000);
  const { frames, events } = await page.evaluate(() => ({ frames: window.__ctl.frames.slice(), events: window.__ctl.events.slice() }));
  panels.push({ title, t0, frames, events });
}

try {
  const { context, page } = await open();
  let g = await geometry(page);
  const wait = (ms) => page.waitForTimeout(ms);

  await capture(page, 'Click → light (dark → light, from rest)', async () => {
    await wait(150);
    await page.mouse.click(g.sun.x, g.sun.y);
  });
  g = await geometry(page);
  await capture(page, 'Click → dark (light → dark, from rest)', async () => {
    await wait(150);
    await page.mouse.click(g.moon.x, g.moon.y);
  });
  g = await geometry(page);
  await capture(page, 'Rapid reversals: clicks at 0, 0.30 s, 0.62 s (velocity-continuous)', async () => {
    await wait(150);
    await page.mouse.click(g.center.x, g.center.y);
    await wait(300);
    await page.mouse.click(g.center.x, g.center.y);
    await wait(320);
    await page.mouse.click(g.center.x, g.center.y);
  });
  // settle back to dark for the drag
  await page.evaluate(() => window.__app.ctx.api.setTarget(0, { instant: true, source: 'test' }));
  await wait(200);
  g = await geometry(page);
  await capture(page, 'Drag: slow to the centre (scrub), hold, past the end (rubber band), release → commit', async () => {
    await wait(150);
    await page.mouse.move(g.knob.x, g.knob.y);
    await page.mouse.down();
    const x0 = g.knob.x;
    const x1 = g.center.x;
    for (let i = 1; i <= 30; i++) {
      await page.mouse.move(x0 + ((x1 - x0) * i) / 30, g.knob.y);
      await wait(22);
    }
    await wait(500);
    const x2 = g.sun.x - 0.7 * g.perUnit;
    for (let i = 1; i <= 18; i++) {
      await page.mouse.move(x1 + ((x2 - x1) * i) / 18, g.knob.y);
      await wait(18);
    }
    await wait(350);
    await page.mouse.up();
  });
  g = await geometry(page);
  await capture(page, 'Drag 35 % and let go (springs back), then a flick over 22 % (commits)', async () => {
    await wait(150);
    await page.mouse.move(g.knob.x, g.knob.y);
    await page.mouse.down();
    const dx = 0.35 * 2 * g.travel * g.perUnit;
    for (let i = 1; i <= 14; i++) {
      await page.mouse.move(g.knob.x + (dx * i) / 14, g.knob.y);
      await wait(22);
    }
    await wait(250);
    await page.mouse.up();
    await wait(900);
    const g2 = await geometry(page);
    await page.mouse.move(g2.knob.x, g2.knob.y);
    await page.mouse.down();
    const fx = 0.22 * 2 * g2.travel * g2.perUnit;
    for (let i = 1; i <= 4; i++) {
      await page.mouse.move(g2.knob.x + (fx * i) / 4, g2.knob.y);
      await wait(10);
    }
    await page.mouse.up();
  });
  await context.close();

  const rm = await open({ reduced: true });
  const gr = await geometry(rm.page);
  await capture(rm.page, 'Reduced motion: click → light (fast, no overshoot)', async () => {
    await rm.page.waitForTimeout(150);
    await rm.page.mouse.click(gr.sun.x, gr.sun.y);
  });
  await rm.context.close();

  // ── plot ──
  const W = 1500;
  const PH = 250;
  const M = { l: 64, r: 230, t: 34, b: 30 };
  const span = Math.max(...panels.map((p) => p.frames[p.frames.length - 1].t - p.t0));
  const T = Math.ceil(span * 4) / 4;
  const H = panels.length * (PH + 16) + 70;
  const X = (t) => M.l + (t / T) * (W - M.l - M.r);
  const yr = [-0.18, 1.22];
  let svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="ui-monospace,Menlo,monospace">`;
  svg += `<rect width="100%" height="100%" fill="#0e0d10"/>`;
  svg += `<text x="${M.l}" y="30" fill="#efe6d8" font-size="18" font-weight="600">Eclipse controller — state timelines from real input (scene time, s)</text>`;
  svg += `<text x="${M.l}" y="52" fill="#8c8273" font-size="12">p: story-paced timeline (glide → held full ring → light; landing spring) · knob: spring → knobPose(p + lead·dp/dt) · drag: knob under the finger (ω=50 ζ=0.82), p = knobPose⁻¹(knob)</text>`;
  const series = [
    { key: 'theme', color: '#6f8fae', w: 1.2, dash: '' },
    { key: 'eclipse', color: '#b48ad6', w: 1.2, dash: '' },
    { key: 'flare', color: '#ffd27a', w: 1.4, dash: '' },
    { key: 'press', color: '#7fc7a8', w: 1.6, dash: '' },
    { key: 'knobVel8', color: '#d0705f', w: 1.2, dash: '3 3' },
    { key: 'target', color: '#77706a', w: 1.2, dash: '6 4' },
    { key: 'knob', color: '#e0a657', w: 2.4, dash: '' },
    { key: 'p', color: '#f6efe2', w: 2.4, dash: '' },
  ];
  panels.forEach((pn, i) => {
    const top = 70 + i * (PH + 16);
    const Y = (v) => top + M.t + (1 - (v - yr[0]) / (yr[1] - yr[0])) * (PH - M.t - M.b);
    svg += `<rect x="${M.l}" y="${top + M.t}" width="${W - M.l - M.r}" height="${PH - M.t - M.b}" fill="#16141a" stroke="#2c2830"/>`;
    svg += `<text x="${M.l}" y="${top + 22}" fill="#e7cc9e" font-size="13">${pn.title}</text>`;
    // drag spans
    let ds = null;
    pn.frames.forEach((f, j) => {
      if (f.dragging && ds === null) ds = f.t;
      if ((!f.dragging || j === pn.frames.length - 1) && ds !== null) {
        svg += `<rect x="${X(ds - pn.t0)}" y="${top + M.t}" width="${X(f.t - pn.t0) - X(ds - pn.t0)}" height="${PH - M.t - M.b}" fill="#ffffff" opacity="0.055"/>`;
        ds = null;
      }
    });
    for (const v of [0, 0.5, 1]) svg += `<line x1="${M.l}" x2="${W - M.r}" y1="${Y(v)}" y2="${Y(v)}" stroke="#3a3540" stroke-width="1"/><text x="${M.l - 8}" y="${Y(v) + 4}" fill="#8c8273" font-size="11" text-anchor="end">${v}</text>`;
    for (let t = 0; t <= T + 1e-6; t += 0.25) {
      const major = Math.abs(t * 2 - Math.round(t * 2)) < 1e-6;
      svg += `<line x1="${X(t)}" x2="${X(t)}" y1="${top + M.t}" y2="${top + PH - M.b}" stroke="${major ? '#2f2b34' : '#221f26'}"/>`;
      if (major) svg += `<text x="${X(t)}" y="${top + PH - M.b + 16}" fill="#8c8273" font-size="11" text-anchor="middle">${t.toFixed(1)}</text>`;
    }
    for (const e of pn.events) {
      const x = X(e.t - pn.t0);
      const col = e.type === 'toggle' ? '#e7cc9e' : '#7fc7a8';
      svg += `<line x1="${x}" x2="${x}" y1="${top + M.t}" y2="${top + PH - M.b}" stroke="${col}" stroke-width="1" opacity="0.7" stroke-dasharray="${e.type === 'toggle' ? '' : '2 3'}"/>`;
      svg += `<text x="${x + 4}" y="${top + M.t + 12}" fill="${col}" font-size="10">${e.type === 'toggle' ? `${e.source}→${e.target ? 'light' : 'dark'}` : 'settle'}</text>`;
    }
    for (const sr of series) {
      const pts = pn.frames
        .map((f) => {
          const v = sr.key === 'knobVel8' ? f.knobVel / 8 : sr.key === 'target' ? f.target : f[sr.key];
          return `${X(f.t - pn.t0).toFixed(1)},${Y(Math.max(yr[0], Math.min(yr[1], v))).toFixed(1)}`;
        })
        .join(' ');
      svg += `<polyline points="${pts}" fill="none" stroke="${sr.color}" stroke-width="${sr.w}" stroke-dasharray="${sr.dash}" stroke-linejoin="round"/>`;
    }
    // per-panel stats
    const tg = pn.events.find((e) => e.type === 'toggle');
    const st = [...pn.events].reverse().find((e) => e.type === 'settle');
    const maxK = Math.max(...pn.frames.map((f) => f.knob));
    const minK = Math.min(...pn.frames.map((f) => f.knob));
    const lines = [
      `knob range ${minK.toFixed(3)} … ${maxK.toFixed(3)}`,
      tg ? `first toggle @ ${(tg.t - pn.t0).toFixed(2)} s` : 'no toggle',
      st ? `settle @ ${(st.t - pn.t0).toFixed(2)} s` : '',
      `frames ${pn.frames.length}`,
    ];
    lines.forEach((l, k) => (svg += `<text x="${W - M.r + 14}" y="${top + M.t + 14 + k * 16}" fill="#b7ad9e" font-size="11">${l}</text>`));
  });
  // legend
  series.forEach((sr, k) => {
    const x = W - M.r + 14;
    const y = 70 + (PH + 16) * panels.length - 8 - (series.length - k) * 16;
    void x;
    void y;
  });
  let lx = M.l;
  const ly = H - 18;
  for (const sr of [...series].reverse()) {
    const label = sr.key === 'knobVel8' ? 'knobVel/8' : sr.key;
    svg += `<line x1="${lx}" x2="${lx + 22}" y1="${ly - 4}" y2="${ly - 4}" stroke="${sr.color}" stroke-width="${sr.w + 0.6}" stroke-dasharray="${sr.dash}"/><text x="${lx + 28}" y="${ly}" fill="#cfc6b8" font-size="12">${label}</text>`;
    lx += 40 + label.length * 8;
  }
  svg += `<rect x="${lx}" y="${ly - 11}" width="22" height="12" fill="#fff" opacity="0.12"/><text x="${lx + 28}" y="${ly}" fill="#cfc6b8" font-size="12">dragging</text>`;
  svg += `</svg>`;
  writeFileSync(path.join(OUT, 'timeline.svg'), svg);
  const pg = await h.browser.newPage({ viewport: { width: W, height: H } });
  await pg.setContent(`<html><body style="margin:0;background:#0e0d10">${svg}</body></html>`);
  await pg.screenshot({ path: path.join(OUT, 'timeline.png'), fullPage: true });
  await pg.close();
} finally {
  await h.close();
}
const summary = {
  ok: errors.length === 0,
  file: path.join(OUT, 'timeline.png'),
  errors: errors.slice(0, 10),
  panels: panels.map((p) => ({
    title: p.title,
    events: p.events.map((e) => `${(e.t - p.t0).toFixed(2)}s ${e.type}${e.source ? `:${e.source}` : ''}`),
    knobMax: Math.max(...p.frames.map((f) => f.knob)).toFixed(4),
    knobMin: Math.min(...p.frames.map((f) => f.knob)).toFixed(4),
  })),
};
console.log(JSON.stringify(summary, null, 2));
process.exit(summary.ok ? 0 : 1);