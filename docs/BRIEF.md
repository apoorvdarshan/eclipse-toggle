# Eclipse — team brief (read fully before working)

## Goal
Build the most magical dark/light mode toggle on the web — real-time Three.js — that clearly beats the reference: a viral 10 s 4K video by @matteodotsui ("I made the most magical dark mode toggle you'll see today", made with GPT-6.3 Astra). **Both directions (dark→light and light→dark) must be spectacular.** Deliver a full-viewport showcase page where the toggle is the hero and really switches the page theme.

## The reference (study `.reference/*.png`, start with `ref-sheet-2fps-0.5s-steps.png`)
Near-black satin with large diagonal folds and fine brushed fibres, champagne/bronze highlights. A frosted-glass stadium **track** (thin bright rim, faint smoky interior) with a thin outline sun glyph on the left and crescent glyph on the right. A thick **liquid-glass squircle knob** (strong rim refraction, bright specular glints top-left/bottom-right, clear centre). Dark: knob right showing a white crescent. Toggle: the knob slides left; the crescent becomes a thin glowing **eclipse ring** (knob interior goes dark), then light floods the scene from the top; the satin becomes pearl/ivory; the knob shows a **dark ink sun glyph** with 8 rays; a dim moon glyph appears on the right. Reverse: sun → eclipse ring on dark → crescent. Frames: `ref-00.2s-dark-rest`, `ref-01.0s-knob-leaving`, `ref-01.6s-moon-to-ring`, `ref-02.2s-eclipse-ring`, `ref-03.0s-light-flooding`, `ref-04.5s-light-rest`, `ref-06.6s-to-dark-start`, `ref-07.1s-darkening`, `ref-07.6s-eclipse-ring-return`, `ref-08.6s-crescent-emerging`.

## How we beat it
1. **Real-time and interactive**, not a canned video: hover, press, drag-to-scrub the eclipse, keyboard, crisp at any size/DPR.
2. **A coherent light story**: the sun is born inside the knob. At the diamond-ring moment its light pours out across the silk along the folds (organic light front); starlight glints in the satin fade as day spreads. Reverse: dusk closes in from the screen edges as the light retreats into the sun, glints prick in, the moon silvers the fabric.
3. **Living materials**: silk breathes slowly; the knob is liquid glass with dispersion, squash/stretch and a wobble on arrival, casting caustics on the track floor; the celestial body floats inside the glass with inertia.
4. **The eclipse done right**: crescent → the umbra slides over → totality with a fine streaming corona → Baily's beads / diamond ring → the sun emerges and its rays unfurl.
5. **Craft**: 60 fps, accessibility, subtle sound + haptics, persistence, reduced motion, no-WebGL fallback, page theme synced to the light front.

## Taste guardrails (non-negotiable)
- Premium restraint like the reference: champagne/bronze on near-black; pearl/ivory in light. **No** neon, purple/blue sci-fi, rainbow gradients, bokeh blobs, sparkle spam, generic lens-flare sprites, heavy chromatic aberration, plastic gloss — nothing that reads "AI-generated". The owner explicitly hates glossy glow-and-bokeh slop.
- Glow only where light physically is (corona, diamond bead, sun mid-transition, caustic slivers).
- Calm at rest, magical in motion, decisive timing. Every edge crisp and anti-aliased at 1×–3× DPR. No banding. Legible icons.
- If an effect doesn't clearly improve it, remove it.

