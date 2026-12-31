import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryAnalyticsStore, recordBatch } from '@/server/analytics';

const SESSION = 'a'.repeat(32);
const HEADERS = {
  userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)',
  country: 'NG',
};
const verdict = {
  name: 'case_verdict',
  path: '/play/001-dead-air',
  props: {
    caseId: '001-dead-air',
    status: 'solved',
    accusation: 1,
    breakthroughs: 6,
    hours: 7,
  },
};

describe('analytics endpoint', () => {
  it('stores listed events with only country and phone/desktop added', async () => {
    const store = new MemoryAnalyticsStore();
    const result = await recordBatch(
      { sessionId: SESSION, events: [verdict] },
      HEADERS,
      store,
      () => 1,
    );
    expect(result.status).toBe(204);
    expect(store.rows).toEqual([
      {
        session_id: SESSION,
        name: 'case_verdict',
        props: verdict.props,
        path: '/play/001-dead-air',
        country: 'NG',
        device: 'phone',
      },
    ]);
  });

  it('refuses unknown events, extra fields, query strings and big batches', async () => {
    const store = new MemoryAnalyticsStore();
    const bad = [
      { sessionId: SESSION, events: [{ ...verdict, name: 'something_else' }] },
      {
        sessionId: SESSION,
        events: [{ ...verdict, props: { ...verdict.props, email: 'a@b.c' } }],
      },
      { sessionId: SESSION, events: [{ ...verdict, path: '/daily?ticket=x' }] },
      { sessionId: 'not-random', events: [verdict] },
      { sessionId: SESSION, events: Array(21).fill(verdict) },
      { sessionId: SESSION, events: [], userId: 'x' },
      null,
    ];
    for (const body of bad)
      expect((await recordBatch(body, HEADERS, store)).status).toBe(400);
    expect(store.rows).toHaveLength(0);
  });

  it('ignores a made-up country header; a database error never breaks the game', async () => {
    const store = new MemoryAnalyticsStore();
    await recordBatch(
      { sessionId: SESSION, events: [verdict] },
      { userAgent: null, country: 'nigeria' },
      store,
      () => 1,
    );
    expect(store.rows[0]).toMatchObject({ country: null, device: null });
    const failing = {
      insert: async () => {
        throw new Error('db down');
      },
      prune: async () => {},
    };
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(
      (
        await recordBatch(
          { sessionId: SESSION, events: [verdict] },
          HEADERS,
          failing,
        )
      ).status,
    ).toBe(204);
    quiet.mockRestore();
  });

  it('prunes old rows now and then', async () => {
    const store = new MemoryAnalyticsStore();
    await recordBatch(
      { sessionId: SESSION, events: [verdict] },
      HEADERS,
      store,
      () => 0,
    );
    expect(store.prunes).toBe(1);
  });
});

describe('browser tracker', () => {
  const beacons: string[] = [];
  function fakeBrowser(navigatorExtras: Record<string, unknown> = {}) {
    beacons.length = 0;
    const listeners: Record<string, () => void> = {};
    const session = new Map<string, string>();
    vi.stubGlobal('window', {
      location: { pathname: '/s/eyJabc.def' },
      setTimeout: (callback: () => void) => {
        listeners.timer = callback;
        return 1;
      },
      clearTimeout: () => {},
      addEventListener: (type: string, callback: () => void) => {
        listeners[type] = callback;
      },
    });
    vi.stubGlobal('document', {
      visibilityState: 'visible',
      addEventListener: () => {},
    });
    vi.stubGlobal('sessionStorage', {
      getItem: (key: string) => session.get(key) ?? null,
      setItem: (key: string, value: string) => session.set(key, value),
    });
    vi.stubGlobal('navigator', {
      sendBeacon: (_url: string, blob: Blob) => {
        void blob.text().then((text) => beacons.push(text));
        return true;
      },
      ...navigatorExtras,
    });
    return listeners;
  }

  beforeEach(() => vi.resetModules());
  afterEach(() => vi.unstubAllGlobals());

  it('sends batches with a random tab id and no share token in the path', async () => {
    fakeBrowser();
    const { track, flush } = await import('@/lib/analytics/track');
    track({ name: 'share', props: { kind: 'daily' } });
    flush();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const sent = JSON.parse(beacons[0]!);
    expect(sent.sessionId).toMatch(/^[a-f0-9]{32}$/);
    expect(sent.events).toEqual([
      { name: 'share', props: { kind: 'daily' }, path: '/s' },
    ]);
  });

  it('sends nothing when the browser asks not to be tracked', async () => {
    for (const extras of [
      { globalPrivacyControl: true },
      { doNotTrack: '1' },
    ]) {
      fakeBrowser(extras);
      const { track, flush } = await import('@/lib/analytics/track');
      track({ name: 'share', props: { kind: 'case' } });
      flush();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(beacons).toHaveLength(0);
      vi.resetModules();
    }
  });
});
