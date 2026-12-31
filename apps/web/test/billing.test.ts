import { createHmac } from 'node:crypto';
import type Stripe from 'stripe';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CATALOG } from '@/lib/catalog';
import {
  PRICING,
  currencyForCountry,
  formatPrice,
  priceOf,
  providerFor,
  trialDays,
} from '@/lib/pricing';
import type { PlayResponse } from '@/lib/view-types';
import {
  accessFrom,
  canOpen,
  loadAccess,
  NO_ACCESS,
} from '@/server/billing/access';
import {
  fulfilKelviqCheckout,
  fulfilPaystackCharge,
  fulfilStripeSession,
  paystackPlanFor,
  toMinorUnits,
  type KelviqReader,
  type PaystackCharge,
  type StripeReader,
} from '@/server/billing/fulfil';
import {
  confirmCheckout,
  defaultCurrency,
  sellable,
} from '@/server/billing/checkout';
import {
  camelizeKeys,
  createCheckoutSession,
  ensureCustomer,
  kelviqHost,
  retrieveCheckoutSession,
  verifyKelviqSignature,
  type KelviqCheckoutSession,
  type KelviqSubscription,
} from '@/server/billing/kelviq';
import { verifyPaystackSignature } from '@/server/billing/paystack';
import { MemoryBillingStore } from '@/server/billing/store';
import {
  handleKelviqEvent,
  handlePaystackEvent,
  handleStripeEvent,
} from '@/server/billing/webhooks';
import { handlePlay } from '@/server/play';

const USER_ID = 'user-a';
const OTHER_USER_ID = 'user-b';
const PAID = '002-the-last-toast'; // listed as paid (coming soon) in the catalogue
const DAY = 86_400_000;
const sec = (date: Date) => Math.floor(date.getTime() / 1000);

// ------------------------------------------------------------------ fakes

function sub(
  over: Partial<Stripe.Subscription> & { periodEnd?: Date } = {},
): Stripe.Subscription {
  const end = over.periodEnd ?? new Date(Date.now() + 30 * DAY);
  return {
    id: 'sub_1',
    object: 'subscription',
    status: 'active',
    customer: 'cus_1',
    metadata: { user_id: USER_ID, product_id: 'pass-monthly' },
    items: {
      object: 'list',
      data: [{ current_period_end: sec(end) } as Stripe.SubscriptionItem],
      has_more: false,
      url: '',
    },
    ...over,
  } as Stripe.Subscription;
}
const reader = (subscription: Stripe.Subscription): StripeReader => ({
  subscription: async () => subscription,
});

function session(
  over: Partial<Stripe.Checkout.Session> = {},
): Stripe.Checkout.Session {
  return {
    id: 'cs_test_1',
    object: 'checkout.session',
    status: 'complete',
    mode: 'payment',
    payment_status: 'paid',
    currency: 'usd',
    amount_total: priceOf('case-standard', 'USD'),
    customer: 'cus_1',
    payment_intent: 'pi_1',
    subscription: null,
    metadata: { user_id: USER_ID, product_id: 'case-standard', case_id: PAID },
    ...over,
  } as Stripe.Checkout.Session;
}

function pscharge(over: Partial<PaystackCharge> = {}): PaystackCharge {
  return {
    reference: 'uns_ref1',
    status: 'success',
    amount: priceOf('case-standard', 'NGN'),
    currency: 'NGN',
    paid_at: '2026-10-22T20:00:00.000Z',
    metadata: { user_id: USER_ID, product_id: 'case-standard', case_id: PAID },
    plan: {},
    customer: { customer_code: 'CUS_a', email: 'a@example.com' },
    ...over,
  };
}

let store: MemoryBillingStore;
beforeEach(() => {
  store = new MemoryBillingStore();
  vi.stubEnv('PAYSTACK_PLAN_PASS_MONTHLY', 'PLN_month');
  vi.stubEnv('PAYSTACK_PLAN_PASS_ANNUAL', 'PLN_year');
  vi.stubEnv('PAYSTACK_PLAN_PASS_MONTHLY_USD', 'PLN_month_usd');
  vi.stubEnv('PAYSTACK_PLAN_PASS_ANNUAL_USD', 'PLN_year_usd');
});
afterEach(() => vi.unstubAllEnvs());

// ------------------------------------------------------------------ pricing

describe('pricing config', () => {
  it('matches the price list in docs/05-MONETIZATION', () => {
    expect(formatPrice(priceOf('pass-monthly', 'USD'), 'USD')).toBe('$4.99');
    expect(formatPrice(priceOf('pass-annual', 'USD'), 'USD')).toBe('$29.99');
    expect(formatPrice(priceOf('case-standard', 'USD'), 'USD')).toBe('$2.99');
    expect(formatPrice(priceOf('pass-monthly', 'NGN'), 'NGN')).toBe('₦2,000');
    expect(formatPrice(priceOf('pass-annual', 'NGN'), 'NGN')).toBe('₦15,000');
    expect(formatPrice(priceOf('case-standard', 'NGN'), 'NGN')).toBe('₦1,000');
    expect(PRICING.currencies.NGN.provider).toBe('paystack');
  });
  it('picks Naira for Nigeria and US$ elsewhere', () => {
    expect(currencyForCountry('NG')).toBe('NGN');
    expect(currencyForCountry('ng')).toBe('NGN');
    expect(currencyForCountry('ZA')).toBe('USD');
    expect(currencyForCountry(null)).toBe('USD');
  });
});

