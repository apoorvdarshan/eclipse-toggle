/** Source link, share button and the public visitor count in the page chrome. */
export const SITE_URL = 'https://eclipse.apoorvdarshan.com/';
export const REPO_URL = 'https://github.com/apoorvdarshan/eclipse-toggle';
const SHARE_TEXT = 'The moon slides across the sun, a diamond ring flashes, and daylight pours over satin. A real-time Three.js dark mode toggle.';

function shareSVG(): string {
  return `<svg class="ec-share__glyph" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><g stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" fill="none"><path d="M12 4.2v10.3"/><path d="M8.2 7.9 12 4.1l3.8 3.8"/><path d="M8.6 10.8H7.4a1.9 1.9 0 0 0-1.9 1.9v4.9a1.9 1.9 0 0 0 1.9 1.9h9.2a1.9 1.9 0 0 0 1.9-1.9v-4.9a1.9 1.9 0 0 0-1.9-1.9h-1.2"/></g></svg>`;
}

function arrowSVG(): string {
  return `<svg class="ec-source__arrow" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><g stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" fill="none"><path d="M8 16 16 8"/><path d="M9.5 8H16v6.5"/></g></svg>`;
}

/** Markup for the top-right tools row (before the keyboard and sound buttons). */
export function sourceShareHTML(): string {
  return `<a class="ec-source ec-item" href="${REPO_URL}" target="_blank" rel="noopener noreferrer" aria-label="Source code on GitHub" title="Source code on GitHub"><span class="ec-source__text">Source</span>${arrowSVG()}</a>
  <button class="ec-share ec-item" type="button" aria-label="Share Eclipse" title="Share">${shareSVG()}<span class="ec-share__tip" aria-hidden="true">Link copied</span></button>`;
}

function shareUrl(): string {
  const canonical = document.querySelector<HTMLLinkElement>('link[rel="canonical"]')?.href;
  return canonical || `${location.origin}${location.pathname}`;
}

/**
 * Native share sheet where the browser has one (phones, Safari), otherwise copy the link.
 * Returns what happened so the caller can give feedback.
 */
export async function shareEclipse(): Promise<'shared' | 'copied' | 'cancelled' | 'failed'> {
  const url = shareUrl();
  const data: ShareData = { title: document.title, text: SHARE_TEXT, url };
  const nav = navigator as Navigator & { canShare?: (d: ShareData) => boolean };
  if (typeof nav.share === 'function' && (!nav.canShare || nav.canShare(data))) {
    try {
      await nav.share(data);
      return 'shared';
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return 'cancelled';
      // fall through to copying (e.g. NotAllowedError without a user gesture)
    }
  }
  try {
    await navigator.clipboard.writeText(url);
    return 'copied';
  } catch {
    return 'failed';
  }
}

const VISIT_KEY = 'eclipse-visit-day';

/**
 * Public visitor count from the site's Worker (/api/visits, a Durable Object counter). Counts this browser at most
 * once a day; only on the deployed site (no API in local dev or capture runs).
 */
export function loadVisits(onCount: (visits: number) => void): void {
  try {
    const q = new URLSearchParams(location.search);
    if (q.has('capture') || location.protocol !== 'https:' || /^(localhost|127\.|\[::1\])/.test(location.hostname)) return;
  } catch {
    return;
  }
  const today = new Date().toISOString().slice(0, 10);
  let counted = false;
  try {
    counted = localStorage.getItem(VISIT_KEY) === today;
  } catch {
    // storage blocked: count as a GET so a blocked browser can't inflate the number
    counted = true;
  }
  fetch('/api/visits', { method: counted ? 'GET' : 'POST', headers: { accept: 'application/json' } })
    .then((r) => (r.ok ? r.json() : null))
    .then((d: { visits?: number } | null) => {
      if (!d || typeof d.visits !== 'number' || d.visits <= 0) return;
      try {
        localStorage.setItem(VISIT_KEY, today);
      } catch {
        /* ignore */
      }
      onCount(d.visits);
    })
    .catch(() => undefined);
}

export function formatVisits(n: number): string {
  return `${new Intl.NumberFormat('en-US').format(n)} ${n === 1 ? 'visitor' : 'visitors'}`;
}