import { BOOTSTRAP_OWNER_ID } from '../../db/ownership.js';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import type { ChatDatabase } from '../../db/index.js';
import { createTestDatabase } from '../../db/testing.js';
import { acquireLoginLease } from './onboarding.js';

describe('onboarding session lease guard', () => {
  let db: ChatDatabase;
  let tempRoot: string;

  beforeEach(async () => {
    db = await createTestDatabase();
    tempRoot = await mkdtemp(join(tmpdir(), 'weibogroup-onboarding-'));
  });

  afterEach(async () => {
    await db.close();
    await rm(tempRoot, { recursive: true, force: true });
  });

  test('locks a new UID before its first session is installed', async () => {
    const lease: Awaited<ReturnType<typeof acquireLoginLease>> = await acquireLoginLease(db, 'uid-new', 1);
    assert.equal(lease.leaseKey, 'uid-new');
    await assert.rejects(() => acquireLoginLease(db, 'uid-new', 2), /currently holds the account lease/);
    await lease.release();
  });

  test('refuses to replace an account session while a collector lease is held', async () => {
    const finalDir: string = join(tempRoot, 'uid-busy');
    await mkdir(finalDir);
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId: 'uid-busy',
      configId: 'cfg-busy',
      profileDir: finalDir,
    });
    assert.equal(await db.accounts.acquireAccountLease('cfg-busy', 'collector', 60), true);

    await assert.rejects(() => acquireLoginLease(db, 'uid-busy', 2), /currently holds the account lease/);
  });

  test('holds and releases the existing account lease while replacing an idle session', async () => {
    const finalDir: string = join(tempRoot, 'uid-idle');
    await mkdir(finalDir);
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId: 'uid-idle',
      configId: 'cfg-idle',
      profileDir: finalDir,
    });

    const lease: Awaited<ReturnType<typeof acquireLoginLease>> = await acquireLoginLease(db, 'uid-idle', 3);
    assert.ok(lease);
    assert.equal(lease.leaseKey, 'cfg-idle');
    assert.equal(await db.accounts.acquireAccountLease('cfg-idle', 'collector', 60), false);

    await lease.release();
    assert.equal(await db.accounts.acquireAccountLease('cfg-idle', 'collector', 60), true);
  });
});
