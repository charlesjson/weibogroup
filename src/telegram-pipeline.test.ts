import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { ChatDatabase } from './db/index.js';
import { createTestDatabase } from './db/testing.js';

async function makeDb(): Promise<ChatDatabase> {
  return createTestDatabase();
}

async function seedBot(db: ChatDatabase, label = 'bot'): Promise<number> {
  const bot = await db.telegram.upsertTelegramBot({
    label,
    botToken: `token-${label}`,
    chatId: '',
  });
  return bot.id;
}

describe('telegram pipeline db helpers', () => {
  test('backfills missing alert_events from saved messages', async () => {
    const db = await makeDb();
    await db.accounts.upsertAccount({ accountId: 'acc1', profileDir: '/tmp/test' });
    await db.groups.upsertGroup('acc1', 'g1', 'Group One');
    await db.messages.upsertUser({ accountId: 'acc1', uid: 'u1', screenName: 'Alice', rawJson: {} });
    await db.messages.upsertMessage({
      accountId: 'acc1',
      groupId: 'g1',
      messageId: 'm1',
      messageTime: 100,
      senderUid: 'u1',
      senderName: 'Alice',
      content: 'hello apple',
      source: 'realtime',
      alertEligible: true,
      rawJson: {},
    });
    // Index-only history rows (alert_eligible = 0) must never be recovered into alerts.
    await db.messages.upsertMessage({
      accountId: 'acc1',
      groupId: 'g1',
      messageId: 'm0',
      messageTime: 50,
      senderUid: 'u1',
      senderName: 'Alice',
      content: 'old backfilled row',
      source: 'backfill',
      alertEligible: false,
      rawJson: {},
    });

    assert.equal(await db.alerts.backfillAlertEventsFromMessages(10), 1);
    assert.equal(await db.alerts.backfillAlertEventsFromMessages(10), 0);

    const events = await db.alerts.claimPendingAlertEvents(10);
    assert.equal(events.length, 1);
    const payload = JSON.parse(events[0].payloadJson) as Record<string, string>;
    assert.equal(payload.groupName, 'Group One');
    assert.equal(payload.senderName, 'Alice');
    await db.close();
  });

  test('stores telegram routes including sender filters', async () => {
    const db = await makeDb();
    const botId = await seedBot(db, 'route-bot');

    const route = await db.telegram.createTelegramRoute({
      botId,
      label: '指定人监控',
      targetChats: '@target_channel',
      filterSenderUids: '123,456',
      filterSenderNames: 'Alice,Bob',
      keywords: '',
    });

    const routes = await db.telegram.listTelegramRoutes();
    const stored = routes.find((item) => item.id === route.id);
    assert.ok(stored);
    assert.equal(stored?.filterSenderUids, '123,456');
    assert.equal(stored?.filterSenderNames, 'Alice,Bob');
    await db.close();
  });

  test('keyword alert stats include trigger counts and last hit time', async () => {
    const db = await makeDb();
    await db.accounts.upsertAccount({ accountId: 'acc1', profileDir: '/tmp/test' });
    await db.groups.upsertGroup('acc1', 'g1', 'Group One');
    await db.messages.upsertMessage({
      accountId: 'acc1',
      groupId: 'g1',
      messageId: 'm1',
      messageTime: 100,
      content: 'apple one',
      rawJson: {},
    });
    await db.messages.upsertMessage({
      accountId: 'acc1',
      groupId: 'g1',
      messageId: 'm2',
      messageTime: 200,
      content: 'apple two',
      rawJson: {},
    });
    await db.keywords.addKeywordAlert('apple');
    await db.keywords.recordKeywordHits([
      {
        accountId: 'acc1',
        groupId: 'g1',
        messageId: 'm1',
        keyword: 'apple',
        messageTime: 100,
      },
      {
        accountId: 'acc1',
        groupId: 'g1',
        messageId: 'm2',
        keyword: 'apple',
        messageTime: 200,
      },
    ]);

    const [keyword] = await db.keywords.listKeywordAlerts();
    assert.ok(keyword);
    assert.equal(keyword.keyword, 'apple');
    assert.equal(keyword.hitCount, 2);
    assert.equal(keyword.lastHitAt, 200);
    await db.close();
  });

  test('deduplicates telegram jobs by alert_event + route + target', async () => {
    const db = await makeDb();
    const botId = await seedBot(db, 'job-bot');
    const route = await db.telegram.createTelegramRoute({
      botId,
      label: '关键词路由',
      targetChats: '@chan',
      keywords: 'apple',
    });
    await db.alerts.insertAlertEvent({
      accountId: 'acc1',
      groupId: 'g1',
      messageId: 'm1',
      source: 'weibo-collector',
      payloadJson: JSON.stringify({
        content: 'apple',
        senderName: 'Alice',
        groupName: 'Group One',
        messageTime: 100,
      }),
    });
    const [event] = await db.alerts.claimPendingAlertEvents(1);

    await db.telegram.insertTelegramJobs([
      {
        alertEventId: event.id,
        routeId: route.id,
        botId,
        targetChat: '@chan',
        keywords: ['apple'],
        keywordHitIds: [],
        alertJson: JSON.stringify({ content: 'apple' }),
      },
    ]);
    await db.telegram.insertTelegramJobs([
      {
        alertEventId: event.id,
        routeId: route.id,
        botId,
        targetChat: '@chan',
        keywords: ['apple'],
        keywordHitIds: [],
        alertJson: JSON.stringify({ content: 'apple' }),
      },
    ]);

    const jobs = await db.telegram.claimTelegramJobs(10);
    assert.equal(jobs.length, 1);
    await db.close();
  });
});
