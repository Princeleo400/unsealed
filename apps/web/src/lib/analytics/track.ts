'use client';

import type { AnalyticsEvent } from './events';

/**
 * Sends anonymous game events to /api/log, a few at a time. Anonymous by design:
 *  - the only id is random per browser tab and is forgotten when the tab closes;
 *  - nothing is sent when the browser asks not to be tracked (Global Privacy Control or
 *    Do Not Track);
 *  - only the page path is sent, never the query string.
 * Tracking can never break the game: every failure is ignored.
 */
const ENDPOINT = '/api/log';
const SESSION_KEY = 'unsealed:analytics-session';
const FLUSH_DELAY_MS = 3000;
const MAX_BATCH = 20;

type Queued = AnalyticsEvent & { path: string };
let queue: Queued[] = [];
let timer: number | null = null;
let listening = false;
let memorySessionId: string | null = null;

function trackingAllowed(): boolean {
  if (typeof window === 'undefined') return false;
  const browser = navigator as Navigator & { globalPrivacyControl?: boolean };
  if (browser.globalPrivacyControl === true) return false;
  if (browser.doNotTrack === '1') return false;
  return true;
}

function randomId(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join(
    '',
  );
}

function sessionId(): string {
  try {
    const stored = sessionStorage.getItem(SESSION_KEY);
    if (stored && /^[a-f0-9]{32}$/.test(stored)) return stored;
    const fresh = randomId();
    sessionStorage.setItem(SESSION_KEY, fresh);
    return fresh;
  } catch {
    memorySessionId ??= randomId();
    return memorySessionId;
  }
}

/** The page path, cut to what the server accepts (no query, no odd characters). */
function currentPath(): string {
  const path = window.location.pathname.replace(/[^A-Za-z0-9/_-]/g, '');
  // Share pages carry a long signed token: keep only the page kind.
  if (path.startsWith('/s/')) return '/s';
  return (path || '/').slice(0, 120);
}

export function flush() {
  if (timer !== null) {
    window.clearTimeout(timer);
    timer = null;
  }
  while (queue.length) {
    const events = queue.splice(0, MAX_BATCH);
    const body = JSON.stringify({ sessionId: sessionId(), events });
    try {
      const sent =
        typeof navigator.sendBeacon === 'function' &&
        navigator.sendBeacon(
          ENDPOINT,
          new Blob([body], { type: 'application/json' }),
        );
      if (!sent)
        void fetch(ENDPOINT, {
          method: 'POST',
          body,
          keepalive: true,
          headers: { 'content-type': 'application/json' },
        }).catch(() => {});
    } catch {
      /* ignore */
    }
  }
}

function listenForPageExit() {
  if (listening) return;
  listening = true;
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flush();
  });
  window.addEventListener('pagehide', flush);
}

/** Counts a game moment. Safe to call anywhere on the client. */
export function track(event: AnalyticsEvent) {
  if (!trackingAllowed()) return;
  try {
    listenForPageExit();
    queue.push({ ...event, path: currentPath() } as Queued);
    if (queue.length >= MAX_BATCH) return flush();
    if (timer === null) timer = window.setTimeout(flush, FLUSH_DELAY_MS);
  } catch {
    /* ignore */
  }
}
