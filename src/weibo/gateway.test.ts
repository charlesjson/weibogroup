import { BOOTSTRAP_OWNER_ID } from '../db/ownership.js';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';
import type { ChatDatabase } from '../db/index.js';
import { createTestDatabase } from '../db/testing.js';
import { WeiboApiError } from './api.js';
import { createCookieWeiboGateway } from './gateway.js';

describe('createCookieWeiboGateway', () => {
  let db: ChatDatabase;
  let originalFetch: typeof fetch;

  beforeEach(async () => {
    db = await createTestDatabase();
    originalFetch = globalThis.fetch;
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId: 'acc-gateway',
      profileDir: '/tmp/acc-gateway',
    });
    await db.accounts.updateAccountCookies('acc-gateway', [
      {
        name: 'SUB',
        value: 'cookie',
        domain: '.api.weibo.com',
        expires: Math.floor(Date.now() / 1000) + 3600,
      },
    ]);
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    await db.close();
  });

  test('uses stored cookies and returns validated message pages', async () => {
    let requestCookie: string = '';
    globalThis.fetch = async (_url, init) => {
      requestCookie = String((init?.headers as Record<string, string>).cookie || '');
      return new Response(
        JSON.stringify({
          messages: [
            {
              id: '1',
              mid: '1',
              time: 1,
              from_uid: 'u1',
              from_user: { id: 'u1', screen_name: 'U1' },
              content: 'hi',
            },
          ],
        }),
        { status: 200 },
      ) as never;
    };

    const gateway: ReturnType<typeof createCookieWeiboGateway> = createCookieWeiboGateway(db, 'acc-gateway');
    const result: Awaited<ReturnType<typeof gateway.queryMessages>> = await gateway.queryMessages(
      'group-1',
      '0',
      20,
    );

    assert.equal(requestCookie, 'SUB=cookie');
    assert.equal(result.messages?.length, 1);
  });

  test('throws WeiboApiError(auth) when the cookie-backed response is an auth failure', async () => {
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ error: 'login required' }), { status: 200 }) as never;

    const gateway: ReturnType<typeof createCookieWeiboGateway> = createCookieWeiboGateway(db, 'acc-gateway');

    await assert.rejects(
      gateway.queryMessages('group-1', '0', 20),
      (error: unknown) => error instanceof WeiboApiError && error.code === 'auth',
    );
  });
});
