import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { join } from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import FastifyConstructor from 'fastify';
import type { ChatDatabase } from '../../db/index.js';
import { createTestDatabase } from '../../db/testing.js';
import { createAssetCache } from './asset-cache.js';
import {
  buildUserMessagesExport,
  type UserExportContext,
  type UserExportResult,
} from '../../exports/user-export.js';
import type { ViewerContext } from '../context.js';
import type { AppConfig } from '../../config.js';
import { BOOTSTRAP_OWNER_ID } from '../../db/repo/auth.js';
import { registerApiRoutes } from '../routes/api.js';
import { generateSessionToken, hashSessionToken, USER_SESSION_COOKIE } from '../../auth/session.js';

const ACCOUNT_ID = 'acc-user-export' satisfies string;
const GROUP_ID = 'grp-user-export' satisfies string;
const SENDER_UID = '10001' satisfies string;
const OTHER_UID = '10002' satisfies string;
/** 2026-07-10 03:30:42 UTC = 2026-07-10 11:30:42 Asia/Shanghai */
const T1 = 1_783_654_242 satisfies number;
const T2: number = T1 + 60;

const TINY_PNG: Buffer<ArrayBuffer> = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108000000003a7e9b55' +
    '0000000a49444154789c636800000082008177cd72b60000000049454e44ae426082',
  'hex',
);

const originalFetch: typeof fetch = globalThis.fetch;

const config = {
  timezone: 'Asia/Shanghai',
  webPort: 8787,
} as unknown as AppConfig;

let db: ChatDatabase;
let app: FastifyInstance;
let context: ViewerContext;
let exportJobsDir: string;

function fakeImageResponse(body: Buffer, contentType = 'image/png'): Response {
  return new Response(new Uint8Array(body), {
    status: 200,
    headers: { 'content-type': contentType },
  });
}

async function seed(): Promise<void> {
  await db.accounts.upsertAccount({
    ownerUserId: BOOTSTRAP_OWNER_ID,
    accountId: ACCOUNT_ID,
    profileDir: `/tmp/${ACCOUNT_ID}`,
    screenName: '测试账号',
  });
  await db.groups.upsertGroup(ACCOUNT_ID, GROUP_ID, '测试群组');

  await db.messages.upsertMessage({
    accountId: ACCOUNT_ID,
    groupId: GROUP_ID,
    messageId: 'm-1',
    messageTime: T1,
    senderUid: SENDER_UID,
    senderName: '小明',
    content: '大家好',
    rawJson: {},
  });

  await db.messages.upsertMessage({
    accountId: ACCOUNT_ID,
    groupId: GROUP_ID,
    messageId: 'm-2',
    messageTime: T2,
    senderUid: SENDER_UID,
    senderName: '小明',
    content: '看这张图',
    mediaType: 1,
    rawJson: {},
  });
  await db.messages.upsertAsset({
    accountId: ACCOUNT_ID,
    groupId: GROUP_ID,
    messageId: 'm-2',
    assetType: 'image',
    assetKey: 'pid-1',
    url: 'https://wx1.sinaimg.cn/large/abc123.jpg',
    rawJson: {},
  });

  await db.messages.upsertMessage({
    accountId: ACCOUNT_ID,
    groupId: GROUP_ID,
    messageId: 'm-3',
    messageTime: T2 + 60,
    senderUid: OTHER_UID,
    senderName: '别人',
    content: '不该出现在导出里',
    rawJson: {},
  });

  // A second image on the same sender, cached under a distinct URL, used by
  // the failed-download test so the shared DB asset cache cannot mask it.
  await db.messages.upsertMessage({
    accountId: ACCOUNT_ID,
    groupId: GROUP_ID,
    messageId: 'm-4',
    messageTime: T2 + 120,
    senderUid: SENDER_UID,
    senderName: '小明',
    content: '再来一张',
    mediaType: 1,
    rawJson: {},
  });
  await db.messages.upsertAsset({
    accountId: ACCOUNT_ID,
    groupId: GROUP_ID,
    messageId: 'm-4',
    assetType: 'image',
    assetKey: 'pid-2',
    url: 'https://wx2.sinaimg.cn/large/missing.jpg',
    rawJson: {},
  });
}

