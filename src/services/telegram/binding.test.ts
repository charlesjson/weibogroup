import { BOOTSTRAP_OWNER_ID } from '../../db/ownership.js';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import type { ChatDatabase } from '../../db/index.js';
import { createTestDatabase } from '../../db/testing.js';
import { getPermission, issueAuthCode } from '../../notify/auth.js';
import { telegramChatMetadataFromChat } from '../telegram-notifier.js';
import { bindTelegramChat, telegramBindingChatType, telegramBindingDisplayName } from './binding.js';

describe('telegram auth-code binding', () => {
  let db: ChatDatabase;
  let botId: number;

  before(async () => {
    db = await createTestDatabase();
    const bot: { id: number } = await db.telegram.upsertTelegramBot({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      label: 'bind-bot',
      botToken: 'token',
    });
    botId = bot.id;
  });

  after(async () => {
    await db.close();
  });

  test('binds a private user chat to a target and user grant', async () => {
    const issued: Awaited<ReturnType<typeof issueAuthCode>> = await issueAuthCode(db, {
      ownerUserId: BOOTSTRAP_OWNER_ID,
      level: 'admin',
    });
    const result: Awaited<ReturnType<typeof bindTelegramChat>> = await bindTelegramChat({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      db,
      botId,
      rawCode: issued.code,
      chat: { id: 42, type: 'private', first_name: 'Alice', username: 'alice' },
      actor: { id: 42, username: 'alice' },
    });

    assert.equal(result.ok, true);
    assert.equal(result.ok && result.chatType, 'user');

    const targets: Awaited<ReturnType<typeof db.targets.listTargets>> = await db.targets.listTargets({
      platform: 'telegram',
      channelConfigId: botId,
    });
    assert.ok(
      targets.some(
        (target) => target.chatId === '42' && target.chatType === 'user' && target.displayName === 'Alice',
      ),
    );
    assert.equal(
      await getPermission(db, {
        ownerUserId: BOOTSTRAP_OWNER_ID,
        platform: 'telegram',
        channelConfigId: botId,
        chatId: '42',
        userId: '42',
        write: true,
      }),
      'admin',
    );
  });

  test('binds a group as a push target and gives the actor write access', async () => {
    const issued: Awaited<ReturnType<typeof issueAuthCode>> = await issueAuthCode(db, {
      ownerUserId: BOOTSTRAP_OWNER_ID,
      level: 'admin',
    });
    const result: Awaited<ReturnType<typeof bindTelegramChat>> = await bindTelegramChat({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      db,
      botId,
      rawCode: issued.code,
      chat: { id: -100123, type: 'supergroup', title: 'Ops Group' },
      actor: { id: 77, username: 'operator' },
    });

    assert.equal(result.ok, true);
    assert.equal(result.ok && result.chatType, 'group');

    const targets: Awaited<ReturnType<typeof db.targets.listTargets>> = await db.targets.listTargets({
      platform: 'telegram',
      channelConfigId: botId,
    });
    assert.ok(
      targets.some(
        (target) =>
          target.chatId === '-100123' && target.chatType === 'group' && target.displayName === 'Ops Group',
      ),
    );

    const grants: Awaited<ReturnType<typeof db.whitelist.listGrants>> = await db.whitelist.listGrants({
      platform: 'telegram',
      channelConfigId: botId,
      chatId: '-100123',
    });
    assert.ok(grants.some((grant) => grant.userId === '77' && grant.level === 'admin'));
    assert.ok(grants.some((grant) => grant.userId === '' && grant.level === 'viewer'));
    assert.equal(
      await getPermission(db, {
        ownerUserId: BOOTSTRAP_OWNER_ID,
        platform: 'telegram',
        channelConfigId: botId,
        chatId: '-100123',
        userId: '77',
        write: true,
      }),
      'admin',
    );
    assert.equal(
      await getPermission(db, {
        ownerUserId: BOOTSTRAP_OWNER_ID,
        platform: 'telegram',
        channelConfigId: botId,
        chatId: '-100123',
        userId: '88',
        write: false,
      }),
      'viewer',
    );
    assert.equal(
      await getPermission(db, {
        ownerUserId: BOOTSTRAP_OWNER_ID,
        platform: 'telegram',
        channelConfigId: botId,
        chatId: '-100123',
        userId: '88',
        write: true,
      }),
      undefined,
    );
  });

  test('rejects missing and reused authorization codes', async () => {
    const issued: Awaited<ReturnType<typeof issueAuthCode>> = await issueAuthCode(db, {
      ownerUserId: BOOTSTRAP_OWNER_ID,
      level: 'viewer',
    });
    const first: Awaited<ReturnType<typeof bindTelegramChat>> = await bindTelegramChat({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      db,
      botId,
      rawCode: issued.code,
      chat: { id: -100456, type: 'channel', title: 'News' },
    });
    assert.equal(first.ok, true);

    const reused: Awaited<ReturnType<typeof bindTelegramChat>> = await bindTelegramChat({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      db,
      botId,
      rawCode: issued.code,
      chat: { id: -100457, type: 'channel', title: 'Other' },
    });
    assert.deepEqual(reused, { ok: false, reason: 'invalid' });
    assert.deepEqual(
      await bindTelegramChat({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        db,
        botId,
        rawCode: '   ',
        chat: { id: 1 },
      }),
      { ok: false, reason: 'missing_code' },
    );
    assert.deepEqual(
      await bindTelegramChat({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        db,
        botId,
        rawCode: 'ABCDEFGH',
      }),
      { ok: false, reason: 'missing_chat' },
    );
  });

  test('normalizes telegram chat metadata for binding', () => {
    assert.equal(telegramBindingChatType({ type: 'private' }), 'user');
    assert.equal(telegramBindingChatType({ type: 'supergroup' }), 'group');
    assert.equal(telegramBindingDisplayName({ first_name: 'Ada', last_name: 'Lovelace' }), 'Ada Lovelace');
    assert.equal(telegramBindingDisplayName({ username: 'channel' }), '@channel');
  });

  test('normalizes telegram getChat metadata for send-time target backfill', () => {
    assert.deepEqual(
      telegramChatMetadataFromChat({
        type: 'channel',
        title: 'Announcements',
        username: 'announcements',
      }),
      {
        chatType: 'channel',
        displayName: 'Announcements',
        username: '@announcements',
      },
    );
    assert.deepEqual(
      telegramChatMetadataFromChat({
        type: 'private',
        first_name: 'Ada',
        last_name: 'Lovelace',
      }),
      {
        chatType: 'user',
        displayName: 'Ada Lovelace',
        username: '',
      },
    );
  });
});
