# 09 — Payments setup (Kelviq for US$, Paystack for Naira)

**Status:** built, test mode · **Date:** 16 Nov 2026 (Kelviq added; first written 23 Oct 2026) · Related: [05-MONETIZATION](05-MONETIZATION.md) · FRD FR-PAY-01/02/04/05/06

**Why two providers:** Stripe doesn't accept businesses registered in Nigeria, and Paystack only pays out US$ to a Zenith Bank USD account. **Kelviq** is a merchant of record that pays out to Nigerian sellers (through Stripe Connect, no Stripe account of your own needed). It is the legal seller of each US$ sale: it runs the checkout (cards, Apple Pay, Google Pay, PayPal), adds and pays sales tax / VAT abroad, handles refunds and disputes, and pays you. So **US$ goes through Kelviq and ₦ stays on Paystack**. The Stripe code is kept and switched off; see "Adding Stripe later" below.

## How it works

| Piece | Where |
|---|---|
| Prices | `apps/web/src/config/pricing.json` (change prices here, not in code) |
| Which provider takes which currency | `currencies.<code>.provider` in the same file (`USD` → `kelviq`, `NGN` → `paystack`) |
| Kelviq plan names | `products.<id>.kelviqPlan` in the same file (`case-pass`, `case-standard`, `case-premium`) |
| Who owns what | `public.entitlements` in Supabase: the one source of truth |
| Case Pass | US$: one Kelviq plan with a monthly and a yearly price. ₦: a Paystack plan subscription |
| Unlocking | The return page asks Kelviq / Paystack directly (works on localhost). Webhooks handle renewals, cancellations and refunds |
| Kelviq customer | The player's UNSEALED user id is their Kelviq customer id, so no lookup table is needed |
| Access rules | Paid cases need the case or an active pass (checked on every request); pass = unlimited hints, no ads |

Players must be signed in to buy, so purchases follow them to every device. A pass stays active to the end of the paid period plus 2 days of grace. Account deletion cancels renewals first. The US$ annual pass has a 7-day free trial (Kelviq takes the card, charges after 7 days, one trial per player). There's no free trial on Paystack (it charges on day one), so the Naira Case Pass page doesn't promise one.

## Environment variables (`apps/web/.env.local` and later Vercel)

```
KELVIQ_SERVER_API_KEY=...                # sandbox server key until launch
KELVIQ_ENV=sandbox                       # production at launch
KELVIQ_WEBHOOK_SECRET=kq_whsec_...       # from the webhook endpoint (after deploying)
PAYSTACK_SECRET_KEY=sk_test_...
PAYSTACK_CURRENCIES=NGN
PAYSTACK_PLAN_PASS_MONTHLY=PLN_...       # ₦2,000 monthly
PAYSTACK_PLAN_PASS_ANNUAL=PLN_...        # ₦15,000 yearly
PAYSTACK_PLAN_PASS_MONTHLY_USD=PLN_...   # $4.99 monthly
PAYSTACK_PLAN_PASS_ANNUAL_USD=PLN_...    # $29.99 yearly
SITE_URL=            # production only, e.g. https://your-domain
```

Secret keys are server-only. Never paste them into a chat, a screenshot or git. `SUPABASE_SERVICE_ROLE_KEY` must also be set (purchases are written with it). A currency whose plans are missing shows its Case Pass as "Not on sale yet"; single cases still sell. Without `KELVIQ_SERVER_API_KEY`, US$ isn't on sale and everyone sees Naira prices (foreign cards can pay them).

Run the new migration `supabase/migrations/20261116000000_kelviq.sql` (it allows `kelviq` as a payment source).

## Kelviq setup (US$)