before(async () => {
  db = await createTestDatabase();
  await seed();
  app = FastifyConstructor({ ajv: { customOptions: { removeAdditional: false } } });
  const sessionToken: string = generateSessionToken();
  await db.auth.register({
    username: 'user-export-test',
    passwordHash: 'test-only',
    registrationEnabled: false,
  });
  await db.auth.createSession({
    userId: BOOTSTRAP_OWNER_ID,
    tokenHash: hashSessionToken(sessionToken),
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
  });
  app.addHook('onRequest', async (request) => {
    if (request.url.startsWith('/api/admin/') && request.headers.cookie === undefined) {
      request.headers.cookie = `${USER_SESSION_COOKIE}=${sessionToken}`;
    }
  });
  exportJobsDir = await mkdtemp('/tmp/weibogroup-user-export-');
  context = {
    app,
    config,
    db,
    assetCache: await createAssetCache(db, undefined),
    publicDir: join(process.cwd(), 'public'),
    exportJobsDir,
    websocketClients: new Set(),
  } as unknown as ViewerContext;
  await registerApiRoutes(app, context, () => {});
  await app.ready();
});

after(async () => {
  globalThis.fetch = originalFetch;
  await app.close();
  await db.close();
  await rm(exportJobsDir, { recursive: true, force: true });
});

