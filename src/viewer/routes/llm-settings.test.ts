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
import { registerLlmSettingsRoutes } from './llm-settings.js';

interface SavedProfileResponse {
  id: string;
  name: string;
  model: string;
  apiKeyConfigured: boolean;
  isActive: boolean;
}

function testConfig(): AppConfig {
  return {
    llm: {
      enabled: false,
      provider: 'openai',
      protocol: 'responses',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
      maxMessages: 2000,
      maxInputCharacters: 120_000,
      maxOutputTokens: 3000,
      requestsPerWindow: 10,
      rateLimitWindowSeconds: 60,
      maxConcurrentRequests: 2,
      requestTimeoutMs: 60_000,
      maxResponseBytes: 2 * 1024 * 1024,
      maxQueuedJobsPerUser: 8,
    },
  } as AppConfig;
}

test('reuses the selected provider key when an earlier preset has the same URL but no key', async () => {
  const db: ChatDatabase = await createTestDatabase();
  const app = Fastify() satisfies FastifyInstance;
  try {
    const config: AppConfig = testConfig();
    config.llm = { ...config.llm, provider: 'custom', apiKey: 'custom-bootstrap-secret' };
    const admin: Awaited<ReturnType<typeof db.auth.register>> = await db.auth.register({
      username: 'key-reuse-admin',
      passwordHash: 'test-only-password-hash',
      registrationEnabled: false,
    });
    const token: string = generateSessionToken();
    await db.auth.createSession({
      userId: admin.id,
      tokenHash: hashSessionToken(token),
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    });
    const headers: { cookie: string } = { cookie: `${USER_SESSION_COOKIE}=${token}` };
    registerUserSessionAuthHook(app, db);
    registerLlmSettingsRoutes(app, { app, config, db } as unknown as ViewerContext);
    const settings: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: '/api/admin/llm-settings',
      headers,
    });
    assert.equal(settings.json().profiles.custom.apiKeyConfigured, true);
    assert.equal(settings.json().profiles.openai.apiKeyConfigured, false);
    const saved: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/admin/llm-settings/profiles',
      headers,
      payload: {
        name: 'Reuse bootstrap key',
        provider: 'custom',
        protocol: 'responses',
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-4o-mini',
        activate: false,
      },
    });
    assert.equal(saved.statusCode, 200, saved.body);
    assert.equal(saved.json().savedProfiles[0].apiKeyConfigured, true);
    assert.doesNotMatch(saved.body, /custom-bootstrap-secret/);
    const profileId: string = saved.json().savedProfiles[0].id;
    await app.inject({
      method: 'PATCH',
      url: '/api/admin/llm-settings',
      headers,
      payload: { provider: 'openai', apiKey: 'selected-provider-secret' },
    });
    const switched: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/admin/llm-settings/profiles',
      headers,
      payload: {
        profileId,
        name: 'Changed provider',
        provider: 'openai',
        protocol: 'responses',
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-4o-mini',
        activate: false,
      },
    });
    assert.equal(switched.statusCode, 200, switched.body);
    assert.equal((await db.llmSettings.getSavedProfile(profileId))?.apiKey, 'selected-provider-secret');
  } finally {
    await app.close();
    await db.close();
  }
});

