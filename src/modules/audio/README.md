# audio — glass-and-air sound design

Everything is synthesised with Web Audio (no files). Quiet and premium: a soft crystal bowl and a breath of wind.
Every trigger comes from the shared choreography channels (`ch.flare`, `ch.energy`, `ch.theme`, p and dp/dt), so sound
stays locked to the picture through reversals, drag-scrubbing, reduced motion, the demo loop and any retiming of
`src/core/choreo.ts`. No choreography timings are hard-coded here.

| Moment | Sound | Trigger | Level |
|---|---|---|---|
| Press | soft glass tick: 3 ms band-passed noise click + 2.49 kHz (E♭7) partial | `state.press` rising through 0.12 | −30 dBFS peak |
| Toward light | rising airy shimmer: pink noise, band-pass 620 Hz → 5.3 kHz with p, faint chord-tone resonators | level ∝ smoothed dp/dt | ≈ −29 dBFS RMS |
| Diamond ring → light | warm D♭maj9 bell chord (additive, slightly stretched partials, 70 ms bass-up strum, detuned twins swell over 0.35 s, low-pass cools 9 → 2.6 kHz) | the live `ch.flare` channel rises through 0.5 while p moves toward light (the authoritative curve is sub-sampled only when a fast fling skips the flash between frames) | −14 dBFS peak, −28 LUFS |
| Bloom | glassy octave-up chord tones (D♭6 F6 A♭6 + a quiet C7, each with a +1.9 ¢ twin), mostly into the reverb; **level follows `ch.flare` every frame** (attack ≈ 30 ms, release ≈ 0.28 s), so it peaks with the bead whatever the choreography's timing | starts with the chime, released once the flash has faded | ≈ −30 dBFS wet |
| Toward dark | descending darker sigh: noise low-pass 1.8 kHz → 200 Hz with p, sinking formant; soft low B♭m(add9) pad, its filter following `ch.theme` | sigh ∝ dp/dt; pad when `ch.energy` leaves the light slot (or on a click toward dark) | −27 LUFS |
| Totality → dark | gentle F5 glass ping (free-bar partials 1 / 2.756 / 5.404 plus a beating twin) | the live `ch.flare` rises through 0.5 while p moves toward dark | −14 dBFS peak |
| Drag scrub | very quiet wet-glass rim: pitch follows p (A♭4 → A♭5), level follows abs(dp/dt) | `state.dragging` | ≈ −40 dBFS RMS |
| Unmute | the tick at −5 dB | `'mute'` event (false) | |

D♭ major and B♭ minor share D♭ F A♭ C, so overlapping sounds never clash. No voicing has adjacent seconds, so pure
partials don't beat in the 20–70 Hz roughness range.
- **Master chain:** 30 Hz high-pass → glue compressor → limiter (−12.5 dB). Each compressor's built-in makeup gain is
  computed (`compressorMakeupGain` mirrors the Blink/WebKit kernel) and divided back out, so quiet signals pass at
  exactly 0 dB. Compressors start in an attenuating state for about 200 ms, so the first 0.3 s runs through a
  time-aligned bypass.
- **Reverb:** generated stereo impulse response, 3.4 s, RT60 3.2 s, high frequencies dying first. Constant-loudness
  knob pan (±0.25).
- **Lifecycle (`index.ts`):**
  - The AudioContext is created and resumed only inside a gesture: pointerdown on the switch, Space/Enter/D, a
    `toggle` from `pointer`/`keyboard`/`drag`/`shortcut`, or unmute. Never on load, in captures, or for other sources
    unless already unlocked.
  - Mute ramps down in 50 ms. A hidden tab ducks then suspends. The context suspends 5 s after the last tail and
    wakes on the next transition.
  - Safari gets `audioSession.type = 'ambient'` (mixes with the user's music, respects the silent switch).
  - Noise and the impulse response are prebuilt in idle time, so our own work inside the first gesture is about 1–2 ms.
- **Tweakables (`?debug`):** volume, reverb, air, chime, drag, transpose.

## Files
`index.ts` lifecycle · `engine.ts` master chain, triggers, continuous layers · `voices.ts` recipes ·
`dsp.ts` noise / impulse response / compressor model · `offline.ts` + `render-offline.mjs` offline renders ·
`live-test.mjs` live integration test.

## Verify
```
node src/modules/audio/render-offline.mjs --out .shots/audio/offline   # WAVs + spectrograms + summary.json
node src/modules/audio/live-test.mjs            # real AudioContext, fallback driver
node src/modules/audio/live-test.mjs --full     # all modules: real clicks, D, M, knob drag
node scripts/shot.mjs --out .shots/audio/shot --solo audio --p 0,1
```
`render-offline` drives the engine with the core spring (`TIMING`) and reports every chime or ping onset relative to
the frame where `ch.flare` reached 0.5 (expected: +12 ms look-ahead). The `cycle` scenario matches
`shot.mjs --video 8`, so it can be muxed onto the video for an A/V check.