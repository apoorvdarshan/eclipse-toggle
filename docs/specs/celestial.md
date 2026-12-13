# Module: celestial — moon ⇄ eclipse ⇄ sun
**Own:** `src/modules/celestial/**`. Add the body to `ctx.roots.backdrop` at renderOrder **40**, centred on `uKnobCenter` (it sits under the glass; the knob magnifies it). Optionally add a flare element to `ctx.roots.overlay`.
Channels: `uEclipse` (0 crescent → 0.5 totality → 1 sun), `uFlare` (diamond ring), `uRays`, `uGlow`, `uTheme`, `uKnobVel`, time.

## Look — the hero moment
- **Dark rest**: a luminous crescent moon (pearl white, `PALETTE.moon`), crisp edge, faint earthshine on the dark limb, restrained cool halo. ≈0.42 units tall (visual weight like the reference glyph).
- **Toward totality**: the dark disc (umbra) glides across, thinning the crescent to a hairline, until a perfect thin ring remains. At totality the **corona** appears: fine, faintly streaming, slightly asymmetric pearly-gold glow (`PALETTE.corona`) with delicate radial streamers (polar noise, slowly evolving); the area inside the knob goes dark (draw an opaque dark disc/vignette under the ring so the lens reads dark).
- **Diamond ring** (`uFlare` peak): Baily's beads sparkle along one edge, then one brilliant bead flares (HDR ≫ 1, short). The post module adds streak/god rays at `uKnobUV`.
- **Sun emergence**: the disc brightens from the bead side into a full sun; 8 rays unfurl (`uRays`), rotating slightly into place and settling. As the theme becomes light the sun cools from incandescent gold-white to the reference's crisp **dark ink glyph** (`PALETTE.light.ink`): solid disc + 8 rounded rays — the light has left the sun and filled the world.
- **Reverse** (1→0) plays it backwards (ink sun warms and glows, rays retract, umbra covers it, corona, crescent emerges). Must look intentional both ways.
- **Liquid inertia**: lags slightly behind the knob centre when moving (spring on offset from `uKnobVel`/layout history), drifts back — it floats inside the glass. Tiny slow idle float (±0.01 units).
- Glyphs stay crisp and UI-clean (SDF). Glow only where light really is. No cheesy flares, no rainbow.

## Technique
One quad (≈1.4 units square). SDFs: crescent = circle minus offset circle; umbra offset by eclipse; ring = |d| band; corona = exp falloff × (1 + streamers(angle, r, t)); rays = capsule SDFs at 8 angles with length by `uRays`; ink vs emissive mix by theme/eclipse. Linear HDR, premultiplied alpha.
Verify: `node scripts/shot.mjs --out .shots/celestial/rN --solo silk,track,celestial --p 0,0.15,0.3,0.4,0.45,0.47,0.52,0.6,0.75,1 --sheet --size 1200x800` and `--dpr 2` crops. (Knob glass is built in parallel; judge your body as if seen through clear glass.)
