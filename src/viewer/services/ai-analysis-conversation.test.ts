import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { BOOTSTRAP_OWNER_ID } from '../../db/ownership.js';
import { createTestDatabase } from '../../db/testing.js';
import type { ViewerContext } from '../context.js';
import { loadAiConversation } from '../../ai-analysis/ai-analysis-conversation.js';

describe('loadAiConversation', () => {
  test('uses a scheduled task time zone for day boundaries and search scope', async () => {
    const db: Awaited<ReturnType<typeof createTestDatabase>> = await createTestDatabase();
    try {
      await db.accounts.upsertAccount({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        accountId: 'scheduled-zone-account',
        profileDir: '/tmp/scheduled-zone-account',
      });
      await db.groups.upsertGroup('scheduled-zone-account', 'scheduled-zone-group', 'Scheduled zone group');
      await db.messages.upsertMessage({
        accountId: 'scheduled-zone-account',
        groupId: 'scheduled-zone-group',
        messageId: 'los-angeles-august-first',
        messageTime: Math.floor(Date.parse('2026-08-02T06:00:00Z') / 1000),
        senderUid: 'zone-sender',
        senderName: 'Zone sender',
        content: 'This belongs to August 1 in Los Angeles.',
        rawJson: {},
      });
      const context = {
        db,
        config: { timezone: 'Asia/Shanghai', llm: { maxMessages: 50 } },
      } as ViewerContext;

      const loaded: Awaited<ReturnType<typeof loadAiConversation>> = await loadAiConversation(
        {
          accountId: 'scheduled-zone-account',
          groupId: 'scheduled-zone-group',
          from: '2026-08-01',
          to: '2026-08-01',
        },
        context,
        BOOTSTRAP_OWNER_ID,
        'America/Los_Angeles',
      );

      assert.ok(!('error' in loaded));
      assert.equal(loaded.input.timezone, 'America/Los_Angeles');
      assert.equal(loaded.input.totalMessageCount, 1);
      assert.equal(
        loaded.input.observedFirstMessageTime,
        Math.floor(Date.parse('2026-08-02T06:00:00Z') / 1000),
      );
      assert.equal(
        loaded.input.observedLastMessageTime,
        Math.floor(Date.parse('2026-08-02T06:00:00Z') / 1000),
      );
      assert.equal(loaded.searchScope.timezone, 'America/Los_Angeles');
      assert.deepEqual(
        loaded.input.messages.map((message) => message.messageId),
        ['los-angeles-august-first'],
      );
    } finally {
      await db.close();
    }
  });
});
