import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAssetCache } from './asset-cache.js';
import type { ChatDatabase } from '../../db/index.js';

test('failed eviction is contained and a later eviction can succeed', async () => {
  let calls: number = 0;
  const db = {
    messages: {
      evictExpiredCachedAssets: async () => {
        if (++calls === 1) throw new Error('temporary database failure');
        return 1;
      },
    },
  } as unknown as Pick<ChatDatabase, 'messages'>;
  const cache: Awaited<ReturnType<typeof createAssetCache>> = await createAssetCache(db, undefined);
  cache.evictExpired();
  await new Promise<void>((resolve) => setImmediate(resolve));
  cache.evictExpired();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(calls, 2);
  await cache.close();
});
