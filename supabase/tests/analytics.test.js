/**
 * Analytics migration on PGlite: only the service role writes events, players can neither read
 * nor write them, bad rows are refused, old rows are pruned and the report views work.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { beforeAll, describe, expect, it } from 'vitest';

const MIGRATIONS = join(import.meta.dirname, '../migrations');
const USER_A = '11111111-1111-1111-1111-111111111111';
const SESSION = 'a'.repeat(32);
let db;

const SUPABASE_STUB = `
  create schema auth;
  create table auth.users (id uuid primary key, email text);
  create function auth.uid() returns uuid language sql stable as
    $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
  create role anon nologin;
  create role authenticated nologin;
  create role service_role nologin bypassrls;
  grant usage on schema public, auth to anon, authenticated, service_role;
  alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
  alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
  grant execute on function auth.uid() to anon, authenticated, service_role;
`;

async function as(user, work) {
  const role =
    user === 'service' ? 'service_role' : user ? 'authenticated' : 'anon';
  const subject = user && user !== 'service' ? user : '';
  await db.exec(
    `reset role; select set_config('request.jwt.claim.sub', '${subject}', false); set role ${role};`,
  );
  try {
    return await work();
  } finally {
    await db.exec(
      `reset role; select set_config('request.jwt.claim.sub', '', false);`,
    );
  }
}

const insert = (name, props, extra = {}) =>
  db.query(
    `insert into public.analytics_events (session_id, name, props, path, day)
     values ($1, $2, $3::jsonb, $4, coalesce($5::date, (now() at time zone 'utc')::date))`,
    [
      extra.session ?? SESSION,
      name,
      JSON.stringify(props),
      extra.path ?? '/play/001-dead-air',
      extra.day ?? null,
    ],
  );

beforeAll(async () => {
  db = new PGlite();
  await db.exec(SUPABASE_STUB);
  for (const migrationFile of readdirSync(MIGRATIONS).sort())
    await db.exec(readFileSync(join(MIGRATIONS, migrationFile), 'utf8'));
});

describe('analytics migration', () => {
  it('players can neither write nor read events', async () => {
    for (const user of [null, USER_A]) {
      await expect(
        as(user, () => insert('share', { kind: 'daily' })),
      ).rejects.toThrow(/permission denied/);
      await expect(
        as(user, () => db.query('select * from public.analytics_events')),
      ).rejects.toThrow(/permission denied/);
      await expect(
        as(user, () => db.query('select public.analytics_prune()')),
      ).rejects.toThrow(/permission denied/);
    }
  });

  it('the server writes listed events; unknown names and bad ids are refused', async () => {
    await as('service', async () => {
      await insert('case_start', { caseId: '001-dead-air', resumed: false });
      await insert('case_breakthrough', { caseId: '001-dead-air', count: 2 });
      await insert(
        'case_start',
        { caseId: '001-dead-air', resumed: false },
        {
          session: 'b'.repeat(32),
        },
      );
      await insert(
        'case_verdict',
        {
          caseId: '001-dead-air',
          status: 'solved',
          accusation: 1,
          breakthroughs: 6,
          hours: 7,
        },
        { session: 'b'.repeat(32) },
      );
      await expect(insert('page_view', {})).rejects.toThrow(/check/);
      await expect(
        insert('share', { kind: 'daily' }, { session: 'not-random' }),
      ).rejects.toThrow(/check/);
    });
  });

  it('reports count sessions through the case funnel and drop-off', async () => {
    const funnel = (
      await db.query(
        `select * from analytics.case_funnel where case_id = '001-dead-air'`,
      )
    ).rows[0];
    expect(funnel).toMatchObject({
      sessions: 2,
      found_1_breakthrough: 2,
      made_an_accusation: 1,
      solved: 1,
    });
    const dropoff = (await db.query(`select * from analytics.case_dropoff`))
      .rows;
    expect(dropoff).toEqual([
      {
        case_id: '001-dead-air',
        stopped_after_breakthrough: 2,
        sessions: 1,
      },
    ]);
  });

  it('prunes rows older than 13 months', async () => {
    await as('service', async () => {
      await insert('share', { kind: 'case' }, { day: '2024-01-01' });
      const pruned = (await db.query('select public.analytics_prune() as gone'))
        .rows[0].gone;
      expect(pruned).toBe(1);
    });
  });
});
