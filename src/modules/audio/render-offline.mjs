#!/usr/bin/env node
/**
 * Offline audio verification for src/modules/audio.
 *
 * Renders every scenario from offline.ts with an OfflineAudioContext in headless Chrome (private Vite server on a
 * random port with its own cache dir, temporary browser profile, audio output muted — same approach as
 * scripts/shot.mjs), writes 32-bit float WAVs, runs ffmpeg astats + spectrogram/waveform pictures, and prints a JSON
 * summary: levels, and each chime/ping onset relative to the frame where ch.flare rose through 0.5.
 *
 *   node src/modules/audio/render-offline.mjs [--out .shots/audio/offline] [--only to-light,to-dark] [--no-pics]
 */
import { createServer } from 'vite';
import { chromium } from 'playwright-core';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const argv = process.argv.slice(2);
const arg = (k, d) => {
  const i = argv.indexOf(`--${k}`);
  return i < 0 ? d : argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : true;
};
const outDir = path.resolve(root, String(arg('out', '.shots/audio/offline')));
const only = arg('only', '') ? String(arg('only')).split(',').map((s) => s.trim()) : null;
const pics = !argv.includes('--no-pics');
mkdirSync(outDir, { recursive: true });

function wavFloat32(chans, sampleRate) {
  const n = chans[0].length;
  const nc = chans.length;
  const bytes = n * nc * 4;
  const b = Buffer.alloc(44 + bytes);
  b.write('RIFF', 0);
  b.writeUInt32LE(36 + bytes, 4);
  b.write('WAVE', 8);
  b.write('fmt ', 12);
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(3, 20); // IEEE float
  b.writeUInt16LE(nc, 22);
  b.writeUInt32LE(sampleRate, 24);
  b.writeUInt32LE(sampleRate * nc * 4, 28);
  b.writeUInt16LE(nc * 4, 32);
  b.writeUInt16LE(32, 34);
  b.write('data', 36);
  b.writeUInt32LE(bytes, 40);
  let o = 44;
  for (let i = 0; i < n; i++) for (let c = 0; c < nc; c++, o += 4) b.writeFloatLE(chans[c][i], o);
  return b;
}

const db = (x) => (x > 0 ? 20 * Math.log10(x) : -Infinity);
const r1 = (x) => (Number.isFinite(x) ? Math.round(x * 10) / 10 : x);

function analyse(chans, sr, from = 0, to = Infinity) {
  const n = chans[0].length;
  const a = Math.max(0, Math.floor(from * sr));
  const b = Math.min(n, Math.ceil(Math.min(to, n / sr) * sr));
  let peak = 0;
  let peakAt = 0;
  let ss = 0;
  let dc = 0;
  for (let i = a; i < b; i++) {
    for (const ch of chans) {
      const v = ch[i];
      const av = Math.abs(v);
      if (av > peak) {
        peak = av;
        peakAt = i / sr;
      }
      ss += v * v;
      dc += v;
    }
  }
  const cnt = Math.max(1, (b - a) * chans.length);
  // Short-term (50 ms) RMS maximum.
  const win = Math.round(0.05 * sr);
  const hop = Math.round(0.01 * sr);
  let stMax = 0;
  let stAt = 0;
  for (let s = a; s + win <= b; s += hop) {
    let w = 0;
    for (let i = s; i < s + win; i++) for (const ch of chans) w += ch[i] * ch[i];
    const rms = Math.sqrt(w / (win * chans.length));
    if (rms > stMax) {
      stMax = rms;
      stAt = s / sr;
    }
  }
  // Inter-channel balance (L−R level difference, dB).
  let l = 0;
  let r = 0;
  for (let i = a; i < b; i++) {
    l += chans[0][i] * chans[0][i];
    r += chans[1][i] * chans[1][i];
  }
  // Time the signal falls below −60 dBFS for good (tail end).
  let tailEnd = 0;
  const thr = Math.pow(10, -60 / 20);
  for (let i = b - 1; i >= a; i--) {
    if (Math.abs(chans[0][i]) > thr || Math.abs(chans[1][i]) > thr) {
      tailEnd = i / sr;
      break;
    }
  }
  return {
    peakDb: r1(db(peak)),
    peakAt: Math.round(peakAt * 1000) / 1000,
    rmsDb: r1(db(Math.sqrt(ss / cnt))),
    shortRmsMaxDb: r1(db(stMax)),
    shortRmsAt: Math.round(stAt * 100) / 100,
    dc: Number((dc / cnt).toExponential(2)),
    lrDb: r1(db(Math.sqrt(l)) - db(Math.sqrt(r))),
    below60At: Math.round(tailEnd * 100) / 100,
  };
}

function ffmpeg(args) {
  return spawnSync('ffmpeg', ['-hide_banner', '-nostats', ...args], { encoding: 'utf8' });
}