describe('LLM settings routes', () => {
  let db: ChatDatabase;
  let app: FastifyInstance;
  let cookie: string;
  let provider: Server;
  let providerBaseUrl: string;
  const providerRequests: string[] = [];

  before(async () => {
    provider = createServer((request: IncomingMessage, response: ServerResponse): void => {
      providerRequests.push(request.url ?? '');
      if (request.headers.authorization !== 'Bearer connection-test-key') {
        response.statusCode = 401;
        response.end(JSON.stringify({ error: 'invalid key' }));
        return;
      }
      if (request.method === 'GET' && request.url === '/v1/models') {
        response.setHeader('content-type', 'application/json');
        response.end(JSON.stringify({ data: [{ id: 'model-z' }, { id: 'model-a' }] }));
        return;
      }
      if (request.method === 'POST' && request.url === '/v1/chat/completions') {
        response.setHeader('content-type', 'application/json');
        response.end(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }));
        return;
      }
      if (request.method === 'POST' && request.url === '/v1/responses') {
        response.setHeader('content-type', 'application/json');
        let body: string = '';
        request.on('data', (chunk: Buffer) => {
          body += chunk.toString('utf8');
        });
        request.on('end', () => {
          const input = JSON.parse(body) as { model: string };
          response.end(
            JSON.stringify(
              input.model === 'reasoning-probe'
                ? {
                    status: 'incomplete',
                    incomplete_details: { reason: 'max_output_tokens' },
                    output: [{ type: 'reasoning', summary: [] }],
                  }
                : { output: [{ type: 'message', content: [{ type: 'output_text', text: 'OK' }] }] },
            ),
          );
        });
        return;
      }
      response.statusCode = 404;
      response.end();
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
      username: 'llm-settings-admin',
      passwordHash: 'test-only-password-hash',
      registrationEnabled: false,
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
    await new Promise<void>((resolve, reject) =>
      provider.close((error: Error | undefined) => (error ? reject(error) : resolve())),
    );
  });

  test('persists provider settings and never returns API keys', async () => {
    const initial: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: '/api/admin/llm-settings',
      headers: { cookie },
    });
    assert.equal(initial.statusCode, 200);
    assert.equal(initial.json().provider, 'openai');
    assert.equal(initial.json().profiles.deepseek.apiKeyConfigured, false);
    assert.deepEqual(initial.json().profiles.opencodego, {
      baseUrl: 'https://opencode.ai/zen/go/v1',
      model: 'deepseek-v4-flash',
      protocol: 'chat-completions',
      apiKeyConfigured: false,
      apiKeyHint: null,
    });

    const update: LightMyRequestResponse = await app.inject({
      method: 'PATCH',
      url: '/api/admin/llm-settings',
      headers: { cookie },
      payload: {
        enabled: true,
        provider: 'deepseek',
        protocol: 'chat-completions',
        baseUrl: 'https://api.deepseek.com',
        model: 'deepseek-chat',
        apiKey: 'secret-that-must-not-be-returned',
      },
    });
    assert.equal(update.statusCode, 200);
    assert.equal(update.json().provider, 'deepseek');
    assert.equal(update.json().baseUrl, 'https://api.deepseek.com');
    assert.equal(update.json().profiles.deepseek.apiKeyConfigured, true);
    assert.match(update.json().profiles.deepseek.apiKeyHint, /^secr…/u);
    assert.doesNotMatch(JSON.stringify(update.json()), /secret-that-must-not-be-returned/);

    const reloaded: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: '/api/admin/llm-settings',
      headers: { cookie },
    });
    assert.equal(reloaded.json().model, 'deepseek-chat');
    assert.equal(reloaded.json().profiles.deepseek.apiKeyConfigured, true);
    assert.match(reloaded.json().profiles.deepseek.apiKeyHint, /^secr…/u);

    const opencodego: LightMyRequestResponse = await app.inject({
      method: 'PATCH',
      url: '/api/admin/llm-settings',
      headers: { cookie },
      payload: {
        provider: 'opencodego',
        protocol: 'chat-completions',
        baseUrl: 'https://opencode.ai/zen/go/v1',
        model: 'deepseek-v4-flash',
        apiKey: 'opencode-go-secret',
      },
    });
    assert.equal(opencodego.statusCode, 200, opencodego.body);
    assert.equal(opencodego.json().provider, 'opencodego');
    assert.equal(opencodego.json().profiles.opencodego.apiKeyConfigured, true);
    assert.doesNotMatch(opencodego.body, /opencode-go-secret/u);
  });

  test('serializes concurrent provider updates without losing either profile', async () => {
    const [deepseek, volcengine]: LightMyRequestResponse[] = await Promise.all([
      app.inject({
        method: 'PATCH',
        url: '/api/admin/llm-settings',
        headers: { cookie },
        payload: {
          provider: 'deepseek',
          baseUrl: 'https://api.deepseek.com',
          model: 'deepseek-chat',
          apiKey: 'deepseek-key',
          protocol: 'chat-completions',
        },
      }),
      app.inject({
        method: 'PATCH',
        url: '/api/admin/llm-settings',
        headers: { cookie },
        payload: {
          provider: 'volcengine',
          protocol: 'chat-completions',
          baseUrl: 'https://ark.cn-beijing.volces.com/api/coding/v3',
          model: 'ark-code-test',
          apiKey: 'volcengine-key',
        },
      }),
    ]);
    assert.equal(deepseek.statusCode, 200);
    assert.equal(volcengine.statusCode, 200);

    const reloaded: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: '/api/admin/llm-settings',
      headers: { cookie },
    });
    assert.equal(reloaded.json().profiles.deepseek.apiKeyConfigured, true);
    assert.equal(reloaded.json().profiles.volcengine.apiKeyConfigured, true);
    assert.doesNotMatch(JSON.stringify(reloaded.json()), /deepseek-key|volcengine-key/);
  });

  test('rejects provider URLs that contain embedded credentials', async () => {
    const response: LightMyRequestResponse = await app.inject({
      method: 'PATCH',
      url: '/api/admin/llm-settings',
      headers: { cookie },
      payload: {
        provider: 'custom',
        protocol: 'chat-completions',
        baseUrl: 'https://user:secret@example.test/v1',
        model: 'custom-model',
      },
    });
    assert.equal(response.statusCode, 400);
    assert.equal(response.json().code, 'INVALID_LLM_SETTINGS');
  });

  test('saves, lists, activates, and deletes named model configurations', async () => {
    const first: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/admin/llm-settings/profiles',
      headers: { cookie },
      payload: {
        name: '测试配置 A',
        provider: 'custom',
        protocol: 'chat-completions',
        baseUrl: providerBaseUrl,
        model: 'model-a',
        apiKey: 'connection-test-key',
        activate: true,
      },
    });
    assert.equal(first.statusCode, 200, first.body);
    const firstBody: { savedProfiles: SavedProfileResponse[] } = first.json();
    const firstProfile: SavedProfileResponse | undefined = firstBody.savedProfiles.find(
      (profile: SavedProfileResponse): boolean => profile.name === '测试配置 A',
    );
    assert.ok(firstProfile);
    assert.equal(firstProfile.isActive, true);
    assert.doesNotMatch(first.body, /connection-test-key/);

    const edited: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/admin/llm-settings/profiles',
      headers: { cookie },
      payload: {
        profileId: firstProfile.id,
        name: '测试配置 A',
        provider: 'custom',
        protocol: 'chat-completions',
        baseUrl: providerBaseUrl,
        model: 'model-a-edited',
        activate: true,
      },
    });
    assert.equal(edited.statusCode, 200, edited.body);
    const editedBody: { savedProfiles: SavedProfileResponse[] } = edited.json();
    assert.equal(editedBody.savedProfiles.length, 1);
    const editedProfile: SavedProfileResponse | undefined = editedBody.savedProfiles[0];
    assert.ok(editedProfile);
    assert.equal(editedProfile.id, firstProfile.id);
    assert.equal(editedProfile.name, '测试配置 A');
    assert.equal(editedProfile.model, 'model-a-edited');
    assert.equal(editedProfile.apiKeyConfigured, true);
    assert.equal(editedProfile.isActive, true);

    const toggled: LightMyRequestResponse = await app.inject({
      method: 'PATCH',
      url: '/api/admin/llm-settings',
      headers: { cookie },
      payload: { enabled: false },
    });
    assert.equal(toggled.statusCode, 200, toggled.body);
    const toggledBody: { savedProfiles: SavedProfileResponse[] } = toggled.json();
    assert.equal(
      toggledBody.savedProfiles.find(
        (profile: SavedProfileResponse): boolean => profile.id === firstProfile.id,
      )?.isActive,
      true,
    );

    const second: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/admin/llm-settings/profiles',
      headers: { cookie },
      payload: {
        name: '测试配置 B',
        provider: 'deepseek',
        protocol: 'chat-completions',
        baseUrl: 'https://api.deepseek.com',
        model: 'deepseek-chat',
        apiKey: 'second-test-key',
        activate: false,
      },
    });
    assert.equal(second.statusCode, 200, second.body);
    const secondBody: { savedProfiles: SavedProfileResponse[] } = second.json();
    const secondProfile: SavedProfileResponse | undefined = secondBody.savedProfiles.find(
      (profile: SavedProfileResponse): boolean => profile.name === '测试配置 B',
    );
    assert.ok(secondProfile);

    const activated: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: `/api/admin/llm-settings/profiles/${secondProfile.id}/activate`,
      headers: { cookie },
    });
    assert.equal(activated.statusCode, 200, activated.body);
    const activatedBody: { savedProfiles: SavedProfileResponse[] } = activated.json();
    assert.equal(
      activatedBody.savedProfiles.find(
        (profile: SavedProfileResponse): boolean => profile.id === secondProfile.id,
      )?.isActive,
      true,
    );

    const legacyOverride: LightMyRequestResponse = await app.inject({
      method: 'PATCH',
      url: '/api/admin/llm-settings',
      headers: { cookie },
      payload: {
        provider: 'custom',
        protocol: 'chat-completions',
        baseUrl: providerBaseUrl,
        model: 'legacy-model',
        apiKey: 'connection-test-key',
      },
    });
    assert.equal(legacyOverride.statusCode, 200, legacyOverride.body);
    const legacyBody: { savedProfiles: SavedProfileResponse[] } = legacyOverride.json();
    assert.equal(
      legacyBody.savedProfiles.some((profile: SavedProfileResponse): boolean => profile.isActive),
      false,
    );

    const deleted: LightMyRequestResponse = await app.inject({
      method: 'DELETE',
      url: `/api/admin/llm-settings/profiles/${firstProfile.id}`,
      headers: { cookie },
    });
    assert.equal(deleted.statusCode, 200, deleted.body);
    const deletedBody: { savedProfiles: SavedProfileResponse[] } = deleted.json();
    assert.equal(
      deletedBody.savedProfiles.some(
        (profile: SavedProfileResponse): boolean => profile.id === firstProfile.id,
      ),
      false,
    );

    const missingEdit: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/admin/llm-settings/profiles',
      headers: { cookie },
      payload: {
        profileId: '22222222-2222-4222-8222-222222222222',
        name: '不存在的配置',
        provider: 'custom',
        protocol: 'chat-completions',
        baseUrl: providerBaseUrl,
        model: 'missing-model',
        apiKey: 'connection-test-key',
        activate: true,
      },
    });
    assert.equal(missingEdit.statusCode, 404, missingEdit.body);
    assert.equal(missingEdit.json().code, 'LLM_PROFILE_NOT_FOUND');
  });

  test('lists models and tests a provider connection', async () => {
    const models: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/admin/llm-settings/models',
      headers: { cookie },
      payload: { provider: 'custom', protocol: 'chat-completions', baseUrl: providerBaseUrl },
    });
    assert.equal(models.statusCode, 200, models.body);
    assert.deepEqual(models.json(), { models: ['model-a', 'model-z'] });

    const tested: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/admin/llm-settings/test',
      headers: { cookie },
      payload: {
        provider: 'custom',
        protocol: 'chat-completions',
        baseUrl: providerBaseUrl,
        apiKey: 'connection-test-key',
        model: 'model-a',
      },
    });
    assert.deepEqual(tested.json(), { ok: true, model: 'model-a' });

    const rejected: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/admin/llm-settings/test',
      headers: { cookie },
      payload: {
        provider: 'custom',
        protocol: 'chat-completions',
        baseUrl: providerBaseUrl,
        apiKey: 'wrong-key',
        model: 'model-a',
      },
    });
    assert.equal(rejected.statusCode, 502);
    assert.equal(rejected.json().code, 'LLM_CONNECTION_FAILED');
  });

  test('passes the selected provider through connection tests', async () => {
    providerRequests.length = 0;
    const tested: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/admin/llm-settings/test',
      headers: { cookie },
      payload: {
        provider: 'opencodego',
        protocol: 'responses',
        baseUrl: providerBaseUrl,
        apiKey: 'connection-test-key',
        model: 'gpt-5.6-luna',
      },
    });
    assert.deepEqual(tested.json(), { ok: true, model: 'gpt-5.6-luna' });
    assert.deepEqual(providerRequests, ['/v1/responses']);
  });

  test('accepts a valid reasoning response when the small connection-probe budget is exhausted', async () => {
    const response: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/admin/llm-settings/test',
      headers: { cookie },
      payload: {
        provider: 'custom',
        protocol: 'responses',
        baseUrl: providerBaseUrl,
        apiKey: 'connection-test-key',
        model: 'reasoning-probe',
      },
    });
    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(response.json(), { ok: true, model: 'reasoning-probe' });
  });
});
