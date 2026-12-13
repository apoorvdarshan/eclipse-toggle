type Nav = Navigator & { userActivation?: { hasBeenActive: boolean } };

function isIOS(): boolean {
  const n = navigator;
  return /iP(hone|ad|od)/.test(n.userAgent) || (n.platform === 'MacIntel' && n.maxTouchPoints > 1);
}

/**
 * A short tick on commit. Vibration API where supported (Android); on iOS Safari (no Vibration API) toggling a
 * native `<input type=checkbox switch>` inside the user gesture produces the system switch haptic.
 * Only call from user-gesture handlers.
 */
export function haptic(ms = 8): void {
  try {
    const nav = navigator as Nav;
    if (nav.userActivation && !nav.userActivation.hasBeenActive) return;
    if (typeof nav.vibrate === 'function') {
      nav.vibrate(ms);
      return;
    }
    if (!isIOS()) return;
    const label = document.createElement('label');
    label.setAttribute('aria-hidden', 'true');
    label.style.display = 'none';
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.setAttribute('switch', '');
    input.tabIndex = -1;
    label.appendChild(input);
    document.head.appendChild(label);
    label.click();
    label.remove();
  } catch {
    /* haptics are best effort */
  }
}