1. Sign up at kelviq.com. Complete the business review: choose **Individual** if you have no registered company. Kelviq reviews your product against its policy, so describe UNSEALED as "a story-driven detective puzzle game; buyers get digital case files and a subscription; no gambling or chance-based purchases". Before going further, email support@kelviq.com to confirm a paid game is approved and ask which currency payouts to a Nigerian bank arrive in.
2. **Payouts → Set up payout**: Stripe Connect onboarding (identity and bank details). Payouts come 7 days after each sale, minimum $10.
3. Open the organisation menu → **Enter sandbox**. Everything below is done in the sandbox first, then again in production (sandbox data doesn't carry over).
4. **Settings → API keys** → copy the **server** key into `KELVIQ_SERVER_API_KEY`. Keep `KELVIQ_ENV=sandbox`.
5. **Products**: create the plans below. The **identifiers must match** `kelviqPlan` in `pricing.json`, and the US$ amounts must match the prices there. Set the tax category to **video game** if asked. **Don't** add a trial in the dashboard and don't turn on location-based pricing: the app sends the annual trial itself (only to players who never had a pass) and expects US$.

   | Plan identifier | Billing | Price |
   |---|---|---|
   | `case-pass` | Monthly **and** Yearly prices on the same plan | $4.99 / month, $29.99 / year |
   | `case-standard` | One time | $2.99 |
   | `case-premium` | One time | $4.99 |

   Publish each plan.
6. Sandbox test cards (Kelviq's test-payments guide): `4242 4242 4242 4242` succeeds, `4000 0025 0000 3155` asks for 3D Secure then succeeds, `4000 0000 0000 0002` is declined. Any future date, any CVC, any postcode.
7. Webhooks need a public URL, so set this after deploying: **Settings → Webhooks → add endpoint** `https://YOUR-DOMAIN/api/webhooks/kelviq`, then copy its signing secret into `KELVIQ_WEBHOOK_SECRET`. Subscribe to: `checkout.completed`, `subscription.created`, `subscription.updated`, `subscription.cancelled`, `subscription.paused`, `subscription.resumed`, `subscription.plan_changed`, `order.created`, `order.refunded`.
8. Players manage or cancel a US$ pass from their account page ("Manage or cancel" opens Kelviq's customer portal).

**Fees to expect** (Kelviq's published rates; re-check before launch): 2.9% + $0.40 per sale for the first $5,000, then 3.5% + $0.40; +1.5% for cards issued outside the US; +0.7% on subscription charges; $15 per dispute; no payout fee. Refunds don't return the fee. On a $2.99 case, about $0.50 to $0.55 goes in fees.

**Before launch, check in the sandbox:** buy a case and both passes, cancel a pass from the portal, refund a case from the Kelviq dashboard, and watch **Settings → Webhooks** for failed deliveries. Kelviq's docs don't show every webhook payload in full; if a pass doesn't renew or cancel as expected, tell Claude.

## Paystack setup (Naira)

1. Create an account at paystack.com and complete business activation (compliance documents for your business type).
2. Keep **Test mode** on. **Settings → API Keys & Webhooks** → copy the *Test Secret Key* into `PAYSTACK_SECRET_KEY`.
3. **Turn on international payments** (Settings → Preferences, or ask Paystack support). Without it, foreign cards are declined.
4. **US$ on Paystack isn't needed** now that Kelviq sells in US$. Keep `PAYSTACK_CURRENCIES=NGN`. (The code still supports it: set `"USD": { "provider": "paystack" }` in `pricing.json`, `PAYSTACK_CURRENCIES=NGN,USD` and the two `_USD` plan codes, if you ever switch back.)
5. **Products → Plans → Create plan**, twice:

   | Plan | Amount | Interval | Env var |
   |---|---|---|---|
   | Case Pass monthly (₦) | ₦2,000 | Monthly | `PAYSTACK_PLAN_PASS_MONTHLY` |
   | Case Pass annual (₦) | ₦15,000 | Annually | `PAYSTACK_PLAN_PASS_ANNUAL` |

   Amounts **must match** `pricing.json`, or first purchases are refused.
6. Test card (from Paystack's test-payment docs): `4084 0840 8408 4081`, CVV `408`, any future date, PIN `0000`, OTP `123456`.
7. Webhooks need a public URL, so set this after deploying: Webhook URL = `https://YOUR-DOMAIN/api/webhooks/paystack`.

**Before launch, check one thing in test mode:** that a Paystack *renewal* arrives as a `charge.success` webhook that includes the plan and customer code (that's how renewals extend the pass). Paystack's docs don't show the renewal payload in full. If renewals don't extend the pass, tell Claude and it will switch to Paystack's invoice events.

**Fees to expect** (Paystack's published rates; re-check before launch): local Naira cards about 1.5% + ₦100.

## Try it locally

1. Fill in the variables above, restart `pnpm dev`.
2. Sign in, open `http://localhost:3003/pass`, pick ₦ (Paystack test card) or US$ (Kelviq sandbox card `4242 4242 4242 4242`).
3. You come back to "Payment confirmed". Your account page shows the pass and a "Manage or cancel" button. Hints in Case #001 now say "Unlimited hints with Case Pass", and Case #002 opens.
4. Locally there are no webhooks (Kelviq can't reach localhost); the return page unlocks the purchase by asking Kelviq. Renewals, cancellations and refunds need the deployed webhook.

## Adding Stripe later (optional)

Stripe adds Apple Pay / Google Pay, free trials and usually better approval rates on foreign cards. Nigerian founders typically get it by forming a US company (for example through Stripe Atlas). When that's done:

1. Put the Stripe keys in `STRIPE_SECRET_KEY` / `STRIPE_WEBHOOK_SECRET`.
2. In `pricing.json`, set `"USD": { "provider": "stripe", … }`. The 7-day annual trial carries over.
3. Stripe webhook endpoint `https://YOUR-DOMAIN/api/webhooks/stripe` with: `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`, `invoice.paid`, `charge.refunded`. Settings → Billing → Customer portal → Save.

Existing Kelviq (and any Paystack US$) subscribers keep renewing where they started; nothing needs migrating.

## Go-live checklist

- [ ] Kelviq: business review approved (game confirmed allowed), payout account connected, payout currency to Nigeria confirmed.
- [ ] Kelviq production: recreate the three plans with the same identifiers and prices, publish them, add the production webhook, then set the production server key, `KELVIQ_ENV=production` and the production `KELVIQ_WEBHOOK_SECRET` in Vercel.
- [ ] Business activated on Paystack; international payments on.
- [ ] Switch Paystack to live mode; put the live key and the two live plan codes in Vercel (not in git). Live plan codes differ from test ones.
- [ ] Set `SITE_URL` to the real domain and add the production webhooks (Kelviq and Paystack).
- [ ] Re-check Naira prices against the exchange rate (doc 05 §3).
- [ ] Publish Terms and Refund policy pages; link them from the Case Pass page.
- [ ] Foreign VAT / sales tax on US$ sales is Kelviq's job as merchant of record. Ask an accountant about Nigerian tax on your Kelviq payouts and on Naira sales.
- [ ] Turn off Paystack's own subscription emails if you prefer players to cancel through the account page.
