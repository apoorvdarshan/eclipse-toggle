import type { Theme } from '../../core/types';

export const STORAGE_KEY = 'eclipse-theme';

/** Persisted user choice, or null if the user never chose (then the system preference applies). */
export function readStoredTheme(): Theme | null {
  try {
    const v = window.localStorage.getItem(STORAGE_KEY);
    return v === 'light' ? 1 : v === 'dark' ? 0 : null;
  } catch {
    return null;
  }
}

export function storeTheme(t: Theme): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, t === 1 ? 'light' : 'dark');
  } catch {
    /* storage unavailable (private mode / sandbox): the choice just won't persist */
  }
}

export function media(query: string): MediaQueryList | null {
  try {
    return window.matchMedia?.(query) ?? null;
  } catch {
    return null;
  }
}

export function systemTheme(): Theme {
  return media('(prefers-color-scheme: light)')?.matches ? 1 : 0;
}