function astats(file) {
  const r = ffmpeg(['-i', file, '-af', 'astats=measure_perchannel=none', '-f', 'null', '-']);
  const txt = r.stderr || '';
  const grab = (label) => {
    const m = txt.match(new RegExp(`${label}:\\s*(-?[\\d.]+|-inf)`));
    return m ? (m[1] === '-inf' ? -Infinity : Number(m[1])) : null;
  };
  return { peakDb: grab('Peak level dB'), rmsDb: grab('RMS level dB'), rmsPeakDb: grab('RMS peak dB'), crest: grab('Crest factor') };
}

const cacheDir = path.join(root, 'node_modules', '.vite-audio', String(process.pid));
const port = 20000 + Math.floor(Math.random() * 20000);
const errors = [];
const results = {};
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
  browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--mute-audio', '--disable-background-timer-throttling', '--disable-renderer-backgrounding'] });
  const page = await (await browser.newContext()).newPage();
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.stack || e.message}`));
  await page.goto(`${base}?capture=1&solo=audio`, { waitUntil: 'load', timeout: 60000 });
  await page.waitForFunction(() => window.__app && window.__app.ready === true, null, { timeout: 90000 });
  const names = await page.evaluate(async () => Object.keys((await import('/src/modules/audio/offline.ts')).SCENARIOS));
  for (const name of names) {
    if (only && !only.includes(name)) continue;
    const res = await page.evaluate(async (n) => (await import('/src/modules/audio/offline.ts')).renderScenario(n), name);
    const chans = res.channels.map((s) => {
      const buf = Buffer.from(s, 'base64');
      return new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
    });
    const file = path.join(outDir, `${name}.wav`);
    writeFileSync(file, wavFloat32(chans, res.sampleRate));
    const summary = { file, constructMs: Math.round(res.constructMs * 10) / 10, whole: analyse(chans, res.sampleRate), ffmpeg: astats(file) };
    if (name === 'calib') {
      summary.segments = [0, 1, 2, 3].map((i) => ({ inDb: [-40, -20, -14, -6][i], ...analyse(chans, res.sampleRate, i + 0.5, i + 1) }));
    }
    summary.triggers = res.triggers.map((t) => ({ ...t, time: Math.round(t.time * 1000) / 1000, p: Math.round(t.p * 1000) / 1000, value: Math.round(t.value * 100) / 100 }));
    summary.flares = res.flares.map((f) => ({ t: Math.round(f.t * 1000) / 1000, dir: f.dir, p: Math.round(f.p * 1000) / 1000 }));
    summary.settles = res.settles.map((s) => Math.round(s.t * 100) / 100);
    // Sync: every chime/ping onset vs. the frame where ch.flare first reached 0.5.
    summary.sync = res.triggers
      .filter((t) => t.type === 'chime' || t.type === 'ping')
      .map((t) => {
        const f = res.flares.reduce((best, x) => (Math.abs(x.t - t.time) < Math.abs(best.t - t.time) ? x : best), { t: Infinity });
        return { type: t.type, onsetMinusFlareMs: Number.isFinite(f.t) ? Math.round((t.time - f.t) * 1000) : null, level: analyse(chans, res.sampleRate, t.time, t.time + 0.6).peakDb };
      });
    if (pics) {
      const spec = path.join(outDir, `${name}-spec.png`);
      const wave = path.join(outDir, `${name}-wave.png`);
      const s1 = ffmpeg(['-y', '-loglevel', 'error', '-i', file, '-lavfi', 'showspectrumpic=s=1400x600:legend=1:scale=log:fscale=log:color=magma:drange=110', spec]);
      if (s1.status !== 0) {
        const s2 = ffmpeg(['-y', '-loglevel', 'error', '-i', file, '-lavfi', 'showspectrumpic=s=1024x512:legend=1', spec]);
        if (s2.status !== 0) errors.push(`spectrogram ${name}: ${s2.stderr}`);
      }
      const w = ffmpeg(['-y', '-loglevel', 'error', '-i', file, '-lavfi', 'showwavespic=s=1600x300:split_channels=1:scale=sqrt:colors=0xe7cc9e|0x9fb4d6', '-frames:v', '1', wave]);
      if (w.status !== 0) errors.push(`waveform ${name}: ${w.stderr}`);
      summary.pics = [spec, wave];
    }
    results[name] = summary;
  }
} catch (err) {
  errors.push(`render-offline: ${err?.stack || String(err)}`);
} finally {
  await browser?.close().catch(() => {});
  await server?.close().catch(() => {});
  rmSync(cacheDir, { recursive: true, force: true });
}
const out = { ok: errors.length === 0, outDir, errors: [...new Set(errors)].slice(0, 30), results };
writeFileSync(path.join(outDir, 'summary.json'), JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
process.exit(out.ok ? 0 : 1);