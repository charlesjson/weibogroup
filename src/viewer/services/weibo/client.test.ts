import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';
import type { ChatDatabase } from '../../../db/index.js';
import { createTestDatabase } from '../../../db/testing.js';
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

  test('syncLatestGroupMessages silently no-ops on malformed auth-expired responses (current bug)', async () => {
    globalThis.fetch = async () => new Response(JSON.stringify({ error: 'login required' }), { status: 200 }) as never;

    const result = await syncLatestGroupMessages(context(), 'acc-viewer', 'group-viewer');

    assert.equal(result.newestMessageId, undefined);
    const messages = await db.messages.listMessages({ accountId: 'acc-viewer', groupId: 'group-viewer', limit: 10 });
    assert.equal(messages.length, 0);
  });

  test('fetchOlderGroupMessages treats malformed auth-expired responses as exhausted history (current bug)', async () => {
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

    const result = await fetchOlderGroupMessages(context(), 'acc-viewer', 'group-viewer', 20);

    assert.deepEqual(result, {
      fetched: 0,
      oldestMid: '100',
      exhausted: true,
    });
    const state = await db.groups.getState('acc-viewer', 'group-viewer');
    assert.equal(state.oldestMid, '100');
  });
});
