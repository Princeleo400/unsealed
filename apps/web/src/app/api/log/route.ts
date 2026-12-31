import {
  MAX_BODY_BYTES,
  recordBatch,
  supabaseAnalyticsStore,
} from '@/server/analytics';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Anonymous game events from the browser (sent with navigator.sendBeacon). */
export async function POST(request: Request) {
  const text = await request.text().catch(() => '');
  if (!text || text.length > MAX_BODY_BYTES)
    return new Response(null, { status: 400 });
  let body: unknown = null;
  try {
    body = JSON.parse(text);
  } catch {
    return new Response(null, { status: 400 });
  }
  const { status } = await recordBatch(
    body,
    {
      userAgent: request.headers.get('user-agent'),
      country: request.headers.get('x-vercel-ip-country'),
    },
    supabaseAnalyticsStore(),
  );
  return new Response(null, {
    status,
    headers: { 'Cache-Control': 'no-store' },
  });
}
