/** Debug UI styles (injected once, removed on dispose). Warm, quiet dev chrome that matches the piece. */
const CSS = /* css */ `
.eclipse-debug {
  position: fixed;
  top: 12px;
  right: 12px;
  z-index: 2147483000;
  max-height: calc(100vh - 24px);
  overflow-y: auto;
  overflow-x: hidden;
  scrollbar-width: thin;
  border-radius: 10px;
  box-shadow: 0 10px 40px rgba(0, 0, 0, 0.45), 0 0 0 1px rgba(255, 255, 255, 0.06);
  -webkit-backdrop-filter: blur(14px) saturate(1.1);
  backdrop-filter: blur(14px) saturate(1.1);
}
.eclipse-debug[hidden], .eclipse-debug-plot[hidden] { display: none !important; }
.eclipse-debug .lil-gui {
  --background-color: rgba(14, 12, 15, 0.84);
  --text-color: #e6ddcf;
  --title-background-color: rgba(26, 23, 21, 0.92);
  --title-text-color: #efe6d8;
  --widget-color: rgba(255, 244, 228, 0.075);
  --hover-color: rgba(255, 244, 228, 0.12);
  --focus-color: rgba(255, 244, 228, 0.17);
  --number-color: #e9c07a;
  --string-color: #b7d3a6;
  --font-size: 11px;
  --input-font-size: 11px;
  --font-family: -apple-system, BlinkMacSystemFont, 'Helvetica Neue', Helvetica, Arial, sans-serif;
  --font-family-mono: ui-monospace, 'SF Mono', Menlo, monospace;
  --widget-height: 19px;
  --name-width: 42%;
  --slider-input-width: 30%;
  --widget-border-radius: 3px;
  --scrollbar-width: 4px;
}
.eclipse-debug .lil-gui.lil-root { width: 300px; border-radius: 10px; overflow: hidden; }
.eclipse-debug .lil-gui.lil-root > .lil-title { letter-spacing: 0.14em; text-transform: uppercase; font-weight: 600; font-size: 10.5px; }
.eclipse-debug .lil-gui .lil-gui > .lil-title { letter-spacing: 0.06em; }
.eclipse-debug .lil-gui .lil-controller.lil-disabled { opacity: 0.72; }
.eclipse-debug .ed-row {
  display: flex;
  gap: 4px;
  padding: 3px var(--padding, 4px) 3px var(--padding, 4px);
}
.eclipse-debug .ed-row button {
  flex: 1 1 0;
  min-width: 0;
  height: 21px;
  border: 0;
  border-radius: 3px;
  background: rgba(255, 244, 228, 0.08);
  color: #efe6d8;
  font: 500 10.5px/21px var(--font-family);
  letter-spacing: 0.02em;
  cursor: pointer;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.eclipse-debug .ed-row button:hover { background: rgba(255, 244, 228, 0.14); }
.eclipse-debug .ed-row button:active { background: rgba(233, 192, 122, 0.28); }
.eclipse-debug .ed-row button.ed-on { background: rgba(233, 192, 122, 0.26); color: #fff3df; }
.eclipse-debug .ed-readouts {
  padding: 4px 8px 8px 8px;
  font: 10.5px/1.45 var(--font-family-mono);
  color: #d9d0c2;
  font-variant-numeric: tabular-nums;
}
.eclipse-debug .ed-section {
  margin: 6px 0 2px;
  font: 600 9px/1.2 var(--font-family);
  letter-spacing: 0.16em;
  text-transform: uppercase;
  color: #8b8278;
}
.eclipse-debug .ed-grid { display: grid; grid-template-columns: 64px 1fr 58px; align-items: center; column-gap: 6px; }
.eclipse-debug .ed-k { color: #a39a8f; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.eclipse-debug .ed-v { text-align: right; color: #efe6d8; white-space: nowrap; }
.eclipse-debug .ed-bar { position: relative; height: 4px; border-radius: 2px; background: rgba(255, 244, 228, 0.07); overflow: hidden; }
.eclipse-debug .ed-bar > i { position: absolute; left: 0; top: 0; bottom: 0; width: 0; border-radius: 2px; background: #cfc6b8; }
.eclipse-debug .ed-bar.ed-signed > i { left: 50%; }
.eclipse-debug .ed-beats { margin-top: 3px; color: #cfc6b8; white-space: normal; word-break: normal; }
.eclipse-debug .ed-beats b { color: #e9c07a; font-weight: 500; }
.eclipse-debug .ed-note { padding: 2px 8px 6px; font: 10px/1.4 var(--font-family); color: #8b8278; }
.eclipse-debug-toast {
  position: fixed;
  right: 24px;
  bottom: 24px;
  z-index: 2147483001;
  padding: 8px 12px;
  border-radius: 8px;
  background: rgba(20, 18, 17, 0.92);
  color: #efe6d8;
  font: 500 11px/1.3 -apple-system, BlinkMacSystemFont, 'Helvetica Neue', Arial, sans-serif;
  letter-spacing: 0.02em;
  box-shadow: 0 6px 24px rgba(0, 0, 0, 0.4), 0 0 0 1px rgba(255, 255, 255, 0.07);
  opacity: 0;
  transform: translateY(6px);
  transition: opacity 0.18s ease, transform 0.18s ease;
  pointer-events: none;
}
.eclipse-debug-toast.ed-show { opacity: 1; transform: none; }
.eclipse-debug-plot {
  position: fixed;
  left: 12px;
  bottom: 12px;
  z-index: 2147483000;
  border-radius: 10px;
  background: rgba(13, 11, 14, 0.8);
  box-shadow: 0 10px 40px rgba(0, 0, 0, 0.45), 0 0 0 1px rgba(255, 255, 255, 0.06);
  -webkit-backdrop-filter: blur(14px) saturate(1.1);
  backdrop-filter: blur(14px) saturate(1.1);
  touch-action: none;
  user-select: none;
}
.eclipse-debug-plot canvas { display: block; cursor: ew-resize; }
`;

let refs = 0;
let styleEl: HTMLStyleElement | null = null;

/** Inject the debug stylesheet; returns a release function (the sheet is removed when the last user releases it). */
export function useDebugStyles(): () => void {
  refs++;
  if (!styleEl) {
    styleEl = document.createElement('style');
    styleEl.dataset.eclipse = 'debug';
    styleEl.textContent = CSS;
    document.head.appendChild(styleEl);
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    refs--;
    if (refs <= 0 && styleEl) {
      styleEl.remove();
      styleEl = null;
      refs = 0;
    }
  };
}