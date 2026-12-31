# 11 — Analytics

**Status:** built · **Date:** 31 Dec 2026 · Related: FR-STAT-01, [10-DEPLOY](10-DEPLOY.md)

Two parts, both anonymous and cookie-free:

| What | Where it's stored | Where you read it |
|---|---|---|
| Page visits, countries, devices, referrers | Vercel Web Analytics | Vercel → project → **Analytics** |
| Game moments (below) | Supabase table `analytics_events` | Supabase → **SQL Editor**, views in the `analytics` schema |

Vercel's free plan counts page views (50,000 a month) but not custom events, which is why game moments go to our own table.

## Switching it on

1. Apply the migration `supabase/migrations/20261231000000_analytics.sql` to the live database.
2. Vercel → project → **Analytics** → **Enable**. Nothing else to set: the code is already in the app (`components/PageAnalytics.tsx`) and only reports on Vercel.
3. Game events need `SUPABASE_SERVICE_ROLE_KEY`, which is already set for payments. Locally, without Supabase, events are printed in the terminal as `[analytics] …` instead.

## What is counted

The list lives in `apps/web/src/lib/analytics/events.ts`; the server refuses anything else.

| Event | Fields | Sent when |
|---|---|---|
| `case_start` | caseId, resumed | a case opens |
| `case_breakthrough` | caseId, count | a breakthrough is found |
| `case_hint` | caseId, tier, paidWith (free/ad/pass) | a hint is shown |
| `case_verdict` | caseId, status (solved/cold/active), accusation, breakthroughs, hours | an accusation is made |
| `daily_start` | kind (daily/bonus), difficulty | a Brief is opened for the first time |
| `daily_finish` | kind, difficulty, solved, wrong, seconds | a Brief is solved or lost |
| `bonus_start` | difficulty, paidWith (coin/pass/ad) | a Bonus Brief is started |
| `ad_watch` | placement (hint/coin/bonus), outcome (rewarded/no_fill/stopped/blocked) | a reward video ends |
| `share` | kind (daily/case) | a share card is made |
| `checkout_start` | productId, currency | the player is sent to pay |
| `checkout_paid` | productId | the confirmation page sees the payment |

Every row also has a random per-tab `session_id`, the page path (no query string; share links are stored as `/s`), a two-letter country (from Vercel) and `phone` or `desktop`. Never: user id, email, IP address, suspect names, answers or typed text. Browsers with Global Privacy Control or Do Not Track send nothing. Rows older than 13 months are deleted automatically.

**Rule for new events:** add the event to `events.ts` and to the `name` check in a new migration, and keep every field to a fixed set of values or a number. Never add anything that identifies a player or spoils a case.

## Reading the reports

In the Supabase SQL editor:

```sql
select * from analytics.daily_overview limit 30;   -- sessions per day, cases, Dailies, purchases
select * from analytics.case_funnel;               -- per case: opened → breakthroughs → accused → solved
select * from analytics.case_dropoff;              -- where players stop without accusing
select * from analytics.briefs;                    -- Daily/Bonus by difficulty: started, solved, average time
select * from analytics.reward_videos;             -- video outcomes: how often blocked or no video
select * from analytics.checkout_funnel;           -- purchases started vs paid
```

A "session" is one browser tab, not one person: a player who comes back tomorrow counts again. That's the price of not tracking people across visits, and it's fine for spotting where a case is too hard or a payment step loses people.

## What to look at during the playtest

- **case_dropoff:** a pile-up after one breakthrough number means the next one is too hard to find. Check its clues and hint text.
- **case_funnel → hints_per_session** above ~3: the case leans on hints too much.
- **briefs:** a difficulty solved far less often than the one below it needs retuning.
- **reward_videos:** a high `blocked` share means many players use ad blockers; a high `no_fill` share means Google has few videos for your audience.
- **checkout_funnel:** many starts with few paid points at a payment problem.