// ------------------------------------------------------------------ Stripe

describe('Stripe fulfilment', () => {
  it('a paid case checkout unlocks that case forever, once, however often it is confirmed', async () => {
    for (let index = 0; index < 3; index++)
      expect(
        (await fulfilStripeSession(session(), store, reader(sub()))).status,
      ).toBe('granted');
    expect(store.payments.size).toBe(1);
    const access = await loadAccess(store, USER_ID);
    expect(access.cases).toEqual([PAID]);
    expect(canOpen(PAID, access)).toBe(true);
    expect(await store.getCustomer(USER_ID)).toEqual({
      stripe: 'cus_1',
      paystack: null,
    });
  });

  it('refuses a session whose amount does not match our price', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(
      await fulfilStripeSession(
        session({ amount_total: 1 }),
        store,
        reader(sub()),
      ),
    ).toMatchObject({ status: 'ignored', reason: 'amount mismatch' });
    expect(await loadAccess(store, USER_ID)).toEqual(NO_ACCESS);
    spy.mockRestore();
  });

  it('refuses a case that does not match the product, and another player’s session on the return page', async () => {
    expect(
      (
        await fulfilStripeSession(
          session({
            metadata: {
              user_id: USER_ID,
              product_id: 'case-standard',
              case_id: '001-dead-air',
            },
          }),
          store,
          reader(sub()),
        )
      ).status,
    ).toBe('ignored');
    expect(
      await fulfilStripeSession(session(), store, reader(sub()), OTHER_USER_ID),
    ).toMatchObject({
      status: 'ignored',
      reason: 'session belongs to another player',
    });
    expect(store.ents.size).toBe(0);
  });

  it('waits while a payment is still processing', async () => {
    expect(
      (
        await fulfilStripeSession(
          session({ payment_status: 'unpaid' }),
          store,
          reader(sub()),
        )
      ).status,
    ).toBe('pending');
    expect(
      (
        await fulfilStripeSession(
          session({ status: 'open' }),
          store,
          reader(sub()),
        )
      ).status,
    ).toBe('pending');
  });

  it('a subscription checkout gives a Case Pass until the period ends, plus grace', async () => {
    const end = new Date('2026-11-22T20:00:00Z');
    const fulfilResult = await fulfilStripeSession(
      session({
        mode: 'subscription',
        subscription: 'sub_1',
        payment_intent: null,
        metadata: { user_id: USER_ID, product_id: 'pass-monthly' },
      }),
      store,
      reader(sub({ periodEnd: end })),
    );
    expect(fulfilResult.status).toBe('granted');
    const pass = accessFrom(
      await store.active(USER_ID, new Date('2026-11-01')),
    ).pass;
    expect(pass?.expiresAt?.getTime()).toBe(
      end.getTime() + PRICING.graceDays * DAY,
    );
  });

  it('webhooks re-read the subscription: cancelled ends the pass; past_due keeps the paid period only', async () => {
    const evt = (type: string) =>
      ({ type, data: { object: { id: 'sub_1' } } }) as unknown as Stripe.Event;
    await handleStripeEvent(
      evt('customer.subscription.created'),
      store,
      reader(sub()),
    );
    expect((await loadAccess(store, USER_ID)).pass).not.toBeNull();

    const before = store.ents.get('stripe|sub_1')!.expiresAt;
    await handleStripeEvent(
      evt('customer.subscription.updated'),
      store,
      reader(
        sub({ status: 'past_due', periodEnd: new Date(Date.now() + 60 * DAY) }),
      ),
    );
    expect(store.ents.get('stripe|sub_1')!.expiresAt).toEqual(before); // not extended without payment

    await handleStripeEvent(
      evt('customer.subscription.deleted'),
      store,
      reader(sub({ status: 'canceled' })),
    );
    expect((await loadAccess(store, USER_ID)).pass).toBeNull();
  });

  it('invoice.paid records the renewal charge and extends the pass', async () => {
    const invoice = {
      id: 'in_1',
      amount_paid: 499,
      currency: 'usd',
      parent: { subscription_details: { subscription: 'sub_1' } },
    };
    await handleStripeEvent(
      {
        type: 'invoice.paid',
        data: { object: invoice },
      } as unknown as Stripe.Event,
      store,
      reader(sub()),
    );
    expect(store.payments.get('stripe|in_1')).toMatchObject({
      amountMinor: 499,
      currency: 'USD',
      userId: USER_ID,
    });
    expect((await loadAccess(store, USER_ID)).pass?.productId).toBe(
      'pass-monthly',
    );
  });

  it('a full refund takes the case away again', async () => {
    await fulfilStripeSession(session(), store, reader(sub()));
    await handleStripeEvent(
      {
        type: 'charge.refunded',
        data: { object: { payment_intent: 'pi_1', refunded: true } },
      } as unknown as Stripe.Event,
      store,
      reader(sub()),
    );
    expect((await loadAccess(store, USER_ID)).cases).toEqual([]);
    expect(store.payments.get('stripe|pi_1')?.status).toBe('refunded');
  });
});

