import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import type { ChatDatabase } from '../../db/index.js';
import { createTestDatabase } from '../../db/testing.js';
import {
  cmdAddKeyword, cmdDelKeyword, cmdKeywords, cmdRoutes, cmdSetRouteMuted, cmdStatus,
  isAdminChat, parseAdminChatIds,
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

  test('parseAdminChatIds splits on commas/spaces/newlines', () => {
    const set = parseAdminChatIds('100, 200\n300  400');
    assert.deepEqual([...set].sort(), ['100', '200', '300', '400']);
    assert.equal(parseAdminChatIds('').size, 0);
    assert.equal(parseAdminChatIds(null).size, 0);
  });

  test('isAdminChat matches string/number ids', () => {
    const set = parseAdminChatIds('100 200');
    assert.equal(isAdminChat(100, set), true);
    assert.equal(isAdminChat('200', set), true);
    assert.equal(isAdminChat(999, set), false);
    assert.equal(isAdminChat(undefined, set), false);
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

  test('status reports keyword and route counts', async () => {
    const text = await cmdStatus(db, botId);
    assert.match(text, /关键词/);
    assert.match(text, /推送规则/);
  });
});
