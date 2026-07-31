import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, test } from 'node:test';
import Fastify, { type FastifyInstance, type LightMyRequestResponse } from 'fastify';
import type { AppConfig } from '../../config.js';
import { createTestDatabase } from '../../db/testing.js';
import type { ChatDatabase } from '../../db/index.js';
import type { LlmProviderProfiles } from '../../db/repo/llm-settings.js';
import { BOOTSTRAP_OWNER_ID } from '../../db/repo/auth.js';
import { generateSessionToken, hashSessionToken, USER_SESSION_COOKIE } from '../../auth/session.js';
import type { ViewerContext } from '../context.js';
import { registerUserSessionAuthHook } from '../user-auth.js';
import { registerAiRoutes } from './ai.js';

function testConfig(baseUrl: string): AppConfig {
  return {
    chatUrl: 'https://api.weibo.com/chat#/chat',
    profileDir: '.p',
    profilesRootDir: '/tmp',
    databaseUrl: '',
    captureDir: 'captures',
    pollIntervalMs: 15_000,
    contactSyncIntervalMs: 900_000,
    realtimeEnabled: false,
    realtimeConnectTimeoutMs: 30_000,
    historyScrollPages: 0,
    queryCount: 20,
    webPort: 8787,
    headless: true,
    chromiumArgs: [],
    redisChannel: 'x',
    redisConnectTimeoutMs: 2000,
    registrationEnabled: false,
    timezone: 'Asia/Shanghai',
    semanticSearch: {
      enabled: false,
      baseUrl: 'https://api.openai.com/v1',
      model: 'text-embedding-3-small',
      dimensions: 1536,
      batchSize: 64,
      pollIntervalMs: 5000,
      reconcileLimit: 1000,
      candidateLimit: 200,
      requestTimeoutMs: 30_000,
      maxInputCharacters: 6000,
      lexicalWeight: 0.45,
      semanticWeight: 0.55,
    },
    llm: {
      enabled: true,
      provider: 'custom',
      baseUrl,
      apiKey: 'test-provider-key',
      model: 'test-model',
      maxMessages: 2000,
      maxInputCharacters: 120_000,
      maxOutputTokens: 3000,
      requestsPerWindow: 10,
      rateLimitWindowSeconds: 60,
      maxConcurrentRequests: 2,
    },
    governorMode: 'enforce',
    weiboRateLimit: { burst: 3, intervalMs: 2000 },
    catchupIntervalMsRange: [3000, 8000],
  };
}

