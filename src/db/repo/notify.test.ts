import { BOOTSTRAP_OWNER_ID } from '../ownership.js';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import type { ChatDatabase } from '../index.js';
import { createTestDatabase } from '../testing.js';
import type { Pool, PoolClient } from 'pg';
import type { RuleInput } from './rules.js';

async function createAlertFixture(db: ChatDatabase, suffix: string): Promise<number> {
  const accountId: string = `acc-${suffix}`;
  const groupId: string = `grp-${suffix}`;
  const messageId: string = `msg-${suffix}`;
  await db.accounts.upsertAccount({
    ownerUserId: BOOTSTRAP_OWNER_ID,
    accountId,
    profileDir: `/tmp/${accountId}`,
  });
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
  const [event]: Awaited<ReturnType<typeof db.alerts.claimPendingAlertEvents>> =
    await db.alerts.claimPendingAlertEvents(1);
  assert.ok(event);
  return event.id;
}

async function createChannel(
  db: ChatDatabase,
  platform: 'telegram' | 'discord',
  suffix: string,
): Promise<number> {
  if (platform === 'telegram') {
    return (
      await db.telegram.upsertTelegramBot({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        label: `Telegram ${suffix}`,
        botToken: `telegram-${suffix}`,
      })
    ).id;
  }
  return (
    await db.discord.upsertDiscordConfig({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      label: `Discord ${suffix}`,
      botToken: `discord-${suffix}`,
    })
  ).id;
}

