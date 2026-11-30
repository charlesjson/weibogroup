import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import Fastify from 'fastify';
import { proxyAssetContract, resolveVideoContract } from './assets.js';
import { registerContractRoute } from './common.js';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';

describe('asset proxy contract', () => {
  test('requires an account identifier and a bounded source URL for video resolution', async () => {
    const app = Fastify() satisfies FastifyInstance;
    registerContractRoute(app, resolveVideoContract, {}, async () => ({ ok: true }));
    await app.ready();
    try {
      assert.equal(
        (
          await app.inject({
            method: 'GET',
            url: '/api/ui/assets/video?accountId=a&url=https%3A%2F%2Ft.cn%2FAXWeNIWW',
          })
        ).statusCode,
        200,
      );
      assert.equal(
        (await app.inject({ method: 'GET', url: '/api/ui/assets/video?url=https%3A%2F%2Ft.cn%2FAXWeNIWW' }))
          .statusCode,
        400,
      );
      assert.equal(
        (await app.inject({ method: 'GET', url: '/api/ui/assets/video?accountId=a&url=' + 'x'.repeat(4097) }))
          .statusCode,
        400,
      );
    } finally {
      await app.close();
    }
  });
  test('accepts a unique refresh token and rejects invalid retry tokens', async () => {
    const app = Fastify() satisfies FastifyInstance;
    registerContractRoute<{ Querystring: { refresh?: number } }>(
      app,
      proxyAssetContract,
      {},
      async (request) => ({ refresh: request.query.refresh }),
    );
    await app.ready();
    try {
      const path =
        '/api/ui/assets/proxy?accountId=a&url=https%3A%2F%2Fwx1.sinaimg.cn%2Fimage.jpg&refresh=' satisfies string;
      const response: LightMyRequestResponse = await app.inject({
        method: 'GET',
        url: path + '1791234567890',
      });
      assert.equal(response.statusCode, 200);
      assert.equal(response.json().refresh, 1791234567890);
      for (const value of ['0', '-1', 'abc', '1.5', '9007199254740992']) {
        assert.equal((await app.inject({ method: 'GET', url: path + value })).statusCode, 400);
      }
    } finally {
      await app.close();
    }
  });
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
    const app = Fastify() satisfies FastifyInstance;
    registerContractRoute(app, proxyAssetContract, {}, async () => ({ ok: true }));
    await app.ready();
    try {
      const response: LightMyRequestResponse = await app.inject({
        method: 'GET',
        url: '/api/ui/assets/proxy?accountId=a&url=https%3A%2F%2Fwx1.sinaimg.cn%2Fvoice.amr&transcode=wav',
      });
      assert.equal(response.statusCode, 400);
    } finally {
      await app.close();
    }
  });
});
