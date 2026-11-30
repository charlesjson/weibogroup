import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import type { ChatDatabase } from '../index.js';
import { BOOTSTRAP_OWNER_ID } from '../ownership.js';
import { createTestDatabase } from '../testing.js';

describe('notification channel locale', () => {
  let db: ChatDatabase;

  before(async () => {
    db = await createTestDatabase();
  });

  after(async () => {
    await db.close();
  });

  test('persists locale on the shared channel lifecycle row', async () => {
    const created: { id: number } = await db.telegram.upsertTelegramBot({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      label: 'English alerts',
      botToken: 'locale-test-token',
      locale: 'en',
    });
    assert.equal((await db.telegram.getTelegramBotById(created.id, BOOTSTRAP_OWNER_ID))?.locale, 'en');

    await db.telegram.upsertTelegramBot({
      id: created.id,
      ownerUserId: BOOTSTRAP_OWNER_ID,
      locale: 'zh-CN',
    });
    assert.equal((await db.telegram.getTelegramBotById(created.id, BOOTSTRAP_OWNER_ID))?.locale, 'zh-CN');
  });
});
