import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';
import type { ChatDatabase } from '../../../db/index.js';
import { createTestDatabase } from '../../../db/testing.js';
import { WeiboApiError } from '../../../weibo/api.js';
import type { ViewerContext } from '../../context.js';
import { fetchOlderGroupMessages, syncLatestGroupMessages } from './client.js';

describe('viewer Weibo client characterization', () => {
  let db: ChatDatabase;
  let originalFetch: typeof fetch;

  beforeEach(async () => {
    db = await createTestDatabase();
    originalFetch = globalThis.fetch;
    await db.accounts.upsertAccount({ accountId: 'acc-viewer', profileDir: '/tmp/acc-viewer' });
    await db.accounts.updateAccountCookies('acc-viewer', [
      { name: 'SUB', value: 'cookie', domain: '.weibo.com', expires: Math.floor(Date.now() / 1000) + 3600 },
      { name: 'SUBP', value: 'cookie2', domain: '.api.weibo.com', expires: Math.floor(Date.now() / 1000) + 3600 },
    ]);
    await db.groups.upsertGroup('acc-viewer', 'group-viewer', 'Viewer Group');
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    await db.close();
  });

  function context(): ViewerContext {
    return { db } as ViewerContext;
  }

  test('syncLatestGroupMessages surfaces malformed auth-expired responses as errors', async () => {
    globalThis.fetch = async () => new Response(JSON.stringify({ error: 'login required' }), { status: 200 }) as never;

    await assert.rejects(
      syncLatestGroupMessages(context(), 'acc-viewer', 'group-viewer'),
      (error: unknown) => error instanceof WeiboApiError && error.code === 'malformed',
    );
  });

  test('fetchOlderGroupMessages surfaces malformed auth-expired responses instead of exhausted history', async () => {
    await db.messages.upsertMessage({
      accountId: 'acc-viewer',
      groupId: 'group-viewer',
      messageId: '100',
      messageTime: 1000,
      senderUid: 'sender-1',
      senderName: 'Sender 1',
      content: 'existing',
      rawJson: {},
    });
    await db.groups.updateState('acc-viewer', 'group-viewer', { oldestMid: '100' });
    globalThis.fetch = async () => new Response(JSON.stringify({ error: 'login required' }), { status: 200 }) as never;

    await assert.rejects(
      fetchOlderGroupMessages(context(), 'acc-viewer', 'group-viewer', 20),
      (error: unknown) => error instanceof WeiboApiError && error.code === 'malformed',
    );
    const state = await db.groups.getState('acc-viewer', 'group-viewer');
    assert.equal(state.oldestMid, '100');
  });
});
