import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';
import type { ChatDatabase } from '../db/index.js';
import { createTestDatabase } from '../db/testing.js';
import { acquireHistoryCrawlerAccountLease } from './history-crawl-core.js';

describe('history crawler account lease', () => {
  let db: ChatDatabase;

  beforeEach(async () => {
    db = await createTestDatabase();
  });

  afterEach(async () => {
    await db.close();
  });

  test('refuses to run when the collector owns the account lease', async () => {
    await db.accounts.upsertAccount({ accountId: 'uid-1', configId: 'cfg-1', profileDir: '/tmp/uid-1' });
    assert.equal(await db.accounts.acquireAccountLease('cfg-1', 'collector', 60), true);

    await assert.rejects(
      () => acquireHistoryCrawlerAccountLease(db, { accountId: 'uid-1', leaseKey: 'cfg-1' }, 'simple'),
      /currently leased by the collector/,
    );
  });

  test('releases the acquired lease after the crawler finishes', async () => {
    await db.accounts.upsertAccount({ accountId: 'uid-2', configId: 'cfg-2', profileDir: '/tmp/uid-2' });

    const lease = await acquireHistoryCrawlerAccountLease(db, { accountId: 'uid-2', leaseKey: 'cfg-2' }, 'full');
    assert.equal(await db.accounts.acquireAccountLease('cfg-2', 'collector', 60), false);

    await lease.release();
    assert.equal(await db.accounts.acquireAccountLease('cfg-2', 'collector', 60), true);
  });
});
