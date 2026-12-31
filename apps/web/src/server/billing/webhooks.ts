import 'server-only';
import type Stripe from 'stripe';
import {
  fulfilKelviqCheckout,
  fulfilKelviqRenewal,
  fulfilPaystackCharge,
  fulfilStripeInvoice,
  fulfilStripeSession,
  refundKelviqOrder,
  refundPaystack,
  refundStripeCharge,
  syncKelviqSubscription,
  syncStripeSubscription,
  type FulfilResult,
  type KelviqReader,
  type PaystackCharge,
  type StripeReader,
} from './fulfil';
import { camelizeKeys } from './kelviq';
import type { BillingStore } from './store';

/** Stripe events we act on. Configure exactly these in the Stripe dashboard (docs/09-PAYMENTS-SETUP.md). */
export const STRIPE_EVENTS = [
  'checkout.session.completed',
  'checkout.session.async_payment_succeeded',
  'customer.subscription.created',
  'customer.subscription.updated',
  'customer.subscription.deleted',
  'invoice.paid',
  'charge.refunded',
] as const;

export async function handleStripeEvent(
  event: Stripe.Event,
  store: BillingStore,
  api: StripeReader,
): Promise<FulfilResult> {
  switch (event.type) {
    case 'checkout.session.completed':
    case 'checkout.session.async_payment_succeeded':
      return fulfilStripeSession(event.data.object, store, api);
    case 'customer.subscription.created':
    case 'customer.subscription.updated':
    case 'customer.subscription.deleted':
      // Re-read the subscription: events can arrive out of order, the API is always current.
      return syncStripeSubscription(
        await api.subscription(event.data.object.id),
        store,
      );
    case 'invoice.paid':
      return fulfilStripeInvoice(event.data.object, store, api);
    case 'charge.refunded':
      return refundStripeCharge(event.data.object, store);
    default:
      return { status: 'ignored', reason: `unhandled ${event.type}` };
  }
}

export async function handlePaystackEvent(
  body: { event?: string; data?: unknown },
  store: BillingStore,
): Promise<FulfilResult> {
  switch (body.event) {
    case 'charge.success':
      return fulfilPaystackCharge(body.data as PaystackCharge, store);
    case 'refund.processed':
      return refundPaystack(
        (body.data ?? {}) as { transaction_reference?: string },
        store,
      );
    default:
      // subscription.create / disable / not_renew need no action: access simply runs to its paid expiry.
      return { status: 'ignored', reason: `unhandled ${body.event}` };
  }
}

/** Kelviq events we act on. Subscribe the endpoint to exactly these (docs/09-PAYMENTS-SETUP.md). */
export const KELVIQ_EVENTS = [
  'checkout.completed',
  'subscription.created',
  'subscription.updated',
  'subscription.cancelled',
  'subscription.paused',
  'subscription.resumed',
  'subscription.plan_changed',
  'order.created',
  'order.refunded',
] as const;

type KelviqObject = {
  id?: string;
  status?: string | null;
  isRenewal?: boolean | null;
  subscriptionId?: string | null;
  amountTotalUnits?: number | null;
  currency?: string | null;
  customer?: { customerId?: string | null } | null;
};

/**
 * Kelviq webhook body: `{ id, type, created_at, data: { object } }`. Checkouts and subscriptions
 * are re-read from the API before acting (the API is always current; events can arrive out of
 * order or be resent), so only the object's id is taken from the payload for those.
 */
export async function handleKelviqEvent(
  body: { type?: string; data?: { object?: unknown } },
  store: BillingStore,
  api: KelviqReader,
): Promise<FulfilResult> {
  const object = (camelizeKeys(body.data?.object ?? {}) ?? {}) as KelviqObject;
  switch (body.type) {
    case 'checkout.completed':
      if (!object.id) return { status: 'ignored', reason: 'no checkout id' };
      return fulfilKelviqCheckout(
        await api.checkoutSession(object.id),
        store,
        api,
      );
    case 'subscription.created':
    case 'subscription.updated':
    case 'subscription.cancelled':
    case 'subscription.paused':
    case 'subscription.resumed':
    case 'subscription.plan_changed':
      if (!object.id)
        return { status: 'ignored', reason: 'no subscription id' };
      return syncKelviqSubscription(await api.subscription(object.id), store);
    case 'order.created':
      if (!object.id) return { status: 'ignored', reason: 'no order id' };
      return fulfilKelviqRenewal({ ...object, id: object.id }, store, api);
    case 'order.refunded':
      return refundKelviqOrder(object, store);
    default:
      return { status: 'ignored', reason: `unhandled ${body.type}` };
  }
}
