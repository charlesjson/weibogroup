import assert from 'node:assert/strict';
import { afterEach, describe, test } from 'node:test';
import type { StoredWeiboEmojiAsset } from '../../../db/types.js';
import { getOrFetchWeiboEmoji, WeiboEmojiAssetError } from './emoji-assets.js';

const originalFetch: typeof fetch = globalThis.fetch;

function store(): {
  rows: Map<string, StoredWeiboEmojiAsset>;
  get(filename: string): Promise<StoredWeiboEmojiAsset | undefined>;
  upsert(asset: StoredWeiboEmojiAsset): Promise<void>;
} {
  const rows = new Map<string, StoredWeiboEmojiAsset>();
  return {
    rows,
    async get(filename) {
      return rows.get(filename);
    },
    async upsert(asset) {
      rows.set(asset.filename, asset);
    },
  };
}

afterEach(() => {
  globalThis.fetch = originalFetch;
});
describe('durable legacy Weibo emoji capture', () => {
  test('fetches an unknown token once and serves the stored bytes thereafter', async () => {
    const db: ReturnType<typeof store> = store();
    let fetches: number = 0;
    globalThis.fetch = async (input) => {
      fetches += 1;
      assert.equal(String(input), 'https://img.t.sinajs.cn/t3/style/images/common/face/emimage/ee9092.png');
      return new Response('png-bytes', { status: 200, headers: { 'content-type': 'image/png' } });
    };

    const first: Awaited<ReturnType<typeof getOrFetchWeiboEmoji>> = await getOrFetchWeiboEmoji(
      db,
      'ee9092.png',
    );
    const second: Awaited<ReturnType<typeof getOrFetchWeiboEmoji>> = await getOrFetchWeiboEmoji(
      db,
      'ee9092.png',
    );
    assert.equal(first.contentType, 'image/png');
    assert.equal(first.data.toString(), 'png-bytes');
    assert.equal(second.data.toString(), 'png-bytes');
    assert.equal(fetches, 1);
    assert.equal(db.rows.size, 1);
    assert.equal(
      db.rows.get('ee9092.png')?.sourceUrl,
      'https://img.t.sinajs.cn/t3/style/images/common/face/emimage/ee9092.png',
    );
  });

  test('rejects invalid filenames before making a network request', async () => {
    let fetches: number = 0;
    globalThis.fetch = async () => {
      fetches += 1;
      return new Response('unexpected');
    };
    await assert.rejects(
      getOrFetchWeiboEmoji(store(), '../escape.png'),
      (error: unknown) =>
        error instanceof WeiboEmojiAssetError &&
        error.code === 'INVALID_EMOJI_FILENAME' &&
        error.statusCode === 400,
    );
    assert.equal(fetches, 0);
  });

  test('does not persist a missing upstream emoji', async () => {
    const db: ReturnType<typeof store> = store();
    globalThis.fetch = async () => new Response('missing', { status: 404 });
    await assert.rejects(
      getOrFetchWeiboEmoji(db, 'ee9092.png'),
      (error: unknown) =>
        error instanceof WeiboEmojiAssetError && error.code === 'EMOJI_NOT_FOUND' && error.statusCode === 404,
    );
    assert.equal(db.rows.size, 0);
  });
});
