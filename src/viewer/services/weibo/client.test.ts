import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';
import type { ChatDatabase } from '../../../db/index.js';
import { createTestDatabase } from '../../../db/testing.js';
import type { ViewerContext } from '../../context.js';
import {
  CrawlCommandTimeoutError,
  fetchOlderGroupMessages,
  sendGroupTextMessage,
  syncLatestGroupMessages,
} from './client.js';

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

  test('viewer sync waits for collector command completion', async () => {
    const pending = syncLatestGroupMessages(context(), 'acc-viewer', 'group-viewer');
    await new Promise((resolve) => setImmediate(resolve));

    let claimed = await db.commands.claimDueCommand('acc-viewer', 'collector#test');
    for (let i = 0; !claimed && i < 100; i++) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      claimed = await db.commands.claimDueCommand('acc-viewer', 'collector#test');
    }
    assert.equal(claimed?.kind, 'sync-latest');
    assert.deepEqual(claimed?.payloadJson, { count: 20 });
    await db.commands.completeCommand(claimed!.id, 'collector#test', {
      newestMessageId: '900',
      lastMessageTime: 9000,
    });

    assert.deepEqual(await pending, { newestMessageId: '900', lastMessageTime: 9000 });
  });

  test('viewer fetch older waits for collector command completion', async () => {
    const pending = fetchOlderGroupMessages(context(), 'acc-viewer', 'group-viewer', 50);
    await new Promise((resolve) => setImmediate(resolve));

    let claimed = await db.commands.claimDueCommand('acc-viewer', 'collector#test');
    for (let i = 0; !claimed && i < 100; i++) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      claimed = await db.commands.claimDueCommand('acc-viewer', 'collector#test');
    }
    assert.equal(claimed?.kind, 'fetch-older');
    assert.deepEqual(claimed?.payloadJson, { count: 50 });
    await db.commands.completeCommand(claimed!.id, 'collector#test', {
      fetched: 2,
      oldestMid: '050',
      exhausted: false,
    });

    assert.deepEqual(await pending, { fetched: 2, oldestMid: '050', exhausted: false });
  });

  test('direct viewer send reports external request usage and refreshes through a command', async () => {
    globalThis.fetch = async () => new Response(JSON.stringify({ mid: '777' }), { status: 200 }) as never;

    const pending = sendGroupTextMessage(context(), 'acc-viewer', 'group-viewer', 'hello');
    await new Promise((resolve) => setImmediate(resolve));

    let claimed = await db.commands.claimDueCommand('acc-viewer', 'collector#test');
    for (let i = 0; !claimed && i < 100; i++) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      claimed = await db.commands.claimDueCommand('acc-viewer', 'collector#test');
    }
    assert.equal(claimed?.kind, 'sync-latest');
    await db.commands.completeCommand(claimed!.id, 'collector#test', {
      newestMessageId: '777',
      lastMessageTime: 7770,
    });

    const event = await pending;
    assert.equal(event.source, 'viewer-send');
    assert.equal(event.newestMessageId, '777');
    const heartbeat = await db.heartbeats.getHeartbeat('acc-viewer');
    assert.equal(heartbeat?.externalRequestsPending, 1);
  });

  test('viewer command timeout is a 504 with collector heartbeat context', async () => {
    const previousTimeout = process.env.CRAWL_COMMAND_WAIT_TIMEOUT_MS;
    process.env.CRAWL_COMMAND_WAIT_TIMEOUT_MS = '20';
    try {
      const now = Math.floor(Date.now() / 1000);
      await db.heartbeats.upsertHeartbeat({
        workerKey: 'acc-viewer',
        owner: 'collector#stale',
        sessionStatus: 'degraded',
        breakerState: 'open',
        lastBeatAt: now - 120,
      });

      await assert.rejects(
        syncLatestGroupMessages(context(), 'acc-viewer', 'group-viewer'),
        (error: unknown) => (
          error instanceof CrawlCommandTimeoutError
          && error.statusCode === 504
          && /stale/.test(error.message)
        ),
      );
    } finally {
      if (previousTimeout == null) delete process.env.CRAWL_COMMAND_WAIT_TIMEOUT_MS;
      else process.env.CRAWL_COMMAND_WAIT_TIMEOUT_MS = previousTimeout;
    }
  });

  test('expired collector commands are reported as 504 timeouts', async () => {
    const previousTimeout = process.env.CRAWL_COMMAND_WAIT_TIMEOUT_MS;
    process.env.CRAWL_COMMAND_WAIT_TIMEOUT_MS = '1000';
    try {
      const pending = syncLatestGroupMessages(context(), 'acc-viewer', 'group-viewer');
      await new Promise((resolve) => setImmediate(resolve));

      let claimed = await db.commands.claimDueCommand('acc-viewer', 'collector#test');
      for (let i = 0; !claimed && i < 100; i++) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        claimed = await db.commands.claimDueCommand('acc-viewer', 'collector#test');
      }
      assert.equal(claimed?.kind, 'sync-latest');
      await db.commands.expireStale(Math.floor(Date.now() / 1000) + 10);

      await assert.rejects(
        pending,
        (error: unknown) => error instanceof CrawlCommandTimeoutError && error.statusCode === 504,
      );
    } finally {
      if (previousTimeout == null) delete process.env.CRAWL_COMMAND_WAIT_TIMEOUT_MS;
      else process.env.CRAWL_COMMAND_WAIT_TIMEOUT_MS = previousTimeout;
    }
  });
});
