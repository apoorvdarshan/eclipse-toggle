/**
 * The accessible switch: a real, transparent <button role="switch"> laid over the WebGL track.
 * The canvas is aria-hidden; this element carries focus, name, state and all pointer input.
 */
const STYLE_ID = 'eclipse-controller-style';

const CSS = /* css */ `
.eclipse-switch {
  position: absolute; left: 0; top: 0; z-index: 2;
  box-sizing: border-box; margin: 0; padding: 0; border: 0; border-radius: 9999px;
  background: transparent; color: transparent; font: inherit; line-height: 0;
  -webkit-appearance: none; appearance: none;
  outline: none; cursor: pointer;
  touch-action: none; -webkit-user-select: none; user-select: none;
  -webkit-tap-highlight-color: transparent; -webkit-touch-callout: none;
  transform-origin: 0 0;
}
.eclipse-switch::-moz-focus-inner { border: 0; }
.eclipse-switch[data-cursor='default'] { cursor: default; }
.eclipse-switch__label {
  position: absolute; width: 1px; height: 1px; margin: -1px; padding: 0; border: 0;
  overflow: hidden; clip: rect(0 0 0 0); clip-path: inset(50%); white-space: nowrap;
}
/* Track module absent → keep a visible keyboard focus indicator anyway. */
.eclipse-switch--css-focus:focus-visible { outline: 2px solid var(--eclipse-fg, #efe6d8); outline-offset: 2px; }
html.eclipse-grabbing, html.eclipse-grabbing * { cursor: grabbing !important; -webkit-user-select: none !important; user-select: none !important; }
@media (forced-colors: active) {
  .eclipse-switch { border: 1px solid ButtonText; }
  .eclipse-switch:focus-visible { outline: 2px solid Highlight; outline-offset: 3px; }
}
`;

export type SwitchCursor = 'pointer' | 'default' | 'grabbing';

export interface SwitchHandle {
  readonly button: HTMLButtonElement;
  /** aria-checked: "Dark mode" is on. */
  setChecked(darkOn: boolean): void;
  /** Position/size in container CSS px. Writes the DOM only when something changed noticeably. */
  place(x: number, y: number, w: number, h: number): void;
  setCursor(c: SwitchCursor): void;
  setDragging(on: boolean): void;
  setCssFocusFallback(on: boolean): void;
  dispose(): void;
}

export function createSwitch(container: HTMLElement, label = 'Dark mode'): SwitchHandle {
  let style = document.getElementById(STYLE_ID) as HTMLStyleElement | null;
  const ownStyle = !style;
  if (!style) {
    style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = CSS;
    document.head.appendChild(style);
  }

  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'eclipse-switch';
  button.setAttribute('role', 'switch');
  button.setAttribute('aria-checked', 'true');
  button.setAttribute('aria-keyshortcuts', 'D');
  button.dataset.eclipseSwitch = '';
  const text = document.createElement('span');
  text.className = 'eclipse-switch__label';
  text.textContent = label;
  button.appendChild(text);
  container.appendChild(button);

  let lx = NaN;
  let ly = NaN;
  let lw = NaN;
  let lh = NaN;
  let cursor = '';
  return {
    button,
    setChecked(darkOn) {
      const v = darkOn ? 'true' : 'false';
      if (button.getAttribute('aria-checked') !== v) button.setAttribute('aria-checked', v);
    },
    place(x, y, w, h) {
      if (!(Math.abs(x - lx) <= 0.25 && Math.abs(y - ly) <= 0.25)) {
        lx = x;
        ly = y;
        button.style.transform = `translate(${x.toFixed(2)}px, ${y.toFixed(2)}px)`;
      }
      if (!(Math.abs(w - lw) <= 0.25 && Math.abs(h - lh) <= 0.25)) {
        lw = w;
        lh = h;
        button.style.width = `${w.toFixed(2)}px`;
        button.style.height = `${h.toFixed(2)}px`;
      }
    },
    setCursor(c) {
      if (c === cursor) return;
      cursor = c;
      button.dataset.cursor = c;
    },
    setDragging(on) {
      document.documentElement.classList.toggle('eclipse-grabbing', on);
    },
    setCssFocusFallback(on) {
      button.classList.toggle('eclipse-switch--css-focus', on);
    },
    dispose() {
      button.remove();
      document.documentElement.classList.remove('eclipse-grabbing');
      if (ownStyle) style?.remove();
    },
  };
}