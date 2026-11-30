import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { BOOTSTRAP_OWNER_ID } from '../ownership.js';
import { createTestDatabase, createTestNotificationChannel } from '../testing.js';

describe('AI Telegram publication persistence', () => {
  test('stores chat scope and delivers a completed read-only job through the outbox', async () => {
    const db: Awaited<ReturnType<typeof createTestDatabase>> = await createTestDatabase({ poolMax: 4 });
    try {
      await db.accounts.upsertAccount({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        accountId: 'publication-account',
        profileDir: '/tmp/publication-account',
      });
      await db.groups.upsertGroup('publication-account', 'publication-group', 'Publication Group');
      const botId: number = await createTestNotificationChannel(db, 'telegram', 'ai-publication');
      const scope: Awaited<ReturnType<typeof db.aiPublications.setTelegramScope>> =
        await db.aiPublications.setTelegramScope({
          ownerUserId: BOOTSTRAP_OWNER_ID,
          channelConfigId: botId,
          telegramChatId: '12345',
          accountId: 'publication-account',
          groupId: 'publication-group',
        });
      assert.equal(scope?.groupId, 'publication-group');

      const job: Awaited<ReturnType<typeof db.aiAnalysisJobs.create>> = await db.aiAnalysisJobs.create({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        accountId: 'publication-account',
        groupId: 'publication-group',
        fromDate: '2026-08-07',
        toDate: '2026-08-07',
        kind: 'ask',
        question: 'What happened?',
        allowSend: false,
        messageCount: 1,
        sampledMessageCount: 1,
        truncated: false,
      });
      await db.aiPublications.subscribe({
        jobId: job.id,
        ownerUserId: BOOTSTRAP_OWNER_ID,
        channelConfigId: botId,
        targetChat: '12345',
        replyToMessageId: '88',
      });
      const claimed: Awaited<ReturnType<typeof db.aiAnalysisJobs.claim>> = await db.aiAnalysisJobs.claim(
        job.id,
      );
      assert.ok(claimed?.claimToken);
      await db.aiAnalysisJobs.succeed(job.id, claimed.claimToken!, {
        content: 'Answer [1001]',
        model: 'test-model',
        messageCount: 1,
        sampledMessageCount: 1,
        usedMessageCount: 1,
        truncated: false,
        totalChunks: 1,
      });
      const [publication]: Awaited<ReturnType<typeof db.aiPublications.claimReady>> =
        await db.aiPublications.claimReady('telegram', 10);
      assert.ok(publication?.claimToken);
      assert.equal(publication.replyToMessageId, '88');
      assert.equal(
        await db.beginAiPublicationDelivery({
          id: publication.id,
          ownerUserId: BOOTSTRAP_OWNER_ID,
          channelConfigId: botId,
          claimToken: publication.claimToken!,
        }),
        true,
      );
      assert.equal(await db.aiPublications.markChunkSent(publication.id, publication.claimToken!, 1), true);
      assert.equal(await db.aiPublications.markSent(publication.id, publication.claimToken!), true);
      assert.equal((await db.aiPublications.claimReady('telegram', 10)).length, 0);
    } finally {
      await db.close();
    }
  });

  test('publishes scheduled reports only to a configured private admin target', async () => {
    const db: Awaited<ReturnType<typeof createTestDatabase>> = await createTestDatabase({ poolMax: 4 });
    try {
      await db.accounts.upsertAccount({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        accountId: 'inbox-account',
        profileDir: '/tmp/inbox-account',
      });
      await db.groups.upsertGroup('inbox-account', 'inbox-group', 'Inbox Group');
      const botId: number = await createTestNotificationChannel(db, 'telegram', 'ai-inbox');
      await db.telegram.upsertTelegramBot({
        id: botId,
        ownerUserId: BOOTSTRAP_OWNER_ID,
        defaultTarget: '7788',
      });
      const job: Awaited<ReturnType<typeof db.aiAnalysisJobs.create>> = await db.aiAnalysisJobs.create({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        accountId: 'inbox-account',
        groupId: 'inbox-group',
        fromDate: '2026-08-07',
        toDate: '2026-08-07',
        kind: 'summary',
        allowSend: false,
        messageCount: 1,
        sampledMessageCount: 1,
        truncated: false,
      });
      assert.equal(await db.aiPublications.subscribeOwnerTelegramInboxes(job.id, BOOTSTRAP_OWNER_ID), 0);
      await db.targets.upsertTarget({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        platform: 'telegram',
        channelConfigId: botId,
        chatId: '7788',
        chatType: 'user',
        displayName: 'Admin',
        source: 'backend',
      });
      assert.equal(await db.aiPublications.subscribeOwnerTelegramInboxes(job.id, BOOTSTRAP_OWNER_ID), 1);
    } finally {
      await db.close();
    }
  });

  test('Bot deletion fences a claimed publication before Telegram I/O starts', async () => {
    const db: Awaited<ReturnType<typeof createTestDatabase>> = await createTestDatabase({ poolMax: 4 });
    try {
      await db.accounts.upsertAccount({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        accountId: 'fence-account',
        profileDir: '/tmp/fence-account',
      });
      await db.groups.upsertGroup('fence-account', 'fence-group', 'Fence Group');
      const botId: number = await createTestNotificationChannel(db, 'telegram', 'ai-fence');
      const job: Awaited<ReturnType<typeof db.aiAnalysisJobs.create>> = await db.aiAnalysisJobs.create({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        accountId: 'fence-account',
        groupId: 'fence-group',
        fromDate: '2026-08-07',
        toDate: '2026-08-07',
        kind: 'ask',
        question: 'fence?',
        allowSend: false,
        messageCount: 1,
        sampledMessageCount: 1,
        truncated: false,
      });
      await db.aiPublications.subscribe({
        jobId: job.id,
        ownerUserId: BOOTSTRAP_OWNER_ID,
        channelConfigId: botId,
        targetChat: '4455',
      });
      const claimedJob: Awaited<ReturnType<typeof db.aiAnalysisJobs.claim>> = await db.aiAnalysisJobs.claim(
        job.id,
      );
      assert.ok(claimedJob?.claimToken);
      await db.aiAnalysisJobs.succeed(job.id, claimedJob.claimToken!, {
        content: 'done',
        model: 'test-model',
        messageCount: 1,
        sampledMessageCount: 1,
        usedMessageCount: 1,
        truncated: false,
        totalChunks: 1,
      });
      const [publication]: Awaited<ReturnType<typeof db.aiPublications.claimReady>> =
        await db.aiPublications.claimReady('telegram', 10);
      assert.ok(publication?.claimToken);
      assert.equal(await db.telegram.deleteTelegramBot(botId, BOOTSTRAP_OWNER_ID), true);
      assert.equal(
        await db.beginAiPublicationDelivery({
          id: publication.id,
          ownerUserId: BOOTSTRAP_OWNER_ID,
          channelConfigId: botId,
          claimToken: publication.claimToken!,
        }),
        false,
      );
      assert.equal((await db.aiPublications.claimReady('telegram', 10)).length, 0);
    } finally {
      await db.close();
    }
  });
});
