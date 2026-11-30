import { BOOTSTRAP_OWNER_ID } from '../../db/ownership.js';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import type { ChatDatabase } from '../../db/index.js';
import { createTestDatabase } from '../../db/testing.js';
import { acquireOnboardingProfileSwapLease, installOnboardingProfileDirectory } from './onboarding.js';

describe('onboarding profile swap lease guard', () => {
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

  test('locks a new UID before its first profile directory is installed', async () => {
    const lease: Awaited<ReturnType<typeof acquireOnboardingProfileSwapLease>> =
      await acquireOnboardingProfileSwapLease(db, 'uid-new', 1);
    assert.equal(lease.leaseKey, 'uid-new');
    await assert.rejects(
      () => acquireOnboardingProfileSwapLease(db, 'uid-new', 2),
      /currently holds the account lease/,
    );
    await lease.release();
  });

  test('refuses to replace an account profile while a collector lease is held', async () => {
    const finalDir: string = join(tempRoot, 'uid-busy');
    await mkdir(finalDir);
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId: 'uid-busy',
      configId: 'cfg-busy',
      profileDir: finalDir,
    });
    assert.equal(await db.accounts.acquireAccountLease('cfg-busy', 'collector', 60), true);

    await assert.rejects(
      () => acquireOnboardingProfileSwapLease(db, 'uid-busy', 2),
      /currently holds the account lease/,
    );
  });

  test('holds and releases the existing account lease while replacing an idle profile', async () => {
    const finalDir: string = join(tempRoot, 'uid-idle');
    await mkdir(finalDir);
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId: 'uid-idle',
      configId: 'cfg-idle',
      profileDir: finalDir,
    });

    const lease: Awaited<ReturnType<typeof acquireOnboardingProfileSwapLease>> =
      await acquireOnboardingProfileSwapLease(db, 'uid-idle', 3);
    assert.ok(lease);
    assert.equal(lease.leaseKey, 'cfg-idle');
    assert.equal(await db.accounts.acquireAccountLease('cfg-idle', 'collector', 60), false);

    await lease.release();
    assert.equal(await db.accounts.acquireAccountLease('cfg-idle', 'collector', 60), true);
  });
});

describe('installOnboardingProfileDirectory atomic swap', () => {
  let tempRoot: string;

  beforeEach(async () => {
    tempRoot = await mkdtemp(join(tmpdir(), 'weibogroup-onboarding-swap-'));
  });

  afterEach(async () => {
    await rm(tempRoot, { recursive: true, force: true });
  });

  test('restores the previous profile directory when DB commit fails', async () => {
    const finalDir: string = join(tempRoot, 'uid-existing');
    const tempDir: string = join(tempRoot, 'onboard-1');
    await mkdir(finalDir);
    await mkdir(tempDir);
    await writeFile(join(finalDir, 'marker.txt'), 'old-session');
    await writeFile(join(tempDir, 'marker.txt'), 'new-session');

    await assert.rejects(
      () =>
        installOnboardingProfileDirectory({
          tempDir,
          finalDir,
          profilesRootDir: tempRoot,
          commit: async () => {
            throw new Error('db upsert failed');
          },
        }),
      /db upsert failed/,
    );

    assert.equal(await readFile(join(finalDir, 'marker.txt'), 'utf8'), 'old-session');
  });

  test('replaces the previous profile directory and removes backup on success', async () => {
    const finalDir: string = join(tempRoot, 'uid-replace');
    const tempDir: string = join(tempRoot, 'onboard-2');
    await mkdir(finalDir);
    await mkdir(tempDir);
    await writeFile(join(finalDir, 'marker.txt'), 'old-session');
    await writeFile(join(tempDir, 'marker.txt'), 'new-session');

    await installOnboardingProfileDirectory({
      tempDir,
      finalDir,
      profilesRootDir: tempRoot,
      commit: async () => undefined,
    });

    assert.equal(await readFile(join(finalDir, 'marker.txt'), 'utf8'), 'new-session');
  });
});
