import 'server-only';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';

/**
 * Minimal Kelviq REST client (no SDK needed). Kelviq is the merchant of record for US$ sales: it
 * runs the checkout, collects and pays sales tax / VAT, and pays us out.
 *
 * Server key: KELVIQ_SERVER_API_KEY. KELVIQ_ENV picks the host: `sandbox` (default) or
 * `production`; keys only work on their own host. Request bodies are snake_case, API responses are
 * camelCase and webhooks are snake_case (per @kelviq/node-sdk), so everything we read goes through
 * `camelizeKeys` first and one set of schemas covers both.
 *
 * The player's UNSEALED user id is their Kelviq `customerId`, so every subscription, order and
 * webhook maps straight back to the account without a lookup table.
 */
const HOSTS = {
  sandbox: 'https://sandboxapi.kelviq.com/api/v1',
  production: 'https://api.kelviq.com/api/v1',
} as const;

export const kelviqEnabled = () => Boolean(process.env.KELVIQ_SERVER_API_KEY);

export function kelviqHost(env: NodeJS.ProcessEnv = process.env): string {
  return env.KELVIQ_ENV?.trim() === 'production'
    ? HOSTS.production
    : HOSTS.sandbox;
}

export class KelviqError extends Error {
  constructor(
    message: string,
    public status: number | null,
  ) {
    super(message);
  }
}

