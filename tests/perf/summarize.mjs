#!/usr/bin/env node
/**
 * Budget view of a perf run: attributes the isolated stage times (poses suite) and the leave-one-out experiments to
 * modules and checks them against the BRIEF budget (frame ≤ 8 ms; silk ≤ 2.5; post ≤ 2; every other module ≤ 1).
 *
 *   node tests/perf/summarize.mjs .shots/up-perf/r4 [.shots/up-perf/r1]   → prints markdown, writes <dir>/budget.md
 *
 * The optional second run supplies a clean (uncontended) poses baseline: A/B results are then also reported as
 * ratio × clean baseline, which survives GPU contention / thermal throttling far better than raw differences.
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';

const dir = path.resolve(process.argv[2] ?? '.shots/up-perf/r1');
const baseDir = process.argv[3] ? path.resolve(process.argv[3]) : null;
/** @param {string} d */
function loadRun(d) {
  if (existsSync(path.join(d, 'report.json'))) return JSON.parse(readFileSync(path.join(d, 'report.json'), 'utf8'));
  // interrupted runs: per-suite files only
  /** @type {any} */
  const r = { meta: {}, suites: {} };
  for (const s of ['probe', 'poses', 'sweep', 'live', 'modules', 'variants', 'experiments']) {
    const f = path.join(d, `${s}.json`);
    if (existsSync(f)) r.suites[s] = JSON.parse(readFileSync(f, 'utf8'));
  }
  const info = r.suites.probe?.info;
  if (info) r.meta = { renderer: info.renderer, size: `${info.size.width}x${info.size.height}`, dpr: info.size.dpr };
  return r;
}
/** Drop the per-suite `env` bookkeeping so suites iterate over results only. @param {any} r */
function strip(r) {
  for (const v of Object.values(r.suites ?? {})) if (v && typeof v === 'object') delete /** @type {any} */ (v).env;
  return r;
}
const rep = strip(loadRun(dir));
const S = rep.suites ?? {};
const B = baseDir ? strip(loadRun(baseDir)).suites ?? {} : S;
/** Clean sustained frame cost at pose p (nearest measured pose of the baseline run). */
const cleanBase = (/** @type {number} */ p) => {
  const poses = B.poses?.poses ?? S.poses?.poses;
  if (!poses) return NaN;
  let best = poses[0];
  for (const x of poses) if (Math.abs(x.p - p) < Math.abs(best.p - p)) best = x;
  return best.gpuThroughput.med;
};
const f = (/** @type {any} */ x) => (typeof x === 'number' && Number.isFinite(x) ? x.toFixed(2) : '–');
/** @type {string[]} */
const L = [];
L.push(`# Budget view — ${path.basename(dir)}  (${rep.meta?.renderer ?? '?'}, ${rep.meta?.size} @${rep.meta?.dpr}x)`);

/** Leave-one-out delta (GPU ms saved, positive) for an experiment name at pose p, or NaN. */
const saved = (/** @type {string} */ name, /** @type {string} */ p) => {
  const e = S.experiments?.[name];
  if (!e || e.error) return NaN;
  const ratio = e.poses?.[p]?.ratio;
  if (typeof ratio === 'number' && Number.isFinite(cleanBase(Number(p)))) return -(ratio - 1) * cleanBase(Number(p));
  const d = e.delta?.[p];
  return typeof d === 'number' ? -d : NaN;
};

const POSES_SRC = S.poses?.poses ? S : B;
if (POSES_SRC.poses?.poses) {
  const poses = POSES_SRC.poses.poses;
  L.push(`\n(poses from ${POSES_SRC === S ? path.basename(dir) : path.basename(baseDir ?? '')})`);
  /** @type {Record<string, (st: Record<string, number>) => number>} */
  const groups = {
    'silk (bg pass incl. clear + theme cache)': (st) => sum(st, (k) => /^pass:eclipse\.bg$|^pass:eclipse\.silk\./.test(k)),
    'core mips (bg + backdrop)': (st) => sum(st, (k) => k.startsWith('mips:')),
    'backdrop pass (copy + lightplay + track + celestial)': (st) => sum(st, (k) => k === 'pass:eclipse.backdrop'),
    'out pass (copy + knob glass + overlay)': (st) => sum(st, (k) => k === 'pass:composer.out'),
    'post (bloom, burst, theme, final)': (st) => sum(st, (k) => /^pass:eclipse\.post\.|^pass:screen$/.test(k)),
    'page luma probe': (st) => sum(st, (k) => k === 'pass:page.lumaProbe'),
    other: (st) => sum(st, (k) => !/^pass:eclipse\.bg$|^pass:eclipse\.silk\.|^mips:|^pass:eclipse\.backdrop$|^pass:composer\.out$|^pass:eclipse\.post\.|^pass:screen$|^pass:page\.lumaProbe$|^\(empty\)$/.test(k)),
  };
  L.push('\n## Isolated stage groups (GPU ms)\n');
  L.push(`| group | ${poses.map((/** @type {any} */ x) => `p ${x.p}`).join(' | ')} |`);
  L.push(`|---|${poses.map(() => '---').join('|')}|`);
  for (const [g, fn] of Object.entries(groups)) L.push(`| ${g} | ${poses.map((/** @type {any} */ x) => f(fn(x.stages.timer))).join(' | ')} |`);
  L.push(`| **sum of stages** | ${poses.map((/** @type {any} */ x) => f(x.stages.sumTimer)).join(' | ')} |`);
  L.push(`| **sustained frame (throughput)** | ${poses.map((/** @type {any} */ x) => `**${f(x.gpuThroughput.med)}**`).join(' | ')} |`);
}

