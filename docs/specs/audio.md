# Module: audio — sound design
**Own:** `src/modules/audio/**`. Phase `'output'`. Everything synthesised with Web Audio (no files). Create/resume the AudioContext lazily on the first user gesture (listen to `ctx.events.on('toggle', …)` with source 'pointer' | 'keyboard' | 'drag' | 'shortcut'); never play on load or for 'capture'/'system'/'demo' sources unless already unlocked. Honour `state.muted` (the page module renders the mute button and emits `'mute'`); mute ramps down in 50 ms.
## Palette
Tasteful, quiet, premium glass-and-air — a soft crystal bowl and a breath of wind; never game bleeps.
- Press: tiny soft glass tick (filtered noise click + short sine partial ~2.4 kHz, ≈ −30 dBFS).
- To light: rising airy shimmer (band-passed noise sweeping up) under a warm bell chord (major-9 voicing, FM/additive partials with slight inharmonicity) that **blooms exactly at the diamond-ring moment** (trigger when `f.ch.flare` crosses 0.5 rising), long soft tail (convolution reverb from a generated impulse response).
- To dark: descending darker sigh (low-passed noise sweep down) + soft low pad with a gentle glass ping at totality.
- Drag scrubbing: optional very quiet glass resonance (pitch follows p, level follows |pVel|).
- Peak ≈ −14 dBFS with master compressor/limiter; subtle stereo pan by knob position; reduced motion → shorter, simpler sounds.
## Verify
No console errors with `node scripts/shot.mjs --out .shots/audio/rN --solo audio --p 0,1`. Render each sound offline (OfflineAudioContext in a headless page or a small node harness) to `.shots/audio/*.wav`, then check levels/spectra with `ffmpeg -i x.wav -af astats -f null -` and `ffmpeg -i x.wav -lavfi showspectrumpic=s=1024x512 x.png` (view the PNG). Keep levels sane.
