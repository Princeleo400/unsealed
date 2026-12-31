-- Kelviq (merchant of record for US$ sales): allow it as an entitlement source and a payment
-- provider. Nothing else changes: a Kelviq player's customer id is their auth user id, so no new
-- billing_customers column is needed.

alter table public.entitlements drop constraint if exists entitlements_source_check;
alter table public.entitlements add constraint entitlements_source_check
  check (source in ('stripe', 'paystack', 'kelviq', 'promo', 'admin'));

alter table public.payments drop constraint if exists payments_provider_check;
alter table public.payments add constraint payments_provider_check
  check (provider in ('stripe', 'paystack', 'kelviq'));