async function call<T>(
  method: 'GET' | 'POST',
  path: string,
  body?: Record<string, unknown>,
): Promise<T> {
  const key = process.env.KELVIQ_SERVER_API_KEY;
  if (!key) throw new KelviqError('Kelviq is not configured', null);
  const response = await fetch(`${kelviqHost()}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
    cache: 'no-store',
    signal: AbortSignal.timeout(15_000),
  });
  const json = (await response.json().catch(() => null)) as unknown;
  if (!response.ok) {
    const detail =
      json && typeof json === 'object'
        ? ((json as { message?: string; detail?: string }).message ??
          (json as { detail?: string }).detail ??
          '')
        : '';
    throw new KelviqError(
      `Kelviq ${method} ${path} failed: ${response.status} ${detail}`.trim(),
      response.status,
    );
  }
  return camelizeKeys(json) as T;
}

// ------------------------------------------------------------------ data shapes

/** Free-form objects whose keys are ours and must not be renamed. */
const PRESERVED = new Set(['metadata', 'customFieldsData']);
const toCamel = (key: string) =>
  key.replace(/_([a-z0-9])/g, (_match, letter: string) => letter.toUpperCase());

/** snake_case → camelCase, recursively; already-camelCase keys pass through unchanged. */
export function camelizeKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(camelizeKeys);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, inner]) => {
      const camelKey = toCamel(key);
      return [camelKey, PRESERVED.has(camelKey) ? inner : camelizeKeys(inner)];
    }),
  );
}

const optionalText = z.string().nullish();

export const KelviqSubscriptionSchema = z.object({
  id: z.string(),
  status: optionalText,
  customerId: optionalText,
  customer: z.object({ customerId: optionalText }).passthrough().nullish(),
  plan: z.object({ identifier: optionalText }).passthrough().nullish(),
  recurrence: optionalText,
  billingPeriodEndTime: optionalText,
  endDate: optionalText,
});
export type KelviqSubscription = z.infer<typeof KelviqSubscriptionSchema>;

export const KelviqCheckoutSessionSchema = z.object({
  id: z.string(),
  status: optionalText,
  currency: optionalText,
  customer: z.object({ customerId: optionalText }).passthrough().nullish(),
  metadata: z.record(z.unknown()).nullish(),
  order: z
    .object({
      id: z.string(),
      status: optionalText,
      amountTotal: z.union([z.string(), z.number()]).nullish(),
      saleCurrency: optionalText,
      paidAt: optionalText,
    })
    .passthrough()
    .nullish(),
  subscription: z.object({ id: z.string() }).passthrough().nullish(),
});
export type KelviqCheckoutSession = z.infer<typeof KelviqCheckoutSessionSchema>;

const CheckoutCreated = z.object({
  checkoutUrl: z.string().url(),
  checkoutSessionId: z.string(),
});
const PortalCreated = z.object({ customerPortalUrl: z.string().url() });
const SubscriptionPage = z.object({
  results: z.array(KelviqSubscriptionSchema),
  next: optionalText,
});

// ------------------------------------------------------------------ calls

/** Make sure the player exists as a Kelviq customer (customer id = UNSEALED user id). */
export async function ensureCustomer(
  userId: string,
  email: string,
): Promise<void> {
  try {
    await call('GET', `/customers/${encodeURIComponent(userId)}/`);
    return;
  } catch (error) {
    if (!(error instanceof KelviqError) || error.status !== 404) throw error;
  }
  try {
    await call('POST', '/customers/', { customer_id: userId, email });
  } catch (error) {
    // Two tabs racing to create the same customer: fine if it exists now.
    if (!(error instanceof KelviqError) || error.status !== 400) throw error;
    await call('GET', `/customers/${encodeURIComponent(userId)}/`);
  }
}

export type KelviqChargePeriod = 'ONE_TIME' | 'MONTHLY' | 'YEARLY';

/** Start a hosted checkout locked to one plan, one billing period and the player's email. */
export async function createCheckoutSession(params: {
  planIdentifier: string;
  chargePeriod: KelviqChargePeriod;
  customerId: string;
  email: string;
  successUrl: string;
  cancelUrl: string;
  metadata: Record<string, string>;
  trialDays?: number;
}): Promise<{ url: string; sessionId: string }> {
  const created = CheckoutCreated.parse(
    await call('POST', '/checkout/', {
      plan_identifier: params.planIdentifier,
      charge_period: params.chargePeriod,
      customer_id: params.customerId,
      email: params.email,
      lock_email: true,
      plans_enabled: params.planIdentifier,
      billing_periods_enabled: params.chargePeriod,
      discounts_enabled: false,
      success_url: params.successUrl,
      cancel_url: params.cancelUrl,
      metadata: params.metadata,
      ...(params.trialDays ? { trial_period: params.trialDays } : {}),
    }),
  );
  return { url: created.checkoutUrl, sessionId: created.checkoutSessionId };
}

export async function retrieveCheckoutSession(
  sessionId: string,
): Promise<KelviqCheckoutSession> {
  return KelviqCheckoutSessionSchema.parse(
    await call('GET', `/checkout/sessions/${encodeURIComponent(sessionId)}/`),
  );
}

export async function retrieveSubscription(
  subscriptionId: string,
): Promise<KelviqSubscription> {
  return KelviqSubscriptionSchema.parse(
    await call('GET', `/subscriptions/${encodeURIComponent(subscriptionId)}/`),
  );
}

/** Kelviq-hosted page where the player updates their card or cancels. */
export async function portalUrl(customerId: string): Promise<string> {
  return PortalCreated.parse(
    await call('POST', '/portal/session/', { customer_id: customerId }),
  ).customerPortalUrl;
}

const RENEWING = new Set(['active', 'trialing', 'past_due', 'incomplete']);

/** Stop every renewal immediately (used before deleting an account). */
export async function cancelAllKelviq(customerId: string): Promise<void> {
  for (let page = 1; page <= 20; page += 1) {
    let listing: z.infer<typeof SubscriptionPage>;
    try {
      listing = SubscriptionPage.parse(
        await call(
          'GET',
          `/subscriptions/?customer_id=${encodeURIComponent(customerId)}&page=${page}`,
        ),
      );
    } catch (error) {
      if (error instanceof KelviqError && error.status === 404) return; // never a customer
      throw error;
    }
    for (const subscription of listing.results)
      if (RENEWING.has(subscription.status ?? ''))
        await call(
          'POST',
          `/subscriptions/${encodeURIComponent(subscription.id)}/cancel/`,
          { cancellation_type: 'IMMEDIATE' },
        );
    if (!listing.next) return;
  }
}

// ------------------------------------------------------------------ webhooks

const TOLERANCE_SECONDS = 5 * 60;

/**
 * Webhook signature (Kelviq docs + @kelviq/node-sdk `validateEvent`): hex HMAC-SHA256, keyed with
 * the endpoint's signing secret (kq_whsec_…), over `${webhook-id}.${webhook-timestamp}.${raw body}`,
 * sent as `webhook-signature: v1,<hex>`. Old timestamps are refused so a captured event can't be
 * replayed.
 */
export function verifyKelviqSignature(
  rawBody: string,
  headers: {
    id: string | null;
    timestamp: string | null;
    signature: string | null;
  },
  secret = process.env.KELVIQ_WEBHOOK_SECRET,
  nowSeconds = Math.floor(Date.now() / 1000),
): boolean {
  if (!secret || !headers.id || !headers.timestamp || !headers.signature)
    return false;
  const sentAt = Number(headers.timestamp);
  if (
    !Number.isFinite(sentAt) ||
    Math.abs(nowSeconds - sentAt) > TOLERANCE_SECONDS
  )
    return false;
  const expected = createHmac('sha256', secret)
    .update(`${headers.id}.${headers.timestamp}.${rawBody}`, 'utf8')
    .digest();
  // The header may carry several space-separated signatures during a secret rotation.
  return headers.signature.split(' ').some((entry) => {
    if (!entry.startsWith('v1,')) return false;
    const given = Buffer.from(entry.slice(3), 'hex');
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
}