## Choreography (p: 0 = dark … 1 = light; light→dark plays the same path backwards)
p is driven by the controller with a critically damped spring (fast start, soft settle, velocity-continuous reversals). Approximate story:
| p | event |
|---|---|
| 0.00–0.06 | press: knob squashes (anticipation) |
| 0.04–0.96 | knob glides right→left (`knobPose(p)`, plus a spring for liquid lag/overshoot, stretch while moving, squash + wobble on arrival) |
| 0.08–0.40 | crescent thins as the umbra slides over → totality ≈0.42–0.47 as the knob crosses the track centre |
| 0.40–0.50 | totality: corona blooms, lens interior darkest |
| ≈0.465 | diamond-ring flash (Baily's beads → one brilliant bead); brief anamorphic streak + god rays |
| 0.44–1.00 | light front pours out of the knob across the silk; glints fade; page theme follows |
| 0.56–0.88 | sun emerges, rays unfurl; sun cools from incandescent to the dark ink glyph as daylight fills the world |
The authoritative curves are `computeChannels` / `knobPose` in `src/core/choreo.ts`. **Never hardcode timings elsewhere — read channels** (`f.ch.*` or the `u*` uniforms).

## Architecture (source of truth: `src/core/*.ts`)
Per frame (`src/core/app.ts`):
1. input-phase modules update (quality, controller) → `ctx.state`
2. core derives: `ctx.ch = computeChannels(state)`; `ctx.layout` (responsive scale, pointer tilt, liquid knob shape via `knobShape.ts`, screen projections); `ctx.light`; applies `layout.matrix` to `ctx.roots.*`; syncs shared uniforms
3. visual modules update, then output modules (audio, page, debug)
4. render:
   - `targets.bg` ← `scenes.bgScreen` (screen camera) + `scenes.bgWorld` (main camera; silk's PBR cloth). Its size is the drawing buffer × min(`quality.bgScale`, √(`ctx.bgBudget` / buffer px)): silk renders at a bounded pixel budget per tier.
   - composer input ← sharp (Catmull-Rom) upsample of bg + `scenes.backdrop` (main camera): renderOrder **5** lightplay silk-shadow · **10** track floor · **20** lightplay knob shadow/caustics/spill · **30** track rim + inactive icons · **40** celestial body
   - `targets.backdrop` ← the knob's neighbourhood of that, copied 1:1 (mipmapped); its screen-uv rect is `uBackdropRect` — sample it with `backdropUv(screenUv)`
   - composer input += `scenes.glass` (knob at **10**, refracts `tBackdrop`) + `scenes.overlay`
   - post passes (`ctx.addPostPass`) → core `OutputPass` (AgX tone map + sRGB) → screen
- **Colour**: everything is **linear HDR** until the output pass. Do NOT include three's tonemapping/colorspace chunks in custom shaders. `PALETTE` colours (`src/core/palette.ts`) are already linear. Highlights may exceed 1.0 (bloom threshold ≈1).
- **Toggle-local space**: origin at the track centre, x right, y up. Track 4.0 × 1.72 (radius 0.86). Knob rest 1.94 × 1.48 (corner r 0.62). Knob centre x = +0.91 (dark/right) … −0.91 (light/left). Current deformed knob: `uKnobCenter`, `uKnobSize`, `uKnobRadius`. Put toggle-space meshes under `ctx.roots.backdrop|glass|overlay` (core applies scale/tilt/lift). Build PlaneGeometry in local units and pass `position.xy` to the fragment shader as local coordinates.
- **Screen uv** for sampling targets: `gl_FragCoord.xy / uResolution` (origin bottom-left). bg-layer fullscreen shaders use `vUv` from `FULLSCREEN_VERT`.
- **Shared uniforms**: spread `...ctx.uniforms` into ShaderMaterial uniforms (same objects ⇒ live). Prepend `GLSL_SHARED_UNIFORMS + GLSL_COMMON` (from `src/core/glsl/common.ts`) to fragment shaders; never redeclare those uniforms. `themeField(uv, theme, front)` gives the shared spatial light front (theme 0 dark … 1 light at that pixel; `front` = band at the moving edge × energy) — every module that varies spatially with the theme must use it so everything agrees.
- **Module contract**: `src/modules/<name>/index.ts` default-exports `ModuleFactory = (ctx) => Module | Promise<Module>` (see `types.ts`). Use `f.time` (never `performance.now()`/`Date`) for animation so captures are deterministic; use `f.dt` for smoothing (it can be 0). Register tweakables with `ctx.tweaks.add({...})`. Clean up in `dispose`. Modules load dynamically; a module that throws is disabled, the rest keep running.
- **Hooks/params**: `window.__app` (render/step/toggle/release/reset/info). URL params: `capture`, `solo=a,b`, `without=a,b`, `p`, `knob`, `t`, `q=high|medium|low`, `debug`, `stats`, `demo`, `nowebgl`. With no controller loaded the core fallback driver animates (`?demo` loops like the reference).

## Engineering rules
- TypeScript strict, ES modules, GLSL in TS template strings (`/* glsl */`). Deps available: three 0.187 (+ `three/addons/*`), lil-gui. **No new npm deps.**
- **Edit only files you own** (see your spec). Others edit theirs in parallel. Need a core change? Work around it locally and describe the exact change in your report (`contractNotes`).
- **No git commands** (the orchestrator commits). Leave no background processes running.
- **Never open the user's browser or GUI apps** (no browse / cua-driver / in-app browser). Visual checks only via `scripts/shot.mjs` (headless Chrome, temporary profile) + viewing the PNGs with the read tool.
- `npx tsc --noEmit` must be clean for your files (filter by your paths; others may be mid-edit).
- **Look at your screenshots and iterate** until it is genuinely beautiful; compare with the reference.
- Performance budget (M1/M4-class, 1440p @2×): whole frame ≤ 8 ms GPU; silk ≤ 2.5 ms, post ≤ 2 ms, every other module ≤ 1 ms. Headless capture may run on a software GPU — judge visuals there, budgets by reasoning (texture taps, loops, octaves).

## Shot tool
```
node scripts/shot.mjs --out .shots/<you>/<run> [--solo a,b] --p 0,0.25,0.5,0.75,1 --sheet [--t 4] [--size 1440x900] [--dpr 2]
node scripts/shot.mjs --out .shots/<you>/video --solo ... --video 8      # deterministic 30 fps, toggles at 1 s and 4.5 s → video.mp4 + video-sheet.png
```
Also `--pointer x,y --hover 1 --press 1 --focus 1 --knob ... --query "debug=1" --reduced --scheme light --format jpg --verbose`. It prints JSON with `errors` (shader compile errors and module exceptions show up there) and exits 1 if any. Write outputs under `.shots/<your-module>/`.