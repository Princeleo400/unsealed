-- Anonymous game analytics: which moments happen, not who did them. No user ids, emails, IP
-- addresses or free text: each row is an event name from a fixed list, a few checked fields, a
-- random per-tab session id, the page path, a country code and phone/desktop.
-- Only the server (service role) writes; nobody reads it through the API. Reports are views in the
-- `analytics` schema, which is not exposed to the API: query them in the Supabase SQL editor.

create table if not exists public.analytics_events (
  id bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  day date not null default (now() at time zone 'utc')::date,
  session_id text not null check (session_id ~ '^[a-f0-9]{32}$'),
  name text not null check (name in (
    'case_start', 'case_breakthrough', 'case_hint', 'case_verdict',
    'daily_start', 'daily_finish', 'bonus_start', 'ad_watch', 'share',
    'checkout_start', 'checkout_paid'
  )),
  props jsonb not null default '{}'::jsonb check (pg_column_size(props) <= 1024),
  path text not null check (char_length(path) <= 120),
  country text check (country ~ '^[A-Z]{2}$'),
  device text check (device in ('phone', 'desktop'))
);
create index if not exists analytics_events_day_name_idx on public.analytics_events (day, name);
alter table public.analytics_events enable row level security;
revoke all on public.analytics_events from anon, authenticated;

-- Keep 13 months, then delete. The app calls this now and then; it is also safe to run by hand.
create or replace function public.analytics_prune() returns integer
language sql
security invoker
set search_path = ''
as $$
  with gone as (
    delete from public.analytics_events where day < (now() at time zone 'utc')::date - 400
    returning 1
  )
  select count(*)::integer from gone;
$$;
revoke execute on function public.analytics_prune() from public, anon, authenticated;
grant execute on function public.analytics_prune() to service_role;

-- ---------- Reports (SQL editor only) ----------
create schema if not exists analytics;
revoke all on schema analytics from public, anon, authenticated;

-- Players (browser sessions) per day, and what they did.
create or replace view analytics.daily_overview with (security_invoker = true) as
select day,
  count(distinct session_id) as sessions,
  count(distinct session_id) filter (where name = 'case_start') as played_a_case,
  count(distinct session_id) filter (where name = 'daily_start') as played_a_daily,
  count(*) filter (where name = 'checkout_paid') as purchases
from public.analytics_events
group by day order by day desc;

-- Case funnel: of the sessions that opened each case, how far they got.
create or replace view analytics.case_funnel with (security_invoker = true) as
with per_session as (
  select props ->> 'caseId' as case_id, session_id,
    max(coalesce((props ->> 'count')::int, (props ->> 'breakthroughs')::int, 0)) as breakthroughs,
    bool_or(name = 'case_verdict') as accused,
    bool_or(name = 'case_verdict' and props ->> 'status' = 'solved') as solved,
    bool_or(name = 'case_verdict' and props ->> 'status' = 'cold') as went_cold,
    count(*) filter (where name = 'case_hint') as hints
  from public.analytics_events
  where name in ('case_start', 'case_breakthrough', 'case_verdict', 'case_hint')
  group by 1, 2
)
select case_id,
  count(*) as sessions,
  count(*) filter (where breakthroughs >= 1) as found_1_breakthrough,
  count(*) filter (where breakthroughs >= 3) as found_3_breakthroughs,
  count(*) filter (where accused) as made_an_accusation,
  count(*) filter (where solved) as solved,
  count(*) filter (where went_cold) as went_cold,
  round(avg(hints), 2) as hints_per_session
from per_session group by case_id order by case_id;

-- Where players stop: the furthest breakthrough reached by sessions that never accused.
create or replace view analytics.case_dropoff with (security_invoker = true) as
with per_session as (
  select props ->> 'caseId' as case_id, session_id,
    max(coalesce((props ->> 'count')::int, 0)) as furthest,
    bool_or(name = 'case_verdict') as accused
  from public.analytics_events
  where name in ('case_start', 'case_breakthrough', 'case_verdict')
  group by 1, 2
)
select case_id, furthest as stopped_after_breakthrough, count(*) as sessions
from per_session where not accused
group by 1, 2 order by 1, 2;

-- Daily and Bonus Briefs by difficulty.
create or replace view analytics.briefs with (security_invoker = true) as
select props ->> 'kind' as kind, props ->> 'difficulty' as difficulty,
  count(*) filter (where name = 'daily_start') as started,
  count(*) filter (where name = 'daily_finish') as finished,
  count(*) filter (where name = 'daily_finish' and (props ->> 'solved')::boolean) as solved,
  round(avg((props ->> 'seconds')::int) filter (
    where name = 'daily_finish' and (props ->> 'solved')::boolean)) as avg_solve_seconds
from public.analytics_events
where name in ('daily_start', 'daily_finish')
group by 1, 2 order by 1, 2;

-- Reward videos: how often each placement pays out, finds no video, is stopped or blocked.
create or replace view analytics.reward_videos with (security_invoker = true) as
select props ->> 'placement' as placement, props ->> 'outcome' as outcome, count(*) as times
from public.analytics_events where name = 'ad_watch'
group by 1, 2 order by 1, 2;

-- Checkout: started vs paid, per product.
create or replace view analytics.checkout_funnel with (security_invoker = true) as
select props ->> 'productId' as product_id,
  count(*) filter (where name = 'checkout_start') as started,
  count(*) filter (where name = 'checkout_paid') as paid
from public.analytics_events
where name in ('checkout_start', 'checkout_paid')
group by 1 order by 1;

revoke all on all tables in schema analytics from public, anon, authenticated;
