import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, test } from 'node:test';
import Fastify, { type FastifyInstance, type LightMyRequestResponse } from 'fastify';
import type { AppConfig } from '../../config.js';
import { createTestDatabase } from '../../db/testing.js';
import type { ChatDatabase } from '../../db/index.js';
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
      model: 'test-model',
      requestTimeoutMs: 5000,
      maxMessages: 2000,
      maxInputCharacters: 120_000,
      maxOutputTokens: 3000,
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

  before(async () => {
    let providerRequestCount: number = 0;
    provider = createServer((_request: IncomingMessage, response: ServerResponse): void => {
      providerRequestCount += 1;
      response.statusCode = 200;
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ choices: [{ message: { content: '测试模型回答' } }] }));
    });
    await new Promise<void>((resolve, reject) => {
      provider.once('error', reject);
      provider.listen({ host: '127.0.0.1', port: 0 }, () => resolve());
    });
    const address: string | AddressInfo | null = provider.address();
    if (!address || typeof address === 'string') throw new Error('test provider did not expose an address');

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

    app = Fastify({ ajv: { customOptions: { removeAdditional: false } } });
    providerBaseUrl = `http://127.0.0.1:${address.port}/v1`;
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
    assert.equal(contextResponse.statusCode, 200);
    assert.deepEqual(contextResponse.json(), {
      enabled: true,
      provider: 'custom',
      baseUrl: providerBaseUrl,
      configured: true,
      model: 'test-model',
      groupName: 'AI Test Group',
      from: '2026-07-01',
      to: '2026-07-01',
      messageCount: 1,
      sampledMessageCount: 1,
      truncated: false,
    });

    const deepseekContext: LightMyRequestResponse = await app.inject({
      method: 'POST', url: '/api/ui/ai/context', headers: { cookie },
      payload: { ...payload, provider: 'deepseek' },
    });
    assert.equal(deepseekContext.statusCode, 200);
    assert.equal(deepseekContext.json().baseUrl, 'https://api.deepseek.com');
    assert.equal(deepseekContext.json().model, 'deepseek-v4-flash');

    const volcengineContext: LightMyRequestResponse = await app.inject({
      method: 'POST', url: '/api/ui/ai/context', headers: { cookie },
      payload: { ...payload, provider: 'volcengine' },
    });
    assert.equal(volcengineContext.statusCode, 200);
    assert.equal(volcengineContext.json().baseUrl, 'https://ark.cn-beijing.volces.com/api/coding/v3');
    assert.equal(volcengineContext.json().model, 'doubao-seed-2.1-turbo');

    const summaryResponse: LightMyRequestResponse = await app.inject({
      method: 'POST', url: '/api/ui/ai/summary', headers: { cookie }, payload,
    });
    assert.equal(summaryResponse.statusCode, 200);
    assert.equal(summaryResponse.json().content, '测试模型回答');
    assert.equal(summaryResponse.json().messageCount, 1);

    const questionResponse: LightMyRequestResponse = await app.inject({
      method: 'POST', url: '/api/ui/ai/ask', headers: { cookie },
      payload: { ...payload, question: '谁讨论了发布计划？' },
    });
    assert.equal(questionResponse.statusCode, 200);
    assert.equal(questionResponse.json().content, '测试模型回答');
  });
});
