import { BOOTSTRAP_OWNER_ID } from '../db/ownership.js';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import type { ChatDatabase } from '../db/index.js';
import { createTestDatabase, createTestNotificationChannel } from '../db/testing.js';
import {
  cmdAddRuleCore,
  cmdDelRuleCore,
  cmdGrantCore,
  cmdHelpCore,
  cmdRecentCore,
  cmdRevokeCore,
  cmdRulesCore,
  cmdSetRuleCore,
  cmdSetRuleMutedCore,
  cmdStatsCore,
  type CommandScope,
} from './commands-core.js';

describe('command-core permission matrix', () => {
  let db: ChatDatabase;
  let targetId: number;
  let ownerRuleId: number;
  let channelConfigId: number;

  before(async () => {
    db = await createTestDatabase();
    channelConfigId = await createTestNotificationChannel(db, 'discord', 'commands');
    targetId = (await db.targets.upsertTarget({
      ownerUserId: BOOTSTRAP_OWNER_ID, platform: 'discord', channelConfigId, chatId: 'chan-1' })).id;
    ownerRuleId = (await db.rules.createRule({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      platform: 'discord',
      channelConfigId,
      targetId,
      keywords: ['owned'],
      createdBy: 'dc:owner',
    })).id;
  });

  after(async () => {
    await db.close();
  });

  function scope(actorLevel: CommandScope['actorLevel'], userId: string): CommandScope {
    return { ownerUserId: BOOTSTRAP_OWNER_ID, platform: 'discord', channelConfigId, chatId: 'chan-1', userId, actorLevel };
  }

  test('owner/admin/viewer/unauthorized matrix for each shared command', async () => {
    const owner = scope('owner', 'owner');
    const admin = scope('admin', 'admin');
    const viewer = scope('viewer', 'viewer');
    const unauthorized = scope(undefined, 'anon');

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

    assert.match(await cmdDelRuleCore(db, admin, String(ownerRuleId)), /只有 owner/);
    assert.match(await cmdGrantCore(db, admin, 'user viewer'), /owner 权限/);
    assert.match(await cmdRevokeCore(db, admin, 'user'), /owner 权限/);
    assert.match(await cmdGrantCore(db, owner, 'user viewer'), /已授权/);
    assert.match(await cmdRevokeCore(db, owner, 'user'), /已撤销/);
    assert.match(await cmdDelRuleCore(db, owner, String(ownerRuleId)), /已删除/);
  });

  test('recent push command formats time in scope timezone', async () => {
    const viewer = scope('viewer', 'viewer');
    viewer.timeZone = 'Asia/Shanghai';
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID, accountId: 'cmd-recent-acc', profileDir: '/tmp/cmd-recent-acc' });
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
    const [event] = await db.alerts.claimPendingAlertEvents(1);
    assert.ok(event);
    const target = await db.targets.upsertTarget({
      ownerUserId: BOOTSTRAP_OWNER_ID, platform: 'discord', channelConfigId, chatId: 'chan-1' });
    const rule = await db.rules.createRule({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      platform: 'discord',
      channelConfigId,
      targetId: target.id,
      keywords: ['recent'],
      createdBy: 'dc:owner',
    });
    await db.rules.insertPushJobs([{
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
    }]);
    const text = await cmdRecentCore(db, viewer, '1');
    assert.match(text, /\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/);
    assert.doesNotMatch(text, /T\d{2}:\d{2}:\d{2}/);
  });

  test('shared command copy follows the actor locale', async () => {
    const english = scope('viewer', 'viewer');
    english.locale = 'en';
    const help = await cmdHelpCore(english);
    const rules = await cmdRulesCore(db, english);
    assert.match(help, /managed by the system/i);
    assert.match(rules.text, /monitoring rules/i);
    assert.doesNotMatch(help + rules.text, /[\u3400-\u9fff]/);
  });
});
