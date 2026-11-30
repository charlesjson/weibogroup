import { BOOTSTRAP_OWNER_ID } from './ownership.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { createTestDatabase, createTestNotificationChannel } from './testing.js';
import type { HistoryJobRecord } from './types.js';

describe('account lifecycle', () => {
  test('archives reversibly and permanently purges account-scoped data', async () => {
    const db: Awaited<ReturnType<typeof createTestDatabase>> = await createTestDatabase();
    try {
      await db.accounts.upsertAccount({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        accountId: 'managed-account',
        configId: 'managed-config',
        profileDir: '/tmp/profile',
      });
      await db.groups.upsertGroup('managed-account', 'managed-group', 'Managed Group');
      await db.messages.upsertMessage({
        accountId: 'managed-account',
        groupId: 'managed-group',
        messageId: 'managed-message',
        senderUid: 'managed-user',
        content: 'managed content',
        rawJson: {},
      });
      await db.messages.upsertAsset({
        accountId: 'managed-account',
        groupId: 'managed-group',
        messageId: 'managed-message',
        assetType: 'image',
        assetKey: 'managed-asset',
        url: 'https://example.invalid/asset',
      });
      await db.users.upsertGroupMember('managed-account', 'managed-group', 'managed-user');
      const job: HistoryJobRecord = await db.groups.enqueueBackfillJob('managed-account', 'managed-group');
      await db.commands.enqueueCommand({
        accountId: 'managed-account',
        groupId: 'managed-group',
        kind: 'sync-latest',
        ttlSeconds: 300,
      });

      const archived: Record<string, unknown> | undefined =
        await db.accounts.archiveAccount('managed-account');
      assert.equal(archived?.archivedAt != null, true);
      assert.equal(archived?.enabled, 0);
      assert.equal(
        (await db.accounts.listAccounts()).some((row) => row.accountId === 'managed-account'),
        false,
      );
      assert.equal((await db.accounts.listAccounts({ state: 'archived' }))[0]?.accountId, 'managed-account');
      assert.equal((await db.groups.getHistoryJob(job.id))?.status, 'canceled');

      const restored: Record<string, unknown> | undefined =
        await db.accounts.restoreAccount('managed-account');
      assert.equal(restored?.archivedAt, null);
      assert.equal(restored?.enabled, 0, 'restore is intentionally disabled until explicitly enabled');
      assert.equal(
        (await db.accounts.listAccounts()).some((row) => row.accountId === 'managed-account'),
        true,
      );

      await db.accounts.archiveAccount('managed-account');
      const purged: Awaited<ReturnType<typeof db.accounts.purgeAccount>> =
        await db.accounts.purgeAccount('managed-account');
      assert.equal(purged?.deleted.messages, 1);
      assert.equal(purged?.deleted.assets, 1);
      assert.equal(purged?.deleted.groups, 1);
      assert.equal(purged?.deleted.members, 1);
      assert.equal(await db.accounts.getAccount('managed-account'), undefined);
      assert.equal((await db.groups.listGroups('managed-account')).length, 0);
      assert.equal((await db.messages.listMessages({ accountId: 'managed-account', limit: 10 })).length, 0);
    } finally {
      await db.close();
    }
  });
});

