import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import type { ChatDatabase } from '../db/index.js';
import { createTestDatabase } from '../db/testing.js';
import { getPermission, issueAuthCode, maskAuthCode, redeemAuthCode } from './auth.js';

describe('notify auth core and whitelist repo', () => {
  let db: ChatDatabase;
  before(async () => { db = await createTestDatabase(); });
  after(async () => { await db.close(); });

  test('issues and redeems one-time auth codes into scoped grants', async () => {
    const code = await issueAuthCode(db, { level: 'admin' });
    assert.equal(code.code.length, 8);
    assert.notEqual(maskAuthCode(code.code), code.code);

    const result = await redeemAuthCode(db, {
      code: code.code,
      platform: 'telegram',
      channelConfigId: 1,
      chatId: '-100',
      userId: '42',
      userName: 'alice',
    });
    assert.deepEqual(result.ok, true);
    assert.equal(await getPermission(db, { platform: 'telegram', channelConfigId: 1, chatId: '-100', userId: '42', write: true }), 'admin');

    const reused = await redeemAuthCode(db, {
      code: code.code,
      platform: 'telegram',
      channelConfigId: 1,
      chatId: '-100',
      userId: '43',
    });
    assert.equal(reused.ok, false);
  });

  test('chat-level grants are read-only defaults', async () => {
    await db.whitelist.upsertGrant({
      platform: 'telegram',
      channelConfigId: 2,
      chatId: '-200',
      userId: '',
      level: 'admin',
      enabled: true,
    });
    assert.equal(await getPermission(db, { platform: 'telegram', channelConfigId: 2, chatId: '-200', userId: 'u', write: false }), 'viewer');
    assert.equal(await getPermission(db, { platform: 'telegram', channelConfigId: 2, chatId: '-200', userId: 'u', write: true }), undefined);
  });
});
