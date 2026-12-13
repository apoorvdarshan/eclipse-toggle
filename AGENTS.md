# Eclipse — contributor notes

Real-time Three.js dark/light mode toggle. Vite + TypeScript + three 0.187 (WebGL2).

- Read `docs/BRIEF.md` (art direction, choreography, architecture) and `docs/specs/<module>.md` before changing a module.
- The contract lives in `src/core/` (types, shared uniforms, GLSL chunks, layout, choreography). Modules live in `src/modules/<name>/` and plug in through `ModuleFactory`.
- All colour math is linear HDR until the output pass; animate with `f.time` (deterministic captures), smooth with `f.dt`.
- Verify visually with `node scripts/shot.mjs` (headless Chrome, temporary profile) and look at the images; `npm run build` must pass.