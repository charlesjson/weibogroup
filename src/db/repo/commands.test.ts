import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';
import type { ChatDatabase } from '../index.js';
import { createTestDatabase } from '../testing.js';
import { BOOTSTRAP_OWNER_ID } from '../ownership.js';
import type { CrawlCommandRecord } from '../types.js';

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
    const first: Awaited<ReturnType<typeof db.commands.enqueueCommand>> = await db.commands.enqueueCommand({
      accountId: 'acc-cmd',
      groupId: 'g1',
      kind: 'sync-latest',
    });
    await db.commands.enqueueCommand({ accountId: 'other', groupId: 'g1', kind: 'sync-latest' });

    const claimed: Awaited<ReturnType<typeof db.commands.claimDueCommand>> =
      await db.commands.claimDueCommand('acc-cmd', 'worker#cmd');

    assert.equal(claimed?.id, first.id);
    assert.equal(claimed?.status, 'running');
    assert.equal(claimed?.claimedBy, 'worker#cmd');
    assert.equal(await db.commands.claimDueCommand('acc-cmd', 'worker#cmd'), undefined);
  });

  test('coalesces duplicate active commands by account, group and kind', async () => {
    const first: Awaited<ReturnType<typeof db.commands.enqueueCommand>> = await db.commands.enqueueCommand({
      accountId: 'acc-cmd',
      groupId: 'g1',
      kind: 'fetch-older',
      payloadJson: { count: 20 },
    });
    const second: Awaited<ReturnType<typeof db.commands.enqueueCommand>> = await db.commands.enqueueCommand({
      accountId: 'acc-cmd',
      groupId: 'g1',
      kind: 'fetch-older',
      payloadJson: { count: 50 },
    });

    assert.equal(second.id, first.id);
    assert.deepEqual(second.payloadJson, { count: 20 });
  });

  async function forceCommandExpired(commandId: number): Promise<void> {
    const pool: { query: (text: string, values?: unknown[]) => Promise<unknown> } = (
      db as unknown as { pool: { query: (text: string, values?: unknown[]) => Promise<unknown> } }
    ).pool;
    await pool.query('UPDATE crawl_commands SET expires_at = 1 WHERE id = $1', [commandId]);
  }

  test('expires stale pending commands before claim', async () => {
    const command: Awaited<ReturnType<typeof db.commands.enqueueCommand>> = await db.commands.enqueueCommand({
      accountId: 'acc-cmd',
      groupId: 'g1',
      kind: 'sync-latest',
      ttlSeconds: 1,
    });
    await forceCommandExpired(command.id);

    assert.equal(await db.commands.claimDueCommand('acc-cmd', 'worker#cmd'), undefined);
    const expired: Awaited<ReturnType<typeof db.commands.getCommand>> = await db.commands.getCommand(
      command.id,
    );
    assert.equal(expired?.status, 'expired');
  });

  test('expires stale running commands so viewer retries are not wedged', async () => {
    const first: Awaited<ReturnType<typeof db.commands.enqueueCommand>> = await db.commands.enqueueCommand({
      accountId: 'acc-cmd',
      groupId: 'g1',
      kind: 'fetch-older',
      ttlSeconds: 60,
    });
    const claimed: Awaited<ReturnType<typeof db.commands.claimDueCommand>> =
      await db.commands.claimDueCommand('acc-cmd', 'worker#cmd');
    assert.equal(claimed?.id, first.id);
    assert.equal(claimed?.status, 'running');

    await forceCommandExpired(first.id);
    assert.equal(await db.commands.expireStale(), 1);
    const expired: Awaited<ReturnType<typeof db.commands.getCommand>> = await db.commands.getCommand(
      first.id,
    );
    assert.equal(expired?.status, 'expired');
    assert.match(expired?.error || '', /completed/);

    const second: Awaited<ReturnType<typeof db.commands.enqueueCommand>> = await db.commands.enqueueCommand({
      accountId: 'acc-cmd',
      groupId: 'g1',
      kind: 'fetch-older',
      ttlSeconds: 60,
    });
    assert.notEqual(second.id, first.id);
    assert.equal(second.status, 'pending');
  });

  test('enqueue ignores stale active rows before coalescing', async () => {
    const first: Awaited<ReturnType<typeof db.commands.enqueueCommand>> = await db.commands.enqueueCommand({
      accountId: 'acc-cmd',
      groupId: 'g1',
      kind: 'sync-latest',
      ttlSeconds: 1,
    });
    await forceCommandExpired(first.id);
    const second: Awaited<ReturnType<typeof db.commands.enqueueCommand>> = await db.commands.enqueueCommand({
      accountId: 'acc-cmd',
      groupId: 'g1',
      kind: 'sync-latest',
      ttlSeconds: 60,
    });

    assert.notEqual(second.id, first.id);
    assert.equal((await db.commands.getCommand(first.id))?.status, 'expired');
  });

  test('late command completion cannot report success after its deadline', async () => {
    for (const outcome of ['success', 'failure'] as const) {
      const command: Awaited<ReturnType<typeof db.commands.enqueueCommand>> =
        await db.commands.enqueueCommand({
          accountId: 'acc-cmd',
          groupId: 'g1',
          kind: 'fetch-older',
          ttlSeconds: 60,
        });
      await db.commands.claimDueCommand('acc-cmd', 'worker#late');
      await forceCommandExpired(command.id);
      const completed: CrawlCommandRecord | undefined =
        outcome === 'success'
          ? await db.commands.completeCommand(command.id, 'worker#late', { fetched: 10 })
          : await db.commands.failCommand(command.id, 'worker#late', 'late provider error');
      assert.equal(completed?.status, 'expired');
      assert.equal(completed?.resultJson, undefined);
      assert.match(completed?.error ?? '', /expired/);
    }
  });

  test('command TTL relies on PostgreSQL clock rather than skewed host Date.now', async () => {
    const realNow: () => number = Date.now;
    Date.now = () => 1_000_000_000_000;
    try {
      const command: Awaited<ReturnType<typeof db.commands.enqueueCommand>> =
        await db.commands.enqueueCommand({
          accountId: 'acc-cmd',
          groupId: 'g1',
          kind: 'sync-latest',
          ttlSeconds: 15,
        });
      Date.now = () => 2_000_000_000_000;
      const claimed: Awaited<ReturnType<typeof db.commands.claimDueCommand>> =
        await db.commands.claimDueCommand('acc-cmd', 'worker#skew');
      assert.equal(claimed?.id, command.id);
      const completed: Awaited<ReturnType<typeof db.commands.completeCommand>> =
        await db.commands.completeCommand(command.id, 'worker#skew', { ok: true });
      assert.equal(completed?.status, 'succeeded');
    } finally {
      Date.now = realNow;
    }
  });

  test('timely completion retains JSON results and rejects a foreign worker', async () => {
    const command: Awaited<ReturnType<typeof db.commands.enqueueCommand>> = await db.commands.enqueueCommand({
      accountId: 'acc-cmd',
      groupId: 'g1',
      kind: 'fetch-older',
      ttlSeconds: 60,
    });
    await db.commands.claimDueCommand('acc-cmd', 'worker#owner');
    assert.equal((await db.commands.completeCommand(command.id, 'worker#other', {}))?.status, 'running');
    const payload: { fetched: number; text: string; rows: (number | boolean | null)[] } = {
      fetched: 10,
      text: '中文 "quoted"',
      rows: [1, null, false],
    };
    const completed: Awaited<ReturnType<typeof db.commands.completeCommand>> =
      await db.commands.completeCommand(command.id, 'worker#owner', payload);
    assert.equal(completed?.status, 'succeeded');
    assert.deepEqual(completed?.resultJson, payload);
    assert.equal(completed?.error, undefined);
    await db.commands.failCommand(command.id, 'worker#owner', 'late failure');
    assert.equal((await db.commands.getCommand(command.id))?.status, 'succeeded');
  });
});
