import { BOOTSTRAP_OWNER_ID } from '../../db/ownership.js';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';
import type { ChatDatabase } from '../../db/index.js';
import { createTestDatabase } from '../../db/testing.js';
import { persistMessagesAtomically, type IngestSource } from './messages.js';
import { rawWeiboMessage } from '../../testing/fake-weibo.js';

const SOURCES: Array<{ source: IngestSource; live: boolean }> = [
  { source: 'realtime', live: true },
  { source: 'latest-poll', live: true },
  { source: 'startup', live: false },
  { source: 'catchup', live: false },
  { source: 'backfill', live: false },
  { source: 'manual-history', live: false },
  { source: 'viewer-sync', live: false },
  { source: 'viewer-older', live: false },
];

describe('atomic message ingest policy characterization', () => {
  let db: ChatDatabase;

  beforeEach(async () => {
    db = await createTestDatabase();
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId: 'acc-policy',
      profileDir: '/tmp/acc-policy',
    });
    await db.groups.upsertGroup('acc-policy', 'group-policy', 'Policy Group');
  });

  afterEach(async () => {
    await db.close();
  });

  test('maps every collector ingest source to the expected alert outbox behavior', async () => {
    for (const [index, entry] of SOURCES.entries()) {
      const groupId: string = `group-policy-${index + 1}`;
      await db.groups.upsertGroup('acc-policy', groupId, `Policy Group ${index + 1}`);
      const result: Awaited<ReturnType<typeof persistMessagesAtomically>> = await persistMessagesAtomically(
        db,
        { accountId: 'acc-policy', id: groupId, name: `Policy Group ${index + 1}` },
        [rawWeiboMessage(`mid-${index + 1}`, 1_000 + index)],
        undefined,
        entry.source,
      );

      assert.equal(result.saved, 1, `saved count for ${entry.source}`);
      const claimed: Awaited<ReturnType<typeof db.alerts.claimPendingAlertEvents>> =
        await db.alerts.claimPendingAlertEvents(10);
      assert.equal(claimed.length, 1, `alert_events rows for ${entry.source}`);
      assert.equal(claimed[0]?.messageId, `mid-${index + 1}`);
      assert.equal(claimed[0]?.source, entry.source);
      const state: Awaited<ReturnType<typeof db.groups.getState>> = await db.groups.getState(
        'acc-policy',
        groupId,
      );
      assert.equal(Boolean(state.lastPollAt), entry.live, `lastPollAt for ${entry.source}`);
    }
  });

  test('silent-bulk policy persists rows non-eligible and skips the outbox', async () => {
    await db.groups.upsertGroup('acc-policy', 'group-bulk', 'Bulk Group');
    const result: Awaited<ReturnType<typeof persistMessagesAtomically>> = await persistMessagesAtomically(
      db,
      { accountId: 'acc-policy', id: 'group-bulk', name: 'Bulk Group' },
      [rawWeiboMessage('bulk-1', 2000)],
      undefined,
      'backfill',
      undefined,
      { alertPolicy: 'silent-bulk' },
    );
    assert.equal(result.saved, 1);
    assert.equal((await db.alerts.claimPendingAlertEvents(10)).length, 0);
    // Non-eligible rows must also be invisible to the crash-recovery backfill.
    assert.equal(await db.alerts.backfillAlertEventsFromMessages(10), 0);
  });

  test('atomic persist rolls back messages, alerts and cursor updates on failure', async () => {
    await assert.rejects(
      persistMessagesAtomically(
        db,
        { accountId: 'acc-policy', id: 'group-policy', name: 'Policy Group' },
        [rawWeiboMessage('atomic-1', 1000)],
        undefined,
        'realtime',
        async (tx, result) => {
          if (result.oldestMid) {
            await tx.groups.advanceOldestMid('acc-policy', 'group-policy', result.oldestMid, {
              touchLastHistoryAt: true,
            });
          }
          throw new Error('crash after page persist');
        },
      ),
      /crash after page persist/,
    );

    assert.equal(await db.messages.newestMessageId('acc-policy', 'group-policy'), undefined);
    assert.equal((await db.alerts.claimPendingAlertEvents(10)).length, 0);
    assert.deepEqual(await db.groups.getState('acc-policy', 'group-policy'), {});
  });

  test('FID enrichment is queued once after commit and never for a rolled-back page', async () => {
    const queued: string[] = [];
    const queue: { enqueue(_account: string, _group: string, fid: string): void; drain(): Promise<void> } = {
      enqueue(_account: string, _group: string, fid: string) {
        queued.push(fid);
      },
      async drain() {},
    };
    const group: { accountId: string; id: string; name: string } = {
      accountId: 'acc-policy',
      id: 'group-policy',
      name: 'Policy Group',
    };
    await persistMessagesAtomically(
      db,
      group,
      [rawWeiboMessage('committed-fid', 1000, { fids: ['fid-committed'] })],
      queue,
      'realtime',
      async () => {
        assert.deepEqual(queued, [], 'enrichment must wait for commit');
      },
    );
    assert.deepEqual(queued, ['fid-committed']);
    await assert.rejects(
      persistMessagesAtomically(
        db,
        group,
        [rawWeiboMessage('rolled-back-fid', 2000, { fids: ['fid-rolled-back'] })],
        queue,
        'realtime',
        async () => {
          throw new Error('rollback before enrichment');
        },
      ),
      /rollback before enrichment/,
    );
    assert.deepEqual(queued, ['fid-committed']);
    assert.equal(await db.messages.newestMessageId(group.accountId, group.id), 'committed-fid');
  });

  test('multi-message persist sequences alert inserts', async () => {
    const originalTransaction: <T>(
      fn: (repos: Pick<ChatDatabase, 'messages' | 'groups' | 'alerts' | 'quoteRepairs'>) => Promise<T>,
    ) => Promise<T> = db.withTransaction.bind(db);
    let inFlight: number = 0;
    let maxInFlight: number = 0;
    db.withTransaction = (action) =>
      originalTransaction(async (tx) => {
        const insertAlert: typeof tx.alerts.insertAlertEvent = tx.alerts.insertAlertEvent.bind(tx.alerts);
        tx.alerts.insertAlertEvent = async (input) => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          try {
            await new Promise<void>((resolve) => setImmediate(resolve));
            return await insertAlert(input);
          } finally {
            inFlight -= 1;
          }
        };
        return action(tx);
      });
    try {
      await persistMessagesAtomically(
        db,
        { accountId: 'acc-policy', id: 'group-policy', name: 'Policy Group' },
        Array.from({ length: 20 }, (_, index) => rawWeiboMessage(`parallel-${index}`, 3_000 + index)),
        undefined,
        'catchup',
      );
      assert.equal(maxInFlight, 1);
    } finally {
      db.withTransaction = originalTransaction;
    }
  });
});
