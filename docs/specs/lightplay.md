# Module: lightplay — shadows, caustics, light spill
**Own:** `src/modules/lightplay/**`. Add meshes to `ctx.roots.backdrop` (toggle-local) at renderOrder **5** (on-silk shadow) and **20** (on-track-floor effects, between the track floor at 10 and the track rim at 30). Read shapes from shared uniforms `uTrackSize`, `uTrackRadius`, `uKnobCenter`, `uKnobSize`, `uKnobRadius` (live, include the liquid deformation).

## Render
1. **Track drop shadow onto the silk** (5): soft, wide, physically plausible contact + ambient shadow under the floating glass pill, offset away from the key light (`uKeyDir`). Dark: subtle deepening; light: soft warm-grey shadow that grounds the toggle like the reference light frames. Multiplicative darkening (MultiplyBlending, or premultiplied alpha with a dark colour). No visible quad edges — make the quad generous.
2. **Knob shadow on the track floor** (20): the thick glass knob floats slightly above the floor: soft offset shadow, darker contact occlusion near its edge; glass transmits light, so the shadow is lighter than an opaque object's, with a tinted brighter core.
3. **Caustics** (20): light focused through the knob lens onto the floor: a bright sharp crescent/arc on the side opposite the key light plus a faint caustic network that shifts as the knob moves/deforms. Champagne in dark mode (weaker), white-hot in light mode; HDR >1 allowed so bloom just catches the brightest sliver.
4. **Celestial spill** (20, additive): while `uGlow`/`uFlare` > 0 warm light pours from the knob onto the track floor/rim area; during totality the floor near the knob is darkest. Dark rest: faint cool moonlight spill; light rest: none.
Everything subtle and physically motivated: this module makes the glass feel real; it must never draw attention to itself.

## Notes
ShaderMaterial quads (PlaneGeometry in local units) with `transparent: true, depthTest: false, depthWrite: false`, proper `renderOrder`/blending. `GLSL_SHARED_UNIFORMS + GLSL_COMMON` (sdRoundBox …). The track is being built in parallel, so solo with `--solo silk,lightplay` (effects show on the silk alone; once integrated they sit on the track floor). Optionally also `--solo silk,track,lightplay` late in your run if the track renders by then.
Verify: `node scripts/shot.mjs --out .shots/lightplay/rN --solo silk,lightplay --p 0,0.3,0.47,0.7,1 --sheet` and `--video 6`.
