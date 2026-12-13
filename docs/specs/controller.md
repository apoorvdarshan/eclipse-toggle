# Module: controller — input, physics, timeline, accessibility
**Own:** `src/modules/controller/**`. Phase `'input'`, `providesState: true` (disables the core fallback driver — read `src/core/fallback-driver.ts` for the minimum behaviour you replace, including `scrub` and `setTarget({instant})`, which `window.__app` capture hooks use). Implement `ctx.api` via `Object.assign(ctx.api, {...})`. Emit `ctx.events.emit('toggle', {target, source})` on committed changes and `'settle'` when a transition completes.

## Behaviour
- **Accessible switch**: a real `<button type="button" role="switch" aria-checked>` with an accessible name ("Dark mode"), absolutely positioned over `ctx.layout.trackRectCss` every frame inside `ctx.container`, transparent, `touch-action: none`. Keyboard focus-visible sets `state.focus` (the track draws the ring); keep a CSS outline fallback for forced-colors. Space/Enter toggle. Don't double-announce.
- **Click/tap** on the track toggles. **Drag**: pointerdown on the knob, after 3 px movement the knob follows the pointer horizontally (rubber-band beyond the ends) and `p` is scrubbed from the knob position (invert `knobPose` by bisection) — dragging scrubs the eclipse. Release: commit to nearest end, or the flick direction if velocity is high. Tap without drag = toggle.
- **Timeline**: `state.p` follows `state.target` as a critically damped spring with `TIMING.omega` (velocity-continuous reversals; rapid toggling never glitches). `state.knob` springs toward `knobPose(p)` (`TIMING.knobOmega/knobZeta` → slight liquid overshoot); write `knobVel`.
- `press`: pointer down / Space keydown, eased (in ~60 ms, out ~180 ms). `hover`: eased when the pointer is over the track. `focus`: eased focus-visible. `pointer`: smoothed NDC over the window (damp λ≈6); `pointerActive` eased 0..1 when inside; on touch, pointer drifts back to 0 after release.
- **Initial theme**: localStorage `eclipse-theme` ('dark'|'light') else `prefers-color-scheme`; follow system changes only if the user never chose. Persist on toggle. Start at rest without animation. Note `?p=` (capture) wins if present.
- **Reduced motion**: `state.reducedMotion` → `TIMING.reducedOmega`, critically damped knob (no overshoot), no drag inertia.
- **Haptics**: `navigator.vibrate?.(8)` on commit where supported.
- Shortcut: `D` toggles when focus isn't in a text field (`aria-keyshortcuts="D"`). Cursor: pointer over the toggle, grabbing while dragging.
## Verify
Write a Playwright test `src/modules/controller/test.mjs` (node; playwright-core `chromium.launch({channel:'chrome', headless:true})`; start Vite programmatically like `scripts/shot.mjs` on a random port with its own cacheDir; live mode, no `capture`) that checks: click toggles, keyboard toggles, drag scrubs then commits, rapid clicks stay consistent, persistence after reload, reduced motion emulation, aria-checked updates. Run it; report results. Use `?solo=silk,track,knob,controller` (others may still be stubs).

Note (final integration): the global D shortcut is ignored while `<html data-shortcuts="off">` (the page chrome's
keyboard-shortcuts switch, WCAG 2.1.4).
