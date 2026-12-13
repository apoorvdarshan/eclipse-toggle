# controller — input, physics, timeline, accessibility

Phase `input`, `providesState: true` (replaces the core fallback driver). Owns `ctx.state` and implements `ctx.api`.

## Timeline
- `p` follows `target` on the **story-paced timeline** from `src/core/choreo.ts` (`timelineSubstep`): a velocity
  servo (`TIMING.accel`, thrust-limited to `TIMING.maxAccel`) chases the choreographed pace `paceAt(p)` — a brisk
  glide (crescent → ring), a **held breath across the full ring** (`CURVES.holdFrom … holdTo` at `TIMING.paceHold`,
  ≈0.5 s from the ring closing to the diamond), then the light half (sunrise / dusk) — and hands over to a critically
  damped landing spring (`TIMING.landOmega`) as soon as p closes in on the target as fast as that spring would, so p
  eases onto the target without overshoot. The pace field is direction independent, so both directions spend the same
  time in every phase. Integrated with the knob in 1/600 s sub-steps → frame-rate independent, deterministic for a given
  `dt` sequence, velocity-continuous on reversals and drag releases. Reduced motion: a plain critically damped spring
  (`TIMING.reducedOmega`, no hold). `p` is snapped and **`settle`** is emitted inside |Δp| < 1e-3: ≈1.75 s after a
  click from rest (the knob docks ≈1.4 s).
- **Rush**: reversing a transition in flight before it has passed the held window (`rushOnToggle`) lifts the held pace
  toward the light pace (decaying at `RUSH_DECAY`), so changing your mind mid-totality turns back at once instead of
  replaying the held breath. A toggle from rest (or after the hold) always plays the full story.
- `knob` follows `knobTarget(p, pVel)` = knobPose(p + `TIMING.knobLead`·pVel) on an under-damped spring
  (`TIMING.knobOmega/knobZeta`): the lead cancels the spring's lag (the knob leaves within ~3 frames of the click) while
  keeping a small liquid overshoot when it docks. Reduced motion: exactly `knobPose(p)` (no lag, no overshoot).
  `knobVel` is written every frame.
- `scripts/curves.mjs` plots the curves, the pace field, both directions vs time, interruptions, and the frame map of
  `shot.mjs --video`.
- At rest a tiny **magnetic lean** (≤0.016 knob units hovering, ≤0.036 pressed; inward only at full strength) pulls
  the knob toward the pointer over the pill — an affordance that it can be dragged. Off in reduced motion,
  mid-transition and in captures.

## Input
- A real `<button type="button" role="switch" aria-checked aria-keyshortcuts="D">` named "Dark mode"
  (`aria-checked="true"` = dark) is laid over `layout.trackRectCss` every frame (+ a small padding),
  transparent, `touch-action: none`. Hit tests are done by **un-projecting the pointer onto the toggle plane**
  (exact under tilt/lift/perspective): the bounding-box corners outside the pill are inert.
- **Tap/click** anywhere on the pill toggles on release (moving off the pill before release cancels).
- **Drag** from the knob: after 3 px the knob stays exactly under the finger (anchored at pointerdown; a knob caught
  mid-flight is held where it is), with a stiff liquid spring and an iOS-style rubber band beyond the ends;
  `p = knobPose⁻¹(knob)` (bisection, blended over the last 2 % of travel so p never jumps when the knob leaves an end).
  Release commits to the flick direction if |v| ≥ 1.6 travel/s (least squares over the last 100 ms of coalesced
  pointer samples, faded out if the pointer rested), else to the nearest end of `knob + 0.12 s·v`. Escape reverts.
- **Keyboard**: Space/Enter (native click, one toggle per press), ArrowLeft → light / ArrowRight → dark (the knob
  moves the way the arrow points), **D** anywhere except in text fields. Focus-visible → `state.focus`
  (the track draws the ring); forced-colors gets a native border + outline; if no track module is loaded a CSS
  focus outline is shown instead.
- `press` (pointer down / Space held, ≈60 ms in, ≈180 ms out; keyboard/programmatic toggles and sub-frame taps get a
  75 ms pulse so the knob still squashes on launch), `hover` (pointer inside the pill; touch while down),
  `focus`, `pointer` (NDC over the window, λ 6; drifts home when the mouse leaves or a touch lifts), `pointerActive`.
- Cursor: pointer over the pill, grabbing (page-wide) while dragging.

## Theme & persistence
- Initial: `?p=` (capture/explicit pose) wins → else `localStorage['eclipse-theme']` → else `prefers-color-scheme`,
  applied at rest before the other modules are constructed. System changes are followed only while the user never
  chose; choices made in another tab sync via the `storage` event. Persisted sources: pointer, keyboard, drag,
  shortcut, api (not capture/demo/debug/system/storage).
- `?demo` loops dark ⇄ light (TIMING.demoHold) until the first real interaction.

## Events (`ctx.events`)
- `toggle {target, source}` on every committed change, emitted synchronously inside the user gesture
  (sources: `pointer` `keyboard` `drag` `shortcut` `api` `capture` `demo` `system` `storage`, or the caller's).
- `settle {theme}` when p lands after a transition / drag.

## API (`ctx.api`)
`toggle(source?)`, `setTarget(t, {instant?, source?})`, `scrub(pose | null)` (holds p — and knob if given; in live
mode without a knob the knob follows the held pose with its liquid spring). Haptics: `navigator.vibrate(8)` on user
commits (with the iOS `<input switch>` fallback); never without user activation.

## Verify
- `node src/modules/controller/test.mjs` — 26 behaviour checks with real input in headless Chrome
  (`CTRL_SOLO=a,b` to change the module set, `CTRL_ONLY=substr,…` to run a subset) → `.shots/controller/test/`.
- `node src/modules/controller/timeline.mjs` — state timelines from real input → `.shots/controller/timeline.png`.
- `?ctrlviz` draws a geometry/state overlay on top of the canvas (debug only, lazy-loaded).