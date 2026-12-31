import 'server-only';
import { AnalyticsBatch } from '@/lib/analytics/events';
import { adminSupabase } from './supabase';

/**
 * Anonymous game analytics (see the migration `analytics.sql`). The browser sends a batch of
 * events from the fixed list; we add only a country code and phone/desktop, and store it.
 * No user id, IP address, email or query string is ever written.
 */
export type AnalyticsRow = {
  session_id: string;
  name: string;
  props: Record<string, unknown>;
  path: string;
  country: string | null;
  device: 'phone' | 'desktop' | null;
};

export interface AnalyticsStore {
  insert(rows: AnalyticsRow[]): Promise<void>;
  prune(): Promise<void>;
}

export function supabaseAnalyticsStore(): AnalyticsStore | null {
  const db = adminSupabase();
  if (!db) return null;
  return {
    async insert(rows) {
      const { error } = await db.from('analytics_events').insert(rows);
      if (error) throw new Error(`analytics insert failed: ${error.message}`);
    },
    async prune() {
      await db.rpc('analytics_prune');
    },
  };
}

export class MemoryAnalyticsStore implements AnalyticsStore {
  rows: AnalyticsRow[] = [];
  prunes = 0;
  async insert(rows: AnalyticsRow[]) {
    this.rows.push(...rows);
  }
  async prune() {
    this.prunes++;
  }
}

/** Largest batch body we read, in bytes. Real batches are well under 4 KB. */
export const MAX_BODY_BYTES = 16_384;
const PRUNE_CHANCE = 0.002;

const deviceFrom = (userAgent: string | null): AnalyticsRow['device'] =>
  !userAgent
    ? null
    : /Mobi|Android|iPhone|iPad|iPod/i.test(userAgent)
      ? 'phone'
      : 'desktop';

/** Vercel adds the visitor's country (two letters); elsewhere it's simply missing. */
const countryFrom = (header: string | null) =>
  header && /^[A-Z]{2}$/.test(header) ? header : null;

export async function recordBatch(
  body: unknown,
  headers: { userAgent: string | null; country: string | null },
  store: AnalyticsStore | null,
  random: () => number = Math.random,
): Promise<{ status: 204 | 400 }> {
  const parsed = AnalyticsBatch.safeParse(body);
  if (!parsed.success) return { status: 400 };
  const device = deviceFrom(headers.userAgent);
  const country = countryFrom(headers.country);
  const rows: AnalyticsRow[] = parsed.data.events.map((event) => ({
    session_id: parsed.data.sessionId,
    name: event.name,
    props: event.props,
    path: event.path,
    country,
    device,
  }));
  if (!store) {
    // No database (local development): show what would be stored.
    if (process.env.NODE_ENV !== 'production')
      for (const row of rows)
        console.info('[analytics]', row.name, JSON.stringify(row.props));
    return { status: 204 };
  }
  try {
    await store.insert(rows);
    if (random() < PRUNE_CHANCE) await store.prune();
  } catch (error) {
    // Analytics must never break the game: log and move on.
    console.error(error);
  }
  return { status: 204 };
}
