import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { BOOTSTRAP_OWNER_ID } from '../ownership.js';
import { createTestDatabase } from '../testing.js';

describe('AiPromptProfilesRepo', () => {
  test('keeps profiles owner scoped, versions overlay edits, and switches defaults', async () => {
    const db: Awaited<ReturnType<typeof createTestDatabase>> = await createTestDatabase();
    try {
      await db.auth.register({ username: 'prompt-admin', passwordHash: 'hash', registrationEnabled: true });
      const other: string = (
        await db.auth.register({ username: 'prompt-other', passwordHash: 'hash', registrationEnabled: true })
      ).id;
      const first: Awaited<ReturnType<typeof db.aiPromptProfiles.create>> = await db.aiPromptProfiles.create({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        name: 'Daily',
        promptOverlay: 'focus',
        isDefault: true,
      });
      await assert.rejects(() =>
        db.aiPromptProfiles.create({
          ownerUserId: BOOTSTRAP_OWNER_ID,
          name: 'daily',
          promptOverlay: 'duplicate',
        }),
      );
      const second: Awaited<ReturnType<typeof db.aiPromptProfiles.create>> = await db.aiPromptProfiles.create(
        {
          ownerUserId: BOOTSTRAP_OWNER_ID,
          name: 'Ask',
          promptOverlay: 'question',
        },
      );
      assert.equal((await db.aiPromptProfiles.listForOwner(other)).length, 0);
      assert.equal(await db.aiPromptProfiles.getForOwner(first.id, other), undefined);
      const updated: Awaited<ReturnType<typeof db.aiPromptProfiles.update>> =
        await db.aiPromptProfiles.update(first.id, BOOTSTRAP_OWNER_ID, {
          promptOverlay: 'new focus',
        });
      assert.equal(updated?.version, 2);
      const sameOverlay: Awaited<ReturnType<typeof db.aiPromptProfiles.update>> =
        await db.aiPromptProfiles.update(first.id, BOOTSTRAP_OWNER_ID, {
          promptOverlay: 'new focus',
        });
      assert.equal(sameOverlay?.version, 2);
      const renamedFirst: Awaited<ReturnType<typeof db.aiPromptProfiles.update>> =
        await db.aiPromptProfiles.update(first.id, BOOTSTRAP_OWNER_ID, {
          name: 'Daily renamed',
        });
      assert.equal(renamedFirst?.version, 2);
      const renamed: Awaited<ReturnType<typeof db.aiPromptProfiles.update>> =
        await db.aiPromptProfiles.update(second.id, BOOTSTRAP_OWNER_ID, {
          name: 'Ask renamed',
        });
      assert.equal(renamed?.version, 1);
      await db.aiPromptProfiles.setDefault(second.id, BOOTSTRAP_OWNER_ID);
      assert.equal((await db.aiPromptProfiles.getForOwner(second.id, BOOTSTRAP_OWNER_ID))?.version, 1);
      assert.equal((await db.aiPromptProfiles.getForOwner(first.id, BOOTSTRAP_OWNER_ID))?.isDefault, false);
      assert.equal((await db.aiPromptProfiles.getForOwner(second.id, BOOTSTRAP_OWNER_ID))?.isDefault, true);

      await db.accounts.upsertAccount({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        accountId: 'profile-account',
        profileDir: '/tmp/profile-account',
      });
      await db.groups.upsertGroup('profile-account', 'profile-group', 'Profile Group');
      const bot: { id: number } = await db.telegram.upsertTelegramBot({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        label: 'Profile Bot',
        botToken: 'profile-bot-token',
      });
      const scope: Awaited<ReturnType<typeof db.aiPublications.setTelegramScope>> =
        await db.aiPublications.setTelegramScope({
          ownerUserId: BOOTSTRAP_OWNER_ID,
          channelConfigId: bot.id,
          telegramChatId: 'profile-chat',
          accountId: 'profile-account',
          groupId: 'profile-group',
          promptProfileId: first.id,
        });
      assert.equal(scope?.promptProfileId, first.id);
      const schedule: Awaited<ReturnType<typeof db.aiSummarySchedules.create>> =
        await db.aiSummarySchedules.create({
          ownerUserId: BOOTSTRAP_OWNER_ID,
          accountId: 'profile-account',
          groupId: 'profile-group',
          timeZone: 'UTC',
          scheduledTime: '00:10',
          nextRunDate: '2099-01-01',
          promptProfileId: first.id,
        });
      const otherProfile: Awaited<ReturnType<typeof db.aiPromptProfiles.create>> =
        await db.aiPromptProfiles.create({
          ownerUserId: other,
          name: 'Other Profile',
          promptOverlay: 'other',
        });
      await assert.rejects(
        () =>
          db.aiSummarySchedules.create({
            ownerUserId: BOOTSTRAP_OWNER_ID,
            accountId: 'profile-account',
            groupId: 'profile-group',
            timeZone: 'UTC',
            scheduledTime: '00:10',
            nextRunDate: '2099-01-01',
            promptProfileId: otherProfile.id,
          }),
        /prompt profile must be owned/u,
      );
      await assert.rejects(
        () =>
          db.aiSummarySchedules.updateForOwner(schedule.id, BOOTSTRAP_OWNER_ID, {
            promptProfileId: otherProfile.id,
          }),
        /prompt profile must be owned/u,
      );
      const cleared: Awaited<ReturnType<typeof db.aiSummarySchedules.updateForOwner>> =
        await db.aiSummarySchedules.updateForOwner(schedule.id, BOOTSTRAP_OWNER_ID, {
          promptProfileId: null,
        });
      assert.equal(cleared?.promptProfileId, null);
      const rebound: Awaited<ReturnType<typeof db.aiSummarySchedules.updateForOwner>> =
        await db.aiSummarySchedules.updateForOwner(schedule.id, BOOTSTRAP_OWNER_ID, {
          promptProfileId: first.id,
        });
      assert.equal(rebound?.promptProfileId, first.id);
      const job: Awaited<ReturnType<typeof db.aiAnalysisJobs.create>> = await db.aiAnalysisJobs.create({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        accountId: 'profile-account',
        groupId: 'profile-group',
        fromDate: '2026-08-01',
        toDate: '2026-08-01',
        kind: 'summary',
        summaryPrompt: 'effective profile focus',
        promptProfileId: first.id,
        promptProfileVersion: 1,
        promptProfileName: first.name,
        messageCount: 1,
        sampledMessageCount: 1,
        truncated: false,
      });
      await db.aiPromptProfiles.deleteForOwner(first.id, BOOTSTRAP_OWNER_ID);
      assert.equal(
        (await db.aiSummarySchedules.getForOwner(schedule.id, BOOTSTRAP_OWNER_ID))?.promptProfileId,
        null,
      );
      assert.equal(
        (await db.aiPublications.getTelegramScope(BOOTSTRAP_OWNER_ID, bot.id, 'profile-chat'))
          ?.promptProfileId,
        null,
      );
      const snapshot: Awaited<ReturnType<typeof db.aiAnalysisJobs.getForOwner>> =
        await db.aiAnalysisJobs.getForOwner(job.id, BOOTSTRAP_OWNER_ID);
      assert.equal(snapshot?.promptProfileId, first.id);
      assert.equal(snapshot?.promptProfileName, first.name);
      assert.equal(snapshot?.summaryPrompt, 'effective profile focus');
    } finally {
      await db.close();
    }
  });
});
