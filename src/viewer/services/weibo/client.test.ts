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
  sendGroupFileMessage,
  sendGroupTextMessage,
  syncLatestGroupMessages,
  uploadGroupFile,
  uploadGroupVideo,
  type WeiboTransport,
} from './client.js';
import type { WebImHttpRequest } from '../../../weibo/webim.js';

const MP4_METADATA_FIXTURE_BASE64 =
  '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' satisfies string;

describe('viewer Weibo client characterization', () => {
  let db: ChatDatabase;

  beforeEach(async () => {
    db = await createTestDatabase();
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId: 'acc-viewer',
      profileDir: '/tmp/acc-viewer',
    });
    await db.accounts.updateAccountCookies('acc-viewer', [
      { name: 'SUB', value: 'cookie', domain: '.weibo.com', expires: Math.floor(Date.now() / 1000) + 3600 },
      {
        name: 'SUBP',
        value: 'cookie2',
        domain: '.api.weibo.com',
        expires: Math.floor(Date.now() / 1000) + 3600,
      },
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
    const pending: ReturnType<typeof syncLatestGroupMessages> = syncLatestGroupMessages(
      context(),
      'acc-viewer',
      'group-viewer',
    );
    await new Promise((resolve) => setImmediate(resolve));

    let claimed: Awaited<ReturnType<typeof db.commands.claimDueCommand>> = await db.commands.claimDueCommand(
      'acc-viewer',
      'collector#test',
    );
    for (let i: number = 0; !claimed && i < 100; i++) {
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
    const pending: ReturnType<typeof fetchOlderGroupMessages> = fetchOlderGroupMessages(
      context(),
      'acc-viewer',
      'group-viewer',
      50,
    );
    await new Promise((resolve) => setImmediate(resolve));

    let claimed: Awaited<ReturnType<typeof db.commands.claimDueCommand>> = await db.commands.claimDueCommand(
      'acc-viewer',
      'collector#test',
    );
    for (let i: number = 0; !claimed && i < 100; i++) {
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

  test('direct viewer send reports external request usage and broadcasts after background synchronization', async () => {
    const content: string =
      '「@阿尼亚是安妮亞:「@拱bot:焊电容只是破解的一环」\n' +
      '- - - - - - - - - - - - - - -\n对， 还需要 exploit。」\n' +
      "- - - - - - - - - - - - - - -\n刚犹豫了半天&=+%!'()*";
    const requests: Array<{ url: string; init?: WebImHttpRequest }> = [];
    const transport: WeiboTransport = {
      request: async (input, init) => {
        const url: string = input.href;
        requests.push({ url, init });
        if (url === 'https://web.im.weibo.com/im/handshake') {
          return new Response(
            JSON.stringify([
              {
                id: '1',
                channel: '/meta/handshake',
                successful: true,
                clientId: '13test-webim-client-id',
              },
            ]),
            { status: 200 },
          ) as never;
        }
        if (url === 'https://api.weibo.com/webim/groupchat/send_message.json') {
          return new Response(JSON.stringify({ mid: '777' }), { status: 200 }) as never;
        }
        throw new Error(`Unexpected fetch: ${url}`);
      },
    };

    const synchronizedEvents: Array<{ newestMessageId?: string; lastMessageTime?: number }> = [];
    const event: Awaited<ReturnType<typeof sendGroupTextMessage>> = await sendGroupTextMessage(
      context(),
      'acc-viewer',
      'group-viewer',
      content,
      transport,
      (synced): void => {
        synchronizedEvents.push(synced);
      },
    );
    assert.equal(event.source, 'viewer-send');
    assert.equal(event.newestMessageId, '777');
    assert.deepEqual(synchronizedEvents, []);
    await new Promise((resolve) => setImmediate(resolve));

    let claimed: Awaited<ReturnType<typeof db.commands.claimDueCommand>> = await db.commands.claimDueCommand(
      'acc-viewer',
      'collector#test',
    );
    for (let i: number = 0; !claimed && i < 100; i++) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      claimed = await db.commands.claimDueCommand('acc-viewer', 'collector#test');
    }
    assert.equal(claimed?.kind, 'sync-latest');
    await db.commands.completeCommand(claimed!.id, 'collector#test', {
      newestMessageId: '777',
      lastMessageTime: 7770,
    });

    for (let i: number = 0; synchronizedEvents.length === 0 && i < 100; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.deepEqual(synchronizedEvents, [
      {
        type: 'group-updated',
        accountId: 'acc-viewer',
        groupId: 'group-viewer',
        newestMessageId: '777',
        lastMessageTime: 7770,
        source: 'viewer-send',
      },
    ]);
    const heartbeat: Awaited<ReturnType<typeof db.heartbeats.getHeartbeat>> =
      await db.heartbeats.getHeartbeat('acc-viewer');
    assert.equal(heartbeat?.externalRequestsPending, 2);

    assert.equal(requests.length, 2);
    const handshake: (typeof requests)[number] = requests[0];
    assert.equal(handshake.url, 'https://web.im.weibo.com/im/handshake');
    assert.equal(handshake.init?.method, 'POST');
    assert.deepEqual(JSON.parse(String(handshake.init?.body)), [
      {
        id: '1',
        version: '1.0',
        minimumVersion: '1.0',
        channel: '/meta/handshake',
        supportedConnectionTypes: ['long-polling', 'callback-polling'],
        advice: { timeout: 60_000, interval: 0 },
      },
    ]);
    const handshakeHeaders = handshake.init?.headers as Record<string, string>;
    assert.equal(handshakeHeaders['content-type'], 'application/json;charset=UTF-8');
    assert.equal(handshakeHeaders.origin, 'https://api.weibo.com');
    assert.equal(handshakeHeaders['accept-language'], 'zh-CN,zh;q=0.9');
    assert.equal(handshakeHeaders.referer, 'https://api.weibo.com/chat');
    assert.equal(handshakeHeaders.cookie, 'SUB=cookie');

    const sent: (typeof requests)[number] = requests[1];
    assert.equal(sent.url, 'https://api.weibo.com/webim/groupchat/send_message.json');
    assert.equal(sent.init?.method, 'POST');
    assert.equal(
      sent.init?.body,
      'setTimeout=50&content=%E3%80%8C%40%E9%98%BF%E5%B0%BC%E4%BA%9A%E6%98%AF%E5%AE%89%E5%A6%AE%E4%BA%9E' +
        '%3A%E3%80%8C%40%E6%8B%B1bot%3A%E7%84%8A%E7%94%B5%E5%AE%B9%E5%8F%AA%E6%98%AF%E7%A0%B4%E8%A7%A3' +
        '%E7%9A%84%E4%B8%80%E7%8E%AF%E3%80%8D%0A-%20-%20-%20-%20-%20-%20-%20-%20-%20-%20-%20-%20-%20-%20-' +
        '%0A%E5%AF%B9%EF%BC%8C%20%E8%BF%98%E9%9C%80%E8%A6%81%20exploit%E3%80%82%E3%80%8D%0A-%20-%20-%20-%20-' +
        '%20-%20-%20-%20-%20-%20-%20-%20-%20-%20-%0A%E5%88%9A%E7%8A%B9%E8%B1%AB%E4%BA%86%E5%8D%8A%E5%A4%A9' +
        '%26%3D%2B%25%21%27%28%29%2A' +
        '&id=group-viewer&media_type=0' +
        '&annotations=%7B%22webchat%22%3A1%2C%22clientid%22%3A%2213test-webim-client-id%22%7D' +
        '&is_encoded=0&source=209678993',
    );
    const headers = sent.init?.headers as Record<string, string>;
    assert.equal(headers['content-type'], 'application/x-www-form-urlencoded');
    assert.equal(headers.origin, 'https://api.weibo.com');
    assert.equal(headers['accept-language'], 'zh-CN,zh;q=0.9');
    assert.equal(headers.referer, 'https://api.weibo.com/chat');
    assert.equal(headers.cookie, 'SUB=cookie; SUBP=cookie2');
  });

  test('message send completion does not wait for collector synchronization', async () => {
    const transport: WeiboTransport = {
      request: async (input) => {
        if (input.href === 'https://web.im.weibo.com/im/handshake') {
          return new Response(
            JSON.stringify([
              {
                id: '1',
                channel: '/meta/handshake',
                successful: true,
                clientId: 'fast-client-id',
              },
            ]),
            { status: 200 },
          ) as never;
        }
        if (input.href === 'https://api.weibo.com/webim/groupchat/send_message.json') {
          return new Response(JSON.stringify({ mid: 'fast-mid' }), { status: 200 }) as never;
        }
        throw new Error(`Unexpected fetch: ${input.href}`);
      },
    };
    const pending: ReturnType<typeof sendGroupTextMessage> = sendGroupTextMessage(
      context(),
      'acc-viewer',
      'group-viewer',
      'fast',
      transport,
    );
    const outcome: 'returned' | 'waiting' = await Promise.race([
      pending.then(() => 'returned' as const),
      new Promise<'waiting'>((resolve) => setTimeout(() => resolve('waiting'), 100)),
    ]);
    if (outcome === 'waiting') {
      const claimed: Awaited<ReturnType<typeof db.commands.claimDueCommand>> =
        await db.commands.claimDueCommand('acc-viewer', 'collector#test');
      assert.ok(claimed);
      await db.commands.completeCommand(claimed.id, 'collector#test', { newestMessageId: 'fast-mid' });
      await pending;
    }
    assert.equal(outcome, 'returned');
  });

  test('video upload honors the preflight pieceSplitLength', async () => {
    const uploadedPieces: Array<{ chunk: string; chunks: string; startloc: string; size: number }> = [];
    const transport: WeiboTransport = {
      request: async (input, init) => {
        if (input.pathname.endsWith('/2/multimedia/init.json')) {
          return new Response(JSON.stringify({ fileToken: 'token', auth: 'auth', pieceSplitLength: 3 }), {
            status: 200,
          }) as never;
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
          return new Response(JSON.stringify(finalChunk ? { fid: 'video-fid' } : { uploaded: true }), {
            status: 200,
          }) as never;
        }
        throw new Error(`Unexpected fetch: ${input.href}`);
      },
    };

    const upload: Awaited<ReturnType<typeof uploadGroupVideo>> = await uploadGroupVideo(
      context(),
      'acc-viewer',
      'group-viewer',
      Readable.from(Buffer.from('12345678')),
      'video.mp4',
      'video/mp4',
      { width: 320, height: 240, duration: 2 },
      transport,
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

  test('video upload derives metadata when an older browser omits multipart fields', async () => {
    let initBody: string = '';
    const transport: WeiboTransport = {
      request: async (input, init) => {
        if (input.pathname.endsWith('/2/multimedia/init.json')) {
          initBody = String(init.body);
          return new Response(JSON.stringify({ fileToken: 'token', auth: 'auth', length: 1024 }), {
            status: 200,
          }) as never;
        }
        if (input.pathname.endsWith('/2/multimedia/upload.json')) {
          return new Response(JSON.stringify({ fid: 'video-fid' }), { status: 200 }) as never;
        }
        throw new Error(`Unexpected fetch: ${input.href}`);
      },
    };
    const bytes: Buffer = Buffer.from(MP4_METADATA_FIXTURE_BASE64, 'base64');
    const upload: Awaited<ReturnType<typeof uploadGroupVideo>> = await uploadGroupVideo(
      context(),
      'acc-viewer',
      'group-viewer',
      Readable.from(bytes),
      'video.mp4',
      'video/mp4',
      undefined,
      transport,
    );
    try {
      assert.equal(await upload.send(), 'video-fid');
      const fields: URLSearchParams = new URLSearchParams(initBody);
      const mediaprops = JSON.parse(String(fields.get('mediaprops'))) as {
        width: number;
        height: number;
        duration: number;
      };
      assert.deepEqual({ width: mediaprops.width, height: mediaprops.height }, { width: 16, height: 16 });
      assert.ok(mediaprops.duration > 0.9 && mediaprops.duration < 1.1);
    } finally {
      await upload.cleanup();
    }
  });

  test('viewer command timeout is a 504 with collector heartbeat context', async () => {
    const previousTimeout: string | undefined = process.env.CRAWL_COMMAND_WAIT_TIMEOUT_MS;
    process.env.CRAWL_COMMAND_WAIT_TIMEOUT_MS = '20';
    try {
      const now: number = Math.floor(Date.now() / 1000);
      await db.heartbeats.upsertHeartbeat({
        workerKey: 'acc-viewer',
        owner: 'collector#stale',
        sessionStatus: 'degraded',
        breakerState: 'open',
        lastBeatAt: now - 120,
      });

      await assert.rejects(
        syncLatestGroupMessages(context(), 'acc-viewer', 'group-viewer'),
        (error: unknown) =>
          error instanceof CrawlCommandTimeoutError &&
          error.statusCode === 504 &&
          /stale/.test(error.message),
      );
    } finally {
      if (previousTimeout == null) delete process.env.CRAWL_COMMAND_WAIT_TIMEOUT_MS;
      else process.env.CRAWL_COMMAND_WAIT_TIMEOUT_MS = previousTimeout;
    }
  });

  test('expired collector commands are reported as 504 timeouts', async () => {
    const previousTimeout: string | undefined = process.env.CRAWL_COMMAND_WAIT_TIMEOUT_MS;
    process.env.CRAWL_COMMAND_WAIT_TIMEOUT_MS = '1000';
    try {
      const pending: ReturnType<typeof syncLatestGroupMessages> = syncLatestGroupMessages(
        context(),
        'acc-viewer',
        'group-viewer',
      );
      await new Promise((resolve) => setImmediate(resolve));

      let claimed: Awaited<ReturnType<typeof db.commands.claimDueCommand>> =
        await db.commands.claimDueCommand('acc-viewer', 'collector#test');
      for (let i: number = 0; !claimed && i < 100; i++) {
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

  test('file upload uses dm_attachment_default and chunks uploadx.json, and send uses media_type=5', async () => {
    const uploadedChunks: Array<{ chunk: string; chunks: string; startloc: string; name: string }> = [];
    let sendBody = '';
    const transport: WeiboTransport = {
      request: async (input, init) => {
        if (input.href === 'https://api.weibo.com/webim/fileplatform/init.json') {
          const bodyStr = String(init.body ?? '');
          assert.match(bodyStr, /type=dm_attachment_default/);
          return new Response(JSON.stringify({ fileToken: 'tok-file-1', length: 1 }), {
            status: 200,
          }) as never;
        }
        if (input.href.startsWith('https://api.weibo.com/webim/uploadx.json')) {
          const form = init.body as FormData;
          uploadedChunks.push({
            chunk: String(form.get('chunk')),
            chunks: String(form.get('chunks')),
            startloc: String(form.get('startloc')),
            name: String(form.get('name')),
          });
          const isLast = String(form.get('chunk')) === '1';
          return new Response(JSON.stringify(isLast ? { fid: 'file-fid-1' } : { uploaded: true }), {
            status: 200,
          }) as never;
        }
        if (input.href === 'https://web.im.weibo.com/im/handshake') {
          return new Response(
            JSON.stringify([
              { id: '1', channel: '/meta/handshake', successful: true, clientId: 'cid-file' },
            ]),
            { status: 200 },
          ) as never;
        }
        if (input.href === 'https://api.weibo.com/webim/groupchat/send_message.json') {
          sendBody = String(init.body ?? '');
          return new Response(JSON.stringify({ mid: '90010' }), { status: 200 }) as never;
        }
        throw new Error(`Unexpected fetch: ${input.href}`);
      },
    };

    const payload = Buffer.alloc(1500, 'a');
    const upload = await uploadGroupFile(
      context(),
      'acc-viewer',
      'group-viewer',
      Readable.from(payload),
      'report.pdf',
      transport,
    );
    try {
      const fid = await upload.send();
      assert.equal(fid, 'file-fid-1');
      assert.deepEqual(uploadedChunks, [
        { chunk: '0', chunks: '2', startloc: '0', name: 'report.pdf' },
        { chunk: '1', chunks: '2', startloc: '1024', name: 'report.pdf' },
      ]);
      const ev = await sendGroupFileMessage(
        context(),
        'acc-viewer',
        'group-viewer',
        fid,
        'report.pdf',
        transport,
      );
      assert.equal(ev.newestMessageId, '90010');
      const params = new URLSearchParams(sendBody);
      assert.equal(params.get('media_type'), '5');
      assert.equal(params.get('content'), 'report.pdf');
      assert.equal(params.get('fids'), 'file-fid-1');
    } finally {
      await upload.cleanup();
    }
  });
});
