import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sql } from 'drizzle-orm';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { Pool } from 'pg';
import { createTestDatabase } from '../testing.js';
import { BOOTSTRAP_OWNER_ID } from '../ownership.js';
import { MessagesRepo } from './messages.js';
import { QuoteRepairRepo } from './quote-repairs.js';
import { persistMessagesAtomically } from '../../services/collector/messages.js';
import { rawWeiboMessage } from '../../testing/fake-weibo.js';
import type { QuoteResolutionMessage } from './message-quotes.js';

test('acquisition commits without quote reads; durable repairs survive timeout and restart', async (t) => {
  const db: Awaited<ReturnType<typeof createTestDatabase>> = await createTestDatabase({ poolMax: 2 });
  const pool: Pool = (db as unknown as { pool: Pool }).pool;
  const group: { accountId: string; id: string; name: string } = { accountId: 'a', id: 'g', name: 'Group' };
  try {
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId: 'a',
      profileDir: '/tmp/quote-repair',
    });
    await db.groups.upsertGroup('a', 'g', 'Group');
    const original: typeof MessagesRepo.prototype.resolveQuotesForBatch =
      MessagesRepo.prototype.resolveQuotesForBatch;
    let calls: number = 0;
    const slow = t.mock.method(
      MessagesRepo.prototype,
      'resolveQuotesForBatch',
      async function (this: MessagesRepo, ...args: Parameters<typeof original>) {
        calls++;
        const repoDb: NodePgDatabase<Record<string, never>> = (this as unknown as { db: NodePgDatabase }).db;
        await repoDb.execute(sql`SELECT pg_sleep(0.2)`);
        return original.apply(this, args);
      },
    ) satisfies typeof MessagesRepo.prototype.resolveQuotesForBatch;
    await persistMessagesAtomically(
      db,
      group,
      [
        { ...rawWeiboMessage('1', 1000), content: 'source text' },
        { ...rawWeiboMessage('2', 2000), content: '「source text」\n- - - - - - - - - - - - - - -\nreply' },
      ],
      undefined,
      'realtime',
    );
    assert.equal(calls, 0, 'quote reads must not hold the acquisition transaction');
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM messages')).rows[0].n, 2);
    assert.equal((await db.alerts.claimPendingAlertEvents(10)).length, 2);
    assert.ok((await db.groups.getState('a', 'g')).lastPollAt);
    const restartedWorker: QuoteRepairRepo = new QuoteRepairRepo(drizzle(pool));
    assert.deepEqual(await restartedWorker.runBatch(20, 25), { repaired: 0, deferred: 2 });
    assert.equal(calls, 1);
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM messages')).rows[0].n, 2);
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM quote_repair_jobs')).rows[0].n, 2);
    slow.mock.restore();
    await pool.query('UPDATE quote_repair_jobs SET next_run_at = 0');
    assert.deepEqual(await restartedWorker.runBatch(), { repaired: 2, deferred: 0 });
    assert.equal(
      (await pool.query("SELECT quote->>'messageId' AS source FROM messages WHERE message_id = '2'")).rows[0]
        .source,
      '1',
    );
    assert.ok((await db.groups.listGroupRealtimeStates('a'))[0].quoteRevision! > 0);
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM quote_repair_jobs')).rows[0].n, 0);
    assert.equal((await pool.query('SHOW statement_timeout')).rows[0].statement_timeout, '0');
  } finally {
    await db.close();
  }
});

test('failed multi-message repair batches split so affordable individual jobs make progress', async (t) => {
  const db: Awaited<ReturnType<typeof createTestDatabase>> = await createTestDatabase();
  const pool: Pool = (db as unknown as { pool: Pool }).pool;
  try {
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId: 'a',
      profileDir: '/tmp/quote-repair-split',
    });
    await db.groups.upsertGroup('a', 'g', 'Group');
    for (const messageId of ['1', '2'])
      await db.messages.upsertMessage({ accountId: 'a', groupId: 'g', messageId, rawJson: {} });
    await db.quoteRepairs.enqueue('a', 'g', ['1', '2']);
    const sizes: number[] = [];
    t.mock.method(
      MessagesRepo.prototype,
      'resolveQuotesForBatch',
      async (...args: Parameters<MessagesRepo['resolveQuotesForBatch']>) => {
        const batch: QuoteResolutionMessage[] = args[2];
        sizes.push(batch.length);
        if (batch.length > 1) throw new Error('Quote repair time budget exceeded');
        return { forwardLinked: 0, reverseLinked: 0 };
      },
    );
    assert.deepEqual(await db.quoteRepairs.runBatch(), { repaired: 0, deferred: 2 });
    await pool.query('UPDATE quote_repair_jobs SET next_run_at = 0');
    assert.deepEqual(await db.quoteRepairs.runBatch(), { repaired: 2, deferred: 0 });
    assert.deepEqual(sizes, [2, 1, 1]);
  } finally {
    await db.close();
  }
});

test('repair completion cannot erase a newer acquisition request', async (t) => {
  const db: Awaited<ReturnType<typeof createTestDatabase>> = await createTestDatabase({ poolMax: 2 });
  const pool: Pool = (db as unknown as { pool: Pool }).pool;
  try {
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId: 'a',
      profileDir: '/tmp/quote-repair-race',
    });
    await db.groups.upsertGroup('a', 'g', 'Group');
    await db.messages.upsertMessage({
      accountId: 'a',
      groupId: 'g',
      messageId: '1',
      rawJson: {},
      content: 'source',
    });
    await db.quoteRepairs.enqueue('a', 'g', ['1']);
    const original: typeof MessagesRepo.prototype.resolveQuotesForBatch =
      MessagesRepo.prototype.resolveQuotesForBatch;
    const mock = t.mock.method(
      MessagesRepo.prototype,
      'resolveQuotesForBatch',
      async function (this: MessagesRepo, ...args: Parameters<typeof original>) {
        await db.quoteRepairs.enqueue('a', 'g', ['1']);
        return original.apply(this, args);
      },
    ) satisfies typeof MessagesRepo.prototype.resolveQuotesForBatch;
    await db.quoteRepairs.runBatch();
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM quote_repair_jobs')).rows[0].n, 1);
    mock.mock.restore();
    await db.quoteRepairs.runBatch();
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM quote_repair_jobs')).rows[0].n, 0);
  } finally {
    await db.close();
  }
});
