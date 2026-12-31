'use client';

import { Analytics, type BeforeSendEvent } from '@vercel/analytics/next';

/**
 * Vercel Web Analytics: cookie-free page views (no personal data). Runs only on Vercel.
 * Addresses are cleaned first: query strings (Bonus Brief tickets) and the signed tokens in
 * share links are never recorded. Browsers asking not to be tracked send nothing.
 */
function clean(event: BeforeSendEvent): BeforeSendEvent | null {
  if (typeof navigator !== 'undefined') {
    const browser = navigator as Navigator & { globalPrivacyControl?: boolean };
    if (browser.globalPrivacyControl === true || browser.doNotTrack === '1')
      return null;
  }
  try {
    const url = new URL(event.url);
    url.search = '';
    url.hash = '';
    if (url.pathname.startsWith('/s/')) url.pathname = '/s';
    return { ...event, url: url.toString() };
  } catch {
    return null;
  }
}

export function PageAnalytics() {
  return <Analytics beforeSend={clean} />;
}
