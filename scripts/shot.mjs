#!/usr/bin/env node
/**
 * Eclipse headless capture tool.
 * Starts a private Vite dev server (random port, own cache dir) and the installed Google Chrome in headless mode
 * via playwright-core (temporary profile; never touches the user's browser), renders deterministic stills or a
 * deterministic video, and reports console / shader / module errors. Exit code 1 on any page error.
 */
import { createServer } from 'vite';
import { chromium } from 'playwright-core';
import { mkdirSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const USAGE = `node scripts/shot.mjs --out DIR [options]
  --solo a,b         load only these modules (default: all)        --without a,b  exclude modules
  --p 0,0.5,1        stills at these progress values (0 dark … 1 light)   --knob 0,0.5,1  explicit knob per still
  --t 4              scene time in seconds (default 4)             --size 1440x900 viewport CSS px   --dpr 1
  --pointer x,y      pointer NDC (-1..1)   --hover 0..1   --press 0..1   --focus 0..1
  --sheet            also write DIR/sheet.png (labelled contact sheet, row-major in --p order)
  --video SECONDS    deterministic real-time capture at --fps (default 30); toggles at --toggles (default 1,SECONDS/2+0.5)
                     → DIR/video.mp4 + DIR/video-sheet.png (24 frames, 6x4)   --keep-frames keeps DIR/frames/
  --query "a=1&b=2"  extra URL params (e.g. debug=1, q=low, nowebgl=1)
  --reduced          emulate prefers-reduced-motion     --scheme light|dark   emulate prefers-color-scheme
  --mobile           emulate a touch phone (isMobile, hasTouch, iPhone UA)
  --format png|jpg   still format (default png)         --verbose             echo page console to stderr`;

const CHROME_ARGS = [
  '--ignore-gpu-blocklist',
  '--enable-unsafe-swiftshader',
  '--disable-background-timer-throttling',
  '--disable-renderer-backgrounding',
  '--disable-backgrounding-occluded-windows',
  '--mute-audio',
  '--hide-scrollbars',
  ...(process.env.SHOT_CHROME_ARGS ? process.env.SHOT_CHROME_ARGS.split(' ').filter(Boolean) : []),
];

function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) o[key] = true;
    else {
      o[key] = next;
      i++;
    }
  }
  return o;
}

function run(cmd, cmdArgs) {
  const r = spawnSync(cmd, cmdArgs, { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`${cmd} failed: ${r.stderr || r.stdout}`);
  return r;
}

function makeSheet(tiles, out, vw, vh) {
  const n = tiles.length;
  const cols = n <= 4 ? n : n <= 6 ? 3 : 4;
  const tw = 640;
  const th = Math.round((tw * vh) / vw / 2) * 2;
  const gap = 6;
  const inputs = tiles.flatMap((f) => ['-i', f]);
  const scaled = tiles.map((_, i) => `[${i}:v]scale=${tw}:${th}[v${i}]`).join(';');
  const layout = tiles.map((_, i) => `${(i % cols) * (tw + gap)}_${Math.floor(i / cols) * (th + gap)}`).join('|');
  const stack = tiles.map((_, i) => `[v${i}]`).join('') + `xstack=inputs=${n}:layout=${layout}:fill=0x303030[out]`;
  run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...inputs, '-filter_complex', `${scaled};${stack}`, '-map', '[out]', '-frames:v', '1', out]);
  return out;
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = parseArgs(process.argv.slice(2));
if (!args.out || args.help) {
  console.log(USAGE);
  process.exit(args.help ? 0 : 2);
}
const outDir = path.resolve(String(args.out));
mkdirSync(outDir, { recursive: true });
const [vw, vh] = String(args.size ?? '1440x900').split('x').map(Number);
const dpr = Number(args.dpr ?? 1);
const t = Number(args.t ?? 4);
const ps = String(args.p ?? '0,1').split(',').map(Number);
const knobs = args.knob ? String(args.knob).split(',').map(Number) : null;
const pointer = args.pointer ? String(args.pointer).split(',').map(Number) : null;
const ext = args.format === 'jpg' ? 'jpg' : 'png';
const q = new URLSearchParams(args.query ? String(args.query) : '');
q.set('capture', '1');
q.set('t', String(t));
q.set('p', String(ps[0] ?? 0));
if (args.solo) q.set('solo', String(args.solo));
if (args.without) q.set('without', String(args.without));

