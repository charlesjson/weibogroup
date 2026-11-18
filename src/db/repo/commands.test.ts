import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';
import type { ChatDatabase } from '../index.js';
import { createTestDatabase } from '../testing.js';
import { BOOTSTRAP_OWNER_ID } from '../ownership.js';

describe('Crawl commands repo', () => {
  let db: ChatDatabase;

  beforeEach(async () => {
    db = await createTestDatabase();
    for (const accountId of ['acc-cmd', 'other']) {
      await db.accounts.upsertAccount({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        accountId,
        profileDir: `/tmp/commands-${accountId}`,
      });
      await db.groups.upsertGroup(accountId, 'g1', `${accountId} group`);
    }
  });

  afterEach(async () => {
    await db.close();
  });

  test('claims pending commands for an account in FIFO order', async () => {
    const first = await db.commands.enqueueCommand({
      accountId: 'acc-cmd',
      groupId: 'g1',
      kind: 'sync-latest',
    });
    await db.commands.enqueueCommand({ accountId: 'other', groupId: 'g1', kind: 'sync-latest' });

    const claimed = await db.commands.claimDueCommand('acc-cmd', 'worker#cmd');

    assert.equal(claimed?.id, first.id);
    assert.equal(claimed?.status, 'running');
    assert.equal(claimed?.claimedBy, 'worker#cmd');
    assert.equal(await db.commands.claimDueCommand('acc-cmd', 'worker#cmd'), undefined);
  });

  test('coalesces duplicate active commands by account, group and kind', async () => {
    const first = await db.commands.enqueueCommand({
      accountId: 'acc-cmd',
      groupId: 'g1',
      kind: 'fetch-older',
      payloadJson: { count: 20 },
    });
    const second = await db.commands.enqueueCommand({
      accountId: 'acc-cmd',
      groupId: 'g1',
      kind: 'fetch-older',
      payloadJson: { count: 50 },
    });

    assert.equal(second.id, first.id);
    assert.deepEqual(second.payloadJson, { count: 20 });
  });

  test('expires stale pending commands before claim', async () => {
    const realNow = Date.now;
    Date.now = () => 1_700_000_000_000;
    try {
      const command = await db.commands.enqueueCommand({
        accountId: 'acc-cmd',
        groupId: 'g1',
        kind: 'sync-latest',
        ttlSeconds: 1,
      });
      Date.now = () => 1_700_000_002_000;

      assert.equal(await db.commands.claimDueCommand('acc-cmd', 'worker#cmd'), undefined);
      const expired = await db.commands.getCommand(command.id);
      assert.equal(expired?.status, 'expired');
    } finally {
      Date.now = realNow;
    }
  });

  test('expires stale running commands so viewer retries are not wedged', async () => {
    const realNow = Date.now;
    Date.now = () => 1_700_000_000_000;
    try {
      const first = await db.commands.enqueueCommand({
        accountId: 'acc-cmd',
        groupId: 'g1',
        kind: 'fetch-older',
        ttlSeconds: 1,
      });
      const claimed = await db.commands.claimDueCommand('acc-cmd', 'worker#cmd');
      assert.equal(claimed?.id, first.id);
      assert.equal(claimed?.status, 'running');

      Date.now = () => 1_700_000_002_000;
      assert.equal(await db.commands.expireStale(), 1);
      const expired = await db.commands.getCommand(first.id);
      assert.equal(expired?.status, 'expired');
      assert.match(expired?.error || '', /completed/);

      const second = await db.commands.enqueueCommand({
        accountId: 'acc-cmd',
        groupId: 'g1',
        kind: 'fetch-older',
        ttlSeconds: 1,
      });
      assert.notEqual(second.id, first.id);
      assert.equal(second.status, 'pending');
    } finally {
      Date.now = realNow;
    }
  });

  test('enqueue ignores stale active rows before coalescing', async () => {
    const realNow = Date.now;
    Date.now = () => 1_700_000_000_000;
    try {
      const first = await db.commands.enqueueCommand({
        accountId: 'acc-cmd',
        groupId: 'g1',
        kind: 'sync-latest',
        ttlSeconds: 1,
      });
      Date.now = () => 1_700_000_002_000;
      const second = await db.commands.enqueueCommand({
        accountId: 'acc-cmd',
        groupId: 'g1',
        kind: 'sync-latest',
        ttlSeconds: 1,
      });

      assert.notEqual(second.id, first.id);
      assert.equal((await db.commands.getCommand(first.id))?.status, 'expired');
    } finally {
      Date.now = realNow;
    }
  });
  test('late command completion cannot report success after its deadline', async () => {
    const realNow = Date.now;
    Date.now = () => 1_700_000_000_000;
    try {
      for (const outcome of ['success', 'failure'] as const) {
        const command = await db.commands.enqueueCommand({
          accountId: 'acc-cmd',
          groupId: 'g1',
          kind: 'fetch-older',
          ttlSeconds: 1,
        });
        await db.commands.claimDueCommand('acc-cmd', 'worker#late');
        Date.now = () => 1_700_000_002_000;
        const completed =
          outcome === 'success'
            ? await db.commands.completeCommand(command.id, 'worker#late', { fetched: 10 })
            : await db.commands.failCommand(command.id, 'worker#late', 'late provider error');
        assert.equal(completed?.status, 'expired');
        assert.equal(completed?.resultJson, undefined);
        assert.match(completed?.error ?? '', /expired/);
        Date.now = () => 1_700_000_000_000;
      }
    } finally {
      Date.now = realNow;
    }
  });

  test('timely completion retains JSON results and rejects a foreign worker', async () => {
    const command = await db.commands.enqueueCommand({
      accountId: 'acc-cmd',
      groupId: 'g1',
      kind: 'fetch-older',
      ttlSeconds: 60,
    });
    await db.commands.claimDueCommand('acc-cmd', 'worker#owner');
    assert.equal((await db.commands.completeCommand(command.id, 'worker#other', {}))?.status, 'running');
    const payload = { fetched: 10, text: '中文 "quoted"', rows: [1, null, false] };
    const completed = await db.commands.completeCommand(command.id, 'worker#owner', payload);
    assert.equal(completed?.status, 'succeeded');
    assert.deepEqual(completed?.resultJson, payload);
    assert.equal(completed?.error, undefined);
    await db.commands.failCommand(command.id, 'worker#owner', 'late failure');
    assert.equal((await db.commands.getCommand(command.id))?.status, 'succeeded');
  });
});
