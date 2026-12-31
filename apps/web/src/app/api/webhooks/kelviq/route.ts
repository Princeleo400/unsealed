import { NextResponse } from 'next/server';
import { kelviqReader } from '@/server/billing/checkout';
import { kelviqEnabled, verifyKelviqSignature } from '@/server/billing/kelviq';
import { supabaseBillingStore } from '@/server/billing/store';
import { handleKelviqEvent } from '@/server/billing/webhooks';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Kelviq webhook. The signature is an HMAC-SHA256 of `id.timestamp.raw body` with the endpoint's
 * signing secret (KELVIQ_WEBHOOK_SECRET). Kelviq retries on 5xx, 429 and timeouts, so a failure
 * here returns 500 and every handler is idempotent.
 */
export async function POST(req: Request) {
  const store = supabaseBillingStore();
  if (!kelviqEnabled() || !process.env.KELVIQ_WEBHOOK_SECRET || !store)
    return NextResponse.json({ ok: false }, { status: 503 });
  const raw = await req.text();
  const signed = verifyKelviqSignature(raw, {
    id: req.headers.get('webhook-id'),
    timestamp: req.headers.get('webhook-timestamp'),
    signature: req.headers.get('webhook-signature'),
  });
  if (!signed) return NextResponse.json({ ok: false }, { status: 401 });
  let body: { type?: string; data?: { object?: unknown } };
  try {
    body = JSON.parse(raw) as typeof body;
  } catch {
    return NextResponse.json({ ok: false }, { status: 400 });
  }
  try {
    const fulfilResult = await handleKelviqEvent(body, store, kelviqReader);
    if (
      fulfilResult.status === 'ignored' &&
      !fulfilResult.reason.startsWith('unhandled') &&
      fulfilResult.reason !== 'revoked'
    )
      console.warn('kelviq webhook ignored', body.type, fulfilResult.reason);
    return NextResponse.json({ ok: true });
  } catch (error) {
    console.error('kelviq webhook failed', body.type, error);
    return NextResponse.json({ ok: false }, { status: 500 }); // Kelviq retries
  }
}
