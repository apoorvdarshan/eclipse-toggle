# Eclipse

[Try the switch](https://eclipse.apoorvdarshan.com/) · [Watch it loop](https://eclipse.apoorvdarshan.com/?demo) · [Explore the timing](https://eclipse.apoorvdarshan.com/?debug)

Eclipse is a Three.js theme switch that turns a solar eclipse into the transition between dark and light mode.
Drag the glass knob slowly to the centre until the crescent closes into a thin ring. Keep moving towards the sun
to see the diamond flash and daylight spread across the satin. Reverse the drag and watch dusk close in from the edges.

[![A glass toggle with a crescent moon on black satin](public/og.jpg)](https://eclipse.apoorvdarshan.com/)

Inspired by @matteodotsui's dark mode toggle concept.

## Run locally

Use Node.js 20.19+ on the 20.x line, or 22.12+ (Vite 8).

```sh
git clone https://github.com/apoorvdarshan/eclipse-toggle.git
cd eclipse-toggle
npm ci
npm run dev
```

Open http://127.0.0.1:5173 or the address Vite prints. To preview the production build, run
`npm run build` (type-checks with `tsc --noEmit` and builds into `dist/`), then `npm run preview`.

## Controls

| Input | Action |
|---|---|
| Click / tap the switch | Toggle dark ⇄ light |
| Drag the knob | Scrub the eclipse by hand; release commits to the flick direction or the nearest end, Escape reverts |
| Space / Enter (switch focused) | Toggle |
| ← / → (switch focused) | Light / dark |
| D (anywhere outside text fields) | Toggle |
| M, or the top-right sound button | Mute / unmute sound |
| Keycap button (top right, next to sound) | Turn the single-key shortcuts D and M off or on (remembered; WCAG 2.1.4) |

The toggle tilts gently toward the pointer and lifts on hover. `prefers-reduced-motion` gives a short, calm transition;
the theme follows `prefers-color-scheme` until you choose one.

## URL parameters

Combine options with `&`. For example, [watch the loop with frame timings](https://eclipse.apoorvdarshan.com/?demo&stats)
or [try the fallback without WebGL](https://eclipse.apoorvdarshan.com/?nowebgl).

| Parameter | Effect |
|---|---|
| `?demo` | Loops dark ⇄ light like the reference video, until the first real interaction |
| `?debug` | lil-gui panel: every tweakable, timeline scrubbing, a plot of all choreography channels, slow motion, layer toggles, copy/paste settings as JSON |
| `?stats` | Performance HUD: fps, frame/CPU/GPU ms, DPR, tier, draw calls, triangles, memory |
| `?q=high\|medium\|low` | Force a quality tier (turns adaptive quality off) |
| `?nowebgl` | Force the CSS fallback |
| `?use=<base>-<variant>` | Swap a registered module variant in for its base module (none ship; see `src/core/modules.ts`) |

Capture tooling (deterministic rendering, used by the scripts below):

| Parameter | Effect |
|---|---|
| `?capture` | No animation loop, no audio, no CSS transitions; frames are rendered on demand through `window.__app` (`render`, `step`, `toggle`, `reset`, `info`) |
| `?p=0..1`, `?knob=`, `?t=` | Initial progress (0 dark … 1 light), knob position, scene time in seconds |
| `?solo=a,b`, `?without=a,b` | Load only / all but these modules |

Module test hooks: `qstart`, `qidle`, `qnotimer`, `qload` (quality), `bloom=0`, `tm`, `posttest` (post),
`ctrlviz` (controller overlay), `knobbench`, `knobview` (knob), `trackbg` (track).

## How the eclipse works

The [controller](src/modules/controller/README.md) moves a single progress value, `p`, from 0 (dark) to 1 (light).
[The choreography](src/core/choreo.ts) slows the switch near totality. The ring stays visible for about half a
second on a normal click, but you can hold it there as long as you like by dragging.

| Progress `p` | What to look for when moving towards light |
|---|---|
| 0.39 | The crescent closes into a ring. |
| 0.466 | The ring narrows to a hairline and the corona brightens. |
| 0.51 | The diamond flashes as light starts to spread. |
| 0.58–0.88 | The sun's rays open out. |

Use these progress values with [headless capture](#headless-capture)
to inspect individual frames.

### Rendering pipeline

Vite + strict TypeScript + three r187 (WebGL2), GLSL in template strings, no other runtime dependencies besides lil-gui
(loaded only for `?debug`).

- **Core** (`src/core/`) owns the contract: shared types, uniforms and GLSL (`glsl/common.ts`, including
  `themeField()`, the one radial light front every module uses), layout and projections, palette and lighting, and the
  choreography (`choreo.ts`). Every frame it runs the input modules, derives the channels from progress `p`
  (`theme`, `wave`, `eclipse`, `flare`, `rays`, `stars`, `glow`, `energy`), updates the layout, then runs the
  visual and output modules and renders the layers: background (silk, at a bounded resolution, upsampled sharply) →
  backdrop (track, shadows, caustics, celestial body) → glass knob (refracting a mipmapped copy of its neighbourhood)
  → post-processing → AgX tone mapping. Everything is linear HDR until the final pass, with no full-screen copies.
- **Modules** (`src/modules/<name>/`) plug in through a small factory interface and load dynamically, so one failing
  module never takes the page down: `quality` (tiering, adaptive DPR, idle frame skipping, HUD), `controller` (input,
  springs, accessible switch, persistence), `silk` (the satin: a physically based three.js cloth lit by softboxes, the celestial light and a rising sun), `lightplay` (shadows, caustics, light spill),
  `track`, `celestial` (moon, eclipse, sun), `knob` (liquid glass), `post` (bloom and finishing), `audio`
  (synthesised Web Audio, triggered by the choreography channels), `page` (typographic chrome, document theme sync,
  no-WebGL fallback) and `debug`.
- Nothing is timed by hand outside `choreo.ts`: visuals, sound and the DOM all read the same channels, so drag
  scrubbing, reversals and reduced motion stay in sync.

Read [docs/BRIEF.md](docs/BRIEF.md) for the art direction, choreography and engineering rules, and
[docs/specs/](docs/specs/) for each module's spec.

### Theme sync for page content

The page module keeps the document in step with the toggle: `<html data-theme>` and `color-scheme` follow the
committed theme, `--eclipse-t` (0 dark … 1 light) and `--eclipse-page-bg` follow the continuous mix, and
`<meta name="theme-color">` is updated as the light spreads. Choices persist in `localStorage` (`eclipse-theme`,
`eclipse-muted`, `eclipse-hint-seen`, `eclipse-shortcuts`).

## Headless capture

`scripts/shot.mjs` starts a private Vite server and the installed Google Chrome headless (temporary profile), renders
deterministic stills or video, and exits non-zero on any shader compile error or module exception.

```sh
node scripts/shot.mjs --out .shots/run --p 0,0.39,0.466,0.51,0.7,1 --sheet --size 1440x900 --dpr 2   # stills + contact sheet
node scripts/shot.mjs --out .shots/video --video 8          # 30 fps, toggles at 1 s and 4.5 s → video.mp4 + sheet
node scripts/shot.mjs --out .shots/fallback --query nowebgl=1 --p 0,1
```

Other options: `--solo`, `--without`, `--t`, `--knob`, `--pointer x,y`, `--hover`, `--press`, `--focus`, `--reduced`,
`--scheme light|dark`, `--format jpg`, `--verbose`. Related tools:

- `scripts/compare.mjs`: our frames next to the reference at matching story moments
- `scripts/curves.mjs`: plots of every channel against progress and time
- `scripts/debug-test.mjs`, `src/modules/*/test.mjs`: behaviour tests (page, quality, controller) in headless Chrome
- `src/modules/audio/render-offline.mjs`: renders every sound offline to WAV with levels, spectrograms and
  flash-sync timing

ffmpeg must be on the PATH for sheets, video and audio analysis.

## Browser support

WebGL2 is required for the full experience: current Chrome, Edge, Firefox and Safari (15+), desktop and mobile. Quality
adapts to the device (resolution, background scale, bloom), and changes are only applied while the toggle is at rest.

Without WebGL2, or with `?nowebgl`, the page falls back to a pure DOM/CSS version of the same toggle: the same
choreography with a simpler spring, keyboard and drag support, persistence and theme sync, on a satin backdrop painted once into a
canvas. With JavaScript off, a short message is shown instead. Sound starts only after a user gesture and is off in
capture mode.

## Deploy

Hosted as static assets on Cloudflare Workers (`wrangler.jsonc`). `npm run deploy` builds and deploys to https://eclipse.apoorvdarshan.com; `node scripts/live-check.mjs https://eclipse.apoorvdarshan.com` loads the live page headlessly and reports console errors.

## License

MIT, see [LICENSE](LICENSE).