describe('notify db repos', () => {
  let db: ChatDatabase;

  before(async () => {
    db = await createTestDatabase();
  });

  test('batch rule creation rolls back all rows when a later source account is invalid', async () => {
    const channelConfigId: number = await createChannel(db, 'telegram', 'atomic-import');
    const target: Awaited<ReturnType<typeof db.targets.upsertTarget>> = await db.targets.upsertTarget({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      platform: 'telegram',
      channelConfigId,
      chatId: '-atomic-import',
    });
    const valid: RuleInput = {
      ownerUserId: BOOTSTRAP_OWNER_ID,
      platform: 'telegram',
      channelConfigId,
      targetId: target.id,
      keywords: ['atomic'],
      name: 'must roll back',
    };
    await assert.rejects(db.rules.createRules([valid, { ...valid, sourceAccounts: ['not-owned'] }]));
    assert.deepEqual(await db.rules.listRules({ ownerUserId: BOOTSTRAP_OWNER_ID, channelConfigId }), []);
    const created: Awaited<ReturnType<typeof db.rules.createRules>> = await db.rules.createRules([
      valid,
      { ...valid, name: 'second' },
    ]);
    assert.equal(created.length, 2);
  });

  test('discord config repo supports create, list, update, enabled filter and delete', async () => {
    const created: { id: number } = await db.discord.upsertDiscordConfig({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      label: 'Discord main',
      botToken: 'secret-token',
      applicationId: '123456789012345678',
      apiBase: 'https://discord.test/api',
      defaultTarget: '987654321098765432',
      remarks: 'primary',
    });
    let rows: Awaited<ReturnType<typeof db.discord.listDiscordConfigs>> =
      await db.discord.listDiscordConfigs();
    assert.ok(rows.some((row) => row.id === created.id && row.applicationId === '123456789012345678'));
    assert.ok(rows.find((row) => row.id === created.id)?.botToken.includes('secret-token'));

    await db.discord.upsertDiscordConfig({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      id: created.id,
      label: 'Discord renamed',
      botToken: '',
      enabled: false,
      remarks: 'updated',
    });
    assert.equal((await db.discord.getDiscordConfigById(created.id))?.label, 'Discord renamed');
    assert.equal((await db.discord.getDiscordConfigById(created.id))?.botToken, 'secret-token');
    assert.equal(
      (await db.discord.listEnabledDiscordConfigs()).some((row) => row.id === created.id),
      false,
    );

    await db.discord.deleteDiscordConfig(created.id, BOOTSTRAP_OWNER_ID);
    assert.equal(await db.discord.getDiscordConfigById(created.id), undefined);
  });

  test('deleting a channel removes its live graph and cancels runnable jobs atomically', async () => {
    const channelConfigId: number = await createChannel(db, 'telegram', 'delete-lifecycle');
    const alertEventId: number = await createAlertFixture(db, 'delete-lifecycle');
    const target: Awaited<ReturnType<typeof db.targets.upsertTarget>> = await db.targets.upsertTarget({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      platform: 'telegram',
      channelConfigId,
      chatId: '-delete-lifecycle',
    });
    await db.whitelist.upsertGrant({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      platform: 'telegram',
      channelConfigId,
      chatId: '-delete-lifecycle',
      userId: 'operator',
      level: 'owner',
    });
    const rule: Awaited<ReturnType<typeof db.rules.createRule>> = await db.rules.createRule({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      platform: 'telegram',
      channelConfigId,
      targetId: target.id,
      keywords: ['delete'],
    });
    await db.rules.insertPushJobs([
      {
        ownerUserId: BOOTSTRAP_OWNER_ID,
        alertEventId,
        platform: 'telegram',
        channelConfigId,
        ruleId: rule.id,
        targetChat: '-delete-lifecycle',
        ruleHitIds: [],
        alertJson: '{}',
      },
    ]);

    assert.equal(await db.telegram.deleteTelegramBot(channelConfigId, BOOTSTRAP_OWNER_ID), true);
    assert.equal(await db.telegram.getTelegramBotById(channelConfigId, BOOTSTRAP_OWNER_ID), undefined);
    assert.equal(
      (await db.targets.listTargets({ ownerUserId: BOOTSTRAP_OWNER_ID, channelConfigId })).length,
      0,
    );
    assert.equal(
      (await db.whitelist.listGrants({ ownerUserId: BOOTSTRAP_OWNER_ID, channelConfigId })).length,
      0,
    );
    assert.equal((await db.rules.listRules({ ownerUserId: BOOTSTRAP_OWNER_ID, channelConfigId })).length, 0);
    const [job]: Awaited<ReturnType<typeof db.rules.listRecentPushJobs>> = await db.rules.listRecentPushJobs({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      platform: 'telegram',
      channelConfigId,
      status: 'cancelled',
    });
    assert.ok(job);
    assert.equal(job.ruleId, null);
    assert.equal(await db.telegram.deleteTelegramBot(channelConfigId, BOOTSTRAP_OWNER_ID), false);
  });

  after(async () => {
    await db.close();
  });

  test('targets repo supports upsert, filters, metadata update and delete', async () => {
    const telegramChannelId: number = await createChannel(db, 'telegram', 'targets');
    const discordChannelId: number = await createChannel(db, 'discord', 'targets');
    const created: Awaited<ReturnType<typeof db.targets.upsertTarget>> = await db.targets.upsertTarget({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      platform: 'telegram',
      channelConfigId: telegramChannelId,
      chatId: '-10011',
      chatType: 'group',
      displayName: 'Old name',
      username: 'old',
      source: 'manual',
    });
    const updated: Awaited<ReturnType<typeof db.targets.upsertTarget>> = await db.targets.upsertTarget({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      platform: 'telegram',
      channelConfigId: telegramChannelId,
      chatId: '-10011',
      displayName: 'New name',
      username: 'new',
    });
    assert.equal(updated.id, created.id);

    let rows: Awaited<ReturnType<typeof db.targets.listTargets>> = await db.targets.listTargets({
      platform: 'telegram',
      channelConfigId: telegramChannelId,
      q: 'New',
    });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].displayName, 'New name');

    const byId: Awaited<ReturnType<typeof db.targets.getTarget>> = await db.targets.getTarget(created.id);
    assert.equal(byId?.chatId, '-10011');

    await db.targets.updateTarget(created.id, { enabled: false, chatType: 'supergroup' }, BOOTSTRAP_OWNER_ID);
    rows = await db.targets.listTargets({
      platform: 'telegram',
      channelConfigId: telegramChannelId,
      enabled: false,
    });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].chatType, 'supergroup');

    // The shared update must keep all three resource dimensions bound.
    for (const scope of [
      { platform: 'discord' as const, channelConfigId: telegramChannelId, chatId: '-10011' },
      { platform: 'telegram' as const, channelConfigId: telegramChannelId + 10000, chatId: '-10011' },
      { platform: 'telegram' as const, channelConfigId: telegramChannelId, chatId: '-different-chat' },
    ]) {
      await db.targets.backfillTargetMetadata({ ...scope, displayName: 'Unrelated target' });
      assert.equal((await db.targets.getTarget(created.id))?.displayName, 'New name');
    }
    await db.targets.backfillTargetMetadata({
      platform: 'telegram',
      channelConfigId: telegramChannelId,
      chatId: '-10011',
      displayName: 'Backfilled',
      username: 'backfilled',
    });
    assert.equal((await db.targets.getTarget(created.id))?.displayName, 'Backfilled');
    assert.equal((await db.targets.getTarget(created.id))?.chatType, '');
    assert.equal((await db.targets.getTarget(created.id))?.enabled, 0);

    const discordTarget: Awaited<ReturnType<typeof db.targets.upsertTarget>> = await db.targets.upsertTarget({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      platform: 'discord',
      channelConfigId: discordChannelId,
      chatId: '123456789012345678',
      source: 'manual',
    });
    await db.targets.backfillTargetMetadata({
      platform: 'discord',
      channelConfigId: discordChannelId,
      chatId: '123456789012345678',
      chatType: 'guild_text',
      displayName: 'alerts',
    });
    assert.equal((await db.targets.getTarget(discordTarget.id))?.displayName, 'alerts');

    await db.targets.deleteTarget(created.id, BOOTSTRAP_OWNER_ID);
    assert.equal(await db.targets.getTarget(created.id), undefined);
  });

  test('rules reject foreign platforms while allowing routes across same-platform channels', async () => {
    const ownedChannelId: number = await createChannel(db, 'telegram', 'scope-owned');
    const foreignChannelId: number = await createChannel(db, 'telegram', 'scope-foreign');
    const discordChannelId: number = await createChannel(db, 'discord', 'scope-foreign-platform');
    const ownedTarget: Awaited<ReturnType<typeof db.targets.upsertTarget>> = await db.targets.upsertTarget({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      platform: 'telegram',
      channelConfigId: ownedChannelId,
      chatId: '-100301',
    });
    const foreignChannelTarget: Awaited<ReturnType<typeof db.targets.upsertTarget>> =
      await db.targets.upsertTarget({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        platform: 'telegram',
        channelConfigId: foreignChannelId,
        chatId: '-100302',
      });
    const foreignPlatformTarget: Awaited<ReturnType<typeof db.targets.upsertTarget>> =
      await db.targets.upsertTarget({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        platform: 'discord',
        channelConfigId: discordChannelId,
        chatId: '301301',
      });

    const input: Omit<RuleInput, 'targetId'> = {
      ownerUserId: BOOTSTRAP_OWNER_ID,
      platform: 'telegram',
      channelConfigId: ownedChannelId,
      name: 'Scoped rule',
      keywords: ['scope'],
      ingestSources: ['realtime'],
    };
    await assert.rejects(
      db.rules.createRule({
        ...input,
        targetId: foreignChannelTarget.id,
      }),
      /target.*platform.*channel/i,
    );
    await assert.rejects(
      db.rules.createRule({
        ...input,
        targetId: foreignPlatformTarget.id,
      }),
      /target.*platform.*channel/i,
    );

    const created: Awaited<ReturnType<typeof db.rules.createRule>> = await db.rules.createRule({
      ...input,
      targetId: ownedTarget.id,
    });
    await db.rules.updateRule(
      created.id,
      {
        targetIds: [ownedTarget.id, foreignChannelTarget.id],
      },
      BOOTSTRAP_OWNER_ID,
    );
    await assert.rejects(
      db.rules.updateRule(created.id, { targetId: foreignPlatformTarget.id }, BOOTSTRAP_OWNER_ID),
      /target.*platform.*channel/i,
    );
    const [stored]: Awaited<ReturnType<typeof db.rules.listRules>> = await db.rules.listRules({
      platform: 'telegram',
      channelConfigId: ownedChannelId,
    });
    assert.deepEqual(
      stored.destinations.map((destination) => destination.targetId).sort((a, b) => a - b),
      [ownedTarget.id, foreignChannelTarget.id].sort((a, b) => a - b),
    );
  });

  test('matcher loads every enabled rule without waiting on hit history', async () => {
    const matcherDb: ChatDatabase = await createTestDatabase({ poolMax: 2 });
    const pool: Pool = (matcherDb as unknown as { pool: Pool }).pool;
    try {
      await matcherDb.auth.register({
        username: 'matcher-owner',
        passwordHash: 'test',
        registrationEnabled: true,
      });
      const foreignOwner: Awaited<ReturnType<typeof matcherDb.auth.register>> = await matcherDb.auth.register(
        {
          username: 'matcher-foreign',
          passwordHash: 'test',
          registrationEnabled: true,
        },
      );
      const channelConfigId: number = await createChannel(matcherDb, 'telegram', 'paged-rules');
      const target: Awaited<ReturnType<typeof matcherDb.targets.upsertTarget>> =
        await matcherDb.targets.upsertTarget({
          ownerUserId: BOOTSTRAP_OWNER_ID,
          platform: 'telegram',
          channelConfigId,
          chatId: 'paged-chat',
        });
      const inserted = await pool.query<{ id: number }>(
        `
        INSERT INTO monitor_rules (owner_user_id, platform, name, keywords, created_at, updated_at)
        SELECT $1, 'telegram', 'rule-' || value, '["x"]'::jsonb, 100, 100
        FROM generate_series(1, 5001) AS value RETURNING id
      `,
        [BOOTSTRAP_OWNER_ID],
      );
      const ids: number[] = inserted.rows.map((row) => row.id).sort((a, b) => b - a);
      await pool.query(
        `
        INSERT INTO monitor_rules (owner_user_id, platform, enabled, created_at, updated_at)
        VALUES ($1, 'telegram', 0, 101, 101), ($2, 'telegram', 1, 101, 101)
      `,
        [BOOTSTRAP_OWNER_ID, foreignOwner.id],
      );
      await pool.query(
        `
        INSERT INTO monitor_rule_destinations
          (owner_user_id, platform, rule_id, target_id, created_at, updated_at)
        VALUES ($1, 'telegram', $2, $4, 100, 100), ($1, 'telegram', $3, $4, 100, 100)
      `,
        [BOOTSTRAP_OWNER_ID, ids[0], ids.at(-1), target.id],
      );
      await createAlertFixture(matcherDb, 'paged');
      await matcherDb.rules.recordRuleHits([
        {
          ruleId: ids.at(-1)!,
          accountId: 'acc-paged',
          groupId: 'grp-paged',
          messageId: 'msg-paged',
          matchedKeyword: 'x',
        },
      ]);

      // A busy historical-hit table must not delay refreshing matcher configuration.
      const blocker: PoolClient = await pool.connect();
      try {
        await blocker.query('BEGIN');
        await blocker.query('LOCK TABLE rule_hits IN ACCESS EXCLUSIVE MODE');
        await pool.query("SET statement_timeout = '2s'");
        const rules: Awaited<ReturnType<typeof matcherDb.rules.listEnabledRulesForMatcher>> =
          await matcherDb.rules.listEnabledRulesForMatcher(BOOTSTRAP_OWNER_ID);
        assert.deepEqual(
          rules.map((rule) => rule.id),
          ids,
        );
        assert.equal(rules[0].destinations[0].targetChat, 'paged-chat');
        assert.equal(rules.at(-1)?.destinations[0].targetId, target.id);
        assert.equal((await matcherDb.rules.listEnabledRulesForMatcher()).length, 5002);
        assert.deepEqual(await matcherDb.rules.listEnabledRulesForMatcher('missing-owner'), []);
      } finally {
        await blocker.query('ROLLBACK');
        blocker.release();
      }
      const oldest: Awaited<ReturnType<typeof matcherDb.rules.listRules>> = await matcherDb.rules.listRules({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        enabled: true,
        limit: 1,
        offset: 5000,
      });
      assert.equal(oldest[0].hitCount, 1, 'management reads still include historical hit counts');
    } finally {
      await matcherDb.close();
    }
  });

  test('whitelist repo supports grants, scoped lookups and auth-code lifecycle', async () => {
    const channelConfigId: number = await createChannel(db, 'telegram', 'whitelist');
    const grant: Awaited<ReturnType<typeof db.whitelist.upsertGrant>> = await db.whitelist.upsertGrant({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      platform: 'telegram',
      channelConfigId,
      chatId: '-10012',
      chatType: 'group',
      userId: '42',
      userName: 'alice',
      level: 'admin',
      source: 'test',
      verifiedAt: 123,
    });
    const sameGrant: Awaited<ReturnType<typeof db.whitelist.upsertGrant>> = await db.whitelist.upsertGrant({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      platform: 'telegram',
      channelConfigId,
      chatId: '-10012',
      userId: '42',
      userName: 'Alice Renamed',
      level: 'viewer',
    });
    assert.equal(sameGrant.id, grant.id);

    let grants: Awaited<ReturnType<typeof db.whitelist.listGrants>> = await db.whitelist.listGrants({
      platform: 'telegram',
      channelConfigId,
      level: 'viewer',
    });
    assert.equal(grants.length, 1);
    assert.equal(grants[0].userName, 'Alice Renamed');
    assert.equal((await db.whitelist.getGrant(grant.id))?.chatId, '-10012');

    let enabled: Awaited<ReturnType<typeof db.whitelist.findEnabledGrants>> =
      await db.whitelist.findEnabledGrants({
        platform: 'telegram',
        channelConfigId,
        chatId: '-10012',
        userId: '42',
      });
    assert.equal(enabled.length, 1);

    await db.whitelist.updateGrant(grant.id, { enabled: false, level: 'owner' }, BOOTSTRAP_OWNER_ID);
    assert.equal((await db.whitelist.getGrant(grant.id))?.level, 'owner');
    enabled = await db.whitelist.findEnabledGrants({
      platform: 'telegram',
      channelConfigId,
      chatId: '-10012',
      userId: '42',
    });
    assert.equal(enabled.length, 0);

    const authCode: Awaited<ReturnType<typeof db.whitelist.createAuthCode>> =
      await db.whitelist.createAuthCode({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        code: 'REPO1234',
        level: 'admin',
        maxUses: 1,
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
        createdBy: 'test',
      });
    assert.equal((await db.whitelist.getAuthCodeByCode('REPO1234'))?.id, authCode.id);
    assert.ok((await db.whitelist.listAuthCodes()).some((row) => row.id === authCode.id));
    assert.equal(
      (await db.whitelist.redeemAuthCode('REPO1234', Math.floor(Date.now() / 1000)))?.usedCount,
      1,
    );
    assert.equal(await db.whitelist.redeemAuthCode('REPO1234', Math.floor(Date.now() / 1000)), undefined);
    await db.whitelist.revokeAuthCode(authCode.id, BOOTSTRAP_OWNER_ID);

    await db.whitelist.deleteGrant(grant.id, BOOTSTRAP_OWNER_ID);
    assert.equal(await db.whitelist.getGrant(grant.id), undefined);
  });

  test('rules repo supports CRUD, scoped chat reads, hits and push-job state transitions', async () => {
    const alertEventId: number = await createAlertFixture(db, 'rules');
    const channelConfigId: number = await createChannel(db, 'telegram', 'rules');
    const target: Awaited<ReturnType<typeof db.targets.upsertTarget>> = await db.targets.upsertTarget({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      platform: 'telegram',
      channelConfigId,
      chatId: '-10013',
      displayName: 'Rule target',
    });
    const rule: Awaited<ReturnType<typeof db.rules.createRule>> = await db.rules.createRule({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      platform: 'telegram',
      channelConfigId,
      targetId: target.id,
      name: 'Apple rule',
      keywords: ['apple'],
      matchType: 'contains',
      sourceAccounts: ['acc-rules'],
      sourceGroups: ['grp-rules'],
    });

    await assert.rejects(
      db.rules.createRule({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        platform: 'telegram',
        channelConfigId,
        targetId: target.id,
        keywords: ['x'.repeat(201)],
        matchType: 'regex',
      }),
      /正则规则不能超过 200 个字符/,
    );

    let rules: Awaited<ReturnType<typeof db.rules.listRules>> = await db.rules.listRules({
      platform: 'telegram',
      channelConfigId,
      q: 'Apple',
    });
    assert.equal(rules.length, 1);
    assert.equal(rules[0].destinations[0].targetChat, '-10013');
    assert.deepEqual(rules[0].ingestSources, ['realtime', 'latest-poll']);

    const enabledRules: Awaited<ReturnType<typeof db.rules.listEnabledRulesForMatcher>> =
      await db.rules.listEnabledRulesForMatcher();
    assert.ok(enabledRules.some((row) => row.id === rule.id));
    assert.equal(
      (await db.rules.listRulesForChat({ platform: 'telegram', channelConfigId, chatId: '-10013' })).length,
      1,
    );
    assert.equal(
      (
        await db.rules.getRuleForChat({
          platform: 'telegram',
          channelConfigId,
          chatId: '-10013',
          ruleId: rule.id,
        })
      )?.id,
      rule.id,
    );

    await db.rules.updateRule(
      rule.id,
      { name: 'Banana rule', keywords: ['banana'], ingestSources: ['catchup'], enabled: false },
      BOOTSTRAP_OWNER_ID,
    );
    rules = await db.rules.listRules({ platform: 'telegram', channelConfigId, enabled: false });
    assert.equal(rules.length, 1);
    assert.equal(rules[0].name, 'Banana rule');
    assert.deepEqual(rules[0].ingestSources, ['catchup']);

    // Editing a rule can reassign its push target (regression: updateRule used to
    // silently drop targetId, so the edit modal's target <select> did nothing).
    const movedTarget: Awaited<ReturnType<typeof db.targets.upsertTarget>> = await db.targets.upsertTarget({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      platform: 'telegram',
      channelConfigId,
      chatId: '-10099',
      displayName: 'Moved target',
    });
    await db.rules.updateRule(rule.id, { targetId: movedTarget.id }, BOOTSTRAP_OWNER_ID);
    assert.equal(
      (await db.rules.listRules({ platform: 'telegram', channelConfigId, enabled: false }))[0].destinations[0]
        .targetChat,
      '-10099',
    );
    await assert.rejects(
      db.rules.updateRule(rule.id, { targetId: 0 }, BOOTSTRAP_OWNER_ID),
      /positive integer/,
    );

    // A rule with neither keywords nor sender filters can never fire — reject
    // it on create, and on updates that would strip the last condition.
    await assert.rejects(
      db.rules.createRule({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        platform: 'telegram',
        channelConfigId,
        targetId: target.id,
        keywords: [],
      }),
      /不能同时为空/,
    );
    await assert.rejects(db.rules.updateRule(rule.id, { keywords: [] }, BOOTSTRAP_OWNER_ID), /不能同时为空/);
    // Swapping keywords for a sender filter in one patch stays valid, as does
    // a toggle-only patch that never touches condition fields.
    await db.rules.updateRule(rule.id, { keywords: [], sourceSenderUids: ['u-777'] }, BOOTSTRAP_OWNER_ID);
    await db.rules.updateRule(rule.id, { enabled: true }, BOOTSTRAP_OWNER_ID);
    await db.rules.updateRule(rule.id, { keywords: ['banana'], enabled: false }, BOOTSTRAP_OWNER_ID);

    const hits: Map<string, number> = await db.rules.recordRuleHits([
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
    const hitId: number | undefined = hits.get(`${rule.id}\0msg-rules\0banana`);
    assert.ok(hitId);

    await db.rules.insertPushJobs([
      {
        ownerUserId: BOOTSTRAP_OWNER_ID,
        alertEventId,
        platform: 'telegram',
        channelConfigId,
        ruleId: rule.id,
        targetChat: '-10099',
        ruleHitIds: [hitId],
        alertJson: JSON.stringify({ content: 'banana' }),
      },
    ]);
    await db.rules.insertPushJobs([
      {
        ownerUserId: BOOTSTRAP_OWNER_ID,
        alertEventId,
        platform: 'telegram',
        channelConfigId,
        ruleId: rule.id,
        targetChat: '-10099',
        ruleHitIds: [hitId],
        alertJson: JSON.stringify({ content: 'banana' }),
      },
    ]);
    // Throttle activity must see the job while it is still queued, not only
    // after it is sent — otherwise bursts defeat throttleSec entirely.
    const [storedRule]: Awaited<ReturnType<typeof db.rules.listRules>> = await db.rules.listRules({
      targetId: movedTarget.id,
    });
    assert.ok(await db.rules.getLastPushActivityAtForDestination(storedRule.destinations[0].id));
    let jobs: Awaited<ReturnType<typeof db.rules.claimPushJobs>> = await db.rules.claimPushJobs(
      'telegram',
      10,
    );
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].status, 'sending');

    await db.rules.markPushJobFailed(jobs[0].id, jobs[0].claimToken!, 'temporary failure', -1);
    assert.equal(
      (await db.rules.listRecentPushJobs({ platform: 'telegram', channelConfigId, status: 'failed' })).length,
      1,
    );

    jobs = await db.rules.claimPushJobs('telegram', 10);
    assert.equal(jobs.length, 1);
    await db.rules.markPushJobSent(jobs[0].id, jobs[0].claimToken!);
    assert.equal(
      (await db.rules.listRecentPushJobs({ platform: 'telegram', channelConfigId, status: 'sent' })).length,
      1,
    );
    assert.equal(
      await db.rules.countTodayPushesForChat({
        platform: 'telegram',
        channelConfigId,
        chatId: '-10099',
        todayStart: 0,
      }),
      1,
    );

    const cancelRule: Awaited<ReturnType<typeof db.rules.createRule>> = await db.rules.createRule({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      platform: 'telegram',
      channelConfigId,
      targetId: target.id,
      keywords: ['cancel'],
    });
    await db.rules.insertPushJobs([
      {
        ownerUserId: BOOTSTRAP_OWNER_ID,
        alertEventId,
        platform: 'telegram',
        channelConfigId,
        ruleId: cancelRule.id,
        targetChat: '-10013',
        ruleHitIds: [],
        alertJson: '{}',
      },
    ]);
    await db.rules.cancelPushJobs('telegram', channelConfigId);
    assert.equal((await db.rules.listRecentPushJobs({ channelConfigId, status: 'cancelled' })).length, 1);

    const deadRule: Awaited<ReturnType<typeof db.rules.createRule>> = await db.rules.createRule({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      platform: 'telegram',
      channelConfigId,
      targetId: target.id,
      keywords: ['dead'],
    });
    await db.rules.insertPushJobs([
      {
        ownerUserId: BOOTSTRAP_OWNER_ID,
        alertEventId,
        platform: 'telegram',
        channelConfigId,
        ruleId: deadRule.id,
        targetChat: '-10013',
        ruleHitIds: [],
        alertJson: '{}',
      },
    ]);
    jobs = await db.rules.claimPushJobs('telegram', 10);
    const deadJob: (typeof jobs)[number] | undefined = jobs.find((job) => job.ruleId === deadRule.id);
    assert.ok(deadJob);
    await db.rules.markPushJobDead(deadJob.id, deadJob.claimToken!, 'permanent failure');
    assert.equal((await db.rules.listRecentPushJobs({ status: 'dead' })).length, 1);

    const deleteTarget: Awaited<ReturnType<typeof db.targets.upsertTarget>> = await db.targets.upsertTarget({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      platform: 'telegram',
      channelConfigId,
      chatId: '-delete-rule',
    });
    const deleteRule: Awaited<ReturnType<typeof db.rules.createRule>> = await db.rules.createRule({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      platform: 'telegram',
      channelConfigId,
      targetId: deleteTarget.id,
      keywords: ['delete'],
    });
    await db.rules.deleteRule(deleteRule.id, BOOTSTRAP_OWNER_ID);
    assert.equal((await db.rules.listRules({ targetId: deleteTarget.id })).length, 0);
  });

  test('rules repo reports phase-3 stats buckets and recent failures', async () => {
    const alertEventId: number = await createAlertFixture(db, 'stats');
    const channelConfigId: number = await createChannel(db, 'discord', 'stats');
    const target: Awaited<ReturnType<typeof db.targets.upsertTarget>> = await db.targets.upsertTarget({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      platform: 'discord',
      channelConfigId,
      chatId: 'chan-stats',
      displayName: 'stats-room',
    });
    const rule: Awaited<ReturnType<typeof db.rules.createRule>> = await db.rules.createRule({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      platform: 'discord',
      channelConfigId,
      targetId: target.id,
      name: 'Stats rule',
      keywords: ['apple'],
    });
    const hits: Map<string, number> = await db.rules.recordRuleHits([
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
        ownerUserId: BOOTSTRAP_OWNER_ID,
        alertEventId,
        platform: 'discord',
        channelConfigId,
        ruleId: rule.id,
        targetChat: 'chan-stats',
        ruleHitIds: [hits.get(`${rule.id}\0msg-stats\0apple`) as number],
        alertJson: '{}',
      },
    ]);
    const [job]: Awaited<ReturnType<typeof db.rules.claimPushJobs>> = await db.rules.claimPushJobs(
      'discord',
      1,
    );
    assert.ok(job);
    await db.rules.markPushJobDead(job.id, job.claimToken!, 'discord 403');

    const chats: Awaited<ReturnType<typeof db.rules.listChatStats>> = await db.rules.listChatStats({
      platform: 'discord',
      channelConfigId,
    });
    assert.equal(chats.length, 1);
    assert.equal(chats[0].hitCount, 1);
    assert.equal(chats[0].failedCount, 1);

    const rules: Awaited<ReturnType<typeof db.rules.listRuleStats>> = await db.rules.listRuleStats({
      platform: 'discord',
      channelConfigId,
    });
    assert.equal(rules.length, 1);
    assert.equal(rules[0].ruleId, rule.id);
    assert.equal(rules[0].pushCount, 1);

    const keywords: Awaited<ReturnType<typeof db.rules.listKeywordStats>> = await db.rules.listKeywordStats({
      platform: 'discord',
      channelConfigId,
    });
    assert.equal(keywords.length, 1);
    assert.equal(keywords[0].keyword, 'apple');
    assert.equal(keywords[0].pushCount, 1);

    const failures: Awaited<ReturnType<typeof db.rules.listRecentPushFailures>> =
      await db.rules.listRecentPushFailures({
        platform: 'discord',
        channelConfigId,
        limit: 5,
      });
    assert.equal(failures.length, 1);
    assert.match(failures[0].lastError || '', /403/);

    const recentHits: Awaited<ReturnType<typeof db.rules.listRuleHitsForAdmin>> =
      await db.rules.listRuleHitsForAdmin(rule.id, 5);
    assert.equal(recentHits.length, 1);
    assert.equal(recentHits[0].matchedKeyword, 'apple');
  });

  test('activity repo logs, filters and prunes entries', async () => {
    await db.activity.log({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      kind: 'command',
      action: 'addrule',
      platform: 'telegram',
      channelConfigId: 14,
      chatId: '-10014',
      userId: '42',
      detailJson: { rule: 'apple' },
    });
    await db.activity.log({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      kind: 'auth',
      action: 'bind',
      platform: 'telegram',
      channelConfigId: 14,
      chatId: '-10014',
      userId: '43',
    });
    await db.activity.log({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      kind: 'command',
      action: 'addrule',
      platform: 'discord',
      channelConfigId: 15,
      chatId: '-10014',
      userId: '44',
    });

    let rows: Awaited<ReturnType<typeof db.activity.list>> = await db.activity.list({
      kind: 'command',
      platform: 'telegram',
      channelConfigId: 14,
      chatId: '-10014',
      limit: 10,
    });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].action, 'addrule');

    await db.activity.pruneOlderThan(Math.floor(Date.now() / 1000) + 3600);
    rows = await db.activity.list({ chatId: '-10014', limit: 10 });
    assert.equal(rows.length, 0);
  });
});
