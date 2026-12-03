import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { Pool } from 'pg';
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

  test('a thousand-member roster fits its deadline with per-query database latency', async (t) => {
    const members: { uid: string; screen_name: string }[] = Array.from({ length: 1000 }, (_, index) => ({
      uid: `roster-${index}`,
      screen_name: `Member ${index}`,
    }));
    const page: { evaluate(): Promise<{ ok: boolean; status: number; statusText: string; text: string }> } = {
      async evaluate() {
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          text: JSON.stringify({
            member_count: members.length,
            member_infos: members,
            members: members.map((member) => member.uid),
          }),
        };
      },
    };
    const pool: Pool = (db as unknown as { pool: Pool }).pool;
    const query: typeof pool.query = pool.query;
    let queries: number = 0;
    t.mock.method(pool, 'query', async function (this: Pool, ...args: unknown[]) {
      queries++;
      await delay(2);
      return Reflect.apply(query, this, args);
    });
    let outcome: Awaited<ReturnType<typeof runProfileSyncBatch>> | undefined;
    await assert.doesNotReject(async () => {
      outcome = await runProfileSyncBatch(
        db,
        page as never,
        'acc-prof',
        { id: 'grp-prof', name: 'Large group' },
        { phase: 'members', uids: [], index: 0 },
        undefined,
        { deadlineMs: 1000, shouldCancel: async () => false },
      );
    });
    assert.equal(outcome?.next?.phase, 'scrape');
    assert.equal(outcome?.next?.uids.length, 1000);
    assert.ok(queries < 100, `roster required ${queries} database round trips`);
    assert.equal(await db.users.getGroupMemberCount('acc-prof', 'grp-prof'), 1000);
  });

  test('roster batches preserve full profiles and their scrape age, deduplicate UIDs and enroll bare members', async () => {
    await db.users.upsertUserProfile({
      uid: 'old-profile',
      screenName: 'Old name',
      description: 'Keep biography',
      rawJson: { user: { id: 'old-profile' } },
    });
    await db.users.upsertUserProfile({
      uid: 'fresh-profile',
      screenName: 'Fresh',
      rawJson: { user: { id: 'fresh-profile' } },
    });
    const pool: Pool = (db as unknown as { pool: Pool }).pool;
    await pool.query("UPDATE user_profiles SET scraped_at=1 WHERE uid='old-profile'");
    const page: { evaluate(): Promise<{ ok: boolean; status: number; statusText: string; text: string }> } = {
      async evaluate() {
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          text: JSON.stringify({
            member_count: 4,
            member_infos: [
              { uid: 'old-profile', screen_name: 'Updated name' },
              { uid: 'old-profile', level: 12 },
              { uid: 'fresh-profile', screen_name: 'Fresh' },
              { uid: 'seed-profile', screen_name: 'Seed' },
            ],
            members: ['old-profile', 'fresh-profile', 'seed-profile', 'bare-member', 'bare-member'],
          }),
        };
      },
    };

    const outcome: Awaited<ReturnType<typeof runProfileSyncBatch>> = await runProfileSyncBatch(
      db,
      page as never,
      'acc-prof',
      { id: 'grp-prof', name: 'Profile group' },
      { phase: 'members', uids: [], index: 0 },
    );
    assert.equal(await db.users.getGroupMemberCount('acc-prof', 'grp-prof'), 4);
    const old: Record<string, unknown> | undefined = await db.users.getUserProfile('old-profile');
    assert.equal(old?.screenName, 'Updated name');
    assert.equal(old?.description, 'Keep biography');
    assert.equal(old?.weiboLevel, 12);
    assert.equal(old?.scrapedAt, 1);
    const stored = await pool.query<{ uid: string; raw_json: unknown }>(
      "SELECT uid,raw_json FROM user_profiles WHERE uid IN ('old-profile','seed-profile')",
    );
    assert.deepEqual(stored.rows.find((row) => row.uid === 'old-profile')?.raw_json, {
      user: { id: 'old-profile' },
    });
    assert.equal(stored.rows.find((row) => row.uid === 'seed-profile')?.raw_json, null);
    assert.equal(await db.users.getUserProfile('bare-member'), undefined);
    assert.deepEqual(new Set(outcome.next?.uids), new Set(['old-profile', 'seed-profile', 'bare-member']));
  });

  test('canceling between roster writes stops further writes and a retry completes safely', async () => {
    const members: { uid: string; screen_name: string }[] = Array.from({ length: 250 }, (_, index) => ({
      uid: `cancel-${index}`,
      screen_name: `Member ${index}`,
    }));
    const page: { evaluate(): Promise<{ ok: boolean; status: number; statusText: string; text: string }> } = {
      async evaluate() {
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          text: JSON.stringify({
            member_count: members.length,
            member_infos: members,
            members: members.map((member) => member.uid),
          }),
        };
      },
    };
    let checks: number = 0;
    const outcome: Awaited<ReturnType<typeof runProfileSyncBatch>> = await runProfileSyncBatch(
      db,
      page as never,
      'acc-prof',
      { id: 'grp-prof', name: 'Profile group' },
      { phase: 'members', uids: [], index: 0 },
      undefined,
      { shouldCancel: async () => ++checks >= 4 },
    );
    assert.equal(outcome.canceled, true);
    assert.equal(await db.users.getGroupMemberCount('acc-prof', 'grp-prof'), 100);
    assert.equal(await db.users.getUserProfile('cancel-0'), undefined);

    const retried: Awaited<ReturnType<typeof runProfileSyncBatch>> = await runProfileSyncBatch(
      db,
      page as never,
      'acc-prof',
      { id: 'grp-prof', name: 'Profile group' },
      { phase: 'members', uids: [], index: 0 },
    );
    assert.equal(retried.next?.uids.length, 250);
    assert.equal(await db.users.getGroupMemberCount('acc-prof', 'grp-prof'), 250);
  });

  test('transient profile endpoint failures do not mark users as banned or deleted', async () => {
    await db.users.upsertGroupMember('acc-prof', 'grp-prof', 'u-transient');
    const page: { evaluate(fn: (uid: string) => Promise<unknown>, uid: string): Promise<unknown> } = {
      async evaluate(fn: (uid: string) => Promise<unknown>, uid: string) {
        const originalFetch: typeof fetch = globalThis.fetch;
        globalThis.fetch = async () => new Response('<html>risk control</html>', { status: 200 }) as never;
        try {
          return await fn(uid);
        } finally {
          globalThis.fetch = originalFetch;
        }
      },
    };

    const result: Awaited<ReturnType<typeof scrapeUserProfiles>> = await scrapeUserProfiles(
      db,
      page as never,
      ['u-transient'],
    );

    assert.deepEqual(result, { total: 1, updated: 0, failed: 1, skipped: 0 });
    assert.equal(await db.users.getUserProfile('u-transient'), undefined);
    assert.deepEqual(await db.users.listUidsNeedingProfileScrape('acc-prof', 'grp-prof', Date.now()), [
      'u-transient',
    ]);
  });

  test('degraded sessions double the per-member profile pacing floor', () => {
    const governor: AccountSessionGovernor = new AccountSessionGovernor({ mode: 'enforce' });
    assert.equal(profileScrapeDelayMs(governor), 350);
    governor.recordOutcome('job', 'auth');
    governor.recordProbeSuccess();
    assert.equal(profileScrapeDelayMs(governor), 700);
  });

  test('governed profile scraping propagates risk-control failures to the job boundary', async () => {
    const page: { evaluate(fn: (uid: string) => Promise<unknown>, uid: string): Promise<unknown> } = {
      async evaluate(fn: (uid: string) => Promise<unknown>, uid: string) {
        const originalFetch: typeof fetch = globalThis.fetch;
        globalThis.fetch = async () => new Response('<html>安全验证</html>', { status: 200 }) as never;
        try {
          return await fn(uid);
        } finally {
          globalThis.fetch = originalFetch;
        }
      },
    };
    const governor: AccountSessionGovernor = new AccountSessionGovernor({ mode: 'observe' });

    await assert.rejects(
      scrapeUserProfiles(db, page as never, ['u-risk'], undefined, governor),
      (error: unknown) => error instanceof WeiboApiError && error.code === 'risk-control',
    );
    assert.equal(governor.sessionStatus, 'degraded');
  });

  test('governed member-list auth failures propagate to the job boundary', async () => {
    const page: { evaluate(): Promise<{ ok: boolean; status: number; statusText: string; text: string }> } = {
      async evaluate() {
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          text: JSON.stringify({ error: 'login required', error_code: 100002 }),
        };
      },
    };
    const governor: AccountSessionGovernor = new AccountSessionGovernor({ mode: 'observe' });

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
    const page: { evaluate(fn: (uid: string) => Promise<unknown>, uid: string): Promise<unknown> } = {
      async evaluate(fn: (uid: string) => Promise<unknown>, uid: string) {
        const originalFetch: typeof fetch = globalThis.fetch;
        globalThis.fetch = async () =>
          new Response(JSON.stringify({ ok: 0, msg: '用户不存在' }), { status: 200 }) as never;
        try {
          return await fn(uid);
        } finally {
          globalThis.fetch = originalFetch;
        }
      },
    };

    const result: Awaited<ReturnType<typeof scrapeUserProfiles>> = await scrapeUserProfiles(
      db,
      page as never,
      ['u-deleted'],
    );

    assert.deepEqual(result, { total: 1, updated: 0, failed: 0, skipped: 1 });
    assert.deepEqual(await db.users.listUidsNeedingProfileScrape('acc-prof', 'grp-prof', Date.now()), []);
  });

  test('a profile fetch that never resolves is aborted by its hard deadline', async () => {
    let aborts: number = 0;
    const page: { evaluate(fn: (arg: unknown) => Promise<unknown>, arg: unknown): Promise<unknown> } = {
      async evaluate(fn: (arg: unknown) => Promise<unknown>, arg: unknown) {
        const originalFetch: typeof fetch = globalThis.fetch;
        globalThis.fetch = (async (_input: unknown, init?: RequestInit) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener(
              'abort',
              () => {
                aborts += 1;
                const error: Error = new Error('aborted');
                error.name = 'AbortError';
                reject(error);
              },
              { once: true },
            );
          })) as typeof fetch;
        try {
          return await fn(arg);
        } finally {
          globalThis.fetch = originalFetch;
        }
      },
    };

    const startedAt: number = Date.now();
    const result: Awaited<ReturnType<typeof scrapeUserProfiles>> = await scrapeUserProfiles(
      db,
      page as never,
      ['u-hung'],
      undefined,
      undefined,
      {
        fetchTimeoutMs: 20,
      },
    );

    assert.deepEqual(result, { total: 1, updated: 0, failed: 1, skipped: 0 });
    assert.ok(aborts >= 1);
    assert.ok(Date.now() - startedAt < 1_000, 'abort must bound the hung fetch');
  });

  test('a timed-out batch never closes a borrowed account API reader', async () => {
    let closes = 0;
    const reader = {
      close: async () => {
        closes++;
      },
      get: async () => new Promise<never>(() => {}),
    };
    await assert.rejects(
      runProfileSyncBatch(
        db,
        reader,
        'acc-prof',
        { id: 'grp-prof', name: 'Group' },
        { phase: 'scrape', uids: ['123'], index: 0 },
        undefined,
        { deadlineMs: 30, shouldCancel: async () => false },
      ),
      /deadline|timed out/i,
    );
    assert.equal(closes, 0);
  });

  test('a profile batch closes a page whose navigation exceeds the lease-safe deadline', async () => {
    let closeCalls: number = 0;
    const profilePage: { goto(): Promise<never>; waitForTimeout(): Promise<void>; close(): Promise<void> } = {
      async goto() {
        return new Promise<never>(() => undefined);
      },
      async waitForTimeout() {},
      async close() {
        closeCalls += 1;
      },
    };
    const page: {
      context(): {
        newPage(): Promise<{
          goto(): Promise<never>;
          waitForTimeout(): Promise<void>;
          close(): Promise<void>;
        }>;
      };
    } = {
      context() {
        return {
          async newPage() {
            return profilePage;
          },
        };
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
    let closed: boolean = false;
    const profilePage: {
      goto(): Promise<void>;
      waitForTimeout(): Promise<void>;
      close(): Promise<void>;
      evaluate(fn: (arg: unknown) => Promise<unknown>, arg: unknown): Promise<unknown>;
    } = {
      async goto() {},
      async waitForTimeout() {},
      async close() {
        closed = true;
      },
      async evaluate(fn: (arg: unknown) => Promise<unknown>, arg: unknown) {
        if (closed) throw new Error('page closed');
        const originalFetch: typeof fetch = globalThis.fetch;
        globalThis.fetch = (async (input: RequestInfo | URL) => {
          const url: string = String(input);
          const body:
            | { ok: number; data: { user: { screen_name: string } } }
            | { ok: number; data: { user?: undefined } } = url.includes('/ajax/profile/info')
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
    const page: { context(): { newPage(): Promise<typeof profilePage> } } = {
      context() {
        return {
          async newPage() {
            return profilePage;
          },
        };
      },
    };

    const outcome: Awaited<ReturnType<typeof runProfileSyncBatch>> = await runProfileSyncBatch(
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
    const page: { evaluate(fn: (arg: unknown) => Promise<unknown>, arg: unknown): Promise<unknown> } = {
      async evaluate(fn: (arg: unknown) => Promise<unknown>, arg: unknown) {
        const originalFetch: typeof fetch = globalThis.fetch;
        globalThis.fetch = (async (_input: unknown, init?: RequestInit) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener(
              'abort',
              () => {
                const error: Error = new Error('aborted');
                error.name = 'AbortError';
                reject(error);
              },
              { once: true },
            );
          })) as typeof fetch;
        try {
          return await fn(arg);
        } finally {
          globalThis.fetch = originalFetch;
        }
      },
    };
    const governor: AccountSessionGovernor = new AccountSessionGovernor({ mode: 'observe' });

    await assert.rejects(
      scrapeUserProfiles(db, page as never, ['u-timeout'], undefined, governor, { fetchTimeoutMs: 20 }),
      (error: unknown) => error instanceof WeiboApiError && error.code === 'timeout',
    );
  });

  test('a malformed profile body only fails that UID and does not abort the batch', async () => {
    const page: { evaluate(fn: (arg: unknown) => Promise<unknown>, arg: unknown): Promise<unknown> } = {
      async evaluate(fn: (arg: unknown) => Promise<unknown>, arg: unknown) {
        const originalFetch: typeof fetch = globalThis.fetch;
        globalThis.fetch = async (input: RequestInfo | URL) => {
          const url: string = String(input);
          if (url.includes('uid=u-malformed'))
            return new Response('<html>challenge</html>', { status: 200 }) as never;
          if (url.includes('/ajax/profile/info')) {
            return new Response(
              JSON.stringify({
                ok: 1,
                data: {
                  user: {
                    id: 42,
                    screen_name: 'Recovered user',
                    avatar_large: 'https://img.example/avatar.jpg',
                    gender: 'f',
                  },
                },
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            ) as never;
          }
          return new Response(JSON.stringify({ ok: 1, data: {} }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }) as never;
        };
        try {
          return await fn(arg);
        } finally {
          globalThis.fetch = originalFetch;
        }
      },
    };
    const governor: AccountSessionGovernor = new AccountSessionGovernor({ mode: 'observe' });

    const result: Awaited<ReturnType<typeof scrapeUserProfiles>> = await scrapeUserProfiles(
      db,
      page as never,
      ['u-malformed', 'u-valid'],
      undefined,
      governor,
    );

    assert.deepEqual(result, { total: 2, updated: 1, failed: 1, skipped: 0 });
    assert.equal((await db.users.getUserProfile('u-valid'))?.screenName, 'Recovered user');
  });
});