describe('buildUserMessagesExport (zip)', () => {
  test('packages markdown plus downloaded images and skips other senders', async () => {
    const fetchedUrls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url: string = String(input instanceof Request ? input.url : input);
      fetchedUrls.push(url);
      if (url.includes('abc123.jpg') || url.includes('missing.jpg')) return fakeImageResponse(TINY_PNG);
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;

    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const JSZip = require('jszip') as typeof import('jszip');
    const result: Awaited<ReturnType<typeof buildUserMessagesExport>> = await buildUserMessagesExport(
      context,
      {
        accountId: ACCOUNT_ID,
        groupId: GROUP_ID,
        senderUid: SENDER_UID,
        format: 'zip',
        locale: 'zh-CN',
      },
      BOOTSTRAP_OWNER_ID,
    );

    assert.ok(result, 'export produced a result');
    assert.equal(result.contentType, 'application/zip');
    assert.match(result.filename, /^user_.+\.zip$/);
    assert.equal(result.messageCount, 3);
    assert.equal(result.assetCount, 2);
    assert.equal(result.failedAssetCount, 0);

    const zip: Awaited<ReturnType<typeof JSZip.loadAsync>> = await JSZip.loadAsync(result.body);
    const names: string[] = Object.keys(zip.files).filter((name) => !zip.files[name]!.dir);
    const mdName: string | undefined = names.find((name) => name.endsWith('.md'));
    assert.ok(mdName, 'zip contains the markdown document');
    assert.equal(
      names.filter((name) => name.startsWith('assets/')).length,
      2,
      'zip contains both downloaded images',
    );

    const markdown: string = await zip.file(mdName!)!.async('string');
    assert.match(markdown, /# 小明 的发言记录/);
    assert.match(markdown, /大家好/);
    assert.match(markdown, /看这张图/);
    assert.ok(!markdown.includes('不该出现在导出里'), 'other senders excluded');
    assert.match(markdown, /2026-07-10 11:30:42/);
    assert.match(markdown, /\!\[图片 m-2-1\]\(assets\/m-2-1\.png\)/);

    const assetName: string = names.find((name) => name.startsWith('assets/m-2-'))!;
    const assetBody: Buffer<ArrayBufferLike> = await zip.file(assetName)!.async('nodebuffer');
    assert.equal(Buffer.compare(Buffer.from(assetBody), TINY_PNG), 0);
  });

  test('degrades failed image downloads to links and keeps the archive', async () => {
    // Fresh message + URL added after the first test so the shared DB asset
    // cache cannot serve it; only this test's upstream fetch sees it.
    await db.messages.upsertMessage({
      accountId: ACCOUNT_ID,
      groupId: GROUP_ID,
      messageId: 'm-5',
      messageTime: T2 + 180,
      senderUid: SENDER_UID,
      senderName: '小明',
      content: '坏图',
      mediaType: 1,
      rawJson: {},
    });
    await db.messages.upsertAsset({
      accountId: ACCOUNT_ID,
      groupId: GROUP_ID,
      messageId: 'm-5',
      assetType: 'image',
      assetKey: 'pid-broken',
      url: 'https://wx3.sinaimg.cn/large/broken-unique.jpg',
      rawJson: {},
    });

    globalThis.fetch = (async () => new Response('gone', { status: 404 })) as typeof fetch;

    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const JSZip = require('jszip') as typeof import('jszip');
    const result: Awaited<ReturnType<typeof buildUserMessagesExport>> = await buildUserMessagesExport(
      context,
      {
        accountId: ACCOUNT_ID,
        groupId: GROUP_ID,
        senderUid: SENDER_UID,
        format: 'zip',
        locale: 'zh-CN',
      },
      BOOTSTRAP_OWNER_ID,
    );

    assert.ok(result);
    // Previously cached images succeed; the fresh URL fails upstream.
    assert.equal(result.assetCount, 2);
    assert.equal(result.failedAssetCount, 1);
    const zip: Awaited<ReturnType<typeof JSZip.loadAsync>> = await JSZip.loadAsync(result.body);
    const mdName: string = Object.keys(zip.files).find((name) => name.endsWith('.md'))!;
    const markdown: string = await zip.file(mdName)!.async('string');
    assert.match(
      markdown,
      /\[图片下载失败: HTTP 404 \(text\/plain;charset=UTF-8\)\]\(https:\/\/wx3\.sinaimg\.cn\/large\/broken-unique\.jpg\)/,
    );
    assert.ok(!Object.keys(zip.files).some((name) => name.startsWith('assets/m-5-')));
  });

  test('retries a transient image failure before adding it to the archive', async () => {
    let attempts: number = 0;
    globalThis.fetch = (async () => {
      attempts += 1;
      if (attempts === 1) return new Response('temporary failure', { status: 503 });
      return fakeImageResponse(TINY_PNG);
    }) as typeof fetch;

    const result: Awaited<ReturnType<typeof buildUserMessagesExport>> = await buildUserMessagesExport(
      context,
      {
        accountId: ACCOUNT_ID,
        groupId: GROUP_ID,
        senderUid: SENDER_UID,
        format: 'zip',
        locale: 'zh-CN',
      },
      BOOTSTRAP_OWNER_ID,
    );

    assert.ok(result);
    assert.equal(result.failedAssetCount, 0);
    assert.ok(result.assetCount > 0);
    assert.ok(attempts > 1, 'the transient failure was retried');
  });
  test('returns null when the sender has no messages', async () => {
    const result: Awaited<ReturnType<typeof buildUserMessagesExport>> = await buildUserMessagesExport(
      context,
      {
        accountId: ACCOUNT_ID,
        groupId: GROUP_ID,
        senderUid: '404-uid',
        format: 'zip',
        locale: 'zh-CN',
      },
      BOOTSTRAP_OWNER_ID,
    );
    assert.equal(result, null);
  });
});

describe('GET /api/admin/export/user', () => {
  test('rejects PDF on both direct and background export requests', async () => {
    const input: { accountId: string; groupId: string; senderUid: string; format: string } = {
      accountId: ACCOUNT_ID,
      groupId: GROUP_ID,
      senderUid: SENDER_UID,
      format: 'pdf',
    };
    const direct: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: `/api/admin/export/user?${new URLSearchParams(input)}`,
    });
    const queued: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/admin/export/jobs/user',
      payload: input,
    });
    assert.equal(direct.statusCode, 400);
    assert.equal(queued.statusCode, 400);
  });

  test('background user export becomes downloadable', async () => {
    globalThis.fetch = (async () => fakeImageResponse(TINY_PNG)) as typeof fetch;
    const submitted: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/admin/export/jobs/user',
      payload: { accountId: ACCOUNT_ID, groupId: GROUP_ID, senderUid: SENDER_UID, format: 'zip' },
    });
    assert.equal(submitted.statusCode, 202);
    const id = submitted.json().job.id as string;
    let status: string = '';
    for (let attempt: number = 0; attempt < 100; attempt++) {
      const listed: LightMyRequestResponse = await app.inject({
        method: 'GET',
        url: '/api/admin/export/jobs',
      });
      status = listed.json().jobs.find((job: { id: string }) => job.id === id)?.status ?? '';
      if (status === 'ready' || status === 'failed') break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(status, 'ready');
    const downloaded: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: `/api/admin/export/jobs/${id}/download`,
    });
    assert.equal(downloaded.statusCode, 200);
    assert.match(downloaded.headers['content-type'] ?? '', /application\/zip/);
    assert.equal(downloaded.rawPayload.subarray(0, 2).toString(), 'PK');
  });

  test('streams the zip attachment with metadata headers', async () => {
    globalThis.fetch = (async () => fakeImageResponse(TINY_PNG)) as typeof fetch;
    const response: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: `/api/admin/export/user?accountId=${ACCOUNT_ID}&groupId=${GROUP_ID}&senderUid=${SENDER_UID}&format=zip`,
    });
    assert.equal(response.statusCode, 200);
    assert.match(response.headers['content-type'] ?? '', /application\/zip/);
    assert.match(response.headers['content-disposition'] ?? '', /attachment/);
    assert.equal(response.headers['x-result-count'], '4');
    assert.ok(response.rawPayload.length > 0);
  });

  test('rejects invalid date ranges', async () => {
    const response: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: `/api/admin/export/user?accountId=${ACCOUNT_ID}&groupId=${GROUP_ID}&senderUid=${SENDER_UID}&from=2026-07-20&to=2026-07-10`,
    });
    assert.equal(response.statusCode, 400);
    assert.equal(JSON.parse(response.body).code, 'INVALID_RANGE');
  });

  test('404 when there are no messages for the sender', async () => {
    const response: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: `/api/admin/export/user?accountId=${ACCOUNT_ID}&groupId=${GROUP_ID}&senderUid=no-such-sender`,
    });
    assert.equal(response.statusCode, 404);
    assert.equal(JSON.parse(response.body).code, 'NO_MESSAGES');
  });

  test('requires senderUid', async () => {
    const response: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: `/api/admin/export/user?accountId=${ACCOUNT_ID}&groupId=${GROUP_ID}`,
    });
    assert.equal(response.statusCode, 400);
  });

  test('renders quote envelopes like the viewer: reply text first, source quote second', async () => {
    await db.messages.upsertMessage({
      accountId: ACCOUNT_ID,
      groupId: GROUP_ID,
      messageId: 'source-quote',
      messageTime: T2 + 180,
      senderUid: 'source-user',
      senderName: '真正的被引用人',
      content: '我新冠后，嗓子长期不舒服，痰多。已经放弃治疗了。',
      rawJson: {},
    });
    await db.messages.upsertMessage({
      accountId: ACCOUNT_ID,
      groupId: GROUP_ID,
      messageId: 'm-quote',
      messageTime: T2 + 240,
      senderUid: SENDER_UID,
      senderName: '羽化的布偶',
      content: '「我新冠后，嗓子长期不舒服，痰多。已经放弃治疗了。」',
      quote: {
        sender: '真正的被引用人',
        text: '我新冠后，嗓子长期不舒服，痰多。已经放弃治疗了。',
        nested: {
          sender: null,
          text: '我新冠后，嗓子长期不舒服，痰多。已经放弃治疗了。',
          nested: null,
          messageId: 'source-quote',
        },
      },
      rawJson: {},
    });

    globalThis.fetch = (async () => new Response('gone', { status: 404 })) as typeof fetch;
    const result: Awaited<ReturnType<typeof buildUserMessagesExport>> = await buildUserMessagesExport(
      context,
      {
        accountId: ACCOUNT_ID,
        groupId: GROUP_ID,
        senderUid: SENDER_UID,
        format: 'zip',
        locale: 'zh-CN',
      },
      BOOTSTRAP_OWNER_ID,
    );

    assert.ok(result);
    // The reply text is not prefixed with "未知用户" and is not duplicated
    // as the quoted source line.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const JSZip = require('jszip') as typeof import('jszip');
    const zip: Awaited<ReturnType<typeof JSZip.loadAsync>> = await JSZip.loadAsync(result.body);
    const mdName: string = Object.keys(zip.files).find((name) => name.endsWith('.md'))!;
    const markdown: string = await zip.file(mdName)!.async('string');
    assert.match(markdown, /> @真正的被引用人：我新冠后，嗓子长期不舒服，痰多。已经放弃治疗了。/);
    assert.match(markdown, /我新冠后，嗓子长期不舒服，痰多。已经放弃治疗了。/);
    assert.doesNotMatch(markdown, /未知用户：我新冠后/);
  });

  test('uses the outer quote sender for the nested quoted message', async () => {
    await db.messages.upsertMessage({
      accountId: ACCOUNT_ID,
      groupId: GROUP_ID,
      messageId: 'nested-source',
      messageTime: T2 + 300,
      senderUid: 'nested-source-user',
      senderName: '原始发言人',
      content: '原始被引用内容',
      rawJson: {},
    });
    await db.messages.upsertMessage({
      accountId: ACCOUNT_ID,
      groupId: GROUP_ID,
      messageId: 'nested-reply',
      messageTime: T2 + 301,
      senderUid: SENDER_UID,
      senderName: 'tombkeeper',
      content: '「原始被引用内容」\n- - - - - - - - - - - - - - -\n@引用人 回复内容',
      quote: {
        sender: '引用人',
        text: '@引用人 回复内容',
        nested: {
          sender: null,
          text: '原始被引用内容',
          nested: null,
          messageId: 'nested-source',
        },
        messageId: 'nested-source',
        quotedContent: '原始被引用内容',
      },
      rawJson: {},
    });

    const result: Awaited<ReturnType<typeof buildUserMessagesExport>> = await buildUserMessagesExport(
      context,
      {
        accountId: ACCOUNT_ID,
        groupId: GROUP_ID,
        senderUid: SENDER_UID,
        format: 'zip',
        locale: 'zh-CN',
      },
      BOOTSTRAP_OWNER_ID,
    );
    assert.ok(result);
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const JSZip = require('jszip') as typeof import('jszip');
    const zip: Awaited<ReturnType<typeof JSZip.loadAsync>> = await JSZip.loadAsync(result.body);
    const mdName: string = Object.keys(zip.files).find((name) => name.endsWith('.md'))!;
    const markdown: string = await zip.file(mdName)!.async('string');
    assert.match(markdown, /> @引用人：原始被引用内容/);
    assert.doesNotMatch(markdown, /> @tombkeeper：原始被引用内容/);
  });

  test('protects user Markdown in the Markdown export', async () => {
    await db.messages.upsertMessage({
      accountId: ACCOUNT_ID,
      groupId: GROUP_ID,
      messageId: 'markdown-message',
      messageTime: T2 + 400,
      senderUid: SENDER_UID,
      senderName: '小明',
      content: '# User heading\n\n- item\n\n`code`',
      rawJson: {},
    });
    const result: Awaited<ReturnType<typeof buildUserMessagesExport>> = await buildUserMessagesExport(
      context,
      {
        accountId: ACCOUNT_ID,
        groupId: GROUP_ID,
        senderUid: SENDER_UID,
        format: 'zip',
        locale: 'zh-CN',
      },
      BOOTSTRAP_OWNER_ID,
    );
    assert.ok(result);
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const JSZip = require('jszip') as typeof import('jszip');
    const zip: Awaited<ReturnType<typeof JSZip.loadAsync>> = await JSZip.loadAsync(result.body);
    const mdName: string = Object.keys(zip.files).find((name) => name.endsWith('.md'))!;
    const markdown: string = await zip.file(mdName)!.async('string');
    assert.match(markdown, /```\n# User heading\n\n- item\n\n`code`\n```/);
  });

  test('keeps every line of a multi-line nested quote inside its quote level', async () => {
    await db.messages.upsertMessage({
      accountId: ACCOUNT_ID,
      groupId: GROUP_ID,
      messageId: 'multiline-quote',
      messageTime: T2 + 500,
      senderUid: SENDER_UID,
      senderName: 'tombkeeper',
      content:
        '「@周冫公奇缘_:「图片」\n- - - - - - - - - - - - - - -\n原问题第一行\n\n原问题第二行」\n- - - - - - - - - - - - - - -\n回复正文',
      quote: {
        sender: '周冫公奇缘_',
        text: '回复正文',
        nested: {
          sender: null,
          text: '原问题第一行\n\n原问题第二行',
          nested: { sender: null, text: '图片', nested: null },
        },
      },
      rawJson: {},
    });
    const result: Awaited<ReturnType<typeof buildUserMessagesExport>> = await buildUserMessagesExport(
      context,
      {
        accountId: ACCOUNT_ID,
        groupId: GROUP_ID,
        senderUid: SENDER_UID,
        format: 'zip',
        locale: 'zh-CN',
      },
      BOOTSTRAP_OWNER_ID,
    );
    assert.ok(result);
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const JSZip = require('jszip') as typeof import('jszip');
    const zip: Awaited<ReturnType<typeof JSZip.loadAsync>> = await JSZip.loadAsync(result.body);
    const mdName: string = Object.keys(zip.files).find((name) => name.endsWith('.md'))!;
    const markdown: string = await zip.file(mdName)!.async('string');
    assert.match(markdown, /> @周冫公奇缘_：原问题第一行\n> \n> 原问题第二行/);
    assert.match(markdown, />> @未知用户：图片/);
    assert.match(markdown, /回复正文/);
  });
});