if (S.experiments) {
  const P = Object.keys(Object.values(S.experiments).find((/** @type {any} */ e) => e.delta)?.delta ?? {});
  /** @type {[string, string, number][]} */
  const rows = [
    ['silk (whole module)', 'hide bgScreen/silk', 2.5],
    ['lightplay: silk shadow', 'hide backdrop/lightplay:silk-shadow', 1],
    ['lightplay: floor', 'hide backdrop/lightplay:floor', 1],
    ['track: floor', 'hide backdrop/track.floor', 1],
    ['track: rim + icons', 'hide backdrop/track.rim', 1],
    ['celestial', 'hide backdrop/celestial.body', 1],
    ['knob glass', 'hide glass/knob.glass', 1],
    ['core: bg → backdrop copy', 'hide backdrop/underlay:bg', 1],
    ['core: backdrop → out copy', 'hide glass/underlay:backdrop', 1],
    ['core: bg mip chain', 'core: bg mips off', 1],
    ['core: backdrop mip chain', 'core: backdrop mips off', 1],
    ['post: bloom chain', 'post: bloom off', 2],
  ];
  L.push('\n## Leave-one-out GPU cost (ms saved when removed; ratio × clean baseline) vs budget\n');
  L.push(`| item | ${P.map((p) => `p ${p}`).join(' | ')} | budget | verdict |`);
  L.push(`|---|${P.map(() => '---').join('|')}|---|---|`);
  for (const [label, exp, budget] of rows) {
    const v = P.map((p) => saved(exp, p));
    const worst = Math.max(...v.filter((x) => Number.isFinite(x)));
    const verdict = !Number.isFinite(worst) ? 'n/a' : worst > budget ? `**over** (+${(worst - budget).toFixed(2)})` : 'ok';
    L.push(`| ${label} | ${v.map(f).join(' | ')} | ${budget} | ${verdict} |`);
  }
  L.push('\n## All experiments (Δ ms vs baseline; negative = faster; raw Δ / ratio × clean baseline)\n');
  L.push(`| experiment | ${P.map((p) => `p ${p}`).join(' | ')} |`);
  L.push(`|---|${P.map(() => '---').join('|')}|`);
  for (const [k, e] of Object.entries(S.experiments)) {
    const x = /** @type {any} */ (e);
    if (x.error) {
      L.push(`| ${k} | ${x.error} |`);
      continue;
    }
    L.push(`| ${k}${x.clean === false ? '*' : ''} | ${P.map((p) => `${f(x.delta[p])} / **${f(-saved(k, p))}**`).join(' | ')} |`);
  }
}

if (S.modules?.modules) {
  L.push('\n## ?without=module (GPU ms saved; CPU update µs)\n');
  for (const [m, v] of Object.entries(S.modules.modules)) {
    const x = /** @type {any} */ (v);
    if (x.error) {
      L.push(`- ${m}: ${x.error}`);
      continue;
    }
    const scaled = Object.entries(x.poses).map(([p, v]) => `p${p} ${f(c0(v, p))}`).join(' · ');
    L.push(`- ${m}${x.clean === false ? '*' : ''}: raw ${Object.entries(x.gpuCost).map(([p, c]) => `p${p} ${f(c)}`).join(' · ')} · ratio-scaled ${scaled} · CPU ${x.cpuUpdateMed === null ? '–' : Math.round(1000 * x.cpuUpdateMed)} µs`);
  }
}

/** Module cost from a paired result: (1 − without/with) × clean baseline. @param {any} v @param {string} p */
function c0(v, p) {
  return typeof v.ratio === 'number' ? (1 - v.ratio) * cleanBase(Number(p)) : -v.delta;
}

if (S.variants) {
  L.push('\n## Background variants vs silk (Δ ms: raw / ratio × clean baseline)\n');
  for (const [v, x0] of Object.entries(S.variants)) {
    const x = /** @type {any} */ (x0);
    if (x.status !== 'renders') {
      L.push(`- **${v}**: ${x.status}`);
      continue;
    }
    const parts = Object.entries(x.vsSilk).map(([p, d]) => `p${p} ${f(/** @type {any} */ (d).delta)} / **${f((/** @type {any} */ (d).ratio - 1) * cleanBase(Number(p)))}**`);
    L.push(`- **${v}**${x.clean === false ? '*' : ''}: ${parts.join(' · ')}`);
    for (const [p, st] of Object.entries(x.stages)) {
      const t = /** @type {any} */ (st).timer;
      L.push(`  - p${p} stages: ${Object.entries(t).filter(([k]) => /bg|silk/.test(k)).map(([k, ms]) => `${k} ${f(ms)}`).join(' · ')}`);
    }
  }
}

/** @param {Record<string, number>} st @param {(k: string) => boolean} pred */
function sum(st, pred) {
  let s = 0;
  for (const [k, v] of Object.entries(st ?? {})) if (pred(k) && Number.isFinite(v)) s += v;
  return s;
}

const md = L.join('\n');
writeFileSync(path.join(dir, 'budget.md'), md);
console.log(md);
if (!existsSync(path.join(dir, 'report.json'))) process.exit(1);