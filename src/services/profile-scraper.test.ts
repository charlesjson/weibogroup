import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';
import type { ChatDatabase } from '../db/index.js';
import { createTestDatabase } from '../db/testing.js';
import { WeiboApiError } from '../weibo/api.js';
import { AccountSessionGovernor } from './collector/governor.js';
import { profileScrapeDelayMs, runGroupProfileSync, scrapeUserProfiles } from './profile-scraper.js';

describe('profile scraper failure handling', () => {
  let db: ChatDatabase;

  beforeEach(async () => {
    db = await createTestDatabase();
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
    governor.recordProbeResult(true);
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
      runGroupProfileSync(db, page as never, 'acc-prof', { id: 'grp-prof', name: 'Profile Group' }, governor),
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
});