test('a slow export image does not block free download slots', async () => {
  for (let i: number = 0; i < 5; i++) {
    await db.messages.upsertMessage({
      accountId: ACCOUNT_ID,
      groupId: GROUP_ID,
      messageId: `concurrent-${i}`,
      messageTime: T1 + i,
      senderUid: 'concurrent-sender',
      senderName: '并发测试',
      content: `图片 ${i}`,
      rawJson: {},
    });
    await db.messages.upsertAsset({
      accountId: ACCOUNT_ID,
      groupId: GROUP_ID,
      messageId: `concurrent-${i}`,
      assetType: 'image',
      assetKey: `concurrent-${i}`,
      url: `https://wx1.sinaimg.cn/large/concurrent-${i}.png`,
      rawJson: {},
    });
  }
  let releaseSlow!: () => void;
  const slow = new Promise<void>((resolve) => {
    releaseSlow = resolve;
  });
  let notifyLast!: () => void;
  const lastStarted = new Promise<void>((resolve) => {
    notifyLast = resolve;
  });
  let active: number = 0;
  let peak: number = 0;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    active++;
    peak = Math.max(peak, active);
    const url: string = String(input);
    if (url.includes('concurrent-0.png')) await slow;
    if (url.includes('concurrent-4.png')) notifyLast();
    active--;
    return fakeImageResponse(TINY_PNG);
  }) as typeof fetch;
  const pending: ReturnType<typeof buildUserMessagesExport> = buildUserMessagesExport(
    context,
    {
      accountId: ACCOUNT_ID,
      groupId: GROUP_ID,
      senderUid: 'concurrent-sender',
      format: 'zip',
      locale: 'zh-CN',
    },
    BOOTSTRAP_OWNER_ID,
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  let progressed: boolean;
  try {
    progressed = await Promise.race([
      lastStarted.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), 1000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    releaseSlow();
  }
  const result: UserExportResult | null = await pending;
  assert.equal(progressed, true, 'fifth image should start before the slow first image completes');
  assert.ok(peak <= 4, `download concurrency was ${peak}`);
  assert.equal(result?.assetCount, 5);
  assert.equal(result?.failedAssetCount, 0);
});

