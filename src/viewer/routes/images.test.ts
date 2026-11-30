import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import Fastify, { type FastifyInstance, type FastifyError, type LightMyRequestResponse } from 'fastify';
import type { ChatDatabase } from '../../db/index.js';
import { createTestDatabase } from '../../db/testing.js';
import { BOOTSTRAP_OWNER_ID } from '../../db/ownership.js';
import { generateApiToken, hashApiToken, apiTokenPrefix } from '../../api-token.js';
import { registerApiTokenAuthHook } from '../api-token-auth.js';
import { registerImageReadRoutes } from './images.js';
import { createAssetCache, type AssetCache } from '../services/asset-cache.js';
import type { ViewerContext } from '../context.js';
import { imageResourceBinding, imageDigest, MAX_ARCHIVE_IMAGE_BYTES } from '../../http/image-payload.js';
import { archivedImageSources } from '../services/message-images.js';
import type { CachedAsset } from '../../db/types.js';

const png: Buffer<ArrayBuffer> = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jS1kAAAAASUVORK5CYII=',
  'base64',
);
const key: { accountId: string; groupId: string; messageId: string; assetType: string; assetKey: string } = {
  accountId: 'image-account',
  groupId: 'image-group',
  messageId: 'image-message',
  assetType: 'image',
  assetKey: 'fixture',
};
const url = 'https://wx1.sinaimg.cn/large/fixture.png' satisfies string;
describe('owned message image API', () => {
  let db: ChatDatabase,
    app: FastifyInstance,
    cache: AssetCache,
    headers: { authorization: string },
    foreignHeaders: { authorization: string };
  const route = (params: Record<string, string | number> = { ...key }): string =>
    '/api/v1/messages/image?' + new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)]));
  const get = (params?: Record<string, string | number>, auth = headers): Promise<LightMyRequestResponse> =>
    app.inject({ method: 'GET', url: route(params), headers: auth });
  before(async () => {
    db = await createTestDatabase();
    await db.auth.register({
      username: 'image-owner',
      passwordHash: 'test-only',
      registrationEnabled: false,
    });
    const other: Awaited<ReturnType<typeof db.auth.register>> = await db.auth.register({
      username: 'image-other',
      passwordHash: 'test-only',
      registrationEnabled: true,
    });
    async function token(ownerUserId: string) {
      const value: string = generateApiToken();
      await db.apiTokens.create({
        ownerUserId,
        name: 'image-test',
        prefix: apiTokenPrefix(value),
        tokenHash: hashApiToken(value),
        scopes: ['api:read'],
      });
      return { authorization: 'Bearer ' + value };
    }
    headers = await token(BOOTSTRAP_OWNER_ID);
    foreignHeaders = await token(other.id);
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId: key.accountId,
      profileDir: '/tmp/owned-image-test',
    });
    await db.groups.upsertGroup(key.accountId, key.groupId, 'Synthetic group');
    await db.messages.upsertMessage({
      ...key,
      messageTime: 100,
      content: 'Synthetic attachment',
      rawJson: {},
    });
    await db.messages.upsertAsset({ ...key, url, rawJson: {} });
    cache = await createAssetCache(db, undefined);
    await cache.set(url, key.accountId, { contentType: 'image/png', data: png });
    app = Fastify({ ajv: { customOptions: { removeAdditional: false } } });
    app.setErrorHandler<FastifyError>((error, request, reply) =>
      reply
        .code(error.validation ? 400 : typeof error.statusCode === 'number' ? error.statusCode : 500)
        .send({
          code: error.validation
            ? 'INVALID_REQUEST'
            : typeof error.code === 'string'
              ? error.code
              : 'INTERNAL_ERROR',
          error: error.message,
        }),
    );
    registerApiTokenAuthHook(app, { db });
    registerImageReadRoutes(app, { app, db, assetCache: cache } as ViewerContext);
    await app.ready();
  });
  after(async () => {
    await app?.close();
    await cache?.close();
    await db?.close();
  });
  test('read-only token retrieves exact cached raster with identity/integrity headers', async () => {
    const response: Awaited<ReturnType<typeof get>> = await get();
    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(response.rawPayload, png);
    assert.equal(response.headers['content-type'], 'image/png');
    assert.equal(Number(response.headers['content-length']), png.length);
    assert.equal(response.headers['x-weibogroup-image-binding'], imageResourceBinding(key));
    assert.equal(response.headers['x-weibogroup-image-sha256'], imageDigest(png));
    assert.equal(response.headers['x-weibogroup-image-count'], '1');
    assert.equal(response.headers['x-weibogroup-image-preview'], '0');
    assert.match(String(response.headers['cache-control']), /no-store/);
    assert.equal(response.headers['x-content-type-options'], 'nosniff');
  });
  test('unknown/foreign/deleted assets cannot become a generic URL proxy', async () => {
    assert.equal((await app.inject({ method: 'GET', url: route() })).statusCode, 401);
    assert.equal((await get(undefined, foreignHeaders)).statusCode, 404);
    assert.equal((await get({ ...key, assetKey: 'https://127.0.0.1/private' })).statusCode, 404);
    assert.equal((await get({ ...key, url: 'https://wx1.sinaimg.cn/large/fixture.png' })).statusCode, 400);
    assert.equal((await get({ ...key, imageIndex: 1 })).statusCode, 404);
    assert.equal((await get({ ...key, accountId: 'bad\u0000id' })).statusCode, 400);
    assert.equal((await get({ ...key, imageIndex: -1 })).statusCode, 400);
    await db.messages.upsertAsset({
      ...key,
      assetKey: 'blocked-endpoint',
      url: 'https://api.weibo.com/unsafe-action.png',
      rawJson: {},
    });
    assert.equal((await get({ ...key, assetKey: 'blocked-endpoint' })).statusCode, 400);
    await db.messages.deleteMessages(key.accountId, key.groupId, BOOTSTRAP_OWNER_ID);
    assert.equal((await get()).statusCode, 404);
    assert.deepEqual(await db.messages.getAssetsByKeys([key], BOOTSTRAP_OWNER_ID), []);
    await db.messages.restoreDeletedMessages({ keys: [key] }, BOOTSTRAP_OWNER_ID);
    assert.equal((await get()).statusCode, 200);
  });
  test('header spoofing, HTML, partial responses and oversized cache entries are rejected', async (t) => {
    const getCache: test.Mock<(rawUrl: string, namespace: string) => Promise<CachedAsset | undefined>> =
      t.mock.method(cache, 'get');
    for (const contentType of ['image/png', 'text/html']) {
      getCache.mock.mockImplementation(async () => ({
        contentType,
        data: Buffer.from('private HTML or upstream secret'),
        expiresAt: Date.now() + 1000,
      }));
      const response: Awaited<ReturnType<typeof get>> = await get();
      assert.equal(response.statusCode, 415);
      assert.ok(!response.body.includes('private HTML'));
    }
    getCache.mock.mockImplementation(async () => undefined);
    const upstream: test.Mock<typeof fetch | (() => Promise<Response>)> = t.mock.method(
      globalThis,
      'fetch',
      async () =>
        new Response(png, {
          status: 206,
          headers: { 'content-type': 'image/png', 'content-range': 'bytes 0-67/1000' },
        }),
    );
    assert.equal((await get()).statusCode, 502);
    upstream.mock.restore();
    getCache.mock.mockImplementation(async () => ({
      contentType: 'application/octet-stream',
      data: png,
      expiresAt: Date.now() + 1000,
    }));
    assert.equal((await get()).statusCode, 200);
    getCache.mock.mockImplementation(async () => ({
      contentType: 'image/png',
      data: Buffer.alloc(MAX_ARCHIVE_IMAGE_BYTES + 1),
      expiresAt: Date.now() + 1000,
    }));
    assert.equal((await get()).statusCode, 413);
    getCache.mock.restore();
  });
  test('picture selection covers FIDs, PIDs, shared posts and explicit thumbnail fallback', () => {
    const fid: ReturnType<typeof archivedImageSources> = archivedImageSources({
      assetType: 'fid',
      assetKey: 'synthetic-image.png',
      title: 'image.png',
    });
    assert.equal(fid.length, 1);
    assert.match(fid[0].url, /\/mss\/msget\?/);
    assert.equal(fid[0].preview, false);
    assert.equal(
      archivedImageSources({ assetType: 'fid', assetKey: 'file.pdf', title: 'file.pdf' }).length,
      0,
    );
    assert.match(
      archivedImageSources({ assetType: 'image_pid', assetKey: 'a'.repeat(32) })[0].url,
      /sinaimg\.cn\/large/,
    );
    assert.deepEqual(
      archivedImageSources({
        assetType: 'weibo_status',
        metadata: {
          images: [url],
          quotedPost: { images: [url, url + '?second=1'] },
          targetUrl: 'https://example.com/not-an-image',
        },
      }),
      [
        { url, preview: false },
        { url: url + '?second=1', preview: false },
      ],
    );
    assert.deepEqual(archivedImageSources({ assetType: 'video', metadata: { thumbnailUrl: url } }), [
      { url, preview: true },
    ]);
    assert.equal(
      archivedImageSources({
        assetType: 'red_envelope',
        metadata: { targetUrl: 'https://example.com/action' },
      }).length,
      0,
    );
  });
});
