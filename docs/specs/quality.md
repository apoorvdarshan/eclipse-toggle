# Module: quality — performance and robustness
**Own:** `src/modules/quality/**`. Phase `'input'`. Mutate `ctx.quality` and emit `ctx.events.emit('quality', ctx.quality)` when it changes (core re-applies DPR/target sizes).
- Initial tier from hints: devicePixelRatio, screen size, `hardwareConcurrency`, `deviceMemory`, WebGL renderer string (`WEBGL_debug_renderer_info`: Apple M-series/discrete → high; older Intel iGPU/Mali/low Adreno → medium/low), mobile → cap DPR 2. `?q=` forces a tier (no adaptation). Never adapt in capture mode.
- **Adaptive**: EMA of frame time (ignore first 60 frames and post-visibility spikes); sustained > 18 ms for 2 s → step DPR −0.25 (min 1), then bgScale 0.75, then bloom off; sustained < 11 ms for 5 s and below cap → step up. Hysteresis, no oscillation.
- **GPU timing** (optional): `EXT_disjoint_timer_query_webgl2` for the HUD.
- **`?stats` HUD**: small monospace overlay (fps, ms, dpr, tier, GPU ms if available, `renderer.info.render.calls`, triangles, memory).
- **Idle**: when at rest (p settled, no hover, pointer inactive) for > 8 s you may set `ctx.loop.frameSkip = 1` (30 fps) only if silk motion still looks smooth; restore instantly on any interaction/transition.
- **Context loss**: core pauses/resumes; make sure your module and the app survive `WEBGL_lose_context` (test it).
- **Memory**: resizing must not leak targets (watch `renderer.info.memory`).
Verify: a headless test `src/modules/quality/test.mjs` (Vite + playwright-core like scripts/shot.mjs, live mode with `?stats`) that runs a few seconds, resizes repeatedly, simulates context loss/restore, and checks memory stays flat. Report numbers.
