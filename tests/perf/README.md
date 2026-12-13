# Eclipse perf harness (`tests/perf/`)

Profiles the real app on the **real GPU** (Apple M-series through ANGLE → Metal) in headless Chrome with a temporary
profile — never the user's browser. `node tests/perf/run.mjs --help` lists the options.

```
node tests/perf/run.mjs --suite all --out .shots/up-perf/r1           # everything (15–40 min, depends on contention)
node tests/perf/run.mjs --suite poses --shots                         # cost per pose + GPU-rendered stills
node tests/perf/run.mjs --suite silkfeatures --pair-poses 0,0.6,1     # silk budgets / lights / lobes vs baseline
node tests/perf/run.mjs --suite objects,silkfeatures                  # per-object / per-silk-feature attribution
node tests/perf/run.mjs --suite experiments --experiments "core:,post:"
node tests/perf/summarize.mjs .shots/up-perf/r6 [.shots/up-perf/r1]   # budget view (+ clean baseline for ratios)
node tests/perf/run.mjs --render .shots/up-perf/r6                    # re-render report.md from report.json
```

Outputs `<out>/<suite>.json`, `<out>/report.json`, `<out>/report.md` (also printed). Exit 1 on page errors.

## Suites

| suite | what |
|---|---|
| `probe` | renderer string (`WEBGL_debug_renderer_info`; the harness refuses SwiftShader), timer-query support, targets, passes, scene objects |
| `poses` | per pose (`?q=high`, 1440×900 @2×): sustained GPU ms/frame, per-frame sync wall, timer, isolated stage breakdown, draw calls, main-thread CPU per module (µs) |
| `sweep` | a real toggle each way (controller spring stepped at 60 Hz): GPU cost along the actual trajectory (p and knob, every 5th frame), peak frame, stage breakdown over the moving frames |
| `live` | the app's own rAF loop at 60 Hz: 300 frames at rest (dark, light) and across toggles — rAF intervals, long frames, main-thread CPU |
| `modules` | per-module GPU cost = baseline − `?without=<module>`, paired A/B rounds (+ CPU of each module's `update`) |
| `variants` | `?use=<variant>` vs its base module (paired), bg stages and mip generations, GPU stills — none ship, pass `--variants` |
| `experiments` | in-page A/B ablations on the baseline (mips off, hide one object, post settings, silk shader features, bgScale / DPR) |
| `objects` | cost of each object inside the backdrop / out passes: isolated pass time with only the underlay copy vs copy + object |
| `silkfeatures` | the PBR silk page-vs-page through its URL overrides: cloth budgets, lights off, clearcoat lobe off (whole-frame Δ) |

## Method (and why)

* **The app's rAF loop is paused**; the harness calls `app.frame()` itself (`window.__perf`, installed by
  `inpage.mjs`), so every number belongs to a known pose. Poses are held with `__app.render({ p })` (all channels are
  pure functions of p).
* **GPU ms/frame = throughput**: blocks of 12–20 frames submitted back-to-back (`gl.flush()` after each, no drain in
  between), then one drain: ms/frame = block wall / frames. Main-thread CPU per frame is ~0.1 ms, so the GPU is the
  bottleneck and this is its sustained cost (at full clocks). Block-to-block spread is ~0.5 %. All A/B deltas use it.
* **Timer queries are not trusted on ANGLE-Metal.** `EXT_disjoint_timer_query_webgl2` is exposed, but ANGLE sums
  `GPUStartTime…GPUEndTime` of every Metal command buffer committed inside the query; with several buffers in flight
  those spans overlap (a buffer "starts" while it still waits for its predecessors). Per-pass queries without drains
  read ~6 ms each, and whole-frame queries read ~1.8× too high whenever the frame has an extra command buffer (e.g.
  the page module's async luma readback mid-transition: 14.9 ms "timer" vs 8.3 ms real). Shown for reference only.
* **Drains**: Chrome turns WebGL `finish()` into a flush, and ANGLE-Metal's `readPixels` waits only for command
  buffers that touch *that* framebuffer's texture (reading the canvas does not wait for offscreen passes). A stage is
  therefore drained by reading one texel of the target it rendered into (RGBA/FLOAT for float targets).
* **Stage breakdown**: in `stages` frames every render-target switch (a render-pass boundary anyway) and every mip
  generation is drained before the next starts, so each stage runs alone; its timer query (now isolated) is the
  stage cost, wall − calibrated round trip is shown next to it. The isolated stage sum matches the throughput figure
  within ~2 %.
* **Mip chains are timed on their own**: three regenerates a mipmapped render target's chain at the end of *every*
  `renderer.render()` into it. The harness disables `mipmapsAutoUpdate` for the call and generates the chain itself
  (through three's state cache) inside its own stage, labelled `mips:<target>` (a second one in a frame: `#2`).
  A stage that drew nothing is labelled `(empty)` (e.g. a clear that had to execute as its own render pass).
* **Contention**: other agents' headless captures share the GPU (and heat a fanless Air) and skew everything. Each
  measured unit waits (`--quiet-wait`) until no other headless Chrome runs and is redone (≤ 3×) if one appeared; the
  report marks units that stayed contended with `*`. Throughput uses the minimum over blocks and A/B pairs alternate
  ABBA; `summarize.mjs` can rescale A/B ratios by a clean baseline run, which survives contention far better.
* `performance.now()` is 100 µs-coarse unless the page is cross-origin isolated, so the private Vite server sends
  COOP/COEP headers (the app loads nothing cross-origin) and per-module CPU is reported as a mean.
* Headless Chrome on Apple Silicon already uses ANGLE-Metal with default flags (so `scripts/shot.mjs` captures are
  real-GPU too); the harness passes `--use-angle=metal --enable-gpu --ignore-gpu-blocklist` explicitly and checks that
  `UNMASKED_RENDERER` mentions Apple.

## Reference results (2026-12-13, MacBook Air M4, 1440×900 @2× = 2880×1800, `?q=high`)

Clean runs (no other GPU clients): poses `r1`/`r6`, modules/objects/silk features `r5`, variants/experiments `r6`,
sweep/live `r7` (under `.shots/up-perf/`).

| | dark rest | diamond ring p 0.47 | mid p 0.6 | light rest | real toggle (mean / peak) |
|---|---|---|---|---|---|
| GPU ms/frame | 7.92 | 8.21 | 8.33 | 7.48 | 8.2–8.3 / 8.9 |

Isolated stages at dark rest: silk 2.69 · backdrop pass 1.15 (of which the full-screen underlay copy 0.81) · post
final 1.01 · out pass 0.84 (copy 0.81, knob glass 0.04) · bg mips 0.71 · backdrop mips 0.69 · bloom prefilter 0.48
· rest of bloom 0.30. Live: 60 fps, 0 long frames over 776 frames; main thread ≈0.8 ms/frame. Every module's
`update` costs ≤ 30 µs.

## Caveats

* Throughput runs the GPU flat out (max clocks). At a paced 60 Hz the GPU may clock lower, so real per-frame GPU time
  can be higher than the throughput figure; the `live` suite shows whether frames are actually dropped.
* `?without=` removes a module and everything downstream of it (e.g. without `post` the core OutputPass runs instead),
  so module costs are "what the frame saves", not isolated shader time. Use `objects` / stages for attribution.
* Shader-patch experiments match exact source lines; if an owner changed them the experiment reports that it did not
  apply instead of measuring something else.