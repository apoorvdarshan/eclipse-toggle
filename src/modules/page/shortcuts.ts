/**
 * Single-key shortcuts (D: theme, M: sound) can be switched off (WCAG 2.1.4 Character Key Shortcuts): speech-input
 * users can otherwise fire them while dictating. The choice persists in localStorage and is published on
 * <html data-shortcuts="on|off"> so every key handler (controller, page, no-WebGL fallback) can honour it.
 */
const KEY = 'eclipse-shortcuts';

export function readShortcutsEnabled(persist: boolean): boolean {
  if (!persist) return true;
  try {
    return localStorage.getItem(KEY) !== 'off';
  } catch {
    return true;
  }
}

export function writeShortcutsEnabled(enabled: boolean): void {
  try {
    if (enabled) localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, 'off');
  } catch {
    /* storage unavailable: keep the in-memory state */
  }
}

/** Publish the state on <html> and keep the controls' aria-keyshortcuts in sync. */
export function applyShortcuts(enabled: boolean): void {
  document.documentElement.dataset.shortcuts = enabled ? 'on' : 'off';
  const pairs: Array<[string, string]> = [['[data-eclipse-switch], .fb-switch', 'D'], ['.ec-sound', 'M']];
  for (const [sel, key] of pairs) {
    for (const el of document.querySelectorAll(sel)) {
      if (enabled) el.setAttribute('aria-keyshortcuts', key);
      else el.removeAttribute('aria-keyshortcuts');
    }
  }
}

/** True when single-key shortcuts are on (the default). */
export function shortcutsEnabled(): boolean {
  return document.documentElement.dataset.shortcuts !== 'off';
}
