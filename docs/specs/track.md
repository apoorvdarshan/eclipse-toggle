# Module: track — the glass pill
**Own:** `src/modules/track/**`. Add to `ctx.roots.backdrop`: floor/body at renderOrder **10**, rim + inactive icons at **30** (lightplay draws shadows/caustics at 20 between them). Toggle-local units: `uTrackSize` (4.0 × 1.72), `uTrackRadius` (0.86), centred at origin.

## Look
- A floating slab of clear-to-frosted glass shaped like a stadium. Reference: thin luminous rim (bright specular edge line, brighter top-left and bottom-right), faint inner bevel, interior showing the silk behind slightly darkened/softened: frosted refraction — sample `tBackground` with `textureLod` (mipmapped, possibly reduced resolution: scale radii by `uBgResolution / uResolution`) and offset by a lens-like normal near the edges so the cloth bends at the rim.
- Dark: interior slightly smoky (`PALETTE.dark.glass` at low alpha), crisp warm-white rim highlights. Light: interior slightly milky with a soft grey inner shadow near the bottom edge; rim highlights white with a subtle darker outline so it reads on pale satin (see reference light frames).
- Per-pixel theme: `themeField(gl_FragCoord.xy / uResolution, ...)` so the track changes as the light front passes over it.
- **Inactive icons**: thin outline sun (circle + 8 short rays) centred in the left knob slot (x = −0.91) and thin outline crescent in the right slot (x = +0.91). ≈0.30 units tall, stroke ≈0.022 units, SDF with crisp AA at any DPR. Colour: dark mode pale (ink ≈55% alpha), light mode warm charcoal (≈45%). Each icon shows only when the knob is NOT covering it: fade by distance between icon centre and `uKnobCenter` (hidden under the knob, fades in as the knob leaves, slight scale-up 0.9→1.0).
- Hover (`uHover`): rim brightens subtly. Focus (`uFocus`, keyboard): elegant focus ring 0.06 units outside the pill (accent colour, ≈2 px), animated. Press: faint inner glow.
- Perfect AA (fwidth), no shimmering under tilt.

## Technique
One quad per layer, slightly larger than the pill. `d = sdRoundBox(local, uTrackSize*0.5, uTrackRadius)`; bevel height h(d) over ~0.12 units; normal from ∇d and dh/dd; refraction offset in screen space; Fresnel rim; specular with `uKeyDir` + a softer light from bottom-right; inner shadow; premultiplied colour with coverage alpha. Must look like glass over cloth, not a grey sticker.
Verify: `node scripts/shot.mjs --out .shots/track/rN --solo silk,track --p 0,0.25,0.5,0.75,1 --sheet`, plus `--dpr 2`, `--focus 1`, `--hover 1`. Compare rims and icon weights to the reference.
