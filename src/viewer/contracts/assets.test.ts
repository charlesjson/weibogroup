import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import Fastify from 'fastify';
import { proxyAssetContract } from './assets.js';
import { registerContractRoute } from './common.js';

describe('asset proxy contract', () => {
  test('accepts only the explicit mp3 transcode option', () => {
    const query = proxyAssetContract.schema.querystring as {
      type: string;
      additionalProperties: boolean;
      properties: Record<string, unknown>;
    };
    assert.equal(query.type, 'object');
    assert.equal(query.additionalProperties, false);
    assert.deepEqual(query.properties.transcode, { type: 'string', enum: ['mp3'] });
  });

  test('rejects an unknown transcode value at the HTTP contract boundary', async () => {
    const app = Fastify();
    registerContractRoute(app, proxyAssetContract, {}, async () => ({ ok: true }));
    await app.ready();
    try {
      const response = await app.inject({
        method: 'GET',
        url: '/api/ui/assets/proxy?accountId=a&url=https%3A%2F%2Fwx1.sinaimg.cn%2Fvoice.amr&transcode=wav',
      });
      assert.equal(response.statusCode, 400);
    } finally {
      await app.close();
    }
  });
});
