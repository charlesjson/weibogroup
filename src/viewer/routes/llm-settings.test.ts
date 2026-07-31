import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import Fastify, { type FastifyInstance, type LightMyRequestResponse } from 'fastify';
import type { AppConfig } from '../../config.js';
import { createTestDatabase } from '../../db/testing.js';
import type { ChatDatabase } from '../../db/index.js';
import { BOOTSTRAP_OWNER_ID } from '../../db/repo/auth.js';
import { generateSessionToken, hashSessionToken, USER_SESSION_COOKIE } from '../../auth/session.js';
import type { ViewerContext } from '../context.js';
import { registerUserSessionAuthHook } from '../user-auth.js';
import { registerLlmSettingsRoutes } from './llm-settings.js';

function testConfig(): AppConfig {
  return {
    llm: {
      enabled: false,
      provider: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
      requestTimeoutMs: 5000,
      maxMessages: 2000,
      maxInputCharacters: 120_000,
      maxOutputTokens: 3000,
      requestsPerWindow: 10,
      rateLimitWindowSeconds: 60,
      maxConcurrentRequests: 2,
    },
  } as AppConfig;
}

describe('LLM settings routes', () => {
  let db: ChatDatabase;
  let app: FastifyInstance;
  let cookie: string;

  before(async () => {
    db = await createTestDatabase();
    await db.auth.register({
      username: 'llm-settings-admin', passwordHash: 'test-only-password-hash', registrationEnabled: false,
    });
    const sessionToken: string = generateSessionToken();
    await db.auth.createSession({
      userId: BOOTSTRAP_OWNER_ID,
      tokenHash: hashSessionToken(sessionToken),
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    });
    cookie = `${USER_SESSION_COOKIE}=${sessionToken}`;
    app = Fastify({ ajv: { customOptions: { removeAdditional: false } } });
    const config: AppConfig = testConfig();
    const context: ViewerContext = { app, config, db } as unknown as ViewerContext;
    registerUserSessionAuthHook(app, db);
    registerLlmSettingsRoutes(app, context);
    await app.ready();
  });

  after(async () => {
    await app.close();
    await db.close();
  });

  test('persists provider settings and never returns API keys', async () => {
    const initial: LightMyRequestResponse = await app.inject({
      method: 'GET', url: '/api/admin/llm-settings', headers: { cookie },
    });
    assert.equal(initial.statusCode, 200);
    assert.equal(initial.json().provider, 'openai');
    assert.equal(initial.json().profiles.deepseek.apiKeyConfigured, false);

    const update: LightMyRequestResponse = await app.inject({
      method: 'PATCH', url: '/api/admin/llm-settings', headers: { cookie },
      payload: {
        enabled: true,
        provider: 'deepseek',
        baseUrl: 'https://api.deepseek.com',
        model: 'deepseek-chat',
        apiKey: 'secret-that-must-not-be-returned',
      },
    });
    assert.equal(update.statusCode, 200);
    assert.equal(update.json().provider, 'deepseek');
    assert.equal(update.json().baseUrl, 'https://api.deepseek.com');
    assert.equal(update.json().profiles.deepseek.apiKeyConfigured, true);
    assert.doesNotMatch(JSON.stringify(update.json()), /secret-that-must-not-be-returned/);

    const reloaded: LightMyRequestResponse = await app.inject({
      method: 'GET', url: '/api/admin/llm-settings', headers: { cookie },
    });
    assert.equal(reloaded.json().model, 'deepseek-chat');
    assert.equal(reloaded.json().profiles.deepseek.apiKeyConfigured, true);
  });

  test('serializes concurrent provider updates without losing either profile', async () => {
    const [deepseek, volcengine]: LightMyRequestResponse[] = await Promise.all([
      app.inject({
        method: 'PATCH', url: '/api/admin/llm-settings', headers: { cookie },
        payload: {
          provider: 'deepseek', baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat', apiKey: 'deepseek-key',
        },
      }),
      app.inject({
        method: 'PATCH', url: '/api/admin/llm-settings', headers: { cookie },
        payload: {
          provider: 'volcengine', baseUrl: 'https://ark.cn-beijing.volces.com/api/coding/v3', model: 'doubao-test', apiKey: 'volcengine-key',
        },
      }),
    ]);
    assert.equal(deepseek.statusCode, 200);
    assert.equal(volcengine.statusCode, 200);

    const reloaded: LightMyRequestResponse = await app.inject({
      method: 'GET', url: '/api/admin/llm-settings', headers: { cookie },
    });
    assert.equal(reloaded.json().profiles.deepseek.apiKeyConfigured, true);
    assert.equal(reloaded.json().profiles.volcengine.apiKeyConfigured, true);
    assert.doesNotMatch(JSON.stringify(reloaded.json()), /deepseek-key|volcengine-key/);
  });

  test('rejects provider URLs that contain embedded credentials', async () => {
    const response: LightMyRequestResponse = await app.inject({
      method: 'PATCH', url: '/api/admin/llm-settings', headers: { cookie },
      payload: { provider: 'custom', baseUrl: 'https://user:secret@example.test/v1', model: 'custom-model' },
    });
    assert.equal(response.statusCode, 400);
    assert.equal(response.json().code, 'INVALID_LLM_SETTINGS');
  });
});
