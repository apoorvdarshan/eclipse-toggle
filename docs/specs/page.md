# Module: page — page shell, theming, fallback
**Own:** `src/modules/page/**` (including `fallback.ts`), `index.html`, `src/styles/**`. Phase `'output'`.
## Build
- Minimal premium typographic shell; the toggle is the hero, nothing competes: top-left wordmark "Eclipse" (refined, letter-spaced, system font stack), top-right a tiny mute/unmute icon button (persist `eclipse-muted` in localStorage, default unmuted, sets `state.muted`, emits `ctx.events.emit('mute', …)`), bottom-centre a quiet hint "Click, drag, or press D" that fades after the first interaction, bottom-right a tiny "Dark"/"Light" status crossfading. Legible on both themes.
- **Theme sync**: `document.documentElement.dataset.theme` = committed theme; `color-scheme`; update `<meta name="theme-color">` from `ch.theme`; set CSS custom property `--eclipse-t` (0..1) on :root (only when changed) so page content can transition in sync. Chrome text changes colour when the light front reaches it: compute per-element reveal from `ctx.layout.knobUV` + `ch.wave` (same math as `themeField` minus the noise).
- `index.html`: proper meta (title, description, OpenGraph/Twitter text, theme-color, viewport-fit), keep the inline pre-paint theme script, `<noscript>` message, inline SVG favicon (tiny eclipse ring, data URI).
- **No-WebGL fallback** (`src/modules/page/fallback.ts`, default export `(container: HTMLElement) => void`, called by core when WebGL2 is unavailable or `?nowebgl=1`): a pure DOM/CSS rendition of the toggle (glass pill, knob, sun/moon SVG icons, CSS transitions, same a11y + persistence, theme sync) on a CSS satin-like background. It must look good, not like an error.
- Canvas fades in on the first rendered frame (`ctx.events.on('firstframe', …)`); no spinner. Respect safe areas and mobile.
## Verify
`node scripts/shot.mjs --out .shots/page/rN --solo silk,page --p 0,0.5,1 --sheet`; fallback `--query nowebgl=1 --p 0,1`; mobile `--size 390x844 --dpr 3`.

## Accessibility additions (final integration)
- Reading order: the chrome renders in two layers — the `h1` wordmark is inserted before the switch, the tools (keyboard
  shortcuts, sound) and the footer after it — so screen readers hear the title first while the switch stays the first
  Tab stop.
- Keyboard-shortcuts switch (`.ec-keys`, next to the sound button; hidden on coarse pointers): turns the single-key
  shortcuts D and M off or on (WCAG 2.1.4). The state persists in `localStorage['eclipse-shortcuts']` (outside captures)
  and is published on `<html data-shortcuts="on|off">`; every key handler (controller, page, no-WebGL fallback) honours it
  and the controls' `aria-keyshortcuts` follow it (`src/modules/page/shortcuts.ts`).
- A visually hidden polite live region announces theme changes the focused switch does not announce itself (D shortcut,
  drag, system or other-tab changes) and the shortcuts switch.
