# Eclipse QA — interaction + accessibility (full app, live mode)

Headless checks of the real app (all modules, no `capture`): a private Vite dev server on a random port with its own
cache dir and the installed Google Chrome in headless mode (playwright-core, temporary profile). Nothing is left
running: the harness closes Chrome and Vite on exit, on SIGINT/SIGTERM and from a 20 min watchdog.

```
node tests/qa/run.mjs                              # everything, ≈6 min incl. the 60 s soak
QA_ONLY=keyboard,touch node tests/qa/run.mjs       # checks whose name contains a substring
QA_SOAK_S=20 QA_RUN=r2 node tests/qa/run.mjs       # shorter soak, output folder name
QA_USE=<variant> node tests/qa/run.mjs             # whole suite with a registered module variant (?use=…)
QA_RETRY=0 …                                       # don't re-run a failing check (default: one retry)
```

Output: `.shots/up-qa/<QA_RUN>/results.json` (per-check info, warnings, console errors), screenshots and
`qa-sheet.png` (contact sheet). Exit code 1 if a check still fails after its retry. Any console error or page error
during a check fails that check.

| check | what it proves |
|---|---|
| a11y | exactly one `switch` "Dark mode" (CDP accessibility tree), `aria-checked` true = dark, keyshortcuts, Tab order, target sizes, canvas `aria-hidden`, AT activation (click with detail 0) toggles once |
| click | pointer toggles both ways, `aria-checked` / `data-theme` / `color-scheme` / `--eclipse-t` / `theme-color` / status words / storage all agree at rest; choreography timeline vs the brief |
| outside clicks | silk and the switch's bounding-box corners are inert; a mouse click never shows the keyboard ring |
| drag | scrub to totality (p≈0.45, eclipse ring) with the knob under the pointer, rubber band past the end, commit on release; reverse scrub; slow partial drag springs back; flicks commit both ways |
| focus ring | Tab → `:focus-visible` → ring drawn by the track; frozen-clock frames focused vs not, diffed in a ring band vs a control band; thickness and WCAG contrast per angular sector, dark + light; forced-colors outline |
| keys | Space (squash while held, toggle on release), Enter (auto-repeat = one toggle), arrows, D / Shift+D anywhere, Ctrl/Alt+D and typing in inputs ignored, D auto-repeat = one toggle, M and Space on the mute button |
| reduced motion | fast critically damped settle, no knob overshoot, no tilt/lift, reduced diamond flash, silk holds still, CSS slide/blur off, live media change |
| persistence / first visit | reload restores at rest with no animation; pre-paint script sets the stored theme before `<body>` (no flash); prefers-color-scheme on first visit; stored choice wins; system changes followed only until the user chooses |
| rapid | 10 clicks in 1 s → 10 alternating toggles, back to dark, velocity-continuous, and the final frame is pixel-identical to a clean rest frame; 11 clicks + a mixed Space/click/D/Enter/flick/arrow burst |
| touch | 390×844 @3×: layout, tap toggles exactly once, touch drag scrub + commit (no stray click), touch flick, no scroll/zoom, mute tap; landscape and 320–2560 px layouts keep the chrome clear of the toggle |
| resize | four resizes and a continuous drag-resize mid-transition: buffers/targets/overlay follow, settles, GPU textures don't grow, screencast finds no blank frames |
| robustness | WebGL context loss mid-transition recovers; window blur, pointercancel, Escape mid-drag never stick; two-finger tap toggles once |
| contrast | WCAG 1.4.3 estimate for the hint / status / wordmark on both themes |
| no JS / no WebGL | noscript message; DOM fallback switch semantics, keyboard, persistence |
| keyboard shortcuts | WCAG 2.1.4: the shortcuts switch turns D / M off (aria-keyshortcuts removed, announced), persists across reloads, and back on |
| soak | 60 s of mixed input: zero console errors, JS heap / DOM nodes / listeners / GPU textures, geometries and programs stable after GC, frame-time histogram |