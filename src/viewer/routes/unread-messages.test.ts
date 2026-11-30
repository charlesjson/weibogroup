import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { createTestDatabase } from '../../db/testing.js';
import { apiTokenPrefix, generateApiToken, hashApiToken } from '../../api-token.js';
import { registerApiTokenAuthHook } from '../api-token-auth.js';
import type { ViewerContext } from '../context.js';
import { registerUnreadMessagesRoute } from './unread-messages.js';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';

test('read-only agents can page a frozen unread range without an AI provider or a read receipt', async (t) => {
  const db: Awaited<ReturnType<typeof createTestDatabase>> = await createTestDatabase();
  const app = Fastify() satisfies FastifyInstance;
  t.after(async () => {
    await app.close();
    await db.close();
  });
  const owner: Awaited<ReturnType<typeof db.auth.register>> = await db.auth.register({
    username: 'reader',
    passwordHash: 'fixture',
    registrationEnabled: false,
  });
  const other: Awaited<ReturnType<typeof db.auth.register>> = await db.auth.register({
    username: 'other',
    passwordHash: 'fixture',
    registrationEnabled: true,
  });
  async function auth(userId: string) {
    const key: string = generateApiToken();
    await db.apiTokens.create({
      ownerUserId: userId,
      name: 'fixture',
      prefix: apiTokenPrefix(key),
      tokenHash: hashApiToken(key),
      scopes: ['api:read'],
    });
    return { authorization: 'Bearer ' + key };
  }
  const headers: Awaited<ReturnType<typeof auth>> = await auth(owner.id),
    foreign: Awaited<ReturnType<typeof auth>> = await auth(other.id);
  const accountId = 'a' satisfies string,
    groupId = 'g' satisfies string;
  await db.accounts.upsertAccount({
    accountId,
    ownerUserId: owner.id,
    profileDir: '/tmp/unread-readonly-fixture',
  });
  await db.groups.upsertGroup(accountId, groupId, 'fixture');
  registerApiTokenAuthHook(app, { db });
  registerUnreadMessagesRoute(app, {
    db,
    config: { publicBaseUrl: 'https://viewer.example/' },
  } as ViewerContext);
  const read = (cursor?: string, authHeaders = headers): Promise<LightMyRequestResponse> =>
    app.inject({
      url: '/api/v1/accounts/a/groups/g/unread-messages',
      query: { limit: '1', ...(cursor ? { cursor } : {}) },
      headers: authHeaders,
    });
  const empty: Awaited<ReturnType<typeof read>> = await read();
  assert.deepEqual(empty.json(), {
    messages: [],
    unreadCount: 0,
    sampled: false,
    throughMessageId: null,
    nextCursor: null,
    missingMessageIds: [],
  });
  const add = (messageId: string, content = messageId): Promise<{ changed: boolean; inserted: boolean }> =>
    db.messages.upsertMessage({ accountId, groupId, messageId, content, messageTime: 123, rawJson: {} });
  await add('8');
  await add('9', 'first');
  await add('11', '长'.repeat(5000));
  await db.groups.markRead(owner.id, accountId, groupId, '8');
  const first: {
    unreadCount: number;
    messages: { content: string; citationUrl: string }[];
    throughMessageId: string;
    nextCursor: string;
  } = (await read()).json();
  assert.equal(first.unreadCount, 2);
  assert.equal(first.messages[0].content, 'first');
  assert.equal(new URL(first.messages[0].citationUrl).searchParams.get('messageId'), '9');
  assert.equal(first.throughMessageId, '11');
  assert.equal((await db.groups.readState(owner.id, accountId, groupId)).readMessageId, '8');
  await add('10');
  await add('12');
  await db.groups.markRead(owner.id, accountId, groupId, '12');
  assert.equal((await read(undefined, foreign)).statusCode, 404);
  assert.equal((await read(first.nextCursor, foreign)).statusCode, 409);
  const last: { messages: { messageId: string; contentTruncated: boolean }[]; nextCursor: string | null } = (
    await read(first.nextCursor)
  ).json();
  assert.equal(last.messages[0].messageId, '11');
  assert.equal(last.messages[0].contentTruncated, true);
  assert.equal(last.nextCursor, null);
  assert.deepEqual((await read(first.nextCursor)).json(), last);
  await db.messages.deleteMessages(accountId, groupId, owner.id);
  const deleted: { messages: unknown[]; missingMessageIds: string[] } = (await read(first.nextCursor)).json();
  assert.deepEqual(deleted.messages, []);
  assert.deepEqual(deleted.missingMessageIds, ['11']);
});
