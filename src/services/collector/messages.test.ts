import { BOOTSTRAP_OWNER_ID } from '../../db/ownership.js';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';
import type { ChatDatabase } from '../../db/index.js';
import { createTestDatabase } from '../../db/testing.js';
import { persistMessages, persistMessagesAtomically, type IngestSource } from './messages.js';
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

describe('persistMessages ingest policy characterization', () => {
  let db: ChatDatabase;

  beforeEach(async () => {
    db = await createTestDatabase();
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID, accountId: 'acc-policy', profileDir: '/tmp/acc-policy' });
    await db.groups.upsertGroup('acc-policy', 'group-policy', 'Policy Group');
  });

  afterEach(async () => {
    await db.close();
  });

  test('maps every collector ingest source to the expected alert outbox behavior', async () => {
    for (const [index, entry] of SOURCES.entries()) {
      const groupId = `group-policy-${index + 1}`;
      await db.groups.upsertGroup('acc-policy', groupId, `Policy Group ${index + 1}`);
      const result = await persistMessages(
        db,
        { accountId: 'acc-policy', id: groupId, name: `Policy Group ${index + 1}` },
        [rawWeiboMessage(`mid-${index + 1}`, 1_000 + index)],
        undefined,
        entry.source,
      );

      assert.equal(result.saved, 1, `saved count for ${entry.source}`);
      const claimed = await db.alerts.claimPendingAlertEvents(10);
      assert.equal(
        claimed.length,
        1,
        `alert_events rows for ${entry.source}`,
      );
      assert.equal(claimed[0]?.messageId, `mid-${index + 1}`);
      assert.equal(claimed[0]?.source, entry.source);
      const state = await db.groups.getState('acc-policy', groupId);
      assert.equal(Boolean(state.lastPollAt), entry.live, `lastPollAt for ${entry.source}`);
    }
  });

  test('silent-bulk policy persists rows non-eligible and skips the outbox', async () => {
    await db.groups.upsertGroup('acc-policy', 'group-bulk', 'Bulk Group');
    const result = await persistMessages(
      db,
      { accountId: 'acc-policy', id: 'group-bulk', name: 'Bulk Group' },
      [rawWeiboMessage('bulk-1', 2000)],
      undefined,
      'backfill',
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
            await tx.groups.advanceOldestMid('acc-policy', 'group-policy', result.oldestMid, { touchLastHistoryAt: true });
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

  test('multi-message persist sequences alert inserts', async () => {
    type InsertAlertEvent = typeof db.alerts.insertAlertEvent;
    const originalInsertAlertEvent: InsertAlertEvent = db.alerts.insertAlertEvent.bind(db.alerts);
    let inFlight = 0;
    let maxInFlight = 0;
    const instrumentedInsertAlertEvent: InsertAlertEvent = async (input) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        await new Promise<void>((resolve) => setImmediate(resolve));
        return await originalInsertAlertEvent(input);
      } finally {
        inFlight -= 1;
      }
    };
    db.alerts.insertAlertEvent = instrumentedInsertAlertEvent;
    try {
      await persistMessages(
        db,
        { accountId: 'acc-policy', id: 'group-policy', name: 'Policy Group' },
        Array.from({ length: 20 }, (_, index) => rawWeiboMessage(`parallel-${index}`, 3_000 + index)),
        undefined,
        'catchup',
      );
      assert.equal(maxInFlight, 1);
    } finally {
      db.alerts.insertAlertEvent = originalInsertAlertEvent;
    }
  });
});
