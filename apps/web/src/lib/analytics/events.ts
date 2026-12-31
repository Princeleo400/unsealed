import { z } from 'zod';

/**
 * The game moments we count. This list is the contract: the server stores only these
 * names with exactly these fields, so nothing personal (names, emails, answers, free text)
 * can end up in the log by accident. Never add a field that could identify a player or
 * spoil a case (no suspect names, no answers).
 */
const caseId = z.string().regex(/^[a-z0-9-]{1,60}$/);
const difficulty = z.enum(['rookie', 'detective', 'inspector', 'chief']);
const briefKind = z.enum(['daily', 'bonus']);

export const AnalyticsEvent = z.discriminatedUnion('name', [
  /** A case was opened: new, or carried on from a save. */
  z.object({
    name: z.literal('case_start'),
    props: z.object({ caseId, resumed: z.boolean() }).strict(),
  }),
  /** A breakthrough was found; `count` is how many the player has now. */
  z.object({
    name: z.literal('case_breakthrough'),
    props: z
      .object({ caseId, count: z.number().int().min(1).max(50) })
      .strict(),
  }),
  z.object({
    name: z.literal('case_hint'),
    props: z
      .object({
        caseId,
        tier: z.enum(['nudge', 'pointer', 'reveal']),
        paidWith: z.enum(['free', 'ad', 'pass']),
      })
      .strict(),
  }),
  /** An accusation. `status`: solved, cold (out of tries) or active (wrong, tries left). */
  z.object({
    name: z.literal('case_verdict'),
    props: z
      .object({
        caseId,
        status: z.enum(['solved', 'cold', 'active']),
        accusation: z.number().int().min(1).max(3),
        breakthroughs: z.number().int().min(0).max(50),
        hours: z.number().int().min(0).max(999),
      })
      .strict(),
  }),
  z.object({
    name: z.literal('daily_start'),
    props: z.object({ kind: briefKind, difficulty }).strict(),
  }),
  z.object({
    name: z.literal('daily_finish'),
    props: z
      .object({
        kind: briefKind,
        difficulty,
        solved: z.boolean(),
        wrong: z.number().int().min(0).max(3),
        seconds: z.number().int().min(0).max(86_400),
      })
      .strict(),
  }),
  z.object({
    name: z.literal('bonus_start'),
    props: z
      .object({ difficulty, paidWith: z.enum(['coin', 'pass', 'ad']) })
      .strict(),
  }),
  /** A reward video: where it was asked for and how it ended. */
  z.object({
    name: z.literal('ad_watch'),
    props: z
      .object({
        placement: z.enum(['hint', 'coin', 'bonus']),
        outcome: z.enum(['rewarded', 'no_fill', 'stopped', 'blocked']),
      })
      .strict(),
  }),
  z.object({
    name: z.literal('share'),
    props: z.object({ kind: z.enum(['daily', 'case']) }).strict(),
  }),
  z.object({
    name: z.literal('checkout_start'),
    props: z
      .object({
        productId: z.string().regex(/^[a-z0-9_-]{1,60}$/),
        currency: z.enum(['NGN', 'USD']),
      })
      .strict(),
  }),
  z.object({
    name: z.literal('checkout_paid'),
    props: z
      .object({ productId: z.string().regex(/^[a-z0-9_-]{1,60}$/) })
      .strict(),
  }),
]);
export type AnalyticsEvent = z.infer<typeof AnalyticsEvent>;
export type AnalyticsEventName = AnalyticsEvent['name'];

/** One batch from a browser tab. */
export const AnalyticsBatch = z
  .object({
    /** Random per browser tab, forgotten when the tab closes. Not linked to any account. */
    sessionId: z.string().regex(/^[a-f0-9]{32}$/),
    events: z
      .array(
        z.intersection(
          AnalyticsEvent,
          z.object({
            /** Page path only, never the query string (it can hold tickets). */
            path: z
              .string()
              .max(120)
              .regex(/^\/[A-Za-z0-9/_-]*$/),
          }),
        ),
      )
      .min(1)
      .max(20),
  })
  .strict();
export type AnalyticsBatch = z.infer<typeof AnalyticsBatch>;