// ------------------------------------------------------------------ Paystack

describe('Paystack fulfilment', () => {
  it('a Naira case purchase unlocks the case and remembers the customer', async () => {
    expect((await fulfilPaystackCharge(pscharge(), store)).status).toBe(
      'granted',
    );
    expect((await fulfilPaystackCharge(pscharge(), store)).status).toBe(
      'granted',
    ); // webhook + return page
    expect(store.payments.size).toBe(1);
    expect((await loadAccess(store, USER_ID)).cases).toEqual([PAID]);
    expect(await store.getCustomer(USER_ID)).toEqual({
      stripe: null,
      paystack: 'CUS_a',
    });
  });

  it('first plan charge starts the pass; renewals (no metadata) extend it via the customer', async () => {
    const first = pscharge({
      reference: 'r1',
      amount: priceOf('pass-monthly', 'NGN'),
      plan: { plan_code: 'PLN_month' },
      metadata: { user_id: USER_ID, product_id: 'pass-monthly' },
    });
    expect((await fulfilPaystackCharge(first, store)).status).toBe('granted');
    const e1 = store.ents.get('paystack|CUS_a:PLN_month')!.expiresAt!;
    expect(e1.toISOString()).toBe('2026-11-24T20:00:00.000Z'); // 22 Nov + 2 days grace

    const renewal = pscharge({
      reference: 'r2',
      amount: priceOf('pass-monthly', 'NGN'),
      plan: { plan_code: 'PLN_month' },
      metadata: '',
      paid_at: '2026-11-22T20:00:00.000Z',
    });
    expect((await fulfilPaystackCharge(renewal, store)).status).toBe('granted');
    expect(
      store.ents.get('paystack|CUS_a:PLN_month')!.expiresAt!.toISOString(),
    ).toBe('2026-12-24T20:00:00.000Z');
    expect(store.payments.size).toBe(2);

    await fulfilPaystackCharge(first, store); // late replay of the first charge
    expect(
      store.ents.get('paystack|CUS_a:PLN_month')!.expiresAt!.toISOString(),
    ).toBe('2026-12-24T20:00:00.000Z');
  });

  it('a renewal at an old price still renews (grandfathered), but a first purchase must match', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const tampered = pscharge({
      amount: 100,
      plan: { plan_code: 'PLN_year' },
      metadata: { user_id: USER_ID, product_id: 'pass-annual' },
    });
    expect(await fulfilPaystackCharge(tampered, store)).toMatchObject({
      status: 'ignored',
      reason: 'amount mismatch',
    });
    await store.setCustomer(USER_ID, { paystack: 'CUS_a' });
    expect(
      (
        await fulfilPaystackCharge(
          pscharge({
            amount: 1_200_000,
            plan: { plan_code: 'PLN_year' },
            metadata: {},
          }),
          store,
        )
      ).status,
    ).toBe('granted');
    spy.mockRestore();
  });

  it('ignores failed, foreign-currency, unknown-plan and other players’ transactions', async () => {
    expect(
      (await fulfilPaystackCharge(pscharge({ status: 'abandoned' }), store))
        .status,
    ).toBe('pending');
    expect(
      (await fulfilPaystackCharge(pscharge({ currency: 'GHS' }), store)).status,
    ).toBe('ignored');
    expect(
      (
        await fulfilPaystackCharge(
          pscharge({ plan: { plan_code: 'PLN_other' } }),
          store,
        )
      ).status,
    ).toBe('ignored');
    expect(
      (await fulfilPaystackCharge(pscharge(), store, OTHER_USER_ID)).status,
    ).toBe('ignored');
    expect(
      (
        await fulfilPaystackCharge(
          pscharge({
            metadata: {},
            customer: { customer_code: 'CUS_unknown' },
          }),
          store,
        )
      ).status,
    ).toBe('ignored');
    expect(store.ents.size).toBe(0);
  });

  it('US$ charges on Paystack (older subscribers) still fulfil, checked against US$ prices', async () => {
    expect(trialDays('pass-annual', 'NGN')).toBe(0); // Paystack charges on day one: no trial is promised
    const usdCase = pscharge({
      reference: 'usd1',
      currency: 'USD',
      amount: priceOf('case-standard', 'USD'),
    });
    expect((await fulfilPaystackCharge(usdCase, store)).status).toBe('granted');
    expect(store.payments.get('paystack|usd1')).toMatchObject({
      currency: 'USD',
      amountMinor: 299,
    });
    const pass = pscharge({
      reference: 'usd2',
      currency: 'USD',
      amount: priceOf('pass-annual', 'USD'),
      plan: { plan_code: 'PLN_year_usd' },
      metadata: { user_id: USER_ID, product_id: 'pass-annual' },
    });
    expect((await fulfilPaystackCharge(pass, store)).status).toBe('granted');
    expect((await loadAccess(store, USER_ID)).pass?.productId).toBe(
      'pass-annual',
    );
  });

  it('refuses a Naira amount on a US$ price, and a plan charged in the wrong currency', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(
      await fulfilPaystackCharge(
        pscharge({ currency: 'USD', amount: priceOf('case-standard', 'NGN') }),
        store,
      ),
    ).toMatchObject({ reason: 'amount mismatch' });
    expect(
      await fulfilPaystackCharge(
        pscharge({ currency: 'NGN', plan: { plan_code: 'PLN_year_usd' } }),
        store,
      ),
    ).toMatchObject({ reason: 'plan currency mismatch' });
    expect(store.ents.size).toBe(0);
    spy.mockRestore();
  });

  it('each currency needs its own Paystack plan before the pass goes on sale', () => {
    expect(paystackPlanFor('pass-monthly', 'USD')).toBe('PLN_month_usd');
    expect(paystackPlanFor('pass-monthly', 'NGN')).toBe('PLN_month');
    expect(paystackPlanFor('case-standard', 'USD')).toBeNull();
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'x');
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://x.supabase.co');
    vi.stubEnv('PAYSTACK_SECRET_KEY', 'sk_test_x');
    expect(sellable('pass-annual', 'NGN')).toBe(true);
    vi.stubEnv('PAYSTACK_PLAN_PASS_ANNUAL', '');
    expect(sellable('pass-annual', 'NGN')).toBe(false);
    expect(sellable('case-standard', 'NGN')).toBe(true);
  });

  it('without Kelviq keys, visitors abroad are shown Naira (foreign cards can pay it)', () => {
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'x');
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://x.supabase.co');
    vi.stubEnv('PAYSTACK_SECRET_KEY', 'sk_test_x');
    vi.stubEnv('KELVIQ_SERVER_API_KEY', '');
    expect(defaultCurrency('GB')).toBe('NGN'); // US$ checkout not set up yet
    expect(sellable('case-standard', 'USD')).toBe(false);
    expect(sellable('case-standard', 'NGN')).toBe(true);
    vi.stubEnv('KELVIQ_SERVER_API_KEY', 'kq_sandbox_x'); // Kelviq switched on
    expect(defaultCurrency('GB')).toBe('USD');
    expect(defaultCurrency('NG')).toBe('NGN');
    vi.stubEnv('PAYSTACK_SECRET_KEY', '');
    vi.stubEnv('KELVIQ_SERVER_API_KEY', '');
    expect(defaultCurrency('NG')).toBe('NGN'); // nothing on sale: keep the normal default
  });

  it('webhook signatures: valid passes, tampered or missing fails', () => {
    const raw = JSON.stringify({
      event: 'charge.success',
      data: { reference: 'x' },
    });
    const sig = createHmac('sha512', 'sk_test_secret')
      .update(raw)
      .digest('hex');
    expect(verifyPaystackSignature(raw, sig, 'sk_test_secret')).toBe(true);
    expect(verifyPaystackSignature(raw + ' ', sig, 'sk_test_secret')).toBe(
      false,
    );
    expect(verifyPaystackSignature(raw, sig, 'sk_test_other')).toBe(false);
    expect(verifyPaystackSignature(raw, null, 'sk_test_secret')).toBe(false);
    expect(verifyPaystackSignature(raw, 'abc', 'sk_test_secret')).toBe(false);
  });

  it('refund.processed takes the case away; other events are ignored', async () => {
    await handlePaystackEvent(
      { event: 'charge.success', data: pscharge() },
      store,
    );
    expect((await loadAccess(store, USER_ID)).cases).toEqual([PAID]);
    expect(
      (
        await handlePaystackEvent(
          { event: 'subscription.disable', data: {} },
          store,
        )
      ).status,
    ).toBe('ignored');
    await handlePaystackEvent(
      {
        event: 'refund.processed',
        data: { transaction_reference: 'uns_ref1' },
      },
      store,
    );
    expect((await loadAccess(store, USER_ID)).cases).toEqual([]);
  });
});