test('rich exports cap retained images and report skipped assets', async () => {
  for (let i: number = 0; i < 5; i++) {
    await db.messages.upsertMessage({
      accountId: ACCOUNT_ID,
      groupId: GROUP_ID,
      messageId: `budget-${i}`,
      senderUid: 'budget-sender',
      senderName: '预算测试',
      content: 'image',
      rawJson: {},
    });
    await db.messages.upsertAsset({
      accountId: ACCOUNT_ID,
      groupId: GROUP_ID,
      messageId: `budget-${i}`,
      assetType: 'image',
      assetKey: String(i),
      url: `https://wx1.sinaimg.cn/budget-${i}.png`,
      rawJson: {},
    });
  }
  const cached: Buffer<ArrayBuffer> = Buffer.alloc(17 * 1024 * 1024);
  const budgetContext = {
    ...context,
    assetCache: {
      get: async () => ({ contentType: 'image/png', data: cached, expiresAt: Date.now() + 1000 }),
      set: async () => {},
      close: async () => {},
      evictExpired: () => {},
    },
  } satisfies UserExportContext;
  const result: Awaited<ReturnType<typeof buildUserMessagesExport>> = await buildUserMessagesExport(
    budgetContext,
    {
      accountId: ACCOUNT_ID,
      groupId: GROUP_ID,
      senderUid: 'budget-sender',
      format: 'zip',
      locale: 'zh-CN',
    },
    BOOTSTRAP_OWNER_ID,
  );
  assert.ok(result);
  assert.equal(result.messageCount, 5);
  assert.equal(result.assetCount, 3, 'three 17 MiB images fit inside 64 MiB');
  assert.equal(result.failedAssetCount, 2);
});
