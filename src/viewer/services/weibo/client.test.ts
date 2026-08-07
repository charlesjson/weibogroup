import { BOOTSTRAP_OWNER_ID } from '../../../db/ownership.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, test } from 'node:test';
import type { ChatDatabase } from '../../../db/index.js';
import { createTestDatabase } from '../../../db/testing.js';
import type { ViewerContext } from '../../context.js';
import {
  CrawlCommandTimeoutError,
  fetchOlderGroupMessages,
  sendGroupTextMessage,
  syncLatestGroupMessages,
  uploadGroupVideo,
  type WeiboTransport,
} from './client.js';
import type { WebImHttpRequest } from '../../../weibo/webim.js';

describe('viewer Weibo client characterization', () => {
  let db: ChatDatabase;

  beforeEach(async () => {
    db = await createTestDatabase();
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID, accountId: 'acc-viewer', profileDir: '/tmp/acc-viewer' });
    await db.accounts.updateAccountCookies('acc-viewer', [
      { name: 'SUB', value: 'cookie', domain: '.weibo.com', expires: Math.floor(Date.now() / 1000) + 3600 },
      { name: 'SUBP', value: 'cookie2', domain: '.api.weibo.com', expires: Math.floor(Date.now() / 1000) + 3600 },
    ]);
    await db.groups.upsertGroup('acc-viewer', 'group-viewer', 'Viewer Group');
  });

  afterEach(async () => {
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
    const content = '「@阿尼亚是安妮亞:「@拱bot:焊电容只是破解的一环」\n'
      + '- - - - - - - - - - - - - - -\n对， 还需要 exploit。」\n'
      + "- - - - - - - - - - - - - - -\n刚犹豫了半天&=+%!'()*";
    const requests: Array<{ url: string; init?: WebImHttpRequest }> = [];
    const transport: WeiboTransport = {
      request: async (input, init) => {
        const url = input.href;
        requests.push({ url, init });
        if (url === 'https://web.im.weibo.com/im/handshake') {
          return new Response(JSON.stringify([{
            id: '1', channel: '/meta/handshake', successful: true,
            clientId: '13test-webim-client-id',
          }]), { status: 200 }) as never;
        }
        if (url === 'https://api.weibo.com/webim/groupchat/send_message.json') {
          return new Response(JSON.stringify({ mid: '777' }), { status: 200 }) as never;
        }
        throw new Error(`Unexpected fetch: ${url}`);
      },
    };

    const pending = sendGroupTextMessage(context(), 'acc-viewer', 'group-viewer', content, transport);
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
    assert.equal(heartbeat?.externalRequestsPending, 2);

    assert.equal(requests.length, 2);
    const handshake = requests[0];
    assert.equal(handshake.url, 'https://web.im.weibo.com/im/handshake');
    assert.equal(handshake.init?.method, 'POST');
    assert.deepEqual(JSON.parse(String(handshake.init?.body)), [{
      id: '1',
      version: '1.0',
      minimumVersion: '1.0',
      channel: '/meta/handshake',
      supportedConnectionTypes: ['long-polling', 'callback-polling'],
      advice: { timeout: 60_000, interval: 0 },
    }]);
    const handshakeHeaders = handshake.init?.headers as Record<string, string>;
    assert.equal(handshakeHeaders['content-type'], 'application/json;charset=UTF-8');
    assert.equal(handshakeHeaders.origin, 'https://api.weibo.com');
    assert.equal(handshakeHeaders['accept-language'], 'zh-CN,zh;q=0.9');
    assert.equal(handshakeHeaders.referer, 'https://api.weibo.com/chat');
    assert.equal(handshakeHeaders.cookie, 'SUB=cookie');

    const sent = requests[1];
    assert.equal(sent.url, 'https://api.weibo.com/webim/groupchat/send_message.json');
    assert.equal(sent.init?.method, 'POST');
    assert.equal(
      sent.init?.body,
      'setTimeout=50&content=%E3%80%8C%40%E9%98%BF%E5%B0%BC%E4%BA%9A%E6%98%AF%E5%AE%89%E5%A6%AE%E4%BA%9E'
        + '%3A%E3%80%8C%40%E6%8B%B1bot%3A%E7%84%8A%E7%94%B5%E5%AE%B9%E5%8F%AA%E6%98%AF%E7%A0%B4%E8%A7%A3'
        + '%E7%9A%84%E4%B8%80%E7%8E%AF%E3%80%8D%0A-%20-%20-%20-%20-%20-%20-%20-%20-%20-%20-%20-%20-%20-%20-'
        + '%0A%E5%AF%B9%EF%BC%8C%20%E8%BF%98%E9%9C%80%E8%A6%81%20exploit%E3%80%82%E3%80%8D%0A-%20-%20-%20-%20-'
        + '%20-%20-%20-%20-%20-%20-%20-%20-%20-%20-%0A%E5%88%9A%E7%8A%B9%E8%B1%AB%E4%BA%86%E5%8D%8A%E5%A4%A9'
        + '%26%3D%2B%25%21%27%28%29%2A'
        + '&id=group-viewer&media_type=0'
        + '&annotations=%7B%22webchat%22%3A1%2C%22clientid%22%3A%2213test-webim-client-id%22%7D'
        + '&is_encoded=0&source=209678993',
    );
    const headers = sent.init?.headers as Record<string, string>;
    assert.equal(headers['content-type'], 'application/x-www-form-urlencoded');
    assert.equal(headers.origin, 'https://api.weibo.com');
    assert.equal(headers['accept-language'], 'zh-CN,zh;q=0.9');
    assert.equal(headers.referer, 'https://api.weibo.com/chat');
    assert.equal(headers.cookie, 'SUB=cookie; SUBP=cookie2');
  });

  test('video upload honors the preflight pieceSplitLength', async () => {
    const uploadedPieces: Array<{ chunk: string; chunks: string; startloc: string; size: number }> = [];
    const transport: WeiboTransport = {
      request: async (input, init) => {
        if (input.pathname.endsWith('/2/multimedia/init.json')) {
          return new Response(JSON.stringify({ fileToken: 'token', auth: 'auth', pieceSplitLength: 3 }), { status: 200 }) as never;
        }
        if (input.pathname.endsWith('/2/multimedia/upload.json')) {
          const body: Buffer = init.body as Buffer;
          uploadedPieces.push({
            chunk: String(input.searchParams.get('chunk')),
            chunks: String(input.searchParams.get('chunks')),
            startloc: String(input.searchParams.get('startloc')),
            size: body.length,
          });
          assert.equal(init.headers['X-Up-Auth'], 'auth');
          assert.equal(input.searchParams.get('sectioncheck'), createHash('md5').update(body).digest('hex'));
          const finalChunk: boolean = input.searchParams.get('chunk') === '2';
          return new Response(JSON.stringify(finalChunk ? { fid: 'video-fid' } : { uploaded: true }), { status: 200 }) as never;
        }
        throw new Error(`Unexpected fetch: ${input.href}`);
      },
    };

    const upload = await uploadGroupVideo(
      context(), 'acc-viewer', 'group-viewer', Readable.from(Buffer.from('12345678')), 'video.mp4', 'video/mp4',
      { width: 320, height: 240, duration: 2 }, transport,
    );
    try {
      assert.equal(await upload.send(), 'video-fid');
      assert.deepEqual(uploadedPieces, [
        { chunk: '0', chunks: '3', startloc: '0', size: 3 },
        { chunk: '1', chunks: '3', startloc: '3', size: 3 },
        { chunk: '2', chunks: '3', startloc: '6', size: 2 },
      ]);
    } finally {
      await upload.cleanup();
    }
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