// ------------------------------------------------------------------ Kelviq

function kqSession(
  over: Partial<KelviqCheckoutSession> = {},
): KelviqCheckoutSession {
  return {
    id: 'cs_kelviqCase0001',
    status: 'success',
    currency: 'USD',
    customer: { customerId: USER_ID },
    metadata: { user_id: USER_ID, product_id: 'case-standard', case_id: PAID },
    order: {
      id: 'ord_1',
      status: 'COMPLETE',
      amountTotal: '2.99',
      saleCurrency: 'USD',
      paidAt: '2026-11-16T10:00:00Z',
    },
    subscription: null,
    ...over,
  };
}
function kqSub(
  over: Partial<KelviqSubscription> & { periodEnd?: Date } = {},
): KelviqSubscription {
  const { periodEnd, ...rest } = over;
  return {
    id: 'kq_sub_1',
    status: 'active',
    customerId: USER_ID,
    plan: { identifier: 'case-pass' },
    recurrence: 'MONTHLY',
    billingPeriodEndTime: (
      periodEnd ?? new Date(Date.now() + 30 * DAY)
    ).toISOString(),
    endDate: null,
    ...rest,
  };
}
function kqReader(
  checkout: KelviqCheckoutSession,
  subscription: KelviqSubscription = kqSub(),
): KelviqReader {
  return {
    checkoutSession: async () => checkout,
    subscription: async () => subscription,
  };
}