describe('message trash lifecycle', () => {
  test('lists, restores and permanently purges soft-deleted messages with assets', async () => {
    const db: Awaited<ReturnType<typeof createTestDatabase>> = await createTestDatabase();
    try {
      await db.accounts.upsertAccount({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        accountId: 'trash-account',
        profileDir: '/tmp/profile',
      });
      await db.groups.upsertGroup('trash-account', 'trash-group', 'Trash Group');
      for (const messageId of ['trash-1', 'trash-2']) {
        await db.messages.upsertMessage({
          accountId: 'trash-account',
          groupId: 'trash-group',
          messageId,
          content: messageId,
          rawJson: {},
        });
      }
      await db.messages.upsertAsset({
        accountId: 'trash-account',
        groupId: 'trash-group',
        messageId: 'trash-2',
        assetType: 'file',
        assetKey: 'trash-file',
        url: 'https://example.invalid/file',
      });
      await db.alerts.insertAlertEvent({
        accountId: 'trash-account',
        groupId: 'trash-group',
        messageId: 'trash-2',
        source: 'trash-test',
        payloadJson: JSON.stringify({ content: 'trash-2' }),
      });
      const [alert]: Awaited<ReturnType<typeof db.alerts.claimPendingAlertEvents>> =
        await db.alerts.claimPendingAlertEvents(1);
      assert.ok(alert);
      const channelConfigId: number = await createTestNotificationChannel(db, 'telegram', 'trash-purge');
      const target: Awaited<ReturnType<typeof db.targets.upsertTarget>> = await db.targets.upsertTarget({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        platform: 'telegram',
        channelConfigId,
        chatId: '-trash-purge',
      });
      const rule: Awaited<ReturnType<typeof db.rules.createRule>> = await db.rules.createRule({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        platform: 'telegram',
        channelConfigId,
        targetId: target.id,
        keywords: ['trash'],
      });
      await db.rules.insertPushJobs([
        {
          ownerUserId: BOOTSTRAP_OWNER_ID,
          alertEventId: alert.id,
          platform: 'telegram',
          channelConfigId,
          ruleId: rule.id,
          targetChat: '-trash-purge',
          ruleHitIds: [],
          alertJson: '{}',
        },
      ]);

      assert.equal(await db.messages.deleteMessages('trash-account', 'trash-group'), 2);
      const page: Awaited<ReturnType<typeof db.messages.listDeletedMessages>> =
        await db.messages.listDeletedMessages({ accountId: 'trash-account', limit: 1 });
      assert.equal(page.total, 2);
      assert.equal(page.messages.length, 1);
      assert.equal(typeof page.messages[0]?.deletedAt, 'number');

      assert.equal(
        await db.messages.restoreDeletedMessages({
          keys: [{ accountId: 'trash-account', groupId: 'trash-group', messageId: 'trash-1' }],
        }),
        1,
      );
      assert.deepEqual(
        (
          await db.messages.listMessages({ accountId: 'trash-account', groupId: 'trash-group', limit: 10 })
        ).map((row) => row.messageId),
        ['trash-1'],
      );

      const purged: Awaited<ReturnType<typeof db.messages.purgeDeletedMessages>> =
        await db.messages.purgeDeletedMessages({
          accountId: 'trash-account',
          groupId: 'trash-group',
        });
      assert.deepEqual(purged, { messages: 1, assets: 1 });
      assert.equal((await db.messages.listDeletedMessages({ accountId: 'trash-account' })).total, 0);
      assert.equal(
        (await db.alerts.listRecentAlertEvents(20)).some((event) => event.id === alert.id),
        false,
      );
      assert.equal((await db.rules.listRecentPushJobs({ channelConfigId })).length, 0);
    } finally {
      await db.close();
    }
  });
});

describe('history job operator controls', () => {
  test('pauses, resumes and retries failed jobs without mutating the failed audit row', async () => {
    const db: Awaited<ReturnType<typeof createTestDatabase>> = await createTestDatabase();
    try {
      await db.accounts.upsertAccount({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        accountId: 'job-account',
        profileDir: '/tmp/profile',
      });
      await db.groups.upsertGroup('job-account', 'job-group', 'Job Group');
      const job: HistoryJobRecord = await db.groups.enqueueBackfillJob('job-account', 'job-group');

      assert.equal((await db.groups.pauseHistoryJob(job.id))?.status, 'paused');
      assert.equal(await db.groups.claimDueHistoryJob('job-account', 'worker'), undefined);
      assert.equal((await db.groups.resumeHistoryJob(job.id))?.status, 'queued');
      const claimed: Awaited<ReturnType<typeof db.groups.claimDueHistoryJob>> =
        await db.groups.claimDueHistoryJob('job-account', 'worker');
      assert.equal(claimed?.id, job.id);
      assert.ok(claimed);
      const failed: Awaited<ReturnType<typeof db.groups.failHistoryJob>> = await db.groups.failHistoryJob(
        job.id,
        'upstream failed',
        { cursorMid: 'cursor-42', fetchedCount: 10, savedCount: 8, pagesDone: 2 },
        { owner: 'worker', claimGeneration: claimed.claimGeneration },
      );
      assert.equal(failed?.status, 'failed');

      const retried: Awaited<ReturnType<typeof db.groups.retryFailedHistoryJob>> =
        await db.groups.retryFailedHistoryJob(job.id);
      assert.equal(retried?.status, 'queued');
      assert.equal(retried?.retryOfJobId, job.id);
      assert.equal(retried?.cursorMid, 'cursor-42');
      assert.equal(retried?.savedCount, 8);
      assert.equal((await db.groups.getHistoryJob(job.id))?.status, 'failed');
    } finally {
      await db.close();
    }
  });

  test('manual profile sync accelerates an existing periodic job', async () => {
    const db: Awaited<ReturnType<typeof createTestDatabase>> = await createTestDatabase();
    try {
      await db.accounts.upsertAccount({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        accountId: 'profile-account',
        profileDir: '/tmp/profile',
      });
      await db.groups.upsertGroup('profile-account', 'profile-group', 'Profile Group');
      const scheduled: HistoryJobRecord = await db.groups.enqueueProfileSyncJob(
        'profile-account',
        'profile-group',
        {
          nextRunDelaySeconds: 3600,
        },
      );
      const before: number = scheduled.nextRunAt;
      const requested: HistoryJobRecord = await db.groups.requestProfileSyncJob(
        'profile-account',
        'profile-group',
      );
      assert.equal(requested.id, scheduled.id);
      assert.ok(requested.nextRunAt < before);
    } finally {
      await db.close();
    }
  });
});
