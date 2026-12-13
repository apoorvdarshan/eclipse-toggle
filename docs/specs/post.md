# Module: post — the lens
**Own:** `src/modules/post/**`. Insert passes with `ctx.addPostPass(pass)` (before the core OutputPass), or set `ctx.outputPass.enabled = false` and add your own final pass (tone map + sRGB encode + dither) last.

## Effects (restraint is the brief)
1. **Bloom**: energy-conserving (mip-chain or tuned UnrealBloomPass, threshold ≈1 on linear HDR). Only true highlights bloom: corona, diamond bead, caustic slivers, brightest glints. Never a haze over everything.
2. **Diamond-ring burst**: when `uFlare` peaks, a brief thin anamorphic horizontal streak (warm white, ≈40% screen width, fast fade) and a short radial light burst (screen-space god rays from `uKnobUV` sampling bright pixels, 24–48 taps) — only while `uFlare`/`uGlow` > 0.01 (skip the pass otherwise).
3. **Chromatic aberration**: very subtle radial at screen edges (≤1 px at 1440p) + tiny pulse with `uFlare`. Optional.
4. **Vignette**: gentle, theme-aware (dark deeper, light barely).
5. **Film grain**: fine, luminance-weighted, ≤1.5%, must not swim visibly.
6. **Tone mapping + grade**: test AgX vs Khronos Neutral; grade per theme (dark: rich blacks + warm champagne highlights; light: clean ivory whites, no flat clipping). Exposure stable through the transition (no pumping).
7. **Dither** before 8-bit quantisation (IGN/blue noise) — no banding in dark gradients.
Budget ≤ 2 ms at 2560×1600; read `ctx.quality.bloom`/`tier`, listen to `ctx.events.on('quality', …)`. Uniforms: spread `...ctx.uniforms` into ShaderPass materials if you need channels.
Verify: `node scripts/shot.mjs --out .shots/post/rN --solo silk,post --p 0,0.465,1 --sheet` (+ add track,celestial,knob to the solo list later in your run if they render by then).
