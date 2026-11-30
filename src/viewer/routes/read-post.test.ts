import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import Fastify from 'fastify';
import type { ChatDatabase } from '../../db/index.js';
import { createTestDatabase } from '../../db/testing.js';
import { BOOTSTRAP_OWNER_ID as owner } from '../../db/ownership.js';
import { generateApiToken, hashApiToken, apiTokenPrefix } from '../../api-token.js';
import { registerApiTokenAuthHook } from '../api-token-auth.js';
import { registerPostRoute } from './read-post.js';
import type { ViewerContext } from '../context.js';
import type { PostRead } from '../../weibo/post.js';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';

describe('single post API', () => {
  let db: ChatDatabase, headers: { authorization: string }, foreign: { authorization: string };
  const app = Fastify() satisfies FastifyInstance;
  const asset: {
    accountId: string;
    groupId: string;
    messageId: string;
    assetKey: string;
    assetType: string;
  } = { accountId: 'a', groupId: 'g', messageId: 'm', assetKey: '123', assetType: 'weibo_status' };
  const url = 'https://weibo.com/detail/123' satisfies string;
  const call = (body: Record<string, unknown>, auth = headers): Promise<LightMyRequestResponse> =>
    app.inject({ method: 'POST', url: '/api/v1/posts/read', headers: auth, payload: body });
  before(async () => {
    db = await createTestDatabase();
    await db.auth.register({ username: 'post-owner', passwordHash: 'fixture', registrationEnabled: false });
    const other: Awaited<ReturnType<typeof db.auth.register>> = await db.auth.register({
      username: 'post-other',
      passwordHash: 'fixture',
      registrationEnabled: true,
    });
    async function token(user: string) {
      const v: string = generateApiToken();
      await db.apiTokens.create({
        ownerUserId: user,
        name: 'fixture',
        prefix: apiTokenPrefix(v),
        tokenHash: hashApiToken(v),
        scopes: ['api:read'],
      });
      return { authorization: 'Bearer ' + v };
    }
    headers = await token(owner);
    foreign = await token(other.id);
    await db.accounts.upsertAccount({ accountId: 'a', ownerUserId: owner, profileDir: '/tmp/post-fixture' });
    await db.groups.upsertGroup('a', 'g', 'fixture');
    await db.messages.upsertMessage({ ...asset, messageTime: 42, content: 'share', rawJson: {} });
    await db.messages.upsertAsset({
      ...asset,
      url,
      rawJson: { mid: '123', text: '原始博文', user: { screen_name: 'Fixture' }, created_at: '2026-11-18' },
    });
    registerApiTokenAuthHook(app, { db });
    registerPostRoute(app, { db } as ViewerContext);
    await app.ready();
  });
  after(async () => {
    await app.close();
    await db.close();
  });
  test('archive hit works for URL and asset without collector', async () => {
    for (const body of [asset, { accountId: 'a', url }]) {
      const r: Awaited<ReturnType<typeof call>> = await call(body);
      assert.equal(r.statusCode, 200, r.body);
      assert.equal(r.json().source, 'archive');
      assert.equal(r.json().post.text, '原始博文');
      assert.ok(r.json().archivedAt);
    }
  });
  test('visibility and exclusive selectors', async () => {
    assert.equal((await call(asset, foreign)).statusCode, 404);
    assert.equal((await call({ ...asset, url })).statusCode, 400);
    assert.equal((await call({ accountId: 'a', url: 'https://localhost/' })).statusCode, 400);
    assert.equal((await call({ ...asset, messageId: 'missing' })).statusCode, 404);
  });
  test('concurrent refresh shares one job; result is owner-scoped; failed refresh explicitly falls back', async () => {
    const reqs: Promise<[LightMyRequestResponse, LightMyRequestResponse]> = Promise.all([
      call({ ...asset, refresh: true }),
      call({ accountId: 'a', url, refresh: true }),
    ]);
    const until: number = Date.now() + 3000;
    let job: Awaited<ReturnType<typeof db.postReads.claim>>;
    while (!job && Date.now() < until) {
      await new Promise((r) => setTimeout(r, 30));
      job = await db.postReads.claim('a', owner);
    }
    assert.ok(job);
    assert.equal(await db.postReads.claim('a', owner), undefined);
    assert.equal(await db.postReads.result(job.id, 'other'), undefined);
    await db.postReads.finish(job.id, owner, null, 'POST_UNAVAILABLE');
    for (const r of await reqs) {
      assert.equal(r.statusCode, 200, r.body);
      assert.equal(r.json().complete, false);
      assert.equal(r.json().reason, 'POST_UNAVAILABLE');
    }
    const pending: ReturnType<typeof call> = call({ accountId: 'a', url: 'https://weibo.com/detail/456' });
    await new Promise((r) => setTimeout(r, 100));
    const live: Awaited<ReturnType<typeof db.postReads.claim>> = await db.postReads.claim('a', owner);
    assert.ok(live);
    const result: PostRead = {
      source: 'api',
      readAt: new Date().toISOString(),
      complete: true,
      post: {
        id: '456',
        url: 'https://weibo.com/detail/456',
        author: null,
        publishedAt: null,
        text: '实时正文',
        complete: true,
      },
    };
    await db.postReads.finish(live.id, owner, result, null);
    assert.equal((await pending).json().post.text, '实时正文');
  });
});
