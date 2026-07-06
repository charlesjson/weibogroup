import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';
import type { ChatDatabase } from '../db/index.js';
import { createTestDatabase } from '../db/testing.js';
import { scrapeUserProfiles } from './profile-scraper.js';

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