const errors = [];
const warnings = [];
const files = [];
const cacheDir = path.join(root, 'node_modules', '.vite-shot', String(process.pid));
const port = 20000 + Math.floor(Math.random() * 20000);
let server;
let browser;
let info = null;
let url = '';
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
  url = `${base}?${q.toString()}`;
  browser = await chromium.launch({ channel: 'chrome', headless: true, args: CHROME_ARGS });
  const context = await browser.newContext({
    viewport: { width: vw, height: vh },
    deviceScaleFactor: dpr,
    reducedMotion: args.reduced ? 'reduce' : 'no-preference',
    colorScheme: args.scheme === 'light' ? 'light' : 'dark',
    ...(args.mobile
      ? {
          isMobile: true,
          hasTouch: true,
          userAgent:
            'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
        }
      : {}),
  });
  const page = await context.newPage();
  await page.route('**/favicon.ico', (r) => r.fulfill({ status: 204, body: '' }));
  page.on('console', (m) => {
    const ty = m.type();
    const tx = m.text();
    if (ty === 'error') errors.push(tx);
    else if (ty === 'warning') warnings.push(tx);
    if (args.verbose) console.error(`[page:${ty}] ${tx}`);
  });
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.stack || e.message}`));
  await page.goto(url, { waitUntil: 'load', timeout: 60000 });
  await page.waitForFunction(() => window.__app && window.__app.ready === true, null, { timeout: 90000 });
  info = await page.evaluate(() => window.__app.info());

  if (!args.video) {
    const tiles = [];
    for (let i = 0; i < ps.length; i++) {
      const o = { p: ps[i], t };
      if (knobs) o.knob = knobs[Math.min(i, knobs.length - 1)];
      if (pointer) o.pointer = pointer;
      for (const k of ['hover', 'press', 'focus']) if (args[k] !== undefined) o[k] = Number(args[k]);
      await page.evaluate((opts) => window.__app.render(opts), o);
      const file = path.join(outDir, `p${ps[i].toFixed(3)}.${ext}`);
      await page.screenshot({ path: file, type: ext === 'jpg' ? 'jpeg' : 'png', ...(ext === 'jpg' ? { quality: 92 } : {}) });
      files.push(file);
      if (args.sheet && ps.length > 1) {
        const label = `p ${ps[i].toFixed(3)}${knobs ? `  knob ${o.knob}` : ''}  t ${t}`;
        await page.evaluate((text) => {
          const d = document.createElement('div');
          d.id = '__shot_label';
          d.textContent = text;
          d.style.cssText =
            'position:fixed;left:12px;top:12px;z-index:2147483647;font:600 15px/1 ui-monospace,Menlo,monospace;color:#fff;background:rgba(0,0,0,.6);padding:6px 9px;border-radius:6px;pointer-events:none';
          document.body.appendChild(d);
        }, label);
        const tile = path.join(outDir, `.tile-${i}.jpg`);
        await page.screenshot({ path: tile, type: 'jpeg', quality: 85 });
        await page.evaluate(() => document.getElementById('__shot_label')?.remove());
        tiles.push(tile);
      }
    }
    if (tiles.length > 1) {
      files.push(makeSheet(tiles, path.join(outDir, 'sheet.png'), vw, vh));
      for (const f of tiles) rmSync(f, { force: true });
    }
  } else {
    const seconds = Number(args.video);
    const fps = Number(args.fps ?? 30);
    const toggleTimes = args.toggles ? String(args.toggles).split(',').map(Number) : [1.0, seconds / 2 + 0.5];
    const toggleFrames = new Set(toggleTimes.map((s) => Math.round(s * fps)));
    const framesDir = path.join(outDir, 'frames');
    rmSync(framesDir, { recursive: true, force: true });
    mkdirSync(framesDir, { recursive: true });
    await page.evaluate((th) => window.__app.reset(th), (ps[0] ?? 0) >= 0.5 ? 1 : 0);
    const total = Math.round(seconds * fps);
    for (let i = 0; i < total; i++) {
      if (toggleFrames.has(i)) await page.evaluate(() => window.__app.toggle('capture'));
      await page.evaluate((dt) => window.__app.step(dt, 1), 1 / fps);
      await page.screenshot({ path: path.join(framesDir, `f${String(i).padStart(5, '0')}.jpg`), type: 'jpeg', quality: 90 });
    }
    const mp4 = path.join(outDir, 'video.mp4');
    run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-framerate', String(fps), '-i', path.join(framesDir, 'f%05d.jpg'),
      '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '18', '-movflags', '+faststart', mp4]);
    const vs = path.join(outDir, 'video-sheet.png');
    run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', mp4, '-vf', `fps=${24.5 / seconds},scale=480:-2,tile=6x4:padding=4:color=0x303030`, '-frames:v', '1', vs]);
    files.push(mp4, vs);
    if (!args['keep-frames']) rmSync(framesDir, { recursive: true, force: true });
  }
} catch (err) {
  errors.push(`shot: ${err?.stack || String(err)}`);
} finally {
  await browser?.close().catch(() => {});
  await server?.close().catch(() => {});
  rmSync(cacheDir, { recursive: true, force: true });
}
const dedupe = (a) => [...new Set(a)];
const summary = { ok: errors.length === 0, url, info, files, errors: dedupe(errors).slice(0, 40), warnings: dedupe(warnings).slice(0, 20) };
console.log(JSON.stringify(summary, null, 2));
process.exit(summary.ok ? 0 : 1);