# Module: silk — the satin world
**Own:** `src/modules/silk/**`. Add a fullscreen mesh (`fullscreenMesh` + `FULLSCREEN_VERT` from `src/core/util/fullscreen.ts`) to `ctx.scenes.bgScreen`. Renders into the bg target (linear HDR).

## Look (study the reference frames first)
- A vast sheet of heavy silk satin filling the screen: 2–4 large smooth folds sweeping diagonally (lower-left → upper-right), one broad crest passing behind the toggle, a deep valley above it, tighter creases near the top-left like the reference. It must read as **fabric** (not metal, sand or liquid): soft rounded crests, sharper concave creases, anisotropic sheen sliding along the folds, faint woven fibre streaks at 1:1.
- **Dark**: near-black warm ground; champagne/bronze specular ridges (`PALETTE.dark.sheen/high`); troughs fall to black; a very faint cool moonlight fill from the opposite side.
- **Light**: pearl/ivory satin (`PALETTE.light.*`), soft warm-grey shading in troughs (never muddy or blue-grey), broad bright sheen, crisp white highlight lines on crests. High-key but with depth.
- **Spatial theme**: per pixel use `themeField(vUv, theme, front)`; shade both looks and mix by `theme` (or mix material/light parameters). While `front > 0` the advancing edge is low sunlight raking across the folds: warm (`PALETTE.light.accent`/`PALETTE.corona`), catching crests first so light "flows" along the ridges. When going dark the edge is cooler and softer (tint the front by `mix(cool, warm, uTheme)`).
- **Local light**: while `uGlow`/`uFlare` > 0 the celestial body at `uKnobUV` lights the cloth around the toggle (warm point light, falloff ~0.35 screen height) — the sun pouring out of the knob.
- **Starlight threads**: in dark areas, sparse metallic micro-glints woven into the satin twinkle like stars when the light/pointer angle aligns (cell-hashed micro-facets, sharp, sub-pixel–2 px, warm/cool white), ~150–300 visible at 1440×900, scaled by `uStars × (1 − theme)`. They sit ON the fabric (follow fold orientation/shading) — not floating dots.
- **Motion**: the cloth breathes slowly (period 20–40 s, tiny amplitude). Pointer parallax via `uKeyDir` (already pointer-adjusted). At the flare (`uFlare`) one soft ripple travels outward through the cloth from `uKnobUV` (tiny amplitude, fades toward the edges). Calm at rest; deterministic in `uTime`.
- Keep the toggle readable: no bright specular streak right behind the knob rest positions; slightly calmer cloth behind the toggle centre.

## Technique (suggested)
Height field from a few domain-warped, sheared sinusoidal folds + one low-frequency warp; normals by central differences in screen space (or analytic); fine fibre normal from anisotropic stretched noise along the fold tangent. Satin BRDF: dual-lobe anisotropic specular (Ashikhmin–Shirley or Kajiya–Kay) with the tangent along the folds + sheen/grazing term + wrapped diffuse; cavity AO from height/curvature. ≤ ~2.5 ms at 2560×1600 (≤ 5 noise octaves per pixel).

## Verify
`node scripts/shot.mjs --out .shots/silk/rN --solo silk --p 0,0.3,0.47,0.6,0.75,1 --sheet`; also `--t 0` vs `--t 15` (motion subtle) and `--dpr 2` crops. Compare against the dark and light reference frames. Register tweakables (fold scale, sheen, glint density, exposure per theme).
