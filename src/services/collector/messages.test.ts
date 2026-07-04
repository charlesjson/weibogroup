import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';
import type { ChatDatabase } from '../../db/index.js';
import { createTestDatabase } from '../../db/testing.js';
import { persistMessages, type IngestSource } from './messages.js';
import { rawWeiboMessage } from '../../testing/fake-weibo.js';

const SOURCES: Array<{ source: IngestSource; alertEligible: boolean }> = [
  { source: 'realtime', alertEligible: true },
  { source: 'latest-poll', alertEligible: true },
  { source: 'startup', alertEligible: false },
  { source: 'catchup', alertEligible: false },
  { source: 'backfill', alertEligible: false },
  { source: 'manual-history', alertEligible: false },
];

describe('persistMessages ingest policy characterization', () => {
  let db: ChatDatabase;

  beforeEach(async () => {
    db = await createTestDatabase();
    await db.accounts.upsertAccount({ accountId: 'acc-policy', profileDir: '/tmp/acc-policy' });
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
        entry.alertEligible ? 1 : 0,
        `alert_events rows for ${entry.source}`,
      );
      if (entry.alertEligible) {
        assert.equal(claimed[0]?.messageId, `mid-${index + 1}`);
      }
      const state = await db.groups.getState('acc-policy', groupId);
      assert.equal(Boolean(state.lastPollAt), entry.alertEligible, `lastPollAt for ${entry.source}`);
    }
  });
});
