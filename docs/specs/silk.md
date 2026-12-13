# Module: silk — the satin world
**Own:** `src/modules/silk/**` (`index.ts` scene, lights and story; `material.ts` the satin material; `glsl.ts` the drape
and occlusion passes). The cloth is a world-space mesh in `ctx.scenes.bgWorld` (core renders it with the main camera into
`targets.bg`); the module sets `ctx.bgBudget` so the bg layer renders at a bounded resolution per quality tier.

## Look (study the reference frames and the approved heroes `.shots/final/hero/dark.png` / `light.png` — local captures)
- A vast sheet of heavy ivory satin: 3–4 large S-curved folds running lower-left → upper-right, one dramatic hero crest
  just below the toggle (placed from the track's real height), the toggle resting in the calm valley above it, a broad
  upper face and tighter secondary folds at the top-left and bottom-right edges. Smooth, liquid fabric: no fibres, grain
  or brushed-metal streaks.
- **Night**: black silk. Every night light only *reflects*, so 60–70 % of the frame is deep black, with luminous
  champagne-gold bands on the crests' light-facing shoulders (two lobes: a broad warm base + a crisp pale-champagne core)
  and a faint cool moonlit rim on the opposite flanks.
- **Day**: the same cloth also lit diffusely by the sun, the sky and the day softboxes — pearl/ivory with soft warm-grey
  shadows in the valleys and glossy white highlight lines. Day arrives as light, not as a crossfade.
- **Light story** (functions of the channels only, never timings):
  - the knob's point light is the celestial body: dim cool moonlight at night, nothing at totality (the world hushes:
    softboxes dim to ≈20 %), the diamond (`smoothstep(0.3, 1, ch.flare)`: not Baily's beads) puts a streak of light on
    the crest under the toggle and briefly lifts the nearby bands, then the incandescent sun pours a warm pool around the
    toggle that widens as it climbs (`ch.wave`) and cools with `ch.glow`; its reflection is a fold-aligned streak.
  - a directional sun key rises from a 4° graze to ≈52° as the front spreads: crests catch the golden light first and
    the shadow edge sweeps down the folds; sky and day softboxes fill in behind it.
  - light→dark plays it backwards with a cool silver dusk (direction from `state.pVel`).
  - per-pixel day weight = the global wave-driven ramp + a 30 % share of the shared `themeField` (cached in a small target
    with core's own GLSL), so day leans outward from the knob and stays consistent with every other module.
- **Motion**: slow drape breathing (23–37 s periods), one gentle billow travelling out from the toggle on each toggle
  (≈2 s), slight pointer parallax, softboxes nudged by the pointer. Off under `prefers-reduced-motion`.

## Technique
- **Drape** (GPU pass → half-float target: height, ∂h/∂x, ∂h/∂y, fold coordinate): analytic folds — generalised
  Lorentzian lips across a fanned, S-curved fold family, measured perpendicular to the fold lines (so the composition
  survives 16:9, 16:10, 21:9 and portrait, where the folds turn steeper). Drives both the vertex displacement and the
  per-pixel normals (cubic B-spline sampled: no texel facets in highlights).
- **Material**: stock `MeshPhysicalMaterial` (GGX + clearcoat, LTC rect lights) with surgical `onBeforeCompile` patches —
  drape normals, roughness from the normal's screen derivatives (specular AA), night/day material and light mixing by
  the per-pixel day weight, night lights reflection-only, a form-factor diffuse for the strips, the clearcoat core only
  for the key softbox and the knob sun (the bead gets 30 % of it), terminator softening for the punctual lights.
- **Lights**: three long `RectAreaLight` softboxes (key, top, rim) that turn with the folds, a `PointLight` in the knob, a
  `DirectionalLight` sun key, a `HemisphereLight` sky. LTC tables are the half-float ones (`?silkLtc=float` turns it off).
- **Occlusion** (low-res GPU pass): ray-marched heightfield horizons toward the celestial light, the key softbox and the sun
  key, plus 6-direction horizon AO. The three shadow channels store the *margin* (tanL − max horizon rise) / penumbra,
  unclamped; the material interpolates it and thresholds per pixel (≥ 2.5 px wide), so shadow edges are crisp and
  anti-aliased instead of showing the low-res grid. Marches for lights that are off are skipped.
- **Resolution / cost**: the satin has no detail finer than its highlight cores, so the bg layer renders at a pixel budget
  per tier — `look.clothPixelsHigh` 1.6 Mpx, `Medium` 0.64 Mpx, `Low` 0.38 Mpx (via `ctx.bgBudget`, capped by
  `quality.bgScale`) — and core upsamples it with a Catmull-Rom filter under the backdrop. The drape and occlusion
  passes alternate frames while anything moves (transition, billow, pointer) and refresh every 4th frame at rest; stills
  (dt = 0) refresh everything. Measured on an M4 at 2880×1800 (`tests/perf`): cloth 1.6–2.0 ms, drape + occlusion
  ≈0.3–0.8 ms per frame, bg mips ≈0.2 ms; whole frame 5.4 ms at rest, 6.7 ms peak mid-transition.

## Tuning
Every `look` key is a debug tweak (`?debug`, folder "silk") and a URL override for A/B captures: `?silk_<key>=<number>`
(e.g. `?silk_flash=80`, `?silk_clothPixelsHigh=2400000`). `?silkScale=0.7` forces a bg scale; `?silkDebug=1…8` debug views
(height, normals, occlusion, fold/theme, day weight, direct/indirect diffuse, light factors); `?silkOff=<mask>` switches
lights off (1 key, 2 top, 4 rim, 8 celestial, 16 sun key, 32 sky); `?silkFeat=coat,aniso,sheen` picks material features;
`?silkVerts=n` the mesh density. `window.__silk` exists in capture/debug mode only. The day exposure is balanced against
post's light grade (`liftLight`, warmth, AgX → Neutral highlights): retune `skyDay`, `sunDay` and the key softbox's day
colour if post's grade changes. lightplay's silk shadow assumes the cloth ≈1.15 units behind the toggle (`CLOTH_Z`).

## Verify
`node scripts/shot.mjs --out .shots/silk/rN --p 0,0.35,0.47,0.51,0.6,0.75,1 --sheet`, `--dpr 2` crops of the crests and the
crest under the toggle at `p 0.51` (no stair-steps), a `--video 10 --toggles 1,5.5` run (breathing, billow, both
directions), portrait `--size 390x844 --dpr 3`, and `node tests/perf/run.mjs --suite poses` for the cost.