describe('Kelviq fulfilment (US$, merchant of record)', () => {
  it('US$ is sold through Kelviq, with the annual trial, once keys and plans are set', () => {
    expect(providerFor('USD')).toBe('kelviq');
    expect(providerFor('NGN')).toBe('paystack');
    expect(trialDays('pass-annual', 'USD')).toBe(7);
    expect(PRICING.products['pass-monthly'].kelviqPlan).toBe('case-pass');
    expect(PRICING.products['case-premium'].kelviqPlan).toBe('case-premium');
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'x');
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://x.supabase.co');
    vi.stubEnv('KELVIQ_SERVER_API_KEY', '');
    expect(sellable('pass-monthly', 'USD')).toBe(false);
    vi.stubEnv('KELVIQ_SERVER_API_KEY', 'kq_sandbox_x');
    expect(sellable('pass-monthly', 'USD')).toBe(true);
    expect(sellable('case-premium', 'USD')).toBe(true);
  });

  it('talks to the sandbox unless KELVIQ_ENV=production', () => {
    expect(kelviqHost({})).toBe('https://sandboxapi.kelviq.com/api/v1');
    expect(kelviqHost({ KELVIQ_ENV: 'sandbox' })).toContain('sandboxapi');
    expect(kelviqHost({ KELVIQ_ENV: 'production' })).toBe(
      'https://api.kelviq.com/api/v1',
    );
  });

  it('a paid case checkout unlocks that case forever and logs the payment, however often it is confirmed', async () => {
    for (let attempt = 0; attempt < 3; attempt += 1)
      expect(
        (await fulfilKelviqCheckout(kqSession(), store, kqReader(kqSession())))
          .status,
      ).toBe('granted');
    expect(store.ents.size).toBe(1);
    expect((await loadAccess(store, USER_ID)).cases).toEqual([PAID]);
    expect(store.payments.get('kelviq|ord_1')).toMatchObject({
      amountMinor: 299,
      currency: 'USD',
      status: 'paid',
    });
  });

  it('refuses another player’s checkout, a mismatched customer and a case that does not match the product', async () => {
    const reader = kqReader(kqSession());
    expect(
      await fulfilKelviqCheckout(kqSession(), store, reader, OTHER_USER_ID),
    ).toMatchObject({ reason: 'checkout belongs to another player' });
    expect(
      await fulfilKelviqCheckout(
        kqSession({ customer: { customerId: OTHER_USER_ID } }),
        store,
        reader,
      ),
    ).toMatchObject({ reason: 'checkout customer does not match the player' });
    expect(
      await fulfilKelviqCheckout(
        kqSession({
          metadata: {
            user_id: USER_ID,
            product_id: 'case-premium',
            case_id: PAID,
          },
        }),
        store,
        reader,
      ),
    ).toMatchObject({ reason: 'case does not match product' });
    expect(
      await fulfilKelviqCheckout(kqSession({ metadata: {} }), store, reader),
    ).toMatchObject({ status: 'ignored' });
    expect(store.ents.size).toBe(0);
  });

  it('waits while the checkout or payment is still processing; expired and failed ones unlock nothing', async () => {
    const reader = kqReader(kqSession());
    expect(
      (await fulfilKelviqCheckout(kqSession({ status: 'open' }), store, reader))
        .status,
    ).toBe('pending');
    expect(
      (
        await fulfilKelviqCheckout(
          kqSession({
            order: { ...kqSession().order!, status: 'PENDING' },
          }),
          store,
          reader,
        )
      ).status,
    ).toBe('pending');
    expect(
      (
        await fulfilKelviqCheckout(
          kqSession({ status: 'expired' }),
          store,
          reader,
        )
      ).status,
    ).toBe('ignored');
    expect(
      (
        await fulfilKelviqCheckout(
          kqSession({ order: { ...kqSession().order!, status: 'FAILED' } }),
          store,
          reader,
        )
      ).status,
    ).toBe('ignored');
    expect(store.ents.size).toBe(0);
  });

  it('a Case Pass checkout re-reads the subscription and gives access to the period end plus grace', async () => {
    const periodEnd = new Date(Date.now() + 365 * DAY);
    const checkout = kqSession({
      id: 'cs_kelviqPass0001',
      metadata: { user_id: USER_ID, product_id: 'pass-annual' },
      order: { ...kqSession().order!, id: 'ord_pass', amountTotal: '29.99' },
      subscription: { id: 'kq_sub_1' },
    });
    const reader = kqReader(
      checkout,
      kqSub({ recurrence: 'YEARLY', periodEnd }),
    );
    expect((await fulfilKelviqCheckout(checkout, store, reader)).status).toBe(
      'granted',
    );
    const access = await loadAccess(store, USER_ID);
    expect(access.pass).toMatchObject({
      productId: 'pass-annual',
      source: 'kelviq',
    });
    expect(access.pass?.expiresAt?.getTime()).toBe(
      periodEnd.getTime() + PRICING.graceDays * DAY,
    );
    expect(store.payments.get('kelviq|ord_pass')?.amountMinor).toBe(2999);
  });

  it('the return page confirms through Kelviq and checks the session id', async () => {
    vi.stubEnv('KELVIQ_SERVER_API_KEY', 'kq_sandbox_x');
    const reader = kqReader(kqSession());
    await expect(
      confirmCheckout('kelviq', 'not-a-session', USER_ID, store, reader),
    ).rejects.toMatchObject({ code: 'bad_ref' });
    expect(
      (
        await confirmCheckout(
          'kelviq',
          'cs_kelviqCase0001',
          USER_ID,
          store,
          reader,
        )
      ).status,
    ).toBe('granted');
    vi.stubEnv('KELVIQ_SERVER_API_KEY', '');
    await expect(
      confirmCheckout('kelviq', 'cs_kelviqCase0001', USER_ID, store, reader),
    ).rejects.toMatchObject({ code: 'unavailable' });
  });

  it('subscription webhooks re-read the subscription: renewals extend, past_due holds, cancelled ends', async () => {
    const event = (type: string) => ({
      type,
      data: { object: { id: 'kq_sub_1', status: 'whatever-the-payload-says' } },
    });
    const firstEnd = new Date(Date.now() + 30 * DAY);
    await handleKelviqEvent(
      event('subscription.created'),
      store,
      kqReader(kqSession(), kqSub({ periodEnd: firstEnd })),
    );
    expect((await loadAccess(store, USER_ID)).pass?.productId).toBe(
      'pass-monthly',
    );
    const renewedEnd = new Date(Date.now() + 60 * DAY);
    await handleKelviqEvent(
      event('subscription.updated'),
      store,
      kqReader(kqSession(), kqSub({ periodEnd: renewedEnd })),
    );
    expect((await loadAccess(store, USER_ID)).pass?.expiresAt?.getTime()).toBe(
      renewedEnd.getTime() + PRICING.graceDays * DAY,
    );
    expect(
      (
        await handleKelviqEvent(
          event('subscription.updated'),
          store,
          kqReader(kqSession(), kqSub({ status: 'past_due' })),
        )
      ).status,
    ).toBe('pending');
    expect((await loadAccess(store, USER_ID)).pass).not.toBeNull();
    await handleKelviqEvent(
      event('subscription.cancelled'),
      store,
      kqReader(kqSession(), kqSub({ status: 'canceled' })),
    );
    expect((await loadAccess(store, USER_ID)).pass).toBeNull();
  });

  it('a cancelled subscription keeps any end date Kelviq already promised', async () => {
    const promised = new Date(Date.now() + 10 * DAY);
    await handleKelviqEvent(
      { type: 'subscription.cancelled', data: { object: { id: 'kq_sub_1' } } },
      store,
      kqReader(
        kqSession(),
        kqSub({ status: 'canceled', endDate: promised.toISOString() }),
      ),
    );
    expect((await loadAccess(store, USER_ID)).pass?.expiresAt?.getTime()).toBe(
      promised.getTime(),
    );
  });

  it('ignores subscriptions on other plans and without a player', async () => {
    expect(
      await handleKelviqEvent(
        { type: 'subscription.updated', data: { object: { id: 'x' } } },
        store,
        kqReader(kqSession(), kqSub({ plan: { identifier: 'other-app' } })),
      ),
    ).toMatchObject({ reason: 'subscription is not for the Case Pass plan' });
    expect(
      await handleKelviqEvent(
        { type: 'subscription.updated', data: { object: { id: 'x' } } },
        store,
        kqReader(kqSession(), kqSub({ customerId: null, customer: null })),
      ),
    ).toMatchObject({ reason: 'no player for subscription' });
    expect(store.ents.size).toBe(0);
  });

  it('checkout.completed re-reads the session; snake_case payloads are understood', async () => {
    const result = await handleKelviqEvent(
      {
        type: 'checkout.completed',
        data: {
          object: {
            id: 'cs_kelviqCase0001',
            customer: { customer_id: USER_ID },
            metadata: { user_id: 'someone-else' }, // the payload is not trusted
          },
        },
      },
      store,
      kqReader(kqSession()),
    );
    expect(result.status).toBe('granted');
    expect((await loadAccess(store, USER_ID)).cases).toEqual([PAID]);
    expect(
      camelizeKeys({
        billing_period_end_time: 'x',
        customer: { customer_id: 'u' },
        metadata: { user_id: 'kept_as_is' },
      }),
    ).toEqual({
      billingPeriodEndTime: 'x',
      customer: { customerId: 'u' },
      metadata: { user_id: 'kept_as_is' },
    });
  });

  it('a renewal order logs the charge and re-syncs the pass; first orders are left to checkout', async () => {
    const renewedEnd = new Date(Date.now() + 61 * DAY);
    const reader = kqReader(kqSession(), kqSub({ periodEnd: renewedEnd }));
    const order = {
      id: 'ord_renewal',
      status: 'COMPLETE',
      is_renewal: true,
      subscription_id: 'kq_sub_1',
      amount_total_units: 499,
      currency: 'usd',
      customer: { customer_id: USER_ID },
    };
    expect(
      (
        await handleKelviqEvent(
          { type: 'order.created', data: { object: order } },
          store,
          reader,
        )
      ).status,
    ).toBe('granted');
    expect(store.payments.get('kelviq|ord_renewal')).toMatchObject({
      amountMinor: 499,
      currency: 'USD',
    });
    expect(
      await handleKelviqEvent(
        {
          type: 'order.created',
          data: { object: { ...order, id: 'ord_first', is_renewal: false } },
        },
        store,
        reader,
      ),
    ).toMatchObject({ status: 'ignored' });
    expect(store.payments.has('kelviq|ord_first')).toBe(false);
  });

  it('a full refund takes the case away; a partial one does not', async () => {
    await fulfilKelviqCheckout(kqSession(), store, kqReader(kqSession()));
    await handleKelviqEvent(
      {
        type: 'order.refunded',
        data: { object: { id: 'ord_1', status: 'PARTIAL_REFUND' } },
      },
      store,
      kqReader(kqSession()),
    );
    expect((await loadAccess(store, USER_ID)).cases).toEqual([PAID]);
    await handleKelviqEvent(
      {
        type: 'order.refunded',
        data: { object: { id: 'ord_1', status: 'REFUNDED' } },
      },
      store,
      kqReader(kqSession()),
    );
    expect((await loadAccess(store, USER_ID)).cases).toEqual([]);
    expect(store.payments.get('kelviq|ord_1')?.status).toBe('refunded');
    expect(
      (
        await handleKelviqEvent(
          { type: 'invoice.created', data: { object: {} } },
          store,
          kqReader(kqSession()),
        )
      ).status,
    ).toBe('ignored');
  });

  it('webhook signatures: valid passes; tampered, stale, wrong-secret or missing fails', () => {
    const secret = 'kq_whsec_test';
    const raw = JSON.stringify({ type: 'order.created', data: { object: {} } });
    const now = 1_800_000_000;
    const sign = (body: string, timestamp: number, key = secret) =>
      `v1,${createHmac('sha256', key).update(`evt_1.${timestamp}.${body}`).digest('hex')}`;
    const headers = (signature: string | null, timestamp = now) => ({
      id: 'evt_1',
      timestamp: String(timestamp),
      signature,
    });
    expect(
      verifyKelviqSignature(raw, headers(sign(raw, now)), secret, now),
    ).toBe(true);
    expect(
      verifyKelviqSignature(
        raw,
        headers(`v1,deadbeef ${sign(raw, now)}`),
        secret,
        now,
      ),
    ).toBe(true); // secret rotation: any listed signature may match
    expect(
      verifyKelviqSignature(raw + ' ', headers(sign(raw, now)), secret, now),
    ).toBe(false);
    expect(
      verifyKelviqSignature(
        raw,
        headers(sign(raw, now - 600), now - 600),
        secret,
        now,
      ),
    ).toBe(false); // older than 5 minutes: possible replay
    expect(
      verifyKelviqSignature(
        raw,
        headers(sign(raw, now, 'kq_whsec_other')),
        secret,
        now,
      ),
    ).toBe(false);
    expect(verifyKelviqSignature(raw, headers(null), secret, now)).toBe(false);
    expect(
      verifyKelviqSignature(raw, headers(sign(raw, now)), undefined, now),
    ).toBe(false);
  });

  it('API client: snake_case requests with the server key, camelCase reads, customer created only once', async () => {
    vi.stubEnv('KELVIQ_SERVER_API_KEY', 'kq_sandbox_key');
    vi.stubEnv('KELVIQ_ENV', '');
    const calls: {
      url: string;
      method: string;
      body: unknown;
      auth: string;
    }[] = [];
    const replies: [number, unknown][] = [
      [404, { detail: 'Not found.' }], // GET customer: new player
      [201, { customerId: USER_ID }], // POST customer
      [
        201,
        {
          checkoutUrl: 'https://kelviq.com/checkout/cs_abcdefgh1234/',
          checkoutSessionId: 'cs_abcdefgh1234',
        },
      ],
      [
        200,
        {
          id: 'cs_abcdefgh1234',
          status: 'success',
          customer: { customer_id: USER_ID },
          order: { id: 'ord_9', status: 'COMPLETE', amount_total: '2.99' },
          metadata: { user_id: USER_ID },
        },
      ],
    ];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      calls.push({
        url,
        method: init.method ?? 'GET',
        body: init.body ? JSON.parse(String(init.body)) : null,
        auth: String((init.headers as Record<string, string>).Authorization),
      });
      const [status, json] = replies.shift()!;
      return new Response(JSON.stringify(json), { status });
    });
    await ensureCustomer(USER_ID, 'a@example.com');
    const checkout = await createCheckoutSession({
      planIdentifier: 'case-pass',
      chargePeriod: 'YEARLY',
      customerId: USER_ID,
      email: 'a@example.com',
      successUrl: 'https://x/checkout/success?provider=kelviq',
      cancelUrl: 'https://x/pass',
      metadata: { user_id: USER_ID, product_id: 'pass-annual' },
      trialDays: 7,
    });
    const session = await retrieveCheckoutSession('cs_abcdefgh1234');
    vi.unstubAllGlobals();

    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      `GET https://sandboxapi.kelviq.com/api/v1/customers/${USER_ID}/`,
      'POST https://sandboxapi.kelviq.com/api/v1/customers/',
      'POST https://sandboxapi.kelviq.com/api/v1/checkout/',
      'GET https://sandboxapi.kelviq.com/api/v1/checkout/sessions/cs_abcdefgh1234/',
    ]);
    expect(calls.every((call) => call.auth === 'Bearer kq_sandbox_key')).toBe(
      true,
    );
    expect(calls[1].body).toEqual({
      customer_id: USER_ID,
      email: 'a@example.com',
    });
    expect(calls[2].body).toMatchObject({
      plan_identifier: 'case-pass',
      charge_period: 'YEARLY',
      customer_id: USER_ID,
      lock_email: true,
      plans_enabled: 'case-pass',
      billing_periods_enabled: 'YEARLY',
      discounts_enabled: false,
      trial_period: 7,
      metadata: { user_id: USER_ID, product_id: 'pass-annual' },
    });
    expect(checkout).toEqual({
      url: 'https://kelviq.com/checkout/cs_abcdefgh1234/',
      sessionId: 'cs_abcdefgh1234',
    });
    expect(session.customer?.customerId).toBe(USER_ID);
    expect(session.order?.amountTotal).toBe('2.99');
  });

  it('turns Kelviq decimal amounts into minor units', () => {
    expect(toMinorUnits('4.99')).toBe(499);
    expect(toMinorUnits('29.99')).toBe(2999);
    expect(toMinorUnits(0)).toBe(0);
    expect(toMinorUnits(null)).toBeNull();
    expect(toMinorUnits('abc')).toBeNull();
  });
});