describe('AI conversation routes', () => {
  let db: ChatDatabase;
  let app: FastifyInstance;
  let provider: Server;
  let providerBaseUrl: string;
  let providerRequestCount: number = 0;
  const providerRequests: Array<Record<string, unknown>> = [];

  before(async () => {
    provider = createServer((request: IncomingMessage, response: ServerResponse): void => {
      providerRequestCount += 1;
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer): void => { chunks.push(chunk); });
      request.on('end', (): void => {
        const body: Record<string, unknown> = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        providerRequests.push(body);
        const responseBody: Record<string, unknown> = providerRequestCount === 1
          ? {
            choices: [{ message: {
              content: null,
              tool_calls: [{
                id: 'search-call-1', type: 'function',
                function: { name: 'search_chat_messages', arguments: '{"sender":"测试发送人","from":"2026-07-02","to":"2026-07-02"}' },
              }],
            } }],
          }
          : { choices: [{ message: { content: '测试模型回答' } }] };
        response.statusCode = 200;
        response.setHeader('content-type', 'application/json');
        response.end(JSON.stringify(responseBody));
      });
    });
    await new Promise<void>((resolve, reject) => {
      provider.once('error', reject);
      provider.listen({ host: '127.0.0.1', port: 0 }, () => resolve());
    });
    const address: string | AddressInfo | null = provider.address();
    if (!address || typeof address === 'string') throw new Error('test provider did not expose an address');
    providerBaseUrl = `http://127.0.0.1:${address.port}/v1`;

    db = await createTestDatabase();
    await db.auth.register({
      username: 'ai-route-admin', passwordHash: 'test-only-password-hash', registrationEnabled: false,
    });
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID, accountId: 'ai-account', profileDir: '/tmp/ai-account',
    });
    await db.groups.upsertGroup('ai-account', 'ai-group', 'AI Test Group');
    const messageTime: number = Math.floor(Date.parse('2026-07-01T12:00:00+08:00') / 1000);
    await db.messages.upsertMessage({
      accountId: 'ai-account', groupId: 'ai-group', messageId: 'ai-message-1',
      messageTime, senderUid: 'sender-1', senderName: '测试发送人',
      content: '讨论了发布计划', rawJson: {},
    });
    await db.messages.upsertMessage({
      accountId: 'ai-account', groupId: 'ai-group', messageId: 'ai-message-outside-range',
      messageTime: messageTime + 24 * 60 * 60, senderUid: 'sender-1', senderName: '测试发送人',
      content: '这条消息不属于所选日期', rawJson: {},
    });
    const profiles: LlmProviderProfiles = {
      openai: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
      deepseek: { baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat' },
      volcengine: {
        baseUrl: 'https://ark.cn-beijing.volces.com/api/coding/v3',
        model: 'doubao-seed-2.1-turbo',
      },
      custom: { baseUrl: providerBaseUrl, model: 'test-model', apiKey: 'test-provider-key' },
    };
    await db.llmSettings.upsert({ enabled: true, provider: 'custom', profiles });
    const savedProfile = await db.llmSettings.createSavedProfile({
      name: 'AI active profile', provider: 'custom', baseUrl: providerBaseUrl, model: 'saved-test-model', apiKey: 'test-provider-key',
    });
    await db.llmSettings.activateSavedProfile(testConfig(providerBaseUrl).llm, savedProfile.id);

    app = Fastify({ ajv: { customOptions: { removeAdditional: false } } });
    const config: AppConfig = testConfig(providerBaseUrl);
    const context: ViewerContext = { app, config, db } as unknown as ViewerContext;
    registerUserSessionAuthHook(app, db);
    registerAiRoutes(app, context);
    await app.ready();
  });

  after(async () => {
    await app.close();
    await db.close();
    await new Promise<void>((resolve, reject) => provider.close((error: Error | undefined) => error ? reject(error) : resolve()));
  });

  test('reads owned messages, summarizes them, and answers a range question', async () => {
    const sessionToken: string = generateSessionToken();
    await db.auth.createSession({
      userId: BOOTSTRAP_OWNER_ID,
      tokenHash: hashSessionToken(sessionToken),
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    });
    const cookie: string = `${USER_SESSION_COOKIE}=${sessionToken}`;
    const payload: Record<string, string> = {
      accountId: 'ai-account', groupId: 'ai-group', from: '2026-07-01', to: '2026-07-01',
    };

    const contextResponse: LightMyRequestResponse = await app.inject({
      method: 'POST', url: '/api/ui/ai/context', headers: { cookie }, payload,
    });
    assert.equal(contextResponse.statusCode, 200, contextResponse.body);
    assert.deepEqual(contextResponse.json(), {
      enabled: true,
      provider: 'custom',
      baseUrl: providerBaseUrl,
      configured: true,
      model: 'saved-test-model',
      groupName: 'AI Test Group',
      from: '2026-07-01',
      to: '2026-07-01',
      messageCount: 1,
      sampledMessageCount: 1,
      truncated: false,
    });

    const providerOverride: LightMyRequestResponse = await app.inject({
      method: 'POST', url: '/api/ui/ai/context', headers: { cookie },
      payload: { ...payload, provider: 'deepseek' },
    });
    assert.equal(providerOverride.statusCode, 400);

    const summaryResponse: LightMyRequestResponse = await app.inject({
      method: 'POST', url: '/api/ui/ai/summary', headers: { cookie }, payload,
    });
    assert.equal(summaryResponse.statusCode, 202, summaryResponse.body);
    const summaryJobId: string = summaryResponse.json().id;
    let summaryJobResponse: LightMyRequestResponse | undefined;
    for (let attempt: number = 0; attempt < 30; attempt += 1) {
      summaryJobResponse = await app.inject({
        method: 'GET', url: `/api/ui/ai/jobs/${summaryJobId}`, headers: { cookie },
      });
      if (summaryJobResponse.json().status === 'succeeded') break;
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(summaryJobResponse);
    assert.equal(summaryJobResponse.statusCode, 200, summaryJobResponse.body);
    assert.equal(summaryJobResponse.json().status, 'succeeded', summaryJobResponse.body);
    assert.equal(summaryJobResponse.json().content, '测试模型回答');
    assert.equal(summaryJobResponse.json().messageCount, 1);
    assert.equal(providerRequestCount, 2);
    const initialRequestMessages: unknown[] = providerRequests[0]?.messages as unknown[];
    const continuedRequestMessages: unknown[] = providerRequests[1]?.messages as unknown[];
    assert.ok(Array.isArray(providerRequests[0]?.tools));
    assert.equal((continuedRequestMessages.at(-1) as { role: string }).role, 'tool');
    assert.match(String((continuedRequestMessages.at(-1) as { content: string }).content), /outside-range/);
    assert.doesNotMatch(String((continuedRequestMessages.at(-1) as { content: string }).content), /ai-message-1/);
    assert.equal((initialRequestMessages.at(-1) as { role: string }).role, 'user');

    const questionResponse: LightMyRequestResponse = await app.inject({
      method: 'POST', url: '/api/ui/ai/ask', headers: { cookie },
      payload: { ...payload, question: '谁讨论了发布计划？' },
    });
    assert.equal(questionResponse.statusCode, 202, questionResponse.body);
    const questionJobId: string = questionResponse.json().id;
    let questionJobResponse: LightMyRequestResponse | undefined;
    for (let attempt: number = 0; attempt < 30; attempt += 1) {
      questionJobResponse = await app.inject({
        method: 'GET', url: `/api/ui/ai/jobs/${questionJobId}`, headers: { cookie },
      });
      if (questionJobResponse.json().status === 'succeeded') break;
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(questionJobResponse);
    assert.equal(questionJobResponse.json().status, 'succeeded', questionJobResponse.body);
    assert.equal(questionJobResponse.json().content, '测试模型回答');
  });
});
