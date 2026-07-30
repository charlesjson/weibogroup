import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import type { ChatDatabase } from '../index.js';
import { createTestDatabase } from '../testing.js';
import type { RuleInput, RuleWithTarget } from './rules.js';

async function createAlertFixture(db: ChatDatabase, suffix: string): Promise<number> {
  const accountId = `acc-${suffix}`;
  const groupId = `grp-${suffix}`;
  const messageId = `msg-${suffix}`;
  await db.accounts.upsertAccount({ accountId, profileDir: `/tmp/${accountId}` });
  await db.groups.upsertGroup(accountId, groupId, `Group ${suffix}`);
  await db.messages.upsertMessage({
    accountId,
    groupId,
    messageId,
    messageTime: 100,
    senderUid: `sender-${suffix}`,
    senderName: `Sender ${suffix}`,
    content: 'apple banana',
    rawJson: {},
  });
  await db.alerts.insertAlertEvent({
    accountId,
    groupId,
    messageId,
    source: 'repo-test',
    payloadJson: JSON.stringify({ content: 'apple banana', messageTime: 100 }),
  });
  const [event] = await db.alerts.claimPendingAlertEvents(1);
  assert.ok(event);
  return event.id;
}

describe('notify db repos', () => {
  let db: ChatDatabase;

  before(async () => {
    db = await createTestDatabase();
  });

  test('discord config repo supports create, list, update, enabled filter and delete', async () => {
    const created = await db.discord.upsertDiscordConfig({
      label: 'Discord main',
      botToken: 'secret-token',
      applicationId: '123456789012345678',
      apiBase: 'https://discord.test/api',
      defaultTarget: '987654321098765432',
      remarks: 'primary',
    });
    let rows = await db.discord.listDiscordConfigs();
    assert.ok(rows.some((row) => row.id === created.id && row.applicationId === '123456789012345678'));
    assert.ok(rows.find((row) => row.id === created.id)?.botToken.includes('secret-token'));

    await db.discord.upsertDiscordConfig({
      id: created.id,
      label: 'Discord renamed',
      botToken: '',
      enabled: false,
      remarks: 'updated',
    });
    assert.equal((await db.discord.getDiscordConfigById(created.id))?.label, 'Discord renamed');
    assert.equal((await db.discord.getDiscordConfigById(created.id))?.botToken, 'secret-token');
    assert.equal((await db.discord.listEnabledDiscordConfigs()).some((row) => row.id === created.id), false);

    await db.discord.deleteDiscordConfig(created.id);
    assert.equal(await db.discord.getDiscordConfigById(created.id), undefined);
  });

  after(async () => {
    await db.close();
  });

  test('targets repo supports upsert, filters, metadata update and delete', async () => {
    const created = await db.targets.upsertTarget({
      platform: 'telegram',
      channelConfigId: 11,
      chatId: '-10011',
      chatType: 'group',
      displayName: 'Old name',
      username: 'old',
      source: 'manual',
    });
    const updated = await db.targets.upsertTarget({
      platform: 'telegram',
      channelConfigId: 11,
      chatId: '-10011',
      displayName: 'New name',
      username: 'new',
    });
    assert.equal(updated.id, created.id);

    let rows = await db.targets.listTargets({ platform: 'telegram', channelConfigId: 11, q: 'New' });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].displayName, 'New name');

    const byId = await db.targets.getTarget(created.id);
    assert.equal(byId?.chatId, '-10011');

    await db.targets.updateTarget(created.id, { enabled: false, chatType: 'supergroup' });
    rows = await db.targets.listTargets({ platform: 'telegram', channelConfigId: 11, enabled: false });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].chatType, 'supergroup');

    await db.targets.backfillTelegramTargetMetadata({
      channelConfigId: 11,
      chatId: '-10011',
      displayName: 'Backfilled',
      username: 'backfilled',
    });
    assert.equal((await db.targets.getTarget(created.id))?.displayName, 'Backfilled');

    const discordTarget = await db.targets.upsertTarget({
      platform: 'discord',
      channelConfigId: 21,
      chatId: '123456789012345678',
      source: 'manual',
    });
    await db.targets.backfillDiscordTargetMetadata({
      channelConfigId: 21,
      chatId: '123456789012345678',
      chatType: 'guild_text',
      displayName: 'alerts',
    });
    assert.equal((await db.targets.getTarget(discordTarget.id))?.displayName, 'alerts');

    await db.targets.deleteTarget(created.id);
    assert.equal(await db.targets.getTarget(created.id), undefined);
  });

  test('rules reject push targets outside their declared platform and channel', async () => {
    const ownedTarget = await db.targets.upsertTarget({
      platform: 'telegram',
      channelConfigId: 301,
      chatId: '-100301',
    });
    const foreignChannelTarget = await db.targets.upsertTarget({
      platform: 'telegram',
      channelConfigId: 302,
      chatId: '-100302',
    });
    const foreignPlatformTarget = await db.targets.upsertTarget({
      platform: 'discord',
      channelConfigId: 301,
      chatId: '301301',
    });

    const input: Omit<RuleInput, 'targetId'> = {
      platform: 'telegram',
      channelConfigId: 301,
      name: 'Scoped rule',
      keywords: ['scope'],
      ingestSources: ['realtime'],
    };
    await assert.rejects(
      db.rules.createRule({ ...input, targetId: foreignChannelTarget.id }),
      /target.*platform.*channel/i,
    );
    await assert.rejects(
      db.rules.createRule({ ...input, targetId: foreignPlatformTarget.id }),
      /target.*platform.*channel/i,
    );

    const created = await db.rules.createRule({ ...input, targetId: ownedTarget.id });
    await assert.rejects(
      db.rules.updateRule(created.id, { targetId: foreignChannelTarget.id }),
      /target.*platform.*channel/i,
    );
    const [stored] = await db.rules.listRules({ platform: 'telegram', channelConfigId: 301 });
    assert.equal(stored.targetId, ownedTarget.id);
  });

  test('matcher rule loading drains every page instead of truncating older users', async () => {
    const original = db.rules.listRules.bind(db.rules);
    const offsets: number[] = [];
    const fakeRule = (id: number): RuleWithTarget => ({
      id,
      ownerUserId: 'legacy-owner',
      platform: 'telegram',
      channelConfigId: 1,
      targetId: 1,
      targetChat: 'chat',
      targetEnabled: 1,
      name: `rule-${id}`,
      keywords: ['x'],
      matchType: 'contains',
      sourceAccounts: [],
      sourceGroups: [],
      sourceSenderUids: [],
      sourceSenderNames: [],
      ingestSources: ['realtime'],
      template: '',
      pushStrategy: {},
      enabled: 1,
      createdBy: 'test',
      createdAt: id,
      updatedAt: id,
      hitCount: 0,
    });
    db.rules.listRules = async (filters = {}) => {
      const offset = filters.offset ?? 0;
      offsets.push(offset);
      if (offset === 0) return Array.from({ length: 5000 }, (_, index) => fakeRule(index + 1));
      if (offset === 5000) return [fakeRule(5001)];
      return [];
    };
    try {
      const rules = await db.rules.listEnabledRulesForMatcher();
      assert.equal(rules.length, 5001);
      assert.deepEqual(offsets, [0, 5000]);
    } finally {
      db.rules.listRules = original;
    }
  });

  test('whitelist repo supports grants, scoped lookups and auth-code lifecycle', async () => {
    const grant = await db.whitelist.upsertGrant({
      platform: 'telegram',
      channelConfigId: 12,
      chatId: '-10012',
      chatType: 'group',
      userId: '42',
      userName: 'alice',
      level: 'admin',
      source: 'test',
      verifiedAt: 123,
    });
    const sameGrant = await db.whitelist.upsertGrant({
      platform: 'telegram',
      channelConfigId: 12,
      chatId: '-10012',
      userId: '42',
      userName: 'Alice Renamed',
      level: 'viewer',
    });
    assert.equal(sameGrant.id, grant.id);

    let grants = await db.whitelist.listGrants({ platform: 'telegram', channelConfigId: 12, level: 'viewer' });
    assert.equal(grants.length, 1);
    assert.equal(grants[0].userName, 'Alice Renamed');
    assert.equal((await db.whitelist.getGrant(grant.id))?.chatId, '-10012');

    let enabled = await db.whitelist.findEnabledGrants({
      platform: 'telegram',
      channelConfigId: 12,
      chatId: '-10012',
      userId: '42',
    });
    assert.equal(enabled.length, 1);

    await db.whitelist.updateGrant(grant.id, { enabled: false, level: 'owner' });
    assert.equal((await db.whitelist.getGrant(grant.id))?.level, 'owner');
    enabled = await db.whitelist.findEnabledGrants({
      platform: 'telegram',
      channelConfigId: 12,
      chatId: '-10012',
      userId: '42',
    });
    assert.equal(enabled.length, 0);

    const authCode = await db.whitelist.createAuthCode({
      code: 'REPO1234',
      level: 'admin',
      maxUses: 1,
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
      createdBy: 'test',
    });
    assert.equal((await db.whitelist.getAuthCodeByCode('REPO1234'))?.id, authCode.id);
    assert.ok((await db.whitelist.listAuthCodes()).some((row) => row.id === authCode.id));
    assert.equal((await db.whitelist.redeemAuthCode('REPO1234', Math.floor(Date.now() / 1000)))?.usedCount, 1);
    assert.equal(await db.whitelist.redeemAuthCode('REPO1234', Math.floor(Date.now() / 1000)), undefined);
    await db.whitelist.revokeAuthCode(authCode.id);

    await db.whitelist.deleteGrant(grant.id);
    assert.equal(await db.whitelist.getGrant(grant.id), undefined);
  });

  test('rules repo supports CRUD, scoped chat reads, hits and push-job state transitions', async () => {
    const alertEventId = await createAlertFixture(db, 'rules');
    const target = await db.targets.upsertTarget({
      platform: 'telegram',
      channelConfigId: 13,
      chatId: '-10013',
      displayName: 'Rule target',
    });
    const rule = await db.rules.createRule({
      platform: 'telegram',
      channelConfigId: 13,
      targetId: target.id,
      name: 'Apple rule',
      keywords: ['apple'],
      matchType: 'contains',
      sourceAccounts: ['acc-rules'],
      sourceGroups: ['grp-rules'],
    });

    await assert.rejects(
      db.rules.createRule({
        platform: 'telegram',
        channelConfigId: 13,
        targetId: target.id,
        keywords: ['x'.repeat(201)],
        matchType: 'regex',
      }),
      /正则规则不能超过 200 个字符/,
    );

    let rules = await db.rules.listRules({ platform: 'telegram', channelConfigId: 13, q: 'Apple' });
    assert.equal(rules.length, 1);
    assert.equal(rules[0].targetChat, '-10013');
    assert.deepEqual(rules[0].ingestSources, ['realtime', 'latest-poll']);

    const enabledRules = await db.rules.listEnabledRulesForMatcher();
    assert.ok(enabledRules.some((row) => row.id === rule.id));
    assert.equal((await db.rules.listRulesForChat({ platform: 'telegram', channelConfigId: 13, chatId: '-10013' })).length, 1);
    assert.equal((await db.rules.getRuleForChat({ platform: 'telegram', channelConfigId: 13, chatId: '-10013', ruleId: rule.id }))?.id, rule.id);

    await db.rules.updateRule(rule.id, { name: 'Banana rule', keywords: ['banana'], ingestSources: ['catchup'], enabled: false });
    rules = await db.rules.listRules({ platform: 'telegram', channelConfigId: 13, enabled: false });
    assert.equal(rules.length, 1);
    assert.equal(rules[0].name, 'Banana rule');
    assert.deepEqual(rules[0].ingestSources, ['catchup']);

    // Editing a rule can reassign its push target (regression: updateRule used to
    // silently drop targetId, so the edit modal's target <select> did nothing).
    const movedTarget = await db.targets.upsertTarget({
      platform: 'telegram',
      channelConfigId: 13,
      chatId: '-10099',
      displayName: 'Moved target',
    });
    await db.rules.updateRule(rule.id, { targetId: movedTarget.id });
    assert.equal((await db.rules.listRules({ platform: 'telegram', channelConfigId: 13, enabled: false }))[0].targetChat, '-10099');
    await assert.rejects(db.rules.updateRule(rule.id, { targetId: 0 }), /positive integer/);

    // A rule with neither keywords nor sender filters can never fire — reject
    // it on create, and on updates that would strip the last condition.
    await assert.rejects(
      db.rules.createRule({ platform: 'telegram', channelConfigId: 13, targetId: target.id, keywords: [] }),
      /不能同时为空/,
    );
    await assert.rejects(db.rules.updateRule(rule.id, { keywords: [] }), /不能同时为空/);
    // Swapping keywords for a sender filter in one patch stays valid, as does
    // a toggle-only patch that never touches condition fields.
    await db.rules.updateRule(rule.id, { keywords: [], sourceSenderUids: ['u-777'] });
    await db.rules.updateRule(rule.id, { enabled: true });
    await db.rules.updateRule(rule.id, { keywords: ['banana'], enabled: false });

    const hits = await db.rules.recordRuleHits([
      {
        ruleId: rule.id,
        accountId: 'acc-rules',
        groupId: 'grp-rules',
        messageId: 'msg-rules',
        matchedKeyword: 'banana',
        messageTime: 100,
        senderUid: 'sender-rules',
        senderName: 'Sender rules',
      },
    ]);
    const hitId = hits.get(`${rule.id}\0msg-rules\0banana`);
    assert.ok(hitId);

    await db.rules.insertPushJobs([
      {
        alertEventId,
        platform: 'telegram',
        channelConfigId: 13,
        ruleId: rule.id,
        targetChat: '-10013',
        ruleHitIds: [hitId],
        alertJson: JSON.stringify({ content: 'banana' }),
      },
    ]);
    await db.rules.insertPushJobs([
      {
        alertEventId,
        platform: 'telegram',
        channelConfigId: 13,
        ruleId: rule.id,
        targetChat: '-10013',
        ruleHitIds: [hitId],
        alertJson: JSON.stringify({ content: 'banana' }),
      },
    ]);
    // Throttle activity must see the job while it is still queued, not only
    // after it is sent — otherwise bursts defeat throttleSec entirely.
    assert.ok(await db.rules.getLastPushActivityAtForRule(rule.id));
    let jobs = await db.rules.claimPushJobs('telegram', 10);
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].status, 'sending');

    await db.rules.markPushJobFailed(jobs[0].id, 'temporary failure', -1);
    assert.equal((await db.rules.listRecentPushJobs({ platform: 'telegram', channelConfigId: 13, status: 'failed' })).length, 1);

    jobs = await db.rules.claimPushJobs('telegram', 10);
    assert.equal(jobs.length, 1);
    await db.rules.markPushJobSent(jobs[0].id);
    assert.equal((await db.rules.listRecentPushJobs({ platform: 'telegram', channelConfigId: 13, status: 'sent' })).length, 1);
    assert.equal(await db.rules.countTodayPushesForChat({
      platform: 'telegram',
      channelConfigId: 13,
      chatId: '-10013',
      todayStart: 0,
    }), 1);

    const cancelRule = await db.rules.createRule({
      platform: 'telegram',
      channelConfigId: 13,
      targetId: target.id,
      keywords: ['cancel'],
    });
    await db.rules.insertPushJobs([
      {
        alertEventId,
        platform: 'telegram',
        channelConfigId: 13,
        ruleId: cancelRule.id,
        targetChat: '-10013-cancel',
        ruleHitIds: [],
        alertJson: '{}',
      },
    ]);
    await db.rules.cancelPushJobs('telegram', 13);
    assert.equal((await db.rules.listRecentPushJobs({ status: 'cancelled' })).length, 1);

    const deadRule = await db.rules.createRule({
      platform: 'telegram',
      channelConfigId: 13,
      targetId: target.id,
      keywords: ['dead'],
    });
    await db.rules.insertPushJobs([
      {
        alertEventId,
        platform: 'telegram',
        channelConfigId: 13,
        ruleId: deadRule.id,
        targetChat: '-10013-dead',
        ruleHitIds: [],
        alertJson: '{}',
      },
    ]);
    jobs = await db.rules.claimPushJobs('telegram', 10);
    const deadJob = jobs.find((job) => job.ruleId === deadRule.id);
    assert.ok(deadJob);
    await db.rules.markPushJobDead(deadJob.id, 'permanent failure');
    assert.equal((await db.rules.listRecentPushJobs({ status: 'dead' })).length, 1);

    const deleteTarget = await db.targets.upsertTarget({ platform: 'telegram', channelConfigId: 13, chatId: '-delete-rule' });
    const deleteRule = await db.rules.createRule({ platform: 'telegram', channelConfigId: 13, targetId: deleteTarget.id, keywords: ['delete'] });
    await db.rules.deleteRule(deleteRule.id);
    assert.equal((await db.rules.listRules({ targetId: deleteTarget.id })).length, 0);
  });

  test('rules repo reports phase-3 stats buckets and recent failures', async () => {
    const alertEventId = await createAlertFixture(db, 'stats');
    const target = await db.targets.upsertTarget({
      platform: 'discord',
      channelConfigId: 31,
      chatId: 'chan-stats',
      displayName: 'stats-room',
    });
    const rule = await db.rules.createRule({
      platform: 'discord',
      channelConfigId: 31,
      targetId: target.id,
      name: 'Stats rule',
      keywords: ['apple'],
    });
    const hits = await db.rules.recordRuleHits([
      {
        ruleId: rule.id,
        accountId: 'acc-stats',
        groupId: 'grp-stats',
        messageId: 'msg-stats',
        matchedKeyword: 'apple',
        messageTime: 123,
      },
    ]);
    await db.rules.insertPushJobs([
      {
        alertEventId,
        platform: 'discord',
        channelConfigId: 31,
        ruleId: rule.id,
        targetChat: 'chan-stats',
        ruleHitIds: [hits.get(`${rule.id}\0msg-stats\0apple`) as number],
        alertJson: '{}',
      },
    ]);
    const [job] = await db.rules.claimPushJobs('discord', 1);
    assert.ok(job);
    await db.rules.markPushJobDead(job.id, 'discord 403');

    const chats = await db.rules.listChatStats({ platform: 'discord', channelConfigId: 31 });
    assert.equal(chats.length, 1);
    assert.equal(chats[0].hitCount, 1);
    assert.equal(chats[0].failedCount, 1);

    const rules = await db.rules.listRuleStats({ platform: 'discord', channelConfigId: 31 });
    assert.equal(rules.length, 1);
    assert.equal(rules[0].ruleId, rule.id);
    assert.equal(rules[0].pushCount, 1);

    const keywords = await db.rules.listKeywordStats({ platform: 'discord', channelConfigId: 31 });
    assert.equal(keywords.length, 1);
    assert.equal(keywords[0].keyword, 'apple');
    assert.equal(keywords[0].pushCount, 1);

    const failures = await db.rules.listRecentPushFailures({ platform: 'discord', channelConfigId: 31, limit: 5 });
    assert.equal(failures.length, 1);
    assert.match(failures[0].lastError || '', /403/);

    const recentHits = await db.rules.listRuleHitsForAdmin(rule.id, 5);
    assert.equal(recentHits.length, 1);
    assert.equal(recentHits[0].matchedKeyword, 'apple');
  });

  test('activity repo logs, filters and prunes entries', async () => {
    await db.activity.log({
      kind: 'command',
      action: 'addrule',
      platform: 'telegram',
      channelConfigId: 14,
      chatId: '-10014',
      userId: '42',
      detailJson: { rule: 'apple' },
    });
    await db.activity.log({
      kind: 'auth',
      action: 'bind',
      platform: 'telegram',
      channelConfigId: 14,
      chatId: '-10014',
      userId: '43',
    });
    await db.activity.log({
      kind: 'command',
      action: 'addrule',
      platform: 'discord',
      channelConfigId: 15,
      chatId: '-10014',
      userId: '44',
    });

    let rows = await db.activity.list({
      kind: 'command', platform: 'telegram', channelConfigId: 14, chatId: '-10014', limit: 10,
    });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].action, 'addrule');

    await db.activity.pruneOlderThan(Math.floor(Date.now() / 1000) + 3600);
    rows = await db.activity.list({ chatId: '-10014', limit: 10 });
    assert.equal(rows.length, 0);
  });
});
