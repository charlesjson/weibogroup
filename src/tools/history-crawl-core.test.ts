import { BOOTSTRAP_OWNER_ID } from '../db/ownership.js';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';
import type { ChatDatabase } from '../db/index.js';
import { createTestDatabase } from '../db/testing.js';
import {
  acquireHistoryCrawlerAccountLease,
  historyCrawlerPageSize,
  startAccountLeaseHeartbeat,
} from './history-crawl-core.js';

test('history crawler rejects page sizes above the upstream limit', () => {
  assert.equal(historyCrawlerPageSize('simple', 100, 20), 20);
  assert.equal(historyCrawlerPageSize('full', 50, 20), 50);
  assert.throws(() => historyCrawlerPageSize('full', 51, 20), /page-size must be an integer from 1 to 50/);
});

test('lease heartbeat renews periodically and signals lease loss on steal or TTL timeout', async () => {
  let renewals: number = 0;
  let lostReason: string | undefined;
  let fakeNow: number = 0;

  const heartbeat: ReturnType<typeof startAccountLeaseHeartbeat> = startAccountLeaseHeartbeat(
    {
      leaseKey: 'cfg-hb',
      ttlSeconds: 1,
      renew: async () => {
        renewals += 1;
        if (renewals === 1) return true;
        return false;
      },
    },
    {
      intervalMs: 15,
      now: () => fakeNow,
      onLeaseLost: (reason) => {
        lostReason = reason;
      },
    },
  );
  try {
    for (let i: number = 0; i < 40 && !lostReason; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(renewals, 2);
    assert.equal(heartbeat.isLeaseHeld(), false);
    assert.match(lostReason ?? '', /claimed by another worker/);
  } finally {
    await heartbeat.stop();
  }

  let errorLostReason: string | undefined;
  const errorHeartbeat: ReturnType<typeof startAccountLeaseHeartbeat> = startAccountLeaseHeartbeat(
    {
      leaseKey: 'cfg-err',
      ttlSeconds: 1,
      renew: async () => {
        fakeNow += 1_500;
        throw new Error('pg unavailable');
      },
    },
    {
      intervalMs: 15,
      now: () => fakeNow,
      onLeaseLost: (reason) => {
        errorLostReason = reason;
      },
    },
  );
  try {
    for (let i: number = 0; i < 40 && !errorLostReason; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(errorHeartbeat.isLeaseHeld(), false);
    assert.match(errorLostReason ?? '', /failed past TTL/);
  } finally {
    await errorHeartbeat.stop();
  }
});

describe('history crawler account lease', () => {
  let db: ChatDatabase;

  beforeEach(async () => {
    db = await createTestDatabase();
  });

  afterEach(async () => {
    await db.close();
  });

  test('refuses to run when the collector owns the account lease', async () => {
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId: 'uid-1',
      configId: 'cfg-1',
      profileDir: '/tmp/uid-1',
    });
    assert.equal(await db.accounts.acquireAccountLease('cfg-1', 'collector', 60), true);

    await assert.rejects(
      () => acquireHistoryCrawlerAccountLease(db, { accountId: 'uid-1', leaseKey: 'cfg-1' }, 'simple'),
      /currently leased by the collector/,
    );
  });

  test('releases the acquired lease after the crawler finishes', async () => {
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId: 'uid-2',
      configId: 'cfg-2',
      profileDir: '/tmp/uid-2',
    });

    const lease: Awaited<ReturnType<typeof acquireHistoryCrawlerAccountLease>> =
      await acquireHistoryCrawlerAccountLease(db, { accountId: 'uid-2', leaseKey: 'cfg-2' }, 'full');
    assert.equal(await db.accounts.acquireAccountLease('cfg-2', 'collector', 60), false);

    await lease.release();
    assert.equal(await db.accounts.acquireAccountLease('cfg-2', 'collector', 60), true);
  });
});
