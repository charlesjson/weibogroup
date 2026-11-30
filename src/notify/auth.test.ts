import { BOOTSTRAP_OWNER_ID } from '../db/ownership.js';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import type { ChatDatabase } from '../db/index.js';
import { createTestDatabase, createTestNotificationChannel } from '../db/testing.js';
import { getPermission, issueAuthCode, maskAuthCode, redeemAuthCode } from './auth.js';

describe('notify auth core and whitelist repo', () => {
  let db: ChatDatabase;
  before(async () => {
    db = await createTestDatabase();
  });
  after(async () => {
    await db.close();
  });

  test('issues and redeems one-time auth codes into scoped grants', async () => {
    const channelConfigId: number = await createTestNotificationChannel(db, 'telegram', 'auth-redeem');
    const code: Awaited<ReturnType<typeof issueAuthCode>> = await issueAuthCode(db, {
      ownerUserId: BOOTSTRAP_OWNER_ID,
      level: 'admin',
    });
    assert.equal(code.code.length, 8);
    assert.notEqual(maskAuthCode(code.code), code.code);

    const result: Awaited<ReturnType<typeof redeemAuthCode>> = await redeemAuthCode(db, {
      ownerUserId: BOOTSTRAP_OWNER_ID,
      code: code.code,
      platform: 'telegram',
      channelConfigId,
      chatId: '-100',
      userId: '42',
      userName: 'alice',
    });
    assert.deepEqual(result.ok, true);
    assert.equal(
      await getPermission(db, {
        ownerUserId: BOOTSTRAP_OWNER_ID,
        platform: 'telegram',
        channelConfigId,
        chatId: '-100',
        userId: '42',
        write: true,
      }),
      'admin',
    );

    const reused: Awaited<ReturnType<typeof redeemAuthCode>> = await redeemAuthCode(db, {
      ownerUserId: BOOTSTRAP_OWNER_ID,
      code: code.code,
      platform: 'telegram',
      channelConfigId,
      chatId: '-100',
      userId: '43',
    });
    assert.equal(reused.ok, false);
  });

  test('chat-level grants are read-only defaults', async () => {
    const channelConfigId: number = await createTestNotificationChannel(db, 'telegram', 'auth-chat');
    await db.whitelist.upsertGrant({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      platform: 'telegram',
      channelConfigId,
      chatId: '-200',
      userId: '',
      level: 'admin',
      enabled: true,
    });
    assert.equal(
      await getPermission(db, {
        ownerUserId: BOOTSTRAP_OWNER_ID,
        platform: 'telegram',
        channelConfigId,
        chatId: '-200',
        userId: 'u',
        write: false,
      }),
      'viewer',
    );
    assert.equal(
      await getPermission(db, {
        ownerUserId: BOOTSTRAP_OWNER_ID,
        platform: 'telegram',
        channelConfigId,
        chatId: '-200',
        userId: 'u',
        write: true,
      }),
      undefined,
    );
  });
});
