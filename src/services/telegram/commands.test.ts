import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import type { ChatDatabase } from '../../db/index.js';
import { createTestDatabase } from '../../db/testing.js';
import {
  buildEditPrompt, cmdAddKeyword, cmdDelKeyword, cmdKeywords, cmdRouteCard, cmdRoutes,
  cmdRoutesKeyboard, cmdSetRoute, cmdSetRouteMuted, cmdStatus, parseEditPrompt,
  describeSender, isAdminSender, parseAdminAllowlist,
} from './commands.js';

describe('telegram admin commands', () => {
  let db: ChatDatabase;
  let botId: number;
  before(async () => {
    db = await createTestDatabase();
    const bot = await db.telegram.upsertTelegramBot({ label: 'b', botToken: 't', chatId: '100' });
    botId = bot.id;
  });
  after(async () => { await db.close(); });

  test('parseAdminAllowlist splits on commas/spaces/newlines and sorts ids vs usernames', () => {
    const list = parseAdminAllowlist('100, 200\n300  400');
    assert.deepEqual([...list.ids].sort(), ['100', '200', '300', '400']);
    assert.equal(list.usernames.size, 0);

    const mixed = parseAdminAllowlist('100 @ThGaSif someone, -456');
    assert.deepEqual([...mixed.ids].sort(), ['-456', '100']);
    assert.deepEqual([...mixed.usernames].sort(), ['someone', 'thgasif']);

    assert.equal(parseAdminAllowlist('').ids.size, 0);
    assert.equal(parseAdminAllowlist(null).ids.size, 0);
  });

  test('isAdminSender matches chat id, user id and username', () => {
    const list = parseAdminAllowlist('100 200');
    assert.equal(isAdminSender({ chatId: 100 }, list), true);
    assert.equal(isAdminSender({ chatId: '200' }, list), true);
    assert.equal(isAdminSender({ chatId: 999 }, list), false);
    assert.equal(isAdminSender({}, list), false);
    // Group chat: the chat id is the group, but the sender's user id is listed.
    assert.equal(isAdminSender({ chatId: -777, userId: 100 }, list), true);
  });

  test('isAdminSender matches @usernames case-insensitively, with or without @', () => {
    const list = parseAdminAllowlist('@thgasif');
    assert.equal(isAdminSender({ chatId: 555, username: 'thgasif' }, list), true);
    assert.equal(isAdminSender({ chatId: 555, username: 'ThGaSif' }, list), true);
    assert.equal(isAdminSender({ chatId: 555, username: '@thgasif' }, list), true);
    assert.equal(isAdminSender({ chatId: 555, username: 'other' }, list), false);
    assert.equal(isAdminSender({ chatId: 555 }, list), false);

    const noAt = parseAdminAllowlist('THGASIF');
    assert.equal(isAdminSender({ chatId: 555, username: 'thgasif' }, noAt), true);
  });

  test('describeSender reports chat id, distinct user id and username', () => {
    assert.equal(describeSender({ chat: { id: 5 }, from: { id: 5, username: 'a' } }), 'chat id：5\n用户名：@a');
    assert.equal(describeSender({ chat: { id: -9 }, from: { id: 5 } }), 'chat id：-9\n用户 ID：5');
    assert.equal(describeSender({}), 'chat id：未知');
  });

  test('keyword add / list / delete round-trip', async () => {
    assert.match(await cmdAddKeyword(db, '  测试  '), /已添加/);
    assert.match(await cmdAddKeyword(db, '测试'), /已存在/); // duplicate
    assert.match(await cmdKeywords(db), /测试/);
    assert.match(await cmdDelKeyword(db, '测试'), /已删除/);
    assert.match(await cmdDelKeyword(db, '测试'), /未找到/);
    assert.match(await cmdAddKeyword(db, ''), /用法/);
  });

  test('routes mute / unmute toggles enabled state', async () => {
    const route = await db.telegram.createTelegramRoute({ botId, label: 'r1', targetChats: '1' });
    assert.match(await cmdRoutes(db, botId), new RegExp(`#${route.id}`));

    assert.match(await cmdSetRouteMuted(db, botId, String(route.id), true), /已静音/);
    let rows = await db.telegram.listTelegramRoutesForBot(botId);
    assert.equal(rows.find((r) => r.id === route.id)?.enabled, 0);

    assert.match(await cmdSetRouteMuted(db, botId, String(route.id), false), /已恢复/);
    rows = await db.telegram.listTelegramRoutesForBot(botId);
    assert.equal(rows.find((r) => r.id === route.id)?.enabled, 1);

    assert.match(await cmdSetRouteMuted(db, botId, '99999', true), /未找到/);
    assert.match(await cmdSetRouteMuted(db, botId, 'abc', true), /用法/);
  });

  test('setroute edits route fields and reports old/new values', async () => {
    const route = await db.telegram.createTelegramRoute({ botId, label: 'old label', targetChats: '1' });
    const cases = [
      ['label', 'new label', 'label'],
      ['targets', '100,200', 'targetChats'],
      ['keywords', '苹果\n梨子', 'keywords'],
      ['template', '命中：{{content}}', 'messageTemplate'],
      ['accounts', 'acc1,acc2', 'filterAccounts'],
      ['groups', 'group1\ngroup2', 'filterGroups'],
      ['senders', '123,456', 'filterSenderUids'],
      ['sendernames', '张三,李四', 'filterSenderNames'],
    ] as const;

    for (const [field, value, column] of cases) {
      const before = (await db.telegram.listTelegramRoutes()).find((r) => r.id === route.id);
      assert.ok(before);
      const previous = String(before[column] ?? '');

      const text = await cmdSetRoute(db, botId, `${route.id} ${field} ${value}`);
      assert.match(text, new RegExp(`已更新规则 #${route.id}`));
      assert.match(text, new RegExp(`旧值：${previous || '（空）'}`));
      assert.match(text, new RegExp(`新值：${value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));

      const after = (await db.telegram.listTelegramRoutes()).find((r) => r.id === route.id);
      assert.ok(after);
      assert.equal(after[column], value);
      assert.equal(after.commandManaged, 1);
    }
  });

  test('setroute can clear fields and rejects invalid requests', async () => {
    const route = await db.telegram.createTelegramRoute({ botId, label: 'to clear', targetChats: '100', keywords: '旧关键词' });
    const cleared = await cmdSetRoute(db, botId, `${route.id} keywords -`);
    assert.match(cleared, /旧值：旧关键词/);
    assert.match(cleared, /新值：（空）/);
    let rows = await db.telegram.listTelegramRoutes();
    assert.equal(rows.find((r) => r.id === route.id)?.keywords, '');
    assert.equal(rows.find((r) => r.id === route.id)?.commandManaged, 1);

    const otherBot = await db.telegram.upsertTelegramBot({ label: 'other', botToken: 't2', chatId: '200' });
    const otherRoute = await db.telegram.createTelegramRoute({ botId: otherBot.id, label: 'other route', targetChats: '2' });
    assert.match(await cmdSetRoute(db, botId, `${otherRoute.id} label x`), /未找到/);
    assert.match(await cmdSetRoute(db, botId, `${route.id} unknown x`), /用法/);
    assert.match(await cmdSetRoute(db, botId, ''), /用法/);
    assert.match(await cmdSetRoute(db, botId, `${route.id}`), /用法/);
    assert.match(await cmdSetRoute(db, botId, `${route.id} targets    `), /用法/);

    rows = await db.telegram.listTelegramRoutes();
    assert.equal(rows.find((r) => r.id === otherRoute.id)?.label, 'other route');
    assert.equal(rows.find((r) => r.id === route.id)?.targetChats, '100');
  });

  test('route keyboards expose route cards, edit buttons and prompt parsing', async () => {
    const route = await db.telegram.createTelegramRoute({
      botId,
      label: 'keyboard route',
      targetChats: '100',
      keywords: '初始',
      enabled: true,
    });

    const list = await cmdRoutesKeyboard(db, botId);
    assert.match(list.text, new RegExp(`#${route.id}`));
    assert.ok(list.buttons.some((row) => row.some((button) => button.data === `sr:${route.id}`)));

    const card = await cmdRouteCard(db, botId, route.id);
    assert.match(card.text, /keyboard route/);
    assert.ok(card.buttons.some((row) => row.some((button) => button.data === `sr:${route.id}:mute`)));
    assert.ok(card.buttons.some((row) => row.some((button) => button.data === `sr:${route.id}:keywords`)));
    assert.ok(card.buttons.some((row) => row.some((button) => button.data === `sr:${route.id}:targets`)));

    const prompt = buildEditPrompt(route.id, 'keywords', '初始');
    assert.deepEqual(parseEditPrompt(prompt), { routeId: route.id, field: 'keywords' });
    assert.equal(parseEditPrompt('随便一条消息'), undefined);
    assert.equal(parseEditPrompt(`回复此消息以设置 #${route.id} nope\n（当前：x；发送 - 清空）`), undefined);

    const parsed = parseEditPrompt(prompt);
    assert.ok(parsed);
    assert.match(await cmdSetRoute(db, botId, `${parsed.routeId} ${parsed.field} ForceReply 新值`), /新值：ForceReply 新值/);
    let rows = await db.telegram.listTelegramRoutes();
    assert.equal(rows.find((r) => r.id === route.id)?.keywords, 'ForceReply 新值');

    const clearPrompt = buildEditPrompt(route.id, 'keywords', 'ForceReply 新值');
    const clearParsed = parseEditPrompt(clearPrompt);
    assert.ok(clearParsed);
    assert.match(await cmdSetRoute(db, botId, `${clearParsed.routeId} ${clearParsed.field} -`), /新值：（空）/);
    rows = await db.telegram.listTelegramRoutes();
    assert.equal(rows.find((r) => r.id === route.id)?.keywords, '');
  });

  test('status reports keyword and route counts', async () => {
    const text = await cmdStatus(db, botId);
    assert.match(text, /关键词/);
    assert.match(text, /推送规则/);
  });
});