// ------------------------------------------------------------------ access + paywall

describe('access and the paywall', () => {
  it('the longest pass wins; expired and refunded rows do not count', () => {
    const access = accessFrom([
      {
        kind: 'pass',
        caseId: null,
        productId: 'pass-monthly',
        source: 'stripe',
        expiresAt: new Date('2026-11-01'),
      },
      {
        kind: 'pass',
        caseId: null,
        productId: 'pass-annual',
        source: 'paystack',
        expiresAt: new Date('2027-10-01'),
      },
    ]);
    expect(access.pass?.productId).toBe('pass-annual');
    expect(canOpen('001-dead-air', null)).toBe(true); // free case: no account needed
    expect(canOpen(PAID, null)).toBe(false);
    expect(canOpen(PAID, access)).toBe(true);
  });

  describe('play API on a paid case', () => {
    const entry = CATALOG.find(
      (catalogEntry) => catalogEntry.slug === '001-dead-air',
    )!;
    beforeEach(() => {
      entry.productId = 'case-standard'; // pretend Case 001 is paid for these tests
    });
    afterEach(() => {
      entry.productId = null;
    });
    const start = (ctx: Parameters<typeof handlePlay>[2]) =>
      handlePlay('001-dead-air', { action: { type: 'start' } }, ctx);

    it('signed out or not bought: 402 with paywall details and no case content', async () => {
      const response = await start({ access: null });
      expect(response.status).toBe(402);
      const failure = response.json as Extract<PlayResponse, { ok: false }>;
      expect(failure.paywall).toEqual({
        slug: '001-dead-air',
        title: 'Dead Air',
        productId: 'case-standard',
        signedIn: false,
      });
      expect(failure.view).toBeUndefined();
      expect(JSON.stringify(failure)).not.toContain('E-01');
      expect(
        (await start({ userId: USER_ID, access: NO_ACCESS })).json,
      ).toMatchObject({ paywall: { signedIn: true } });
    });

    it('owning the case or a pass opens it; a failed purchase check fails closed', async () => {
      expect(
        (await start({ access: { pass: null, cases: ['001-dead-air'] } }))
          .status,
      ).toBe(200);
      expect(
        (
          await start({
            access: {
              pass: {
                productId: 'pass-monthly',
                source: 'stripe',
                expiresAt: null,
              },
              cases: [],
            },
          })
        ).status,
      ).toBe(200);
      expect((await start({ userId: USER_ID, access: 'error' })).status).toBe(
        503,
      );
    });

    it('a lapsed pass stops working mid-case, even with a valid token', async () => {
      const pass = {
        pass: { productId: 'pass-monthly', source: 'stripe', expiresAt: null },
        cases: [],
      };
      const response = await start({ access: pass });
      const token = (response.json as Extract<PlayResponse, { ok: true }>)
        .token;
      const next = await handlePlay(
        '001-dead-air',
        { token, action: { type: 'read', evidenceId: 'E-01' } },
        { access: NO_ACCESS },
      );
      expect(next.status).toBe(402);
    });
  });

  it('Case Pass: unlimited hints without ads; free players need an ad after the first', async () => {
    const pass = {
      pass: { productId: 'pass-annual', source: 'paystack', expiresAt: null },
      cases: [],
    };
    let response = await handlePlay(
      '001-dead-air',
      { action: { type: 'start' } },
      { access: pass },
    );
    let playResponse = response.json as Extract<PlayResponse, { ok: true }>;
    expect(playResponse.view.hintAllowance).toEqual({
      freeLeft: 0,
      adLeft: 0,
      unlimited: true,
    });
    for (let index = 0; index < 5; index++) {
      response = await handlePlay(
        '001-dead-air',
        { token: playResponse.token, action: { type: 'hint', tier: 'nudge' } },
        { access: pass },
      );
      expect(response.status).toBe(200);
      playResponse = response.json as Extract<PlayResponse, { ok: true }>;
    }
    // The same save without a pass: limit reached.
    const free = await handlePlay(
      '001-dead-air',
      {
        token: playResponse.token,
        action: {
          type: 'hint',
          tier: 'nudge',
          adReward: { provider: 'no-fill', id: 'x' },
        },
      },
      {},
    );
    expect(free.status).toBe(422);
    expect((free.json as Extract<PlayResponse, { ok: false }>).error.code).toBe(
      'hint_limit',
    );
  });
});
