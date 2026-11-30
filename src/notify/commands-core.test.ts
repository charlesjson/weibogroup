import { BOOTSTRAP_OWNER_ID } from '../db/ownership.js';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import type { ChatDatabase } from '../db/index.js';
import { createTestDatabase, createTestNotificationChannel } from '../db/testing.js';
import {
  cmdAddRuleCore,
  cmdAddSenderRuleCore,
  cmdDelRuleCore,
  cmdGrantCore,
  cmdHelpCore,
  cmdRecentCore,
  cmdRevokeCore,
  cmdRuleCardCore,
  cmdRulesCore,
  cmdSetRuleCore,
  cmdSetRuleMutedCore,
  cmdStatsCore,
  type CommandScope,
} from './commands-core.js';
import type { RuleWithDestinations } from '../db/repo/rules.js';

describe('command-core permission matrix', () => {
  let db: ChatDatabase;
  let targetId: number;
  let ownerRuleId: number;
  let channelConfigId: number;

  before(async () => {
    db = await createTestDatabase();
    channelConfigId = await createTestNotificationChannel(db, 'discord', 'commands');
    targetId = (
      await db.targets.upsertTarget({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        platform: 'discord',
        channelConfigId,
        chatId: 'chan-1',
      })
    ).id;
    ownerRuleId = (
      await db.rules.createRule({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        platform: 'discord',
        channelConfigId,
        targetId,
        keywords: ['owned'],
        createdBy: 'dc:owner',
      })
    ).id;
  });

  after(async () => {
    await db.close();
  });

  function scope(actorLevel: CommandScope['actorLevel'], userId: string): CommandScope {
    return {
      ownerUserId: BOOTSTRAP_OWNER_ID,
      platform: 'discord',
      channelConfigId,
      chatId: 'chan-1',
      userId,
      actorLevel,
    };
  }

  test('owner/admin/viewer/unauthorized matrix for each shared command', async () => {
    const owner: CommandScope = scope('owner', 'owner');
    const admin: CommandScope = scope('admin', 'admin');
    const viewer: CommandScope = scope('viewer', 'viewer');
    const unauthorized: CommandScope = scope(undefined, 'anon');

    assert.match((await cmdRulesCore(db, owner)).text, /监控规则/);
    assert.match((await cmdRulesCore(db, admin)).text, /监控规则/);
    assert.match((await cmdRulesCore(db, viewer)).text, /监控规则/);
    assert.match((await cmdRulesCore(db, unauthorized)).text, /未验证/);

    assert.match(await cmdRecentCore(db, viewer, '1'), /最近推送|暂无最近推送/);
    assert.match(await cmdStatsCore(db, viewer, '7d'), /统计/);
    assert.match(await cmdRecentCore(db, unauthorized, '1'), /未验证/);
    assert.match(await cmdStatsCore(db, unauthorized, '7d'), /未验证/);

    assert.match(await cmdAddRuleCore(db, admin, 'apple'), /已添加规则/);
    assert.match(await cmdAddRuleCore(db, viewer, 'apple'), /权限不足/);
    assert.match(await cmdSetRuleCore(db, admin, ownerRuleId + ' keywords banana'), /已更新规则/);
    assert.match(await cmdSetRuleCore(db, viewer, ownerRuleId + ' keywords banana'), /权限不足/);
    assert.match(await cmdSetRuleMutedCore(db, admin, String(ownerRuleId), true), /已静音/);
    assert.match(await cmdSetRuleMutedCore(db, viewer, String(ownerRuleId), true), /权限不足/);

    assert.match(await cmdDelRuleCore(db, admin, String(ownerRuleId)), /owner/);
    assert.match(await cmdGrantCore(db, admin, 'user viewer'), /owner 权限/);
    assert.match(await cmdRevokeCore(db, admin, 'user'), /owner 权限/);
    assert.match(await cmdGrantCore(db, owner, 'user viewer'), /已授权/);
    assert.match(await cmdRevokeCore(db, owner, 'user'), /已撤销/);
    assert.match(await cmdDelRuleCore(db, owner, String(ownerRuleId)), /已删除/);
  });

  test('recent push command formats time in scope timezone', async () => {
    const viewer: CommandScope = scope('viewer', 'viewer');
    viewer.timeZone = 'Asia/Shanghai';
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId: 'cmd-recent-acc',
      profileDir: '/tmp/cmd-recent-acc',
    });
    await db.groups.upsertGroup('cmd-recent-acc', 'cmd-recent-grp', 'Command Recent Group');
    await db.messages.upsertMessage({
      accountId: 'cmd-recent-acc',
      groupId: 'cmd-recent-grp',
      messageId: 'cmd-recent-msg',
      messageTime: 1783654242,
      senderUid: 'sender',
      senderName: 'sender',
      content: 'hello',
      rawJson: {},
    });
    await db.alerts.insertAlertEvent({
      accountId: 'cmd-recent-acc',
      groupId: 'cmd-recent-grp',
      messageId: 'cmd-recent-msg',
      source: 'commands-core-test',
      payloadJson: JSON.stringify({ content: 'hello', messageTime: 1783654242 }),
    });
    const [event]: Awaited<ReturnType<typeof db.alerts.claimPendingAlertEvents>> =
      await db.alerts.claimPendingAlertEvents(1);
    assert.ok(event);
    const target: Awaited<ReturnType<typeof db.targets.upsertTarget>> = await db.targets.upsertTarget({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      platform: 'discord',
      channelConfigId,
      chatId: 'chan-1',
    });
    const rule: Awaited<ReturnType<typeof db.rules.createRule>> = await db.rules.createRule({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      platform: 'discord',
      channelConfigId,
      targetId: target.id,
      keywords: ['recent'],
      createdBy: 'dc:owner',
    });
    await db.rules.insertPushJobs([
      {
        ownerUserId: BOOTSTRAP_OWNER_ID,
        alertEventId: event.id,
        platform: 'discord',
        channelConfigId,
        ruleId: rule.id,
        targetChat: 'chan-1',
        ruleHitIds: [],
        alertJson: JSON.stringify({
          matchedKeywords: ['owned'],
          senderName: 'sender',
          content: 'hello',
          groupName: 'group',
          messageTime: 1783654242,
        }),
      },
    ]);
    const text: string = await cmdRecentCore(db, viewer, '1');
    assert.match(text, /\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/);
    assert.doesNotMatch(text, /T\d{2}:\d{2}:\d{2}/);
  });

  test('admin can monitor a sender UID in the current chat while viewer cannot', async () => {
    const admin: CommandScope = scope('admin', 'sender-admin');
    const viewer: CommandScope = scope('viewer', 'sender-viewer');

    assert.match(await cmdAddSenderRuleCore(db, viewer, '1823418263'), /权限不足/);
    const created: string = await cmdAddSenderRuleCore(db, admin, '1823418263');

    assert.match(created, /已添加.*1823418263/);
    const rules: Awaited<ReturnType<typeof db.rules.listRulesForChat>> =
      await db.rules.listRulesForChat(admin);
    const senderRule: RuleWithDestinations | undefined = rules.find((rule) =>
      rule.sourceSenderUids.includes('1823418263'),
    );
    assert.ok(senderRule);
    assert.deepEqual(senderRule.keywords, []);
    assert.equal(senderRule.destinations[0].targetChat, admin.chatId);
  });

  test('only owner can globally mutate a rule shared with another chat', async () => {
    const otherChannelId: number = await createTestNotificationChannel(db, 'discord', 'commands-shared');
    const currentTarget: Awaited<ReturnType<typeof db.targets.upsertTarget>> = await db.targets.upsertTarget({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      platform: 'discord',
      channelConfigId,
      chatId: 'chan-1',
    });
    const otherTarget: Awaited<ReturnType<typeof db.targets.upsertTarget>> = await db.targets.upsertTarget({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      platform: 'discord',
      channelConfigId: otherChannelId,
      chatId: 'chan-2',
    });
    const shared: Awaited<ReturnType<typeof db.rules.createRule>> = await db.rules.createRule({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      platform: 'discord',
      keywords: ['shared'],
      destinations: [
        { targetId: currentTarget.id, template: 'current-template' },
        { targetId: otherTarget.id, template: 'other-template' },
      ],
      createdBy: 'dc:shared-admin',
    });
    const admin: CommandScope = scope('admin', 'shared-admin');

    assert.match(await cmdSetRuleCore(db, admin, `${shared.id} keywords changed`), /owner/);
    assert.match(await cmdSetRuleMutedCore(db, admin, String(shared.id), true), /owner/);
    assert.match(await cmdDelRuleCore(db, admin, String(shared.id)), /owner/);

    assert.match(await cmdSetRuleCore(db, admin, `${shared.id} template changed-current-template`), /已更新/);
    const [afterTemplateEdit]: Awaited<ReturnType<typeof db.rules.listRules>> = await db.rules.listRules({
      targetId: currentTarget.id,
    });
    assert.equal(
      afterTemplateEdit.destinations.find((destination) => destination.targetId === currentTarget.id)
        ?.template,
      'changed-current-template',
    );
    assert.equal(
      afterTemplateEdit.destinations.find((destination) => destination.targetId === otherTarget.id)?.template,
      'other-template',
    );

    const owner: CommandScope = scope('owner', 'owner');
    assert.match(await cmdSetRuleCore(db, owner, `${shared.id} keywords changed`), /已更新/);
  });

  test('rule card and template edits use the destination for the current chat', async () => {
    const otherChannelId: number = await createTestNotificationChannel(db, 'discord', 'commands-card');
    const currentTarget: Awaited<ReturnType<typeof db.targets.upsertTarget>> = await db.targets.upsertTarget({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      platform: 'discord',
      channelConfigId,
      chatId: 'chan-1',
    });
    const otherTarget: Awaited<ReturnType<typeof db.targets.upsertTarget>> = await db.targets.upsertTarget({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      platform: 'discord',
      channelConfigId: otherChannelId,
      chatId: 'chan-card',
    });
    const rule: Awaited<ReturnType<typeof db.rules.createRule>> = await db.rules.createRule({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      platform: 'discord',
      keywords: ['card'],
      destinations: [
        { targetId: currentTarget.id, template: 'current-template' },
        { targetId: otherTarget.id, template: 'other-template' },
      ],
      createdBy: 'admin',
    });
    const otherScope: CommandScope = {
      ...scope('owner', 'owner'),
      channelConfigId: otherChannelId,
      chatId: 'chan-card',
    };

    const card: Awaited<ReturnType<typeof cmdRuleCardCore>> = await cmdRuleCardCore(db, otherScope, rule.id);
    assert.match(card.text, /other-template/);
    assert.doesNotMatch(card.text, /current-template/);
    await cmdSetRuleCore(db, otherScope, `${rule.id} template changed-other-template`);

    const [stored]: Awaited<ReturnType<typeof db.rules.listRules>> = await db.rules.listRules({
      targetId: currentTarget.id,
    });
    assert.equal(
      stored.destinations.find((destination) => destination.targetId === currentTarget.id)?.template,
      'current-template',
    );
    assert.equal(
      stored.destinations.find((destination) => destination.targetId === otherTarget.id)?.template,
      'changed-other-template',
    );
  });

  test('shared command copy follows the actor locale', async () => {
    const english: CommandScope = scope('viewer', 'viewer');
    english.locale = 'en';
    const help: string = await cmdHelpCore(english);
    const rules: Awaited<ReturnType<typeof cmdRulesCore>> = await cmdRulesCore(db, english);
    assert.match(help, /managed by the system/i);
    assert.match(rules.text, /monitoring rules/i);
    assert.doesNotMatch(help + rules.text, /[\u3400-\u9fff]/);
  });
});
