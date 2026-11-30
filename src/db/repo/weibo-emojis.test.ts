import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { createTestDatabase } from '../testing.js';

describe('Weibo emoji repository', () => {
  test('persists image bytes and returns them by filename', async () => {
    const db: Awaited<ReturnType<typeof createTestDatabase>> = await createTestDatabase();
    try {
      await db.emojis.upsert({
        filename: 'ee9092.png',
        sourceUrl: 'https://img.t.sinajs.cn/t3/style/images/common/face/emimage/ee9092.png',
        contentType: 'image/png',
        data: Buffer.from('png-bytes'),
        fetchedAt: 123,
      });
      const row: Awaited<ReturnType<typeof db.emojis.get>> = await db.emojis.get('ee9092.png');
      assert.equal(row?.filename, 'ee9092.png');
      assert.equal(row?.contentType, 'image/png');
      assert.equal(row?.fetchedAt, 123);
      assert.equal(row?.data.toString(), 'png-bytes');

      await db.emojis.upsert({
        filename: 'ee9092.png',
        sourceUrl: 'https://img.t.sinajs.cn/t3/style/images/common/face/emimage/ee9092.png',
        contentType: 'image/png',
        data: Buffer.from('new-bytes'),
        fetchedAt: 456,
      });
      assert.equal((await db.emojis.get('ee9092.png'))?.data.toString(), 'new-bytes');
      assert.equal((await db.emojis.get('ee9092.png'))?.fetchedAt, 456);
    } finally {
      await db.close();
    }
  });
});
