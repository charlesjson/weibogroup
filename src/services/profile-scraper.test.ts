import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';
import type { ChatDatabase } from '../db/index.js';
import { createTestDatabase } from '../db/testing.js';
import { BOOTSTRAP_OWNER_ID } from '../db/ownership.js';
import { WeiboApiError } from '../weibo/api.js';
import { AccountSessionGovernor } from './collector/governor.js';
import { profileScrapeDelayMs, runProfileSyncBatch, scrapeUserProfiles } from './profile-scraper.js';

describe('profile scraper failure handling', () => {
  let db: ChatDatabase;

  beforeEach(async () => {
    db = await createTestDatabase();
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId: 'acc-prof',
      profileDir: '/tmp/profile-scraper-acc-prof',
    });
    await db.groups.upsertGroup('acc-prof', 'grp-prof', 'Profile Group');
  });

  afterEach(async () => {
    await db.close();
  });

  test('transient profile endpoint failures do not mark users as banned or deleted', async () => {
    await db.users.upsertGroupMember('acc-prof', 'grp-prof', 'u-transient');
    const page = {
      async evaluate(fn: (uid: string) => Promise<unknown>, uid: string) {
        const originalFetch = globalThis.fetch;
        globalThis.fetch = async () => new Response('<html>risk control</html>', { status: 200 }) as never;
        try {
          return await fn(uid);
        } finally {
          globalThis.fetch = originalFetch;
        }
      },
    };

    const result = await scrapeUserProfiles(db, page as never, ['u-transient']);

    assert.deepEqual(result, { total: 1, updated: 0, failed: 1, skipped: 0 });
    assert.equal(await db.users.getUserProfile('u-transient'), undefined);
    assert.deepEqual(await db.users.listUidsNeedingProfileScrape('acc-prof', 'grp-prof', Date.now()), ['u-transient']);
  });

  test('degraded sessions double the per-member profile pacing floor', () => {
    const governor = new AccountSessionGovernor({ mode: 'enforce' });
    assert.equal(profileScrapeDelayMs(governor), 350);
    governor.recordOutcome('job', 'auth');
    governor.recordProbeSuccess();
    assert.equal(profileScrapeDelayMs(governor), 700);
  });

  test('governed profile scraping propagates risk-control failures to the job boundary', async () => {
    const page = {
      async evaluate(fn: (uid: string) => Promise<unknown>, uid: string) {
        const originalFetch = globalThis.fetch;
        globalThis.fetch = async () => new Response('<html>安全验证</html>', { status: 200 }) as never;
        try {
          return await fn(uid);
        } finally {
          globalThis.fetch = originalFetch;
        }
      },
    };
    const governor = new AccountSessionGovernor({ mode: 'observe' });

    await assert.rejects(
      scrapeUserProfiles(db, page as never, ['u-risk'], undefined, governor),
      (error: unknown) => error instanceof WeiboApiError && error.code === 'risk-control',
    );
    assert.equal(governor.sessionStatus, 'degraded');
  });

  test('governed member-list auth failures propagate to the job boundary', async () => {
    const page = {
      async evaluate() {
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          text: JSON.stringify({ error: 'login required', error_code: 100002 }),
        };
      },
    };
    const governor = new AccountSessionGovernor({ mode: 'observe' });

    await assert.rejects(
      runProfileSyncBatch(
        db,
        page as never,
        'acc-prof',
        { id: 'grp-prof', name: 'Profile Group' },
        { phase: 'members', uids: [], index: 0 },
        governor,
      ),
      (error: unknown) => error instanceof WeiboApiError && error.code === 'auth',
    );
    assert.equal(governor.sessionStatus, 'degraded');
  });

  test('explicit not-found profile responses still write the no-retry sentinel', async () => {
    await db.users.upsertGroupMember('acc-prof', 'grp-prof', 'u-deleted');
    const page = {
      async evaluate(fn: (uid: string) => Promise<unknown>, uid: string) {
        const originalFetch = globalThis.fetch;
        globalThis.fetch = async () => new Response(
          JSON.stringify({ ok: 0, msg: '用户不存在' }),
          { status: 200 },
        ) as never;
        try {
          return await fn(uid);
        } finally {
          globalThis.fetch = originalFetch;
        }
      },
    };

    const result = await scrapeUserProfiles(db, page as never, ['u-deleted']);

    assert.deepEqual(result, { total: 1, updated: 0, failed: 0, skipped: 1 });
    assert.deepEqual(await db.users.listUidsNeedingProfileScrape('acc-prof', 'grp-prof', Date.now()), []);
  });

  test('a profile fetch that never resolves is aborted by its hard deadline', async () => {
    let aborts = 0;
    const page = {
      async evaluate(fn: (arg: unknown) => Promise<unknown>, arg: unknown) {
        const originalFetch = globalThis.fetch;
        globalThis.fetch = (async (_input: unknown, init?: RequestInit) => new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            aborts += 1;
            const error = new Error('aborted');
            error.name = 'AbortError';
            reject(error);
          }, { once: true });
        })) as typeof fetch;
        try {
          return await fn(arg);
        } finally {
          globalThis.fetch = originalFetch;
        }
      },
    };

    const startedAt = Date.now();
    const result = await scrapeUserProfiles(
      db,
      page as never,
      ['u-hung'],
      undefined,
      undefined,
      { fetchTimeoutMs: 20 },
    );

    assert.deepEqual(result, { total: 1, updated: 0, failed: 1, skipped: 0 });
    assert.ok(aborts >= 1);
    assert.ok(Date.now() - startedAt < 1_000, 'abort must bound the hung fetch');
  });

  test('a profile batch closes a page whose navigation exceeds the lease-safe deadline', async () => {
    let closeCalls = 0;
    const profilePage = {
      async goto() {
        return new Promise<never>(() => undefined);
      },
      async waitForTimeout() {},
      async close() {
        closeCalls += 1;
      },
    };
    const page = {
      context() {
        return { async newPage() { return profilePage; } };
      },
    };

    await assert.rejects(
      runProfileSyncBatch(
        db,
        page as never,
        'acc-prof',
        { id: 'grp-prof', name: 'Profile Group' },
        { phase: 'scrape', uids: ['u-hung'], index: 0 },
        undefined,
        { deadlineMs: 20, shouldCancel: async () => false },
      ),
      /profile scrape batch exceeded 20ms deadline/,
    );
    assert.ok(closeCalls >= 1, 'deadline must close the dedicated profile page');
  });

  test('a timed-out batch persists the completed prefix for the next quantum', async () => {
    let closed = false;
    const profilePage = {
      async goto() {},
      async waitForTimeout() {},
      async close() { closed = true; },
      async evaluate(fn: (arg: unknown) => Promise<unknown>, arg: unknown) {
        if (closed) throw new Error('page closed');
        const originalFetch = globalThis.fetch;
        globalThis.fetch = (async (input: RequestInfo | URL) => {
          const url = String(input);
          const body = url.includes('/ajax/profile/info')
            ? { ok: 1, data: { user: { screen_name: 'User One' } } }
            : { ok: 1, data: {} };
          return new Response(JSON.stringify(body), { status: 200 });
        }) as typeof fetch;
        try {
          return await fn(arg);
        } finally {
          globalThis.fetch = originalFetch;
        }
      },
    };
    const page = {
      context() {
        return { async newPage() { return profilePage; } };
      },
    };

    const outcome = await runProfileSyncBatch(
      db,
      page as never,
      'acc-prof',
      { id: 'grp-prof', name: 'Profile Group' },
      { phase: 'scrape', uids: ['u1', 'u2'], index: 0 },
      undefined,
      { deadlineMs: 20, shouldCancel: async () => false },
    );

    assert.equal(outcome.done, false);
    assert.equal(outcome.next?.index, 1);
    assert.equal((await db.users.getUserProfile('u1'))?.screenName, 'User One');
  });

  test('governed profile timeouts propagate to the durable job retry boundary', async () => {
    const page = {
      async evaluate(fn: (arg: unknown) => Promise<unknown>, arg: unknown) {
        const originalFetch = globalThis.fetch;
        globalThis.fetch = (async (_input: unknown, init?: RequestInit) => new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const error = new Error('aborted');
            error.name = 'AbortError';
            reject(error);
          }, { once: true });
        })) as typeof fetch;
        try {
          return await fn(arg);
        } finally {
          globalThis.fetch = originalFetch;
        }
      },
    };
    const governor = new AccountSessionGovernor({ mode: 'observe' });

    await assert.rejects(
      scrapeUserProfiles(db, page as never, ['u-timeout'], undefined, governor, { fetchTimeoutMs: 20 }),
      (error: unknown) => error instanceof WeiboApiError && error.code === 'timeout',
    );
  });

  test('a malformed profile body only fails that UID and does not abort the batch', async () => {
    const page = {
      async evaluate(fn: (arg: unknown) => Promise<unknown>, arg: unknown) {
        const originalFetch = globalThis.fetch;
        globalThis.fetch = async (input: RequestInfo | URL) => {
          const url = String(input);
          if (url.includes('uid=u-malformed')) return new Response('<html>challenge</html>', { status: 200 }) as never;
          if (url.includes('/ajax/profile/info')) {
            return new Response(JSON.stringify({ ok: 1, data: { user: {
              id: 42, screen_name: 'Recovered user', avatar_large: 'https://img.example/avatar.jpg', gender: 'f',
            } } }), { status: 200, headers: { 'content-type': 'application/json' } }) as never;
          }
          return new Response(JSON.stringify({ ok: 1, data: {} }), { status: 200, headers: { 'content-type': 'application/json' } }) as never;
        };
        try {
          return await fn(arg);
        } finally {
          globalThis.fetch = originalFetch;
        }
      },
    };
    const governor = new AccountSessionGovernor({ mode: 'observe' });

    const result = await scrapeUserProfiles(db, page as never, ['u-malformed', 'u-valid'], undefined, governor);

    assert.deepEqual(result, { total: 2, updated: 1, failed: 1, skipped: 0 });
    assert.equal((await db.users.getUserProfile('u-valid'))?.screenName, 'Recovered user');
  });
});
