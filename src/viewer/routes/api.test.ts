import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { access, mkdtemp, rm } from 'node:fs/promises';
import Fastify, { type FastifyInstance, type LightMyRequestResponse } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import fastifySwagger from '@fastify/swagger';
import type { ChatDatabase } from '../../db/index.js';
import { createTestDatabase } from '../../db/testing.js';
import { createAssetCache } from '../services/asset-cache.js';
import { registerApiRoutes } from './api.js';
import type { ViewerContext } from '../context.js';
import type { AppConfig } from '../../config.js';
import { isRecord } from '../../utils/helpers.js';
import { apiTokenPrefix, generateApiToken, hashApiToken } from '../../api-token.js';
import { registerApiTokenAuthHook } from '../api-token-auth.js';
import { AI_BEARER_SECURITY_SCHEME, createOpenApiOptions } from '../openapi.js';
import { SemanticSearchService } from '../../semantic-search/service.js';
import type { EmbeddingProvider } from '../../semantic-search/embedding-client.js';
import { publishedOperations, requireOperation, type Schema } from '../../testing/openapi-operations.js';
import { generateSessionToken, hashSessionToken, USER_SESSION_COOKIE } from '../../auth/session.js';
import { BOOTSTRAP_OWNER_ID } from '../../db/repo/auth.js';
import { stageAccountProfileDirectory } from '../../services/account-profile.js';
import { buildRuleMatch } from '../../notify/rules.js';
import type { MatcherRule } from '../../db/repo/rules.js';
import type { HistoryJobRecord } from '../../db/types.js';
import type { ExportJob } from '../../exports/types.js';
import type { ApiAccount, ApiGroup, ApiUserProfile } from '../../types.js';
import type { ExportService } from '../services/export-service.js';

const originalFetch: typeof fetch = globalThis.fetch;

// Minimal config for a headless API test (no browser / redis).
const config = {
  chatUrl: 'https://api.weibo.com/chat#/chat',
  profileDir: '.p',
  profilesRootDir: '/tmp',
  databaseUrl: '',
  captureDir: 'captures',
  pollIntervalMs: 15000,
  timezone: 'Asia/Shanghai',
  realtimeEnabled: false,
  realtimeConnectTimeoutMs: 30000,
  historyScrollPages: 0,
  queryCount: 20,
  webPort: 8787,
  headless: true,
  chromiumArgs: [],
  redisChannel: 'x',
  redisConnectTimeoutMs: 2000,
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
} as unknown as AppConfig;

function jsonObject(response: { json(): unknown }): Record<string, unknown> {
  const body: unknown = response.json();
  if (!isRecord(body)) throw new Error('expected a JSON object response');
  return body;
}

function jsonRows(value: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(value)) throw new Error('expected a JSON array response');
  const rows: unknown[] = value;
  if (!rows.every(isRecord)) throw new Error('expected an array of JSON objects');
  return rows;
}

describe('viewer API + OpenAPI', () => {
  let db: ChatDatabase;
  let app: FastifyInstance;
  let context: ViewerContext;
  let exportJobsDir: string;
  let defaultApiToken: string;

  before(async () => {
    db = await createTestDatabase();
    await db.auth.register({
      username: 'api-test-admin',
      passwordHash: 'test-only-password-hash',
      registrationEnabled: false,
    });
    defaultApiToken = generateApiToken();
    await db.apiTokens.create({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      name: 'Route-test default token',
      tokenHash: hashApiToken(defaultApiToken),
      prefix: apiTokenPrefix(defaultApiToken),
      scopes: ['api:read', 'api:write'],
    });
    app = Fastify({ ajv: { customOptions: { removeAdditional: false } } });
    await app.register(fastifySwagger, createOpenApiOptions());
    const sessionToken: string = generateSessionToken();
    await db.auth.createSession({
      userId: BOOTSTRAP_OWNER_ID,
      tokenHash: hashSessionToken(sessionToken),
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    });
    const defaultSessionCookie: string = `${USER_SESSION_COOKIE}=${sessionToken}`;
    app.addHook('onRequest', async (request) => {
      if (request.headers['x-test-no-auto-auth'] === '1') return;
      if (request.url.startsWith('/api/v1/') && request.headers.authorization === undefined) {
        request.headers.authorization = `Bearer ${defaultApiToken}`;
      }
      if (
        (request.url.startsWith('/api/ui/') || request.url.startsWith('/api/admin/')) &&
        request.headers.cookie === undefined
      ) {
        request.headers.cookie = defaultSessionCookie;
      }
    });
    exportJobsDir = await mkdtemp('/tmp/weibogroup-export-api-');
    context = {
      app,
      config,
      db,
      assetCache: await createAssetCache(db, undefined),
      semanticSearch: new SemanticSearchService(db, config.semanticSearch),
      publicDir: '/tmp',
      exportJobsDir,
      websocketClients: new Set(),
    };
    await registerApiRoutes(app, context, () => {});
    app.post(
      '/api/v1/test-write',
      {
        schema: { hide: true, operationId: 'testWrite' },
      },
      async () => ({ ok: true }),
    );
    await app.ready();
  });

  after(async () => {
    await app.close();
    await db.close();
    await rm(exportJobsDir, { recursive: true, force: true });
  });

  async function createAlertEvent(suffix: string): Promise<number> {
    const accountId: string = `api-acc-${suffix}`;
    const groupId: string = `api-grp-${suffix}`;
    const messageId: string = `api-msg-${suffix}`;
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId,
      profileDir: `/tmp/${accountId}`,
    });
    await db.groups.upsertGroup(accountId, groupId, `Group ${suffix}`);
    await db.messages.upsertMessage({
      accountId,
      groupId,
      messageId,
      messageTime: 100,
      senderUid: `sender-${suffix}`,
      senderName: `Sender ${suffix}`,
      content: 'apple banana',
      rawJson: {},
    });
    await db.alerts.insertAlertEvent({
      accountId,
      groupId,
      messageId,
      source: 'api-test',
      payloadJson: JSON.stringify({ content: 'apple banana', messageTime: 100 }),
    });
    const [event]: Awaited<ReturnType<typeof db.alerts.claimPendingAlertEvents>> =
      await db.alerts.claimPendingAlertEvents(1);
    assert.ok(event);
    return event.id;
  }

  async function createUnleasedRunningBackfill(accountId: string, workerKey: string, groupId: string) {
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId,
      configId: workerKey,
      profileDir: `/tmp/${accountId}`,
    });
    await db.groups.upsertGroup(accountId, groupId, 'Paused Job Group');
    const job: HistoryJobRecord = await db.groups.enqueueBackfillJob(accountId, groupId);
    const owner: string = `${workerKey}-owner`;
    const claimed: Awaited<ReturnType<typeof db.groups.claimDueHistoryJob>> =
      await db.groups.claimDueHistoryJob(accountId, owner, 120);
    assert.equal(claimed?.id, job.id);
    assert.ok(claimed);
    assert.equal(
      await db.groups.releaseHistoryJob(
        job.id,
        { owner, claimGeneration: claimed.claimGeneration },
        {
          nextRunAt: 0,
          fetchedCount: 100,
          savedCount: 100,
          pagesDone: 5,
        },
      ),
      true,
    );
    return job;
  }

  test('OpenAPI spec exposes canonical v1 query routes', () => {
    const spec = app.swagger() as { paths: Record<string, unknown> };
    const paths: string[] = Object.keys(spec.paths);
    assert.ok(paths.includes('/api/v1/accounts'), 'v1 accounts documented');
    assert.ok(paths.includes('/api/v1/messages'), 'v1 messages documented');
    assert.ok(!paths.includes('/api/v1/crawl-status'), 'crawler status is admin-gated, not public v1');
    assert.ok(paths.includes('/api/v1/messages/timeline'), 'v1 message timeline documented');
    assert.ok(paths.includes('/api/v1/users'), 'v1 users documented');
    assert.ok(paths.includes('/api/v1/messages/batch'), 'v1 message batch documented');
    assert.ok(paths.includes('/api/v1/users/batch'), 'v1 user batch documented');
    assert.ok(paths.includes('/api/v1/assets/batch'), 'v1 asset batch documented');
    assert.ok(!paths.includes('/api/v1/market/quote'), 'retired market quotes are not documented');
    assert.ok(!paths.includes('/api/v1/messages/search'), 'v1 message search alias removed');
    assert.ok(!paths.includes('/api/v1/users/{senderUid}/messages'), 'v1 sender-message alias removed');
    assert.ok(!paths.includes('/api/v1/analytics/timeseries'), 'v1 analytics timeseries alias removed');
  });

  test('retired market quote and settings endpoints are unavailable', async () => {
    for (const path of ['/api/v1/market/quote', '/api/ui/market/quote', '/api/admin/market-data-settings']) {
      assert.equal((await app.inject({ method: 'GET', url: path })).statusCode, 404, path);
    }
    assert.equal(
      (
        await app.inject({
          method: 'PATCH',
          url: '/api/admin/market-data-settings',
          payload: { enabled: true },
        })
      ).statusCode,
      404,
    );
  });

  test('OpenAPI publishes operation semantics for external clients', () => {
    const operations: ReturnType<typeof publishedOperations> = publishedOperations(app);
    for (const name of ['getUsersBatch', 'getMessagesBatch', 'getAssetsBatch']) {
      assert.equal(requireOperation(operations, name)['x-mcp-read-only'], true);
    }
    assert.equal(requireOperation(operations, 'sendGroupVideo')['x-mcp-enabled'], false);
    assert.equal(requireOperation(operations, 'recallGroupMessage')['x-mcp-destructive'], true);
  });

  test('member nickname lookup filters before paging, counts only matches and escapes SQL wildcard characters', async () => {
    const accountId = 'nickname-lookup-account' satisfies string;
    const groupId = 'nickname-lookup-group' satisfies string;
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId,
      profileDir: '/tmp/nickname-lookup',
    });
    await db.groups.upsertGroup(accountId, groupId, 'Lookup');
    const profiles: { uid: string; screenName: string }[] = [
      { uid: 'nickname-u1', screenName: '阿尼亚' },
      { uid: 'nickname-u2', screenName: '阿尼亚是安妮亞' },
      { uid: 'nickname-u3', screenName: 'literal%_name' },
      { uid: 'nickname-u4', screenName: 'ordinary member' },
    ];
    for (const profile of [...profiles, { uid: 'nickname-hidden', screenName: '阿尼亚 hidden' }]) {
      await db.users.upsertUserProfile(profile);
    }
    await db.users.upsertGroupMembers(
      accountId,
      groupId,
      profiles.map((profile) => profile.uid),
    );
    const memberUrl: '/api/v1/accounts/nickname-lookup-account/groups/nickname-lookup-group/members' = `/api/v1/accounts/${accountId}/groups/${groupId}/members`;
    const first: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: `${memberUrl}?q=${encodeURIComponent('阿尼亚')}&limit=1`,
    });
    assert.equal(first.statusCode, 200);
    const page: { members: ApiUserProfile[]; total: number } = first.json();
    assert.equal(page.total, 2);
    assert.equal(page.members.length, 1);
    const second: { members: ApiUserProfile[]; total: number } = (
      await app.inject({
        method: 'GET',
        url: `${memberUrl}?q=${encodeURIComponent('阿尼亚')}&limit=1&offset=1`,
      })
    ).json();
    assert.equal(second.total, 2);
    assert.notEqual(second.members[0].uid, page.members[0].uid);
    const literal: { members: ApiUserProfile[]; total: number } = (
      await app.inject({ method: 'GET', url: `${memberUrl}?q=${encodeURIComponent('%_')}` })
    ).json();
    assert.deepEqual(
      literal.members.map((member: { uid: string }) => member.uid),
      ['nickname-u3'],
    );
    assert.equal(literal.total, 1);
    const byUid: { members: ApiUserProfile[]; total: number } = (
      await app.inject({ method: 'GET', url: `${memberUrl}?q=NICKNAME-U4` })
    ).json();
    assert.equal(byUid.members[0].uid, 'nickname-u4');
    const users: { users: ApiUserProfile[]; total: number } = (
      await app.inject({ method: 'GET', url: `/api/v1/users?q=${encodeURIComponent('阿尼亚')}` })
    ).json();
    assert.equal(users.total, 2);
    assert.equal(
      users.users.some((user: { uid: string }) => user.uid === 'nickname-hidden'),
      false,
    );
    const blank: LightMyRequestResponse = await app.inject({ method: 'GET', url: `${memberUrl}?q=%20%20` });
    assert.equal(blank.statusCode, 400);
  });

  test('group-name discovery works across accounts and binds cursors to the name filter', async () => {
    const accountId = 'group-lookup-account' satisfies string;
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId,
      profileDir: '/tmp/group-lookup',
    });
    await db.groups.upsertGroup(accountId, 'find-g1', 'Lookup Alpha');
    await db.groups.upsertGroup(accountId, 'find-g2', 'Lookup Beta');
    await db.groups.upsertGroup(accountId, 'find-g3', 'Other group');
    const first: { groups: ApiGroup[]; nextCursor: string | null } = (
      await app.inject({ method: 'GET', url: '/api/v1/groups?q=lookup&limit=1' })
    ).json();
    assert.equal(first.groups.length, 1);
    assert.equal(first.groups[0].accountId, accountId);
    assert.ok(first.nextCursor);
    const next: { groups: ApiGroup[]; nextCursor: string | null } = (
      await app.inject({ method: 'GET', url: `/api/v1/groups?q=LOOKUP&limit=1&cursor=${first.nextCursor}` })
    ).json();
    assert.equal(next.groups.length, 1);
    assert.notEqual(next.groups[0].groupId, first.groups[0].groupId);
    const changed: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: `/api/v1/groups?q=other&cursor=${first.nextCursor}`,
    });
    assert.equal(changed.statusCode, 400);
    assert.equal(changed.json().code, 'INVALID_CURSOR');
  });

  test('publishes resource-specific opaque cursor guidance and examples', () => {
    type Parameter = { name?: string; description?: string; example?: unknown };
    type Operation = { parameters?: Parameter[] };
    const spec = app.swagger() as { paths: Record<string, Record<string, Operation>> };
    const cursorFor = (path: string): Parameter => {
      const cursor: Parameter | undefined = spec.paths[path]?.get?.parameters?.find(
        (parameter: Parameter): boolean => parameter.name === 'cursor',
      );
      assert.ok(cursor, `${path} exposes a cursor parameter`);
      return cursor;
    };
    const decodeExample = (parameter: Parameter): Record<string, unknown> => {
      assert.equal(typeof parameter.example, 'string');
      return JSON.parse(Buffer.from(parameter.example as string, 'base64url').toString('utf8')) as Record<
        string,
        unknown
      >;
    };

    const accountCursor: Parameter = cursorFor('/api/v1/accounts');
    const groupCursor: Parameter = cursorFor('/api/v1/groups');
    const messageCursor: Parameter = cursorFor('/api/v1/messages');

    assert.match(accountCursor.description ?? '', /listAccounts/u);
    assert.doesNotMatch(accountCursor.description ?? '', /searchMessages/u);
    assert.equal(decodeExample(accountCursor).resource, 'accounts');
    assert.match(groupCursor.description ?? '', /listGroups/u);
    assert.doesNotMatch(groupCursor.description ?? '', /searchMessages/u);
    assert.equal(decodeExample(groupCursor).resource, 'groups');
    assert.match(messageCursor.description ?? '', /searchMessages/u);
    const decodedMessageCursor: Record<string, unknown> = decodeExample(messageCursor);
    assert.equal(decodedMessageCursor.resource, undefined);
    assert.equal(decodedMessageCursor.version, 2);
    assert.equal(
      decodedMessageCursor.filterKey,
      JSON.stringify([
        'account-id',
        'group-id',
        '1234567890',
        'incident report',
        '2026-07-01',
        '2026-07-07',
        'desc',
      ]),
    );
  });

  test('describes OpenAPI output fields that control time and completeness claims', () => {
    const operations: ReturnType<typeof publishedOperations> = publishedOperations(app);
    const outputOf = (name: string): Schema => {
      const schema: Schema | undefined = requireOperation(operations, name).responses['200'].content?.[
        'application/json'
      ]?.schema;
      assert.ok(schema, name);
      return schema;
    };
    const groupOutput: Record<string, Schema> = outputOf('listGroups').properties!;
    const groupItem: Schema = groupOutput.groups.items!;
    const groupFields: Record<string, Schema> = groupItem.properties!;
    assert.match(String(groupFields.hasOpenGap.description ?? ''), /incomplete|gap/iu);
    assert.match(String(groupFields.openGapCount.description ?? ''), /unfilled|gap/iu);
    assert.match(String(groupFields.messageCount.description ?? ''), /archived.*incomplete/iu);
    assert.match(String(groupFields.firstMessageTime.description ?? ''), /Unix.*seconds.*not proof/iu);
    assert.match(String(groupFields.lastMessageTime.description ?? ''), /Unix.*seconds.*not proof/iu);

    const messageOutput: Record<string, Schema> = outputOf('searchMessages').properties!;
    const messageItem: Schema = messageOutput.messages.items!;
    const messageFields: Record<string, Schema> = messageItem.properties!;
    assert.match(String(messageFields.messageTime.description ?? ''), /Unix.*seconds/iu);
    assert.match(String(messageOutput.nextCursor.description ?? ''), /null.*complete/iu);
    assert.match(String(messageOutput.search.description ?? ''), /fallback/iu);

    const membersOutput: Record<string, Schema> = outputOf('listGroupMembers').properties!;
    assert.match(String(membersOutput.total.description ?? ''), /scraped profiles/iu);
  });

  test('documents query selection and pagination on OpenAPI operations', () => {
    const operations: ReturnType<typeof publishedOperations> = publishedOperations(app);
    const search: ReturnType<typeof requireOperation> = requireOperation(operations, 'searchMessages');
    assert.match(search.description ?? '', /one page.*nextCursor as cursor/iu);
    assert.match(search.description ?? '', /raw=0/iu);
    assert.match(search.description ?? '', /hasOpenGap/iu);
    const parameter = (name: string): string =>
      search.parameters?.find((item) => item.name === name)?.description ?? '';
    assert.match(parameter('order'), /relevance.*desc/iu);
    assert.match(parameter('raw'), /string.*0.*1/iu);
    assert.match(requireOperation(operations, 'getMessageWindow').description, /not.*nextCursor/iu);
    assert.match(requireOperation(operations, 'getKeywordStats').description, /getMessageTimeline/iu);
    const batch: ReturnType<typeof requireOperation> = requireOperation(operations, 'getMessagesBatch');
    assert.match(
      batch.requestBody?.content['application/json'].schema.properties?.raw.description ?? '',
      /boolean/iu,
    );
  });

  test('OpenAPI exposes a strict AI tool surface with explicit send operations', () => {
    type Operation = {
      operationId?: string;
      summary?: string;
      description?: string;
      tags?: string[];
      parameters?: Array<{
        name?: string;
        description?: string;
        example?: unknown;
        schema?: { default?: unknown };
      }>;
      responses?: Record<
        string,
        {
          description?: string;
          content?: Record<
            string,
            {
              schema?: Record<string, unknown>;
              example?: unknown;
            }
          >;
        }
      >;
    };
    const spec = app.swagger() as {
      servers?: Array<{ url?: string }>;
      components?: { securitySchemes?: Record<string, Record<string, unknown>> };
      paths: Record<string, Record<string, Operation>>;
    };
    const paths: string[] = Object.keys(spec.paths);
    assert.ok(
      paths.every((path) => path.startsWith('/api/v1/')),
      'admin/legacy routes are hidden',
    );
    assert.ok(!paths.includes('/api/v1/onboarding'), 'onboarding is hidden from the AI tool surface');
    assert.ok(
      !paths.includes('/api/v1/analytics/export'),
      'binary export is hidden from the AI tool surface',
    );
    assert.ok(
      paths.includes('/api/v1/accounts/{accountId}/groups/{groupId}/messages'),
      'message send is exposed to the AI tool surface',
    );
    assert.ok(
      paths.includes('/api/v1/accounts/{accountId}/groups/{groupId}/messages/image'),
      'image send is exposed to the AI tool surface',
    );
    assert.ok(
      paths.includes('/api/v1/accounts/{accountId}/groups/{groupId}/messages/video'),
      'video send is exposed to the AI tool surface',
    );
    assert.ok(
      paths.includes('/api/v1/accounts/{accountId}/groups/{groupId}/messages/{messageId}/recall'),
      'message recall is exposed to the AI tool surface',
    );
    assert.equal(spec.servers?.[0]?.url, '/');
    assert.equal(spec.components?.securitySchemes?.[AI_BEARER_SECURITY_SCHEME]?.scheme, 'bearer');

    const operations: (typeof spec.paths)[string][string][] = Object.values(spec.paths).flatMap((path) =>
      Object.values(path),
    );
    assert.equal(operations.length, 53, 'AI OpenAPI includes unread message reads');
    const operationIds: (string | undefined)[] = operations.map((operation) => operation.operationId);
    assert.ok(
      operationIds.every(
        (operationId): operationId is string => typeof operationId === 'string' && operationId.length > 0,
      ),
    );
    assert.equal(new Set(operationIds).size, operationIds.length, 'operationId values are unique');
    assert.ok(operations.every((operation) => operation.summary && operation.tags?.length));
    assert.ok(
      operations.every((operation) => operation.description?.trim()),
      'all AI operations explain their behavior',
    );
    assert.ok(
      operations.every(
        (operation) => operation.parameters?.every((parameter) => parameter.description?.trim()) ?? true,
      ),
      'all AI parameters explain how to obtain and use their value',
    );
    assert.ok(
      operations.every(
        (operation) => operation.parameters?.every((parameter) => parameter.example !== undefined) ?? true,
      ),
      'all AI parameters include safe, non-live examples',
    );
    assert.ok(
      operations.every((operation) => {
        const secured = operation as Operation & { security?: Array<Record<string, unknown>> };
        return secured.security?.some((entry) => AI_BEARER_SECURITY_SCHEME in entry);
      }),
      'all AI-visible operations declare Bearer token security',
    );
    assert.ok(
      operations.every(
        (operation) =>
          operation.responses?.['401'] && operation.responses?.['403'] && operation.responses?.['500'],
      ),
    );
    assert.ok(
      operations.every((operation) =>
        Object.values(operation.responses ?? {}).every((response) => response.description?.trim()),
      ),
      'all AI responses explain their semantics',
    );
    assert.ok(
      operations.every((operation) =>
        Object.entries(operation.responses ?? {}).some(
          ([status, response]) =>
            /^2\d\d$/.test(status) &&
            (response.content?.['application/json']?.example !== undefined ||
              response.content?.['application/octet-stream']?.schema?.format === 'binary'),
        ),
      ),
      'all AI JSON successes include examples and binary downloads declare their media schema',
    );
    const accountExample = spec.paths['/api/v1/accounts']?.get?.responses?.['200']?.content?.[
      'application/json'
    ]?.example as
      | {
          accounts?: Array<Record<string, unknown>>;
        }
      | undefined;
    assert.equal('profileDir' in (accountExample?.accounts?.[0] ?? {}), false);
    assert.equal('configId' in (accountExample?.accounts?.[0] ?? {}), false);
    for (const [status, code] of [
      ['400', 'INVALID_REQUEST'],
      ['401', 'INVALID_API_TOKEN'],
      ['403', 'API_TOKEN_SCOPE_REQUIRED'],
      ['500', 'INTERNAL_ERROR'],
    ] as const) {
      assert.ok(
        operations.every((operation) => {
          const example: unknown = operation.responses?.[status]?.content?.['application/json']?.example;
          return isRecord(example) && example.code === code;
        }),
        `all AI ${status} responses include a representative ${code} example`,
      );
    }
    assert.ok(
      operations.every((operation) =>
        Object.entries(operation.responses ?? {}).every(
          ([status, response]) =>
            /^2\d\d$/.test(status) || isRecord(response.content?.['application/json']?.example),
        ),
      ),
      'all AI error responses include a machine-readable example',
    );

    assert.deepEqual(spec.paths['/api/v1/analytics/stats']?.get?.parameters ?? [], []);

    const parameterDefault = (operation: Operation | undefined, name: string): unknown =>
      operation?.parameters?.find((parameter) => parameter.name === name)?.schema?.default;
    assert.equal(parameterDefault(spec.paths['/api/v1/messages']?.get, 'order'), 'desc');
    assert.equal(parameterDefault(spec.paths['/api/v1/messages']?.get, 'sort'), 'time');
    assert.equal(parameterDefault(spec.paths['/api/v1/messages']?.get, 'raw'), '0');
    assert.equal(parameterDefault(spec.paths['/api/v1/messages/timeline']?.get, 'period'), 'daily');

    const messageOperation: (typeof spec.paths)[string]['get'] | undefined =
      spec.paths['/api/v1/messages']?.get;
    const messageEnvelope = messageOperation?.responses?.['200']?.content?.['application/json']?.schema as
      | {
          required?: string[];
          properties?: Record<
            string,
            {
              items?: {
                required?: string[];
                additionalProperties?: boolean;
                properties?: Record<string, unknown>;
              };
            }
          >;
        }
      | undefined;
    assert.deepEqual(messageEnvelope?.required, ['messages', 'nextCursor', 'search', 'pagination']);
    assert.equal(messageEnvelope?.properties?.messages?.items?.additionalProperties, false);
    assert.deepEqual(messageEnvelope?.properties?.messages?.items?.required, [
      'accountId',
      'groupId',
      'groupName',
      'messageId',
      'messageTime',
      'senderUid',
      'senderName',
      'senderAvatarUrl',
      'senderProfileUrl',
      'content',
      'messageType',
      'subType',
      'mediaType',
      'recallStatus',
      'isRecalled',
      'isSystem',
      'messageKind',
      'assets',
    ]);
    assert.deepEqual(messageEnvelope?.properties?.messages?.items?.properties?.rawJson, {
      type: 'object',
      additionalProperties: true,
    });
  });

  test('GET /api/v1/accounts returns an array envelope', async () => {
    const res: LightMyRequestResponse = await app.inject({ method: 'GET', url: '/api/v1/accounts' });
    assert.equal(res.statusCode, 200);
    const body: { accounts: ApiAccount[]; nextCursor: string | null } = res.json();
    assert.ok(Array.isArray(body.accounts));
    assert.ok('nextCursor' in body);
    for (const account of body.accounts) {
      assert.equal('profileDir' in account, false);
      assert.equal('configId' in account, false);
    }

    const ui: LightMyRequestResponse = await app.inject({ method: 'GET', url: '/api/ui/accounts' });
    assert.equal(ui.statusCode, 200);
    for (const account of ui.json().accounts) {
      assert.equal('profileDir' in account, false);
      assert.equal('configId' in account, false);
    }
  });

  test('unexpected API failures return a stable error without leaking internals', async () => {
    const listAccountsPage: typeof db.accounts.listAccountsPage = db.accounts.listAccountsPage.bind(
      db.accounts,
    );
    db.accounts.listAccountsPage = async () => {
      throw new Error('sensitive SQL query and connection details');
    };
    try {
      const response: LightMyRequestResponse = await app.inject({ method: 'GET', url: '/api/v1/accounts' });
      assert.equal(response.statusCode, 500);
      assert.deepEqual(response.json(), {
        code: 'INTERNAL_ERROR',
        error: 'Internal server error',
      });
      assert.doesNotMatch(response.body, /sensitive|SQL|connection/i);
    } finally {
      db.accounts.listAccountsPage = listAccountsPage;
    }
  });

  test('chat search reports a temporary pool checkout timeout and recovers after a slot is free', async () => {
    const pool: Pool = (db as unknown as { pool: Pool }).pool;
    const previousTimeout: number | undefined = pool.options.connectionTimeoutMillis;
    const held: PoolClient = await pool.connect(); // This fixture has a single connection.
    const url: string = '/api/ui/messages?' + new URLSearchParams({ q: 'from:tombkeeper 夏天' });
    try {
      pool.options.connectionTimeoutMillis = 50;
      const busy: LightMyRequestResponse = await app.inject({ method: 'GET', url });
      assert.equal(busy.statusCode, 503);
      assert.equal(busy.json().code, 'DATABASE_UNAVAILABLE');
      assert.equal(busy.headers['retry-after'], '1');
    } finally {
      pool.options.connectionTimeoutMillis = previousTimeout;
      held.release();
    }
    assert.equal((await app.inject({ method: 'GET', url })).statusCode, 200);
  });

  test('API tokens are one-time secrets with list, auth, revoke and destroy lifecycle', async () => {
    const created: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/admin/api-tokens',
      payload: { name: 'AI read token', scopes: ['api:read'] },
    });
    assert.equal(created.statusCode, 201);
    const createdBody: Record<string, unknown> = jsonObject(created);
    assert.equal(typeof createdBody.token, 'string');
    const secret = createdBody.token as string;
    assert.match(secret, /^wg_ai_[A-Za-z0-9_-]{43}$/);
    assert.ok(isRecord(createdBody.record));
    const record: Record<string, unknown> = createdBody.record;
    assert.equal(typeof record.id, 'number');
    const tokenId = record.id as number;

    const stored: Awaited<ReturnType<typeof db.apiTokens.findByHash>> = await db.apiTokens.findByHash(
      hashApiToken(secret),
    );
    assert.ok(stored);
    assert.equal(stored.tokenHash, hashApiToken(secret));
    assert.notEqual(stored.tokenHash, secret);

    const listed: LightMyRequestResponse = await app.inject({ method: 'GET', url: '/api/admin/api-tokens' });
    assert.equal(listed.statusCode, 200);
    const listedTokens: Record<string, unknown>[] = jsonRows(jsonObject(listed).tokens);
    const listedToken: Record<string, unknown> | undefined = listedTokens.find(
      (entry) => entry.id === tokenId,
    );
    assert.ok(listedToken);
    assert.equal(listedToken.prefix, apiTokenPrefix(secret));
    assert.ok(!('token' in listedToken));
    assert.ok(!('tokenHash' in listedToken));

    const authenticated: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: '/api/v1/accounts',
      headers: { authorization: `Bearer ${secret}` },
    });
    assert.equal(authenticated.statusCode, 200);
    const afterUse: Record<string, unknown> | undefined = jsonRows(
      jsonObject(
        await app.inject({
          method: 'GET',
          url: '/api/admin/api-tokens',
        }),
      ).tokens,
    ).find((entry) => entry.id === tokenId);
    assert.ok(afterUse);
    assert.equal(typeof afterUse.lastUsedAt, 'number');
    assert.equal(afterUse.requestCount, 1);
    assert.equal(afterUse.errorCount, 0);
    assert.equal(afterUse.lastStatusCode, 200);

    const insufficientScope: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/v1/test-write',
      headers: { authorization: `Bearer ${secret}` },
    });
    assert.equal(insufficientScope.statusCode, 403);
    assert.equal(insufficientScope.json().code, 'API_TOKEN_SCOPE_REQUIRED');

    const invalid: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: '/api/v1/accounts',
      headers: { authorization: 'Bearer wg_ai_invalid' },
    });
    assert.equal(invalid.statusCode, 401);

    const revoked: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: `/api/admin/api-tokens/${tokenId}/revoke`,
    });
    assert.equal(revoked.statusCode, 200);
    assert.equal(jsonObject(revoked).status, 'revoked');
    const afterRevoke: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: '/api/v1/accounts',
      headers: { authorization: `Bearer ${secret}` },
    });
    assert.equal(afterRevoke.statusCode, 401);

    const audit: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: `/api/admin/api-tokens/${tokenId}/audit?limit=10`,
    });
    assert.equal(audit.statusCode, 200);
    const auditBody: Record<string, unknown> = jsonObject(audit);
    assert.equal(auditBody.total, 3);
    assert.ok(isRecord(auditBody.token));
    assert.equal(auditBody.token.requestCount, 3);
    assert.equal(auditBody.token.errorCount, 2);
    assert.equal(auditBody.token.lastStatusCode, 401);
    const auditLogs: Record<string, unknown>[] = jsonRows(auditBody.logs);
    assert.deepEqual(
      auditLogs.map((entry) => entry.statusCode),
      [401, 403, 200],
    );
    assert.deepEqual(
      auditLogs.map((entry) => entry.operationId),
      ['listAccounts', 'testWrite', 'listAccounts'],
    );
    assert.deepEqual(
      auditLogs.map((entry) => entry.errorCode),
      ['API_TOKEN_REVOKED', 'API_TOKEN_SCOPE_REQUIRED', undefined],
    );

    const errorAudit: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: `/api/admin/api-tokens/${tokenId}/audit?outcome=error&limit=1&offset=1`,
    });
    assert.equal(errorAudit.statusCode, 200);
    assert.equal(jsonObject(errorAudit).total, 2);
    assert.equal(jsonRows(jsonObject(errorAudit).logs)[0]?.errorCode, 'API_TOKEN_SCOPE_REQUIRED');

    const invalidAuditRange: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: `/api/admin/api-tokens/${tokenId}/audit?from=20&to=10`,
    });
    assert.equal(invalidAuditRange.statusCode, 400);
    assert.equal(invalidAuditRange.json().code, 'INVALID_AUDIT_RANGE');

    const listedAfterRevoke: Record<string, unknown> | undefined = jsonRows(
      jsonObject(
        await app.inject({
          method: 'GET',
          url: '/api/admin/api-tokens',
        }),
      ).tokens,
    ).find((entry) => entry.id === tokenId);
    assert.ok(listedAfterRevoke, 'revocation keeps the token record for audit');
    assert.equal(listedAfterRevoke.status, 'revoked');
    assert.equal(typeof listedAfterRevoke.revokedAt, 'number');

    const destroyed: LightMyRequestResponse = await app.inject({
      method: 'DELETE',
      url: `/api/admin/api-tokens/${tokenId}`,
    });
    assert.equal(destroyed.statusCode, 204);
    const afterDestroy: Record<string, unknown>[] = jsonRows(
      jsonObject(
        await app.inject({
          method: 'GET',
          url: '/api/admin/api-tokens',
        }),
      ).tokens,
    );
    assert.ok(!afterDestroy.some((entry) => entry.id === tokenId));
  });

  test('API token auth always rejects missing tokens and rejects expired tokens', async () => {
    const protectedApp = Fastify() satisfies FastifyInstance;
    registerApiTokenAuthHook(protectedApp, { db });
    protectedApp.get('/api/v1/probe', async () => ({ ok: true }));
    protectedApp.post('/api/v1/probe', async () => ({ ok: true }));
    protectedApp.post('/api/v1/probe-read', { config: { apiTokenScope: 'api:read' } }, async () => ({
      ok: true,
    }));
    await protectedApp.ready();
    try {
      const missing: LightMyRequestResponse = await protectedApp.inject({
        method: 'GET',
        url: '/api/v1/probe',
      });
      assert.equal(missing.statusCode, 401);
      assert.equal(missing.json().code, 'API_TOKEN_REQUIRED');

      const expiredSecret: string = generateApiToken();
      await db.apiTokens.create({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        name: 'Expired token',
        tokenHash: hashApiToken(expiredSecret),
        prefix: apiTokenPrefix(expiredSecret),
        scopes: ['api:read'],
        expiresAt: Math.floor(Date.now() / 1000) - 1,
      });
      const expired: LightMyRequestResponse = await protectedApp.inject({
        method: 'GET',
        url: '/api/v1/probe',
        headers: { authorization: `Bearer ${expiredSecret}` },
      });
      assert.equal(expired.statusCode, 401);
      assert.equal(expired.json().code, 'API_TOKEN_EXPIRED');

      const readSecret: string = generateApiToken();
      await db.apiTokens.create({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        name: 'Read batch token',
        tokenHash: hashApiToken(readSecret),
        prefix: apiTokenPrefix(readSecret),
        scopes: ['api:read'],
      });
      const readPost: LightMyRequestResponse = await protectedApp.inject({
        method: 'POST',
        url: '/api/v1/probe-read',
        headers: { authorization: `Bearer ${readSecret}` },
      });
      assert.equal(readPost.statusCode, 200);

      const writeSecret: string = generateApiToken();
      await db.apiTokens.create({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        name: 'Write token',
        tokenHash: hashApiToken(writeSecret),
        prefix: apiTokenPrefix(writeSecret),
        scopes: ['api:write'],
      });
      const write: LightMyRequestResponse = await protectedApp.inject({
        method: 'POST',
        url: '/api/v1/probe',
        headers: { authorization: `Bearer ${writeSecret}` },
      });
      assert.equal(write.statusCode, 200);
      assert.equal(write.json().ok, true);
    } finally {
      await protectedApp.close();
    }
  });

  test('legacy public query aliases are removed', async () => {
    const res: LightMyRequestResponse = await app.inject({ method: 'GET', url: '/api/accounts' });
    assert.equal(res.statusCode, 404);
    const groupsRes: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: '/api/accounts/a/groups',
    });
    assert.equal(groupsRes.statusCode, 404);
    const searchRes: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: '/api/v1/messages/search?q=x',
    });
    assert.equal(searchRes.statusCode, 404);
    const timeseriesRes: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: '/api/v1/analytics/timeseries',
    });
    assert.equal(timeseriesRes.statusCode, 404);
  });

  test('GET /api/v1/messages accepts filters and returns messages array', async () => {
    const res: LightMyRequestResponse = await app.inject({ method: 'GET', url: '/api/v1/messages?limit=5' });
    assert.equal(res.statusCode, 200);
    assert.ok(Array.isArray(res.json().messages));
    assert.ok('nextCursor' in res.json());
  });

  test('GET /api/v1/messages preserves structured quote data', async () => {
    const accountId = 'api-quote-account' satisfies string;
    const groupId = 'api-quote-group' satisfies string;
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId,
      profileDir: `/tmp/${accountId}`,
    });
    await db.groups.upsertGroup(accountId, groupId, 'Quote group');
    await db.messages.upsertMessage({
      accountId,
      groupId,
      messageId: '2',
      messageTime: 2,
      senderUid: 'bob',
      senderName: 'Bob',
      content: '「@Alice:original」\n- - - - - - - - - - - - - - -\nreply',
      quote: {
        sender: 'Alice',
        text: 'reply',
        quotedContent: 'original',
        messageId: '1',
        nested: { sender: null, text: 'original', nested: null },
      },
      rawJson: {},
    });

    const response: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: `/api/v1/messages?accountId=${accountId}&groupId=${groupId}&limit=5`,
    });
    assert.equal(response.statusCode, 200, response.body);
    const message: { quote: { messageId: string; nested: { text: string } } } = response.json().messages[0];
    assert.equal(message.quote.messageId, '1');
    assert.equal(message.quote.nested.text, 'original');
  });

  test('GET /api/v1/messages accepts a date range', async () => {
    const res: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: '/api/v1/messages?from=2026-01-01&to=2026-01-31&senderUid=u1',
    });
    assert.equal(res.statusCode, 200);
    assert.ok(Array.isArray(res.json().messages));
  });

  test('account and group listings use opaque keyset cursors without duplicates', async () => {
    const accountId = 'api-page-account' satisfies string;
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId,
      profileDir: `/tmp/${accountId}`,
    });
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId: 'api-page-account-2',
      profileDir: '/tmp/api-page-account-2',
    });
    for (const [groupId, name] of [
      ['page-a', 'Page A'],
      ['page-b', 'Page B'],
      ['page-c', 'Page C'],
    ] as const) {
      await db.groups.upsertGroup(accountId, groupId, name);
    }

    const seenGroups: string[] = [];
    let groupCursor: string | null = null;
    do {
      const params: URLSearchParams = new URLSearchParams({ accountId, limit: '1' });
      if (groupCursor) params.set('cursor', groupCursor);
      const response: LightMyRequestResponse = await app.inject({
        method: 'GET',
        url: `/api/v1/groups?${params}`,
      });
      assert.equal(response.statusCode, 200);
      seenGroups.push(
        ...response.json().groups.map((group: Record<string, unknown>) => String(group.groupId)),
      );
      groupCursor = response.json().nextCursor;
    } while (groupCursor);
    assert.deepEqual(seenGroups, ['page-a', 'page-b', 'page-c']);

    const firstAccounts: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: '/api/v1/accounts?limit=1',
    });
    assert.equal(firstAccounts.statusCode, 200);
    assert.equal(firstAccounts.json().accounts.length, 1);
    assert.equal(typeof firstAccounts.json().nextCursor, 'string');
    const invalid: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: '/api/v1/accounts?cursor=not-a-cursor',
    });
    assert.equal(invalid.statusCode, 400);
    assert.equal(invalid.json().code, 'INVALID_CURSOR');
  });

  test('shared-card search highlights use the payload before ordinary responses omit raw JSON', async () => {
    const accountId = 'api-shared-media-account' satisfies string;
    const groupId = 'api-shared-media-group' satisfies string;
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId,
      profileDir: `/tmp/${accountId}`,
    });
    await db.groups.upsertGroup(accountId, groupId, 'Shared Media Group');
    await db.messages.upsertMessage({
      accountId,
      groupId,
      messageId: 'shared-media',
      mediaType: 13,
      content: 'foo bar',
      rawJson: { url_objects: [{ info: { url_long: 'https://example.com/share' } }] },
    });
    for (const raw of ['0', '1']) {
      const query: URLSearchParams = new URLSearchParams({
        accountId,
        groupId,
        q: '(msgtype:hongbao AND foo) OR bar',
        raw,
      });
      const response: LightMyRequestResponse = await app.inject({
        method: 'GET',
        url: `/api/v1/messages?${query}`,
      });
      assert.equal(response.statusCode, 200);
      const row: { search: { highlights: Record<string, unknown>[] } } = response.json().messages[0];
      assert.deepEqual(
        row.search.highlights.map((hit: Record<string, unknown>) => hit.matchedText),
        ['bar'],
      );
      assert.equal('rawJson' in row, raw === '1');
    }
  });

  test('message search returns relevance, snippet and structured highlights with a stable cursor', async () => {
    const accountId = 'api-ranked-search-account' satisfies string;
    const groupId = 'api-ranked-search-group' satisfies string;
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId,
      profileDir: `/tmp/${accountId}`,
    });
    await db.groups.upsertGroup(accountId, groupId, 'Ranked Search Group');
    for (const [messageId, content] of [
      ['rank-1', 'prefix incident report suffix'],
      ['rank-2', 'another incident report for testing'],
    ] as const) {
      await db.messages.upsertMessage({
        accountId,
        groupId,
        messageId,
        messageTime: 100,
        senderUid: 'rank-user',
        content,
        rawJson: {},
      });
    }

    const query: URLSearchParams = new URLSearchParams({
      accountId,
      groupId,
      q: 'incident report',
      sort: 'relevance',
      limit: '1',
    });
    const first: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: `/api/v1/messages?${query}`,
    });
    assert.equal(first.statusCode, 200);
    assert.equal(first.json().messages.length, 1);
    const match: { score: number; snippet: string; highlights: Record<string, unknown>[] } =
      first.json().messages[0].search;
    assert.equal(typeof match.score, 'number');
    assert.match(match.snippet, /incident report/);
    assert.ok(
      match.highlights.some(
        (highlight: Record<string, unknown>) =>
          highlight.field === 'content' && highlight.matchedText === 'incident',
      ),
    );
    assert.equal(typeof first.json().nextCursor, 'string');

    query.set('includeSearchMetadata', 'false');
    const lean: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: `/api/v1/messages?${query}`,
    });
    assert.equal(lean.statusCode, 200);
    assert.equal(lean.json().messages[0].search, undefined);
    assert.equal(lean.json().messages[0].messageId, first.json().messages[0].messageId);
    assert.equal(lean.json().nextCursor, first.json().nextCursor);
    assert.deepEqual(lean.json().search, first.json().search);
    assert.deepEqual(lean.json().pagination, first.json().pagination);
    const invalidMetadata: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: `/api/v1/messages?${new URLSearchParams({ ...Object.fromEntries(query), includeSearchMetadata: 'invalid' })}`,
    });
    assert.equal(invalidMetadata.statusCode, 400);

    query.set('cursor', first.json().nextCursor);
    const second: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: `/api/v1/messages?${query}`,
    });
    assert.equal(second.statusCode, 200);
    assert.equal(second.json().messages.length, 1);
    assert.notEqual(second.json().messages[0].messageId, first.json().messages[0].messageId);
    assert.equal(second.json().nextCursor, null);

    const missingQuery: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: '/api/v1/messages?sort=relevance',
    });
    assert.equal(missingQuery.statusCode, 400);
    assert.equal(missingQuery.json().code, 'SEARCH_QUERY_REQUIRED');

    const fallback: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: `/api/v1/messages?accountId=${accountId}&groupId=${groupId}&q=incident&sort=relevance&searchMode=hybrid`,
    });
    assert.equal(fallback.statusCode, 200);
    assert.deepEqual(fallback.json().search, {
      requestedMode: 'hybrid',
      appliedMode: 'lexical',
      semanticApplied: false,
      fallbackReason: 'not_configured',
      embeddingModel: null,
      candidateLimit: null,
      semanticCandidateCount: 0,
      candidateSetTruncated: false,
    });
  });

  test('semantic message search finds conceptual matches and reports component scores', async () => {
    const accountId = 'api-semantic-account' satisfies string;
    const groupId = 'api-semantic-group' satisfies string;
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId,
      profileDir: `/tmp/${accountId}`,
    });
    await db.groups.upsertGroup(accountId, groupId, 'Semantic API Group');
    await db.messages.upsertMessage({
      accountId,
      groupId,
      messageId: 'semantic-1',
      messageTime: 100,
      content: 'The vehicle stopped working on the highway',
      rawJson: {},
    });
    await db.messages.upsertMessage({
      accountId,
      groupId,
      messageId: 'semantic-2',
      messageTime: 200,
      content: 'The lunch menu is ready',
      rawJson: {},
    });
    const unitVector = (dimension: number): number[] =>
      Array.from({ length: 1536 }, (_, index) => (index === dimension ? 1 : 0));
    const provider: EmbeddingProvider = {
      embed: async (inputs) =>
        inputs.map((input) => (/vehicle|car|failure/i.test(input) ? unitVector(0) : unitVector(1))),
    };
    const originalService: SemanticSearchService = context.semanticSearch;
    const semanticConfig: typeof config.semanticSearch = {
      ...config.semanticSearch,
      enabled: true,
      batchSize: 256,
      reconcileLimit: 10_000,
      candidateLimit: 20,
      model: 'api-test-embedding-model',
    };
    const workingService: SemanticSearchService = new SemanticSearchService(db, semanticConfig, provider);
    context.semanticSearch = workingService;
    try {
      assert.ok((await context.semanticSearch.runIndexBatch()) >= 2);
      const adminStatus: LightMyRequestResponse = await app.inject({
        method: 'GET',
        url: '/api/admin/semantic-search',
      });
      assert.equal(adminStatus.statusCode, 200);
      assert.equal(adminStatus.json().enabled, true);
      assert.equal(adminStatus.json().model, 'api-test-embedding-model');
      assert.ok(adminStatus.json().ready >= 2);
      const query: URLSearchParams = new URLSearchParams({
        accountId,
        groupId,
        q: 'car failure',
        sort: 'relevance',
        searchMode: 'semantic',
        limit: '1',
      });
      const first: LightMyRequestResponse = await app.inject({
        method: 'GET',
        url: `/api/v1/messages?${query}`,
      });
      assert.equal(first.statusCode, 200);
      assert.equal(first.json().messages[0].messageId, 'semantic-1');
      assert.deepEqual(first.json().search, {
        requestedMode: 'semantic',
        appliedMode: 'semantic',
        semanticApplied: true,
        fallbackReason: null,
        embeddingModel: 'api-test-embedding-model',
        candidateLimit: 20,
        semanticCandidateCount: 2,
        candidateSetTruncated: false,
      });
      assert.equal(first.json().messages[0].search.mode, 'semantic');
      assert.equal(first.json().messages[0].search.lexicalScore, null);
      assert.equal(first.json().messages[0].search.semanticScore, 1);
      assert.deepEqual(first.json().messages[0].search.highlights, []);
      assert.equal(typeof first.json().nextCursor, 'string');

      query.set('cursor', first.json().nextCursor);
      const second: LightMyRequestResponse = await app.inject({
        method: 'GET',
        url: `/api/v1/messages?${query}`,
      });
      assert.equal(second.statusCode, 200);
      assert.equal(second.json().messages[0].messageId, 'semantic-2');
      assert.equal(second.json().nextCursor, null);

      context.semanticSearch = new SemanticSearchService(db, semanticConfig, {
        embed: async () => {
          throw new Error('temporary provider outage');
        },
      });
      const unavailable: LightMyRequestResponse = await app.inject({
        method: 'GET',
        url: `/api/v1/messages?${query}`,
      });
      assert.equal(unavailable.statusCode, 503);
      assert.deepEqual(unavailable.json(), {
        code: 'SEMANTIC_SEARCH_UNAVAILABLE',
        error: 'Semantic search is temporarily unavailable; retry this cursor later',
      });
      context.semanticSearch = workingService;

      const invalidMode: LightMyRequestResponse = await app.inject({
        method: 'GET',
        url: `/api/v1/messages?accountId=${accountId}&groupId=${groupId}&q=test&searchMode=semantic`,
      });
      assert.equal(invalidMode.statusCode, 400);
      assert.equal(invalidMode.json().code, 'SEARCH_MODE_REQUIRES_RELEVANCE');
    } finally {
      context.semanticSearch = originalService;
    }
  });

  test('message parts reauthorize, preserve batch projection, and detect stale byte offsets', async () => {
    const key: { accountId: string; groupId: string; messageId: string } = {
      accountId: 'part-account',
      groupId: 'part-group',
      messageId: 'part-message',
    };
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId: key.accountId,
      profileDir: '/tmp/part-test',
    });
    await db.groups.upsertGroup(key.accountId, key.groupId, 'parts');
    const save = (content: string): Promise<{ changed: boolean; inserted: boolean }> =>
      db.messages.upsertMessage({ ...key, messageTime: 120, content, rawJson: { marker: true } });
    await save('abc😀结尾');
    const part = (params: Record<string, string> = {}, headers = {}): Promise<LightMyRequestResponse> =>
      app.inject({
        method: 'GET',
        url: '/api/v1/messages/part?' + new URLSearchParams({ ...key, partBytes: '4', ...params }),
        headers,
      });
    const first: Awaited<ReturnType<typeof part>> = await part();
    assert.equal(first.statusCode, 200, first.body);
    assert.equal(first.json().text, 'abc');
    const cursor: string = first.json().nextCursor;
    const second: Awaited<ReturnType<typeof part>> = await part({ cursor });
    assert.equal(second.json().text, '😀');
    assert.equal(second.json().endByte, 7);
    assert.equal((await part({ cursor, field: 'messageJson' })).statusCode, 409);
    assert.equal((await part({ cursor }, { 'x-test-no-auto-auth': '1' })).statusCode, 401);
    // A second owner cannot read this key even with a valid continuation.
    const other: Awaited<ReturnType<typeof db.auth.register>> = await db.auth.register({
      username: 'part-other',
      passwordHash: 'fixture',
      registrationEnabled: true,
    });
    const token: string = generateApiToken();
    await db.apiTokens.create({
      ownerUserId: other.id,
      name: 'part-read',
      tokenHash: hashApiToken(token),
      prefix: apiTokenPrefix(token),
      scopes: ['api:read'],
    });
    assert.equal((await part({ cursor }, { authorization: 'Bearer ' + token })).statusCode, 404);
    for (const raw of [true, false]) {
      const batch: LightMyRequestResponse = await app.inject({
        method: 'POST',
        url: '/api/v1/messages/batch',
        payload: { keys: [key], raw },
      });
      const json: Awaited<ReturnType<typeof part>> = await part({
        field: 'messageJson',
        raw: String(raw),
        partBytes: '65536',
      });
      assert.deepEqual(JSON.parse(json.json().text), batch.json().messages[0]);
    }
    await save('changed');
    assert.equal((await part({ cursor })).json().code, 'MESSAGE_PART_STALE');
    assert.equal((await part({ expectedContentHash: '0000000000000000' })).statusCode, 409);
  });

  test('batch read endpoints report found and missing messages, users and assets', async () => {
    const accountId = 'api-batch-account' satisfies string;
    const groupId = 'api-batch-group' satisfies string;
    const messageId = 'api-batch-message' satisfies string;
    const uid = 'api-batch-user' satisfies string;
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId,
      profileDir: `/tmp/${accountId}`,
    });
    await db.groups.upsertGroup(accountId, groupId, 'Batch Group');
    await db.messages.upsertMessage({
      accountId,
      groupId,
      messageId,
      messageTime: 100,
      senderUid: uid,
      content: 'batch content',
      rawJson: { private: false },
    });
    await db.messages.upsertAsset({
      accountId,
      groupId,
      messageId,
      assetType: 'image',
      assetKey: 'asset-1',
      url: 'https://example.invalid/a.png',
    });
    await db.users.upsertUserProfile({ uid, screenName: 'Batch User' });
    await db.users.upsertGroupMember(accountId, groupId, uid);

    const messageBatch: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/v1/messages/batch',
      payload: {
        keys: [
          { accountId, groupId, messageId },
          { accountId, groupId, messageId: 'missing-message' },
        ],
      },
    });
    assert.equal(messageBatch.statusCode, 200);
    assert.deepEqual(
      messageBatch.json().messages.map((message: Record<string, unknown>) => message.messageId),
      [messageId],
    );
    assert.deepEqual(
      messageBatch.json().missing.map((key: Record<string, unknown>) => key.messageId),
      ['missing-message'],
    );

    const userBatch: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/v1/users/batch',
      payload: { uids: [uid, 'missing-user'] },
    });
    assert.equal(userBatch.statusCode, 200);
    assert.deepEqual(
      userBatch.json().users.map((user: Record<string, unknown>) => user.uid),
      [uid],
    );
    assert.deepEqual(userBatch.json().missingUids, ['missing-user']);

    const assetBatch: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/v1/assets/batch',
      payload: {
        keys: [
          { accountId, groupId, messageId, assetType: 'image', assetKey: 'asset-1' },
          { accountId, groupId, messageId, assetType: 'image', assetKey: 'missing-asset' },
        ],
      },
    });
    assert.equal(assetBatch.statusCode, 200);
    assert.deepEqual(
      assetBatch.json().assets.map((asset: Record<string, unknown>) => asset.assetKey),
      ['asset-1'],
    );
    assert.deepEqual(
      assetBatch.json().missing.map((key: Record<string, unknown>) => key.assetKey),
      ['missing-asset'],
    );
  });

  test('video resolution requires a viewer session, an owned account and a saved Weibo login', async () => {
    const other: Awaited<ReturnType<typeof db.auth.register>> = await db.auth.register({
      username: 'video-other-owner',
      passwordHash: 'test-only',
      registrationEnabled: true,
    });
    await db.accounts.upsertAccount({
      ownerUserId: other.id,
      accountId: 'video-other-account',
      profileDir: '/tmp/video-other',
    });
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId: 'video-own-account',
      profileDir: '/tmp/video-own',
      cookiesJson: '[]',
    });
    const path: string =
      '/api/ui/assets/video?url=' +
      encodeURIComponent('https://video.weibo.com/show?fid=1034:5351098072891420');
    let fetched: number = 0;
    globalThis.fetch = async () => {
      fetched++;
      throw new Error('Unexpected upstream call');
    };
    try {
      const anonymous: LightMyRequestResponse = await app.inject({
        method: 'GET',
        url: path + '&accountId=video-own-account',
        headers: { 'x-test-no-auto-auth': '1' },
      });
      assert.equal(anonymous.statusCode, 401);
      const unowned: LightMyRequestResponse = await app.inject({
        method: 'GET',
        url: path + '&accountId=video-other-account',
      });
      assert.equal(unowned.statusCode, 404);
      assert.equal(unowned.json().code, 'ACCOUNT_NOT_FOUND');
      const own: LightMyRequestResponse = await app.inject({
        method: 'GET',
        url: path + '&accountId=video-own-account',
      });
      assert.equal(own.statusCode, 400);
      assert.equal(own.json().code, 'VIDEO_COOKIES_REQUIRED');
      assert.equal(fetched, 0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('serializes presentation metadata on UI and v1 messages and asset batches without raw asset data', async () => {
    const accountId = 'rich-asset-account' satisfies string;
    const groupId = 'rich-asset-group' satisfies string;
    const messageId = 'rich-asset-message' satisfies string;
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId,
      profileDir: '/tmp/rich-asset-account',
    });
    await db.groups.upsertGroup(accountId, groupId, 'Rich messages');
    await db.messages.upsertMessage({ accountId, groupId, messageId, content: '位置', rawJson: {} });
    await db.messages.upsertAsset({
      accountId,
      groupId,
      messageId,
      assetType: 'location',
      assetKey: 'loc',
      title: '地点',
      rawJson: { latitude: '23.1', longitude: '113.2', location_address: '广州', cookie: 'private' },
    });
    const expected: { latitude: number; longitude: number; address: string } = {
      latitude: 23.1,
      longitude: 113.2,
      address: '广州',
    };
    for (const prefix of ['/api/ui/messages', '/api/v1/messages']) {
      const response: LightMyRequestResponse = await app.inject({
        method: 'GET',
        url: `${prefix}?accountId=${accountId}&groupId=${groupId}`,
      });
      assert.equal(response.statusCode, 200, response.body);
      assert.deepEqual(response.json().messages[0].assets[0].metadata.location, expected);
      assert.equal(response.body.includes('private'), false);
    }
    const response: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/v1/assets/batch',
      payload: { keys: [{ accountId, groupId, messageId, assetType: 'location', assetKey: 'loc' }] },
    });
    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(response.json().assets[0].metadata.location, expected);
    assert.equal(response.body.includes('rawJson'), false);
  });

  test('captures a legacy filename emoji and serves the durable DB copy', async () => {
    let fetchCount: number = 0;
    globalThis.fetch = async (input) => {
      fetchCount += 1;
      assert.equal(String(input), 'https://img.t.sinajs.cn/t3/style/images/common/face/emimage/ee9092.png');
      return new Response('png-bytes', { status: 200, headers: { 'content-type': 'image/png' } });
    };
    try {
      const first: LightMyRequestResponse = await app.inject({
        method: 'GET',
        url: '/api/ui/emojis/ee9092.png',
      });
      assert.equal(first.statusCode, 200, first.body);
      assert.equal(first.headers['content-type'], 'image/png');
      assert.equal(first.body, 'png-bytes');

      const second: LightMyRequestResponse = await app.inject({
        method: 'GET',
        url: '/api/ui/emojis/ee9092.png',
      });
      assert.equal(second.statusCode, 200, second.body);
      assert.equal(fetchCount, 1);
      assert.equal((await db.emojis.get('ee9092.png'))?.data.toString(), 'png-bytes');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('message cursor includes the full unique ordering key across accounts and groups', async () => {
    for (const suffix of ['a', 'b']) {
      const accountId: string = `api-cursor-account-${suffix}`;
      const groupId: string = `api-cursor-group-${suffix}`;
      await db.accounts.upsertAccount({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        accountId,
        profileDir: `/tmp/${accountId}`,
      });
      await db.groups.upsertGroup(accountId, groupId, `Cursor Group ${suffix}`);
      await db.messages.upsertMessage({
        accountId,
        groupId,
        messageId: 'api-shared-cursor-id',
        messageTime: 1_800_000_000,
        senderUid: `api-cursor-user-${suffix}`,
        content: 'api-shared-cursor-marker',
        rawJson: {},
      });
    }

    const query = 'q=api-shared-cursor-marker&limit=1&order=asc' satisfies string;
    const first: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: `/api/v1/messages?${query}`,
    });
    assert.equal(first.statusCode, 200);
    assert.equal(first.json().messages.length, 1);
    assert.equal(typeof first.json().nextCursor, 'string');

    const second: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: `/api/v1/messages?${query}&cursor=${encodeURIComponent(first.json().nextCursor)}`,
    });
    assert.equal(second.statusCode, 200);
    assert.equal(second.json().messages.length, 1);
    assert.notEqual(second.json().messages[0].accountId, first.json().messages[0].accountId);
    assert.equal(second.json().nextCursor, null);
  });

  test('message cursor remains unique when numeric IDs differ only by leading zeroes', async () => {
    const accountId = 'api-leading-zero-account' satisfies string;
    const groupId = 'api-leading-zero-group' satisfies string;
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId,
      profileDir: `/tmp/${accountId}`,
    });
    await db.groups.upsertGroup(accountId, groupId, 'Leading zero group');
    for (const messageId of ['1', '01']) {
      await db.messages.upsertMessage({
        accountId,
        groupId,
        messageId,
        messageTime: 1234,
        content: messageId,
        rawJson: {},
      });
    }

    const query: 'accountId=api-leading-zero-account&groupId=api-leading-zero-group&order=asc&limit=1' = `accountId=${accountId}&groupId=${groupId}&order=asc&limit=1`;
    const first: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: `/api/v1/messages?${query}`,
    });
    assert.equal(first.statusCode, 200);
    assert.equal(typeof first.json().nextCursor, 'string');
    const second: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: `/api/v1/messages?${query}&cursor=${encodeURIComponent(first.json().nextCursor)}`,
    });
    assert.equal(second.statusCode, 200);
    const ids: (string | undefined)[] = [
      first.json().messages[0].messageId,
      second.json().messages[0]?.messageId,
    ];
    assert.deepEqual([...ids].sort(), ['01', '1']);
  });

  test('message cursor accepts legacy epoch filter keys while issuing timezone-neutral day keys', async () => {
    const accountId = 'api-cursor-version-account' satisfies string;
    const groupId = 'api-cursor-version-group' satisfies string;
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId,
      profileDir: `/tmp/${accountId}`,
    });
    await db.groups.upsertGroup(accountId, groupId, 'Cursor version group');
    for (const [messageId, messageTime] of [
      ['1', Date.parse('2026-07-02T12:00:00+08:00') / 1000],
      ['2', Date.parse('2026-07-03T12:00:00+08:00') / 1000],
    ] as const) {
      await db.messages.upsertMessage({ accountId, groupId, messageId, messageTime, rawJson: {} });
    }
    const query: 'accountId=api-cursor-version-account&groupId=api-cursor-version-group&from=2026-07-01&to=2026-07-07&order=asc&limit=1' = `accountId=${accountId}&groupId=${groupId}&from=2026-07-01&to=2026-07-07&order=asc&limit=1`;
    const first: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: `/api/v1/messages?${query}`,
    });
    assert.equal(first.statusCode, 200);
    const currentEnvelope: unknown = JSON.parse(
      Buffer.from(first.json().nextCursor as string, 'base64url').toString('utf8'),
    );
    assert.ok(isRecord(currentEnvelope));
    assert.equal(currentEnvelope.version, 2);
    assert.equal(
      currentEnvelope.filterKey,
      JSON.stringify([accountId, groupId, null, null, '2026-07-01', '2026-07-07', 'asc']),
    );

    const legacyCursor: string = Buffer.from(
      JSON.stringify({
        version: 1,
        position: currentEnvelope.position,
        filterKey: JSON.stringify([
          accountId,
          groupId,
          null,
          null,
          Date.parse('2026-07-01T00:00:00+08:00') / 1000,
          Date.parse('2026-07-07T23:59:59+08:00') / 1000,
          'asc',
        ]),
      }),
      'utf8',
    ).toString('base64url');
    const continued: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: `/api/v1/messages?${query}&cursor=${encodeURIComponent(legacyCursor)}`,
    });
    assert.equal(continued.statusCode, 200, continued.body);
    assert.equal(continued.json().messages[0]?.messageId, '2');
  });

  test('message cursor rejects changed filters instead of silently returning the wrong page', async () => {
    const accountId = 'api-cursor-filter-account' satisfies string;
    const groupId = 'api-cursor-filter-group' satisfies string;
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId,
      profileDir: `/tmp/${accountId}`,
    });
    await db.groups.upsertGroup(accountId, groupId, 'Cursor filter group');
    for (const messageId of ['1', '2']) {
      await db.messages.upsertMessage({ accountId, groupId, messageId, messageTime: 1234, rawJson: {} });
    }
    const first: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: `/api/v1/messages?accountId=${accountId}&groupId=${groupId}&order=asc&limit=1`,
    });
    assert.equal(first.statusCode, 200);
    const changedFilter: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: `/api/v1/messages?accountId=${accountId}&groupId=${groupId}&order=desc&limit=1&cursor=${encodeURIComponent(first.json().nextCursor)}`,
    });
    assert.equal(changedFilter.statusCode, 400);
    assert.equal(changedFilter.json().code, 'INVALID_CURSOR');
  });

  test('message cursor rejects non-integer and out-of-range database timestamps', async () => {
    const accountId = 'api-cursor-time-account' satisfies string;
    const groupId = 'api-cursor-time-group' satisfies string;
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId,
      profileDir: `/tmp/${accountId}`,
    });
    await db.groups.upsertGroup(accountId, groupId, 'Cursor time group');
    for (const [messageId, messageTime] of [
      ['1', 100],
      ['2', 200],
    ] as const) {
      await db.messages.upsertMessage({ accountId, groupId, messageId, messageTime, rawJson: {} });
    }
    const query: 'accountId=api-cursor-time-account&groupId=api-cursor-time-group&order=asc&limit=1' = `accountId=${accountId}&groupId=${groupId}&order=asc&limit=1`;
    const first: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: `/api/v1/messages?${query}`,
    });
    const cursor: unknown = jsonObject(first).nextCursor;
    assert.equal(typeof cursor, 'string');
    const decoded: unknown = JSON.parse(Buffer.from(cursor as string, 'base64url').toString('utf8'));
    assert.ok(isRecord(decoded));
    assert.ok(isRecord(decoded.position));
    const position: Record<string, unknown> = decoded.position;

    for (const messageTime of [1.5, 2_147_483_648, -2_147_483_649]) {
      const forgedPayload: Record<string, unknown> = {
        ...decoded,
        position: { ...position, messageTime },
      };
      const forged: string = Buffer.from(JSON.stringify(forgedPayload), 'utf8').toString('base64url');
      const response: LightMyRequestResponse = await app.inject({
        method: 'GET',
        url: `/api/v1/messages?${query}&cursor=${encodeURIComponent(forged)}`,
      });
      assert.equal(response.statusCode, 400, String(messageTime));
      assert.equal(response.json().code, 'INVALID_CURSOR', String(messageTime));
    }
  });

  test('PATCH /api/admin/accounts/:accountId/groups/order persists group order', async () => {
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId: 'api-acc-order',
      profileDir: '/tmp/api-acc-order',
    });
    await db.groups.upsertGroup('api-acc-order', 'g-beta', 'Beta');
    await db.groups.upsertGroup('api-acc-order', 'g-alpha', 'Alpha');
    await db.groups.upsertGroup('api-acc-order', 'g-gamma', 'Gamma');

    const saved: LightMyRequestResponse = await app.inject({
      method: 'PATCH',
      url: '/api/admin/accounts/api-acc-order/groups/order',
      headers: { 'content-type': 'application/json' },
      payload: { groupIds: ['g-gamma', 'g-alpha', 'g-beta'] },
    });
    assert.equal(saved.statusCode, 200);

    const listed: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: '/api/v1/groups?accountId=api-acc-order',
    });
    assert.equal(listed.statusCode, 200);
    assert.deepEqual(
      listed.json().groups.map((group: Record<string, unknown>) => group.groupId),
      ['g-gamma', 'g-alpha', 'g-beta'],
    );
  });

  test('PATCH /api/admin/accounts/order persists account order', async () => {
    const accountIds: string[] = ['api-account-order-a', 'api-account-order-b', 'api-account-order-c'];
    for (const accountId of accountIds) {
      await db.accounts.upsertAccount({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        accountId,
        profileDir: `/tmp/${accountId}`,
      });
    }
    const currentAccountIds: string[] = (
      await db.accounts.listAccounts({ ownerUserId: BOOTSTRAP_OWNER_ID })
    ).map((account) => account.accountId);
    const requestedAccountIds: string[] = [
      'api-account-order-c',
      'api-account-order-a',
      'api-account-order-b',
      ...currentAccountIds.filter((accountId) => !accountIds.includes(accountId)),
    ];

    const saved: LightMyRequestResponse = await app.inject({
      method: 'PATCH',
      url: '/api/admin/accounts/order',
      headers: { 'content-type': 'application/json' },
      payload: { accountIds: requestedAccountIds },
    });
    assert.equal(saved.statusCode, 200);

    const listed: LightMyRequestResponse = await app.inject({ method: 'GET', url: '/api/ui/accounts' });
    assert.equal(listed.statusCode, 200);
    const selected: Record<string, unknown>[] = jsonRows(jsonObject(listed).accounts).filter(
      (account) =>
        typeof account.accountId === 'string' && account.accountId.startsWith('api-account-order-'),
    );
    assert.deepEqual(
      selected.map((account: Record<string, unknown>) => account.accountId),
      ['api-account-order-c', 'api-account-order-a', 'api-account-order-b'],
    );
    assert.deepEqual(
      selected.map((account: Record<string, unknown>) => account.displayOrder),
      [0, 1, 2],
    );
  });

  test('account order rejects a stale or partial account list', async () => {
    const accountIds: string[] = (await db.accounts.listAccounts({ ownerUserId: BOOTSTRAP_OWNER_ID })).map(
      (account) => account.accountId,
    );
    const saved: LightMyRequestResponse = await app.inject({
      method: 'PATCH',
      url: '/api/admin/accounts/order',
      headers: { 'content-type': 'application/json' },
      payload: { accountIds: accountIds.slice(0, -1) },
    });
    assert.equal(saved.statusCode, 409);
    assert.equal(saved.json().code, 'ACCOUNT_ORDER_STALE');
  });

  test('admin account lifecycle supports archive, restore and permanent deletion', async () => {
    const accountId = 'api-managed-account' satisfies string;
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId,
      profileDir: `/tmp/${accountId}`,
    });
    await db.groups.upsertGroup(accountId, 'api-managed-group', 'Managed Group');
    await db.messages.upsertMessage({
      accountId,
      groupId: 'api-managed-group',
      messageId: 'api-managed-message',
      content: 'managed',
      rawJson: {},
    });

    const archived: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: `/api/admin/accounts/${accountId}/archive`,
    });
    assert.equal(archived.statusCode, 200);
    const listedArchived: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: '/api/admin/accounts?state=archived',
    });
    const archivedRow: Record<string, unknown> | undefined = jsonRows(
      jsonObject(listedArchived).accounts,
    ).find((row) => row.accountId === accountId);
    assert.ok(archivedRow);
    assert.equal(typeof archivedRow.archivedAt, 'number');

    const restored: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: `/api/admin/accounts/${accountId}/restore`,
    });
    assert.equal(restored.statusCode, 200);
    assert.equal((await db.accounts.getAccount(accountId))?.archivedAt, null);

    await app.inject({ method: 'POST', url: `/api/admin/accounts/${accountId}/archive` });
    const purged: LightMyRequestResponse = await app.inject({
      method: 'DELETE',
      url: `/api/admin/accounts/${accountId}?deleteProfile=0`,
    });
    assert.equal(purged.statusCode, 200);
    assert.equal(purged.json().result.deleted.messages, 1);
    assert.equal(await db.accounts.getAccount(accountId), undefined);
  });

  test('manual account creation refuses a UID while onboarding holds its lease', async () => {
    const accountId = 'api-account-create-busy' satisfies string;
    assert.equal(await db.accounts.acquireAccountLease(accountId, 'onboarding-test-owner', 120), true);
    try {
      const response: LightMyRequestResponse = await app.inject({
        method: 'POST',
        url: '/api/admin/accounts',
        payload: { accountId, profileDir: `/tmp/${accountId}` },
      });
      assert.equal(response.statusCode, 409);
      assert.equal(response.json().code, 'ACCOUNT_BUSY');
      assert.equal(await db.accounts.getAccount(accountId), undefined);
    } finally {
      await db.accounts.releaseAccountLease(accountId, 'onboarding-test-owner');
    }
  });

  test('manual account creation discards a committed purge tombstone before claiming its profile path', async () => {
    const accountId = 'api-account-create-after-crash' satisfies string;
    const profileDir: string = await mkdtemp('/tmp/wg-account-create-after-crash-');
    const staged: Awaited<ReturnType<typeof stageAccountProfileDirectory>> =
      await stageAccountProfileDirectory(profileDir, '/tmp');
    assert.ok(staged);

    const response: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/admin/accounts',
      payload: { accountId, profileDir },
    });
    assert.equal(response.statusCode, 200);
    await assert.rejects(access(staged.stagedDir));
    assert.equal((await db.accounts.getAccount(accountId))?.profileDir, profileDir);
  });

  test('manual account creation enforces direct-child profile paths and resolves concurrent conflicts in the database', async () => {
    const nested: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/admin/accounts',
      payload: { accountId: 'api-profile-nested', profileDir: '/tmp/nested/profile' },
    });
    assert.equal(nested.statusCode, 409);
    assert.equal(nested.json().code, 'PROFILE_PATH_OUTSIDE_ROOT');

    const profileDir: string = `/tmp/api-profile-race-${Date.now()}`;
    const responses: [LightMyRequestResponse, LightMyRequestResponse] = await Promise.all([
      app.inject({
        method: 'POST',
        url: '/api/admin/accounts',
        payload: { accountId: 'api-profile-race-a', profileDir },
      }),
      app.inject({
        method: 'POST',
        url: '/api/admin/accounts',
        payload: { accountId: 'api-profile-race-b', profileDir },
      }),
    ]);
    assert.deepEqual(responses.map((response) => response.statusCode).sort(), [200, 409]);
    assert.equal(
      responses.find((response) => response.statusCode === 409)?.json().code,
      'PROFILE_PATH_CONFLICT',
    );
  });

  test('admin message trash lists, restores and purges deleted messages', async () => {
    const accountId = 'api-trash-account' satisfies string;
    const groupId = 'api-trash-group' satisfies string;
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId,
      profileDir: `/tmp/${accountId}`,
    });
    await db.groups.upsertGroup(accountId, groupId, 'Trash Group');
    for (const messageId of ['api-trash-1', 'api-trash-2']) {
      await db.messages.upsertMessage({ accountId, groupId, messageId, content: messageId, rawJson: {} });
    }
    await db.messages.deleteMessages(accountId, groupId);

    const listed: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: `/api/admin/messages/trash?accountId=${accountId}&groupId=${groupId}`,
    });
    assert.equal(listed.statusCode, 200);
    assert.equal(listed.json().total, 2);
    assert.equal(typeof listed.json().messages[0].deletedAt, 'number');

    const missingTarget: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/admin/messages/trash/restore',
      payload: {},
    });
    assert.equal(missingTarget.statusCode, 400);
    assert.equal(missingTarget.json().code, 'TRASH_TARGET_REQUIRED');

    const restored: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/admin/messages/trash/restore',
      payload: { keys: [{ accountId, groupId, messageId: 'api-trash-1' }] },
    });
    assert.equal(restored.statusCode, 200);
    assert.equal(restored.json().restored, 1);

    const purged: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/admin/messages/trash/purge',
      payload: { accountId, groupId },
    });
    assert.equal(purged.statusCode, 200);
    assert.equal(purged.json().deleted.messages, 1);
  });

  test('history job API supports pause, resume, retry and manual profile sync', async () => {
    const accountId = 'api-job-control-account' satisfies string;
    const groupId = 'api-job-control-group' satisfies string;
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId,
      profileDir: `/tmp/${accountId}`,
    });
    await db.groups.upsertGroup(accountId, groupId, 'Job Control Group');
    const job: HistoryJobRecord = await db.groups.enqueueBackfillJob(accountId, groupId);

    const paused: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: `/api/admin/history/jobs/${job.id}/pause`,
    });
    assert.equal(paused.statusCode, 200);
    assert.equal(paused.json().job.status, 'paused');
    const resumed: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: `/api/admin/history/jobs/${job.id}/resume`,
    });
    assert.equal(resumed.statusCode, 200);
    assert.equal(resumed.json().job.status, 'queued');

    const claimed: Awaited<ReturnType<typeof db.groups.claimDueHistoryJob>> =
      await db.groups.claimDueHistoryJob(accountId, 'api-job-worker');
    assert.ok(claimed);
    await db.groups.failHistoryJob(
      job.id,
      'test failure',
      {},
      { owner: 'api-job-worker', claimGeneration: claimed.claimGeneration },
    );
    const retried: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: `/api/admin/history/jobs/${job.id}/retry`,
    });
    assert.equal(retried.statusCode, 200);
    assert.equal(retried.json().job.retryOfJobId, job.id);

    const profileSync: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: `/api/admin/accounts/${accountId}/groups/${groupId}/profile-sync`,
    });
    assert.equal(profileSync.statusCode, 200);
    assert.equal(profileSync.json().job.jobKind, 'profile-sync');
  });

  test('GET /api/admin/history-jobs marks running jobs paused when their worker heartbeat is stale', async () => {
    const accountId = 'api-acc-paused-job' satisfies string;
    const workerKey = 'cfg-paused-job' satisfies string;
    const groupId = 'api-grp-paused-job' satisfies string;
    const job: Awaited<ReturnType<typeof createUnleasedRunningBackfill>> =
      await createUnleasedRunningBackfill(accountId, workerKey, groupId);
    const now: number = await db.groups.currentEpoch();
    await db.heartbeats.upsertHeartbeat({
      workerKey,
      owner: `${workerKey}-owner`,
      sessionStatus: 'active',
      breakerState: 'closed',
      lastBeatAt: now - 120,
    });

    const res: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: `/api/admin/history-jobs?accountId=${accountId}`,
    });
    assert.equal(res.statusCode, 200);
    const row: Record<string, unknown> | undefined = jsonRows(jsonObject(res).jobs).find(
      (item) => Number(item.id) === job.id,
    );
    assert.ok(row);
    assert.equal(row.status, 'running');
    assert.equal(row.runtimeStatus, 'paused');
    assert.equal(row.workerOnline, false);
    assert.equal(typeof row.updatedAt, 'number');
  });

  test('GET /api/admin/history-jobs marks running jobs paused when their worker heartbeat is missing', async () => {
    const accountId = 'api-acc-missing-worker-job' satisfies string;
    const workerKey = 'cfg-missing-worker-job' satisfies string;
    const job: Awaited<ReturnType<typeof createUnleasedRunningBackfill>> =
      await createUnleasedRunningBackfill(accountId, workerKey, 'api-grp-missing-worker-job');

    const res: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: `/api/admin/history-jobs?accountId=${accountId}`,
    });
    assert.equal(res.statusCode, 200);
    const row: Record<string, unknown> | undefined = jsonRows(jsonObject(res).jobs).find(
      (item) => Number(item.id) === job.id,
    );
    assert.ok(row);
    assert.equal(row.status, 'running');
    assert.equal(row.runtimeStatus, 'paused');
    assert.equal(row.workerOnline, false);
  });

  test('v1 message window and jump replace legacy message routes', async () => {
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId: 'api-acc-window',
      profileDir: '/tmp/api-acc-window',
    });
    await db.groups.upsertGroup('api-acc-window', 'api-grp-window', 'API Window Group');
    await db.messages.upsertMessage({
      accountId: 'api-acc-window',
      groupId: 'api-grp-window',
      messageId: 'api-msg-window',
      messageTime: 1783209600,
      senderUid: 'api-user-window',
      senderName: 'API User Window',
      content: 'window message',
      rawJson: {},
    });

    const params = 'accountId=api-acc-window&groupId=api-grp-window' satisfies string;
    const windowRes: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: `/api/v1/messages/window?${params}&limit=5`,
    });
    assert.equal(windowRes.statusCode, 200);
    assert.equal(windowRes.json().messages[0].messageId, 'api-msg-window');

    const jumpRes: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: `/api/v1/messages/jump?${params}&from=2026-07-05&to=2026-07-05`,
    });
    assert.equal(jumpRes.statusCode, 200);
    assert.equal(jumpRes.json().messageId, 'api-msg-window');

    const legacyRes: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: `/api/messages/window?${params}&limit=5`,
    });
    assert.equal(legacyRes.statusCode, 404);
  });

  test('message windows do not silently skip null-time messages', async () => {
    const accountId = 'api-null-time-account' satisfies string;
    const groupId = 'api-null-time-group' satisfies string;
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId,
      profileDir: `/tmp/${accountId}`,
    });
    await db.groups.upsertGroup(accountId, groupId, 'Null time group');
    for (const [messageId, messageTime] of [
      ['1', undefined],
      ['2', undefined],
      ['3', 10],
    ] as const) {
      await db.messages.upsertMessage({
        accountId,
        groupId,
        messageId,
        messageTime,
        content: messageId,
        rawJson: {},
      });
    }

    const before: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: `/api/v1/messages/window?accountId=${accountId}&groupId=${groupId}&beforeMessageId=3&limit=10`,
    });
    assert.equal(before.statusCode, 200);
    assert.deepEqual(
      before.json().messages.map((row: Record<string, unknown>) => row.messageId),
      ['1', '2'],
    );

    const after: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: `/api/v1/messages/window?accountId=${accountId}&groupId=${groupId}&afterMessageId=1&limit=10`,
    });
    assert.equal(after.statusCode, 200);
    assert.deepEqual(
      after.json().messages.map((row: Record<string, unknown>) => row.messageId),
      ['2', '3'],
    );
  });

  test('v1 query helpers expose coverage, sender messages and timeline', async () => {
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId: 'api-acc-query',
      profileDir: '/tmp/api-acc-query',
    });
    await db.groups.upsertGroup('api-acc-query', 'api-grp-query', 'API Query Group');
    await db.messages.upsertMessage({
      accountId: 'api-acc-query',
      groupId: 'api-grp-query',
      messageId: 'api-msg-query-1',
      messageTime: 1783209600,
      senderUid: 'api-sender-1',
      senderName: 'API Sender 1',
      content: 'alpha deploy question',
      rawJson: {},
    });
    await db.messages.upsertMessage({
      accountId: 'api-acc-query',
      groupId: 'api-grp-query',
      messageId: 'api-msg-query-2',
      messageTime: 1783296000,
      senderUid: 'api-sender-2',
      senderName: 'API Sender 2',
      content: 'beta operations note',
      rawJson: {},
    });

    const groupsRes: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: '/api/v1/groups?accountId=api-acc-query',
    });
    assert.equal(groupsRes.statusCode, 200);
    const group: Record<string, unknown> | undefined = jsonRows(jsonObject(groupsRes).groups).find(
      (row) => row.groupId === 'api-grp-query',
    );
    assert.ok(group);
    assert.equal(group.hasOpenGap, false);
    assert.equal(group.openGapCount, 0);
    assert.equal(Number(group.messageCount), 2);
    assert.equal(Number(group.firstMessageTime), 1783209600);
    assert.equal(Number(group.lastMessageTime), 1783296000);

    const originalDateNow: () => number = Date.now;
    try {
      await db.groups.updateState('api-acc-query', 'api-grp-query', { touchLastPollAt: true });
      Date.now = () => originalDateNow() + 8 * 60 * 60 * 1000;
      const activeGroupsRes: LightMyRequestResponse = await app.inject({
        method: 'GET',
        url: '/api/v1/groups?accountId=api-acc-query',
      });
      assert.equal(activeGroupsRes.statusCode, 200);
      const activeGroup: Record<string, unknown> | undefined = jsonRows(
        jsonObject(activeGroupsRes).groups,
      ).find((row) => row.groupId === 'api-grp-query');
      assert.ok(activeGroup);
      assert.equal(activeGroup.active, true);
    } finally {
      Date.now = originalDateNow;
    }

    const senderRes: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: '/api/v1/messages?accountId=api-acc-query&groupId=api-grp-query&senderUid=api-sender-1&limit=10',
    });
    assert.equal(senderRes.statusCode, 200);
    assert.deepEqual(
      senderRes.json().messages.map((message: Record<string, unknown>) => message.messageId),
      ['api-msg-query-1'],
    );

    const firstPage: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: '/api/v1/messages?accountId=api-acc-query&groupId=api-grp-query&limit=1&order=asc',
    });
    assert.equal(firstPage.statusCode, 200);
    assert.deepEqual(
      firstPage.json().messages.map((message: Record<string, unknown>) => message.messageId),
      ['api-msg-query-1'],
    );
    assert.equal(typeof firstPage.json().nextCursor, 'string');

    const secondPage: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: `/api/v1/messages?accountId=api-acc-query&groupId=api-grp-query&limit=1&order=asc&cursor=${encodeURIComponent(firstPage.json().nextCursor)}`,
    });
    assert.equal(secondPage.statusCode, 200);
    assert.deepEqual(
      secondPage.json().messages.map((message: Record<string, unknown>) => message.messageId),
      ['api-msg-query-2'],
    );
    assert.equal(secondPage.json().nextCursor, null);

    const timelineRes: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: '/api/v1/messages/timeline?accountId=api-acc-query&groupId=api-grp-query&q=alpha&from=2026-07-05&to=2026-07-05',
    });
    assert.equal(timelineRes.statusCode, 200);
    assert.deepEqual(timelineRes.json().buckets, [{ label: '2026-07-05', count: 1 }]);

    const statusRes: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: '/api/v1/crawl-status',
    });
    assert.equal(statusRes.statusCode, 404);
  });

  test('GET /api/admin/export?format=json returns JSON', async () => {
    const res: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: '/api/admin/export?accountId=a&groupId=g&format=json',
    });
    assert.equal(res.statusCode, 200);
    assert.match(res.headers['content-type'] as string, /application\/json/);
    assert.ok(Array.isArray(JSON.parse(res.body)));
  });

  test('POST export job returns immediately and serves its finished file', async () => {
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId: 'async-export-account',
      profileDir: '/tmp/async-export-account',
    });
    await db.groups.upsertGroup('async-export-account', 'async-export-group', 'Async export');
    const submitted: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/admin/export/jobs/messages',
      payload: { accountId: 'async-export-account', groupId: 'async-export-group', format: 'json' },
    });
    assert.equal(submitted.statusCode, 202);
    const id = submitted.json().job.id as string;
    let job: { status: string; expiresAt: number | null } | undefined;
    for (let attempt: number = 0; attempt < 50; attempt++) {
      const listed: LightMyRequestResponse = await app.inject({
        method: 'GET',
        url: '/api/admin/export/jobs',
      });
      assert.equal(listed.statusCode, 200);
      job = listed.json().jobs.find((item: { id: string }) => item.id === id);
      if (job?.status === 'ready') break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(job?.status, 'ready');
    assert.equal(typeof job.expiresAt, 'number');
    const downloaded: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: `/api/admin/export/jobs/${id}/download`,
    });
    assert.equal(downloaded.statusCode, 200);
    assert.match(downloaded.headers['content-disposition'] as string, /attachment/);
    assert.ok(Array.isArray(JSON.parse(downloaded.body)));
    const unauthenticated: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: `/api/admin/export/jobs/${id}/download`,
      headers: { 'x-test-no-auto-auth': '1' },
    });
    assert.equal(unauthenticated.statusCode, 401);
  });

  test('AI exports reuse the admin queue and files, enforce owner/scopes, and disclose truncation', async () => {
    const accountId = 'ai-export-account' satisfies string;
    const groupId = 'ai-export-group' satisfies string;
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId,
      profileDir: '/tmp/ai-export-account',
    });
    await db.groups.upsertGroup(accountId, groupId, 'AI exports');
    for (const [messageId, senderUid, content] of [
      ['1', 'export-alice', '=SUM(1,2)'],
      ['2', 'export-bob', 'second message'],
    ] as const) {
      await db.messages.upsertMessage({
        accountId,
        groupId,
        messageId,
        messageTime: 1751328000,
        senderUid,
        senderName: senderUid,
        content,
        rawJson: {},
      });
    }
    const readonlyToken: string = generateApiToken();
    await db.apiTokens.create({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      name: 'export read',
      tokenHash: hashApiToken(readonlyToken),
      prefix: apiTokenPrefix(readonlyToken),
      scopes: ['api:read'],
    });
    const readonlyHeaders: { authorization: string } = { authorization: `Bearer ${readonlyToken}` };
    const denied: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/v1/exports/messages',
      headers: readonlyHeaders,
      payload: { accountId, groupId, format: 'csv' },
    });
    assert.equal(denied.statusCode, 403);
    const other: Awaited<ReturnType<typeof db.auth.register>> = await db.auth.register({
      username: 'export-other-user',
      passwordHash: 'test-only-hash',
      registrationEnabled: true,
    });
    const otherToken: string = generateApiToken();
    await db.apiTokens.create({
      ownerUserId: other.id,
      name: 'export foreign',
      tokenHash: hashApiToken(otherToken),
      prefix: apiTokenPrefix(otherToken),
      scopes: ['api:read', 'api:write'],
    });
    const otherHeaders: { authorization: string } = { authorization: `Bearer ${otherToken}` };
    const foreignCreate: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/v1/exports/messages',
      headers: otherHeaders,
      payload: { accountId, groupId, format: 'json' },
    });
    assert.equal(foreignCreate.statusCode, 404);
    const submitted: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/v1/exports/messages',
      payload: { accountId, groupId, format: 'json', limit: 1, order: 'desc' },
    });
    assert.equal(submitted.statusCode, 202, submitted.body);
    const id: string = submitted.json().job.id;
    let ready: ExportJob | undefined;
    for (let attempt: number = 0; attempt < 100; attempt++) {
      const status: LightMyRequestResponse = await app.inject({
        method: 'GET',
        url: `/api/v1/exports/${id}`,
        headers: readonlyHeaders,
      });
      assert.equal(status.statusCode, 200);
      ready = status.json<{ job: ExportJob }>().job;
      if (ready.status === 'ready' || ready.status === 'failed') break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(ready!.status, 'ready');
    assert.deepEqual(ready!.result, { messageCount: 1, rowLimit: 1, truncated: true });
    const uiList: { jobs: ExportJob[] } = (
      await app.inject({ method: 'GET', url: '/api/admin/export/jobs' })
    ).json();
    assert.ok(uiList.jobs.some((job: { id: string }) => job.id === id));
    const fromApi: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: `/api/v1/exports/${id}/download`,
      headers: readonlyHeaders,
    });
    const fromUi: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: `/api/admin/export/jobs/${id}/download`,
    });
    assert.equal(fromApi.statusCode, 200);
    assert.equal(fromApi.body, fromUi.body, 'UI and API serve the exact same persisted file');
    assert.equal(
      JSON.parse(fromApi.body)[0].messageId,
      '2',
      'latest-N export selects newest records before applying the limit',
    );
    assert.equal(Buffer.byteLength(fromApi.body), ready!.size);
    assert.match(String(fromApi.headers['content-disposition']), /attachment/);
    assert.equal(fromApi.headers['cache-control'], 'private, no-store');
    for (const suffix of ['', '/download']) {
      const foreignRead: LightMyRequestResponse = await app.inject({
        method: 'GET',
        url: `/api/v1/exports/${id}${suffix}`,
        headers: otherHeaders,
      });
      assert.equal(foreignRead.statusCode, 404);
    }
    const foreignList: { jobs: ExportJob[] } = (
      await app.inject({ method: 'GET', url: '/api/v1/exports', headers: otherHeaders })
    ).json();
    assert.equal(foreignList.jobs.length, 0);
    const badDates: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/v1/exports/messages',
      payload: { accountId, groupId, from: '2026-11-10', to: '2026-11-04' },
    });
    assert.equal(badDates.statusCode, 400);
    assert.equal(badDates.json().code, 'INVALID_RANGE');
    const invalidId: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/v1/exports/messages',
      payload: { accountId, groupId, senderUid: ' ' },
    });
    assert.equal(invalidId.statusCode, 400);
    const unknownQuery: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: `/api/v1/exports/${id}?unexpected=1`,
    });
    assert.equal(unknownQuery.statusCode, 400);
    const failed: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/v1/exports/user',
      payload: { accountId, groupId, senderUid: 'no-such-export-sender', format: 'zip' },
    });
    assert.equal(failed.statusCode, 202);
    const failedId: string = failed.json().job.id;
    let failedJob: ExportJob | undefined;
    for (let attempt: number = 0; attempt < 100; attempt++) {
      failedJob = (await app.inject({ method: 'GET', url: `/api/v1/exports/${failedId}` })).json<{
        job: ExportJob;
      }>().job;
      if (failedJob.status === 'failed') break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(failedJob!.status, 'failed');
    assert.equal(failedJob!.errorCode, 'NO_MESSAGES');
    assert.equal(
      (await app.inject({ method: 'GET', url: `/api/v1/exports/${failedId}/download` })).statusCode,
      409,
    );
  });

  test('removed word-cloud and answer PDF endpoints are absent from routing and discovery', async () => {
    const paths: string[] = [
      '/api/v1/analytics/wordcloud',
      '/api/ui/analytics/wordcloud',
      '/api/admin/stats/wordcloud',
      '/api/admin/ai-jobs/12345678-1234-1234-1234-123456789abc/export-pdf',
    ];
    for (const url of paths) {
      assert.equal((await app.inject({ method: 'GET', url })).statusCode, 404, url);
      assert.equal(app.hasRoute({ method: 'GET', url }), false, url);
    }
    assert.equal(publishedOperations(app).has('getWordCloud'), false);
  });

  test('external export creation rejects PDF', async () => {
    const response: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/v1/exports/user',
      payload: { accountId: 'a', groupId: 'g', senderUid: 'u', format: 'pdf' },
    });
    assert.equal(response.statusCode, 400);
  });

  test('all four supported formats are available through the shared export service', async () => {
    const accountId = 'export-formats-account' satisfies string,
      groupId = 'formats-g' satisfies string,
      senderUid = 'formats-user' satisfies string;
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId,
      profileDir: '/tmp/export-formats-account',
    });
    await db.groups.upsertGroup(accountId, groupId, 'Formats');
    await db.messages.upsertMessage({
      accountId,
      groupId,
      messageId: 'f1',
      messageTime: 1751328000,
      senderUid,
      senderName: 'Formats User',
      content: 'Export text only',
      rawJson: {},
    });
    const service: ExportService = context.exportService!;
    const previousPublicDir: string = context.publicDir;
    context.publicDir = process.cwd() + '/frontend/public';
    try {
      for (const format of ['csv', 'xlsx', 'json', 'zip'] as const) {
        const job: ExportJob =
          format === 'zip'
            ? await service.createUser(BOOTSTRAP_OWNER_ID, { accountId, groupId, senderUid, format })
            : await service.createMessages(BOOTSTRAP_OWNER_ID, { accountId, groupId, senderUid, format });
        let ready: ExportJob | null | undefined;
        for (let attempt: number = 0; attempt < 200; attempt++) {
          ready = await service.get(job.id, BOOTSTRAP_OWNER_ID);
          if (ready?.status === 'ready' || ready?.status === 'failed') break;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        assert.equal(ready?.status, 'ready', `${format}: ${ready?.errorCode}`);
        assert.equal(ready?.result?.messageCount, 1);
        assert.equal(ready?.result?.truncated, false);
        const download: LightMyRequestResponse = await app.inject({
          method: 'GET',
          url: `/api/v1/exports/${job.id}/download`,
        });
        assert.equal(download.statusCode, 200);
        assert.ok(download.rawPayload.length > 0);
        assert.ok(ready?.filename?.endsWith(`.${format}`));
        if (format === 'zip' || format === 'xlsx')
          assert.equal(download.rawPayload.subarray(0, 2).toString(), 'PK');
      }
    } finally {
      context.publicDir = previousPublicDir;
    }
  });

  test('GET /api/admin/export filters message content by keyword', async () => {
    const accountId = 'api-export-keyword-account' satisfies string;
    const groupId = 'api-export-keyword-group' satisfies string;
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId,
      profileDir: `/tmp/${accountId}`,
    });
    await db.groups.upsertGroup(accountId, groupId, 'Keyword export group');
    await db.messages.upsertMessage({
      accountId,
      groupId,
      messageId: '1',
      messageTime: 100,
      senderUid: 'sender-1',
      content: 'contains needle',
      rawJson: {},
    });
    await db.messages.upsertMessage({
      accountId,
      groupId,
      messageId: '2',
      messageTime: 101,
      senderUid: 'sender-2',
      content: 'does not match',
      rawJson: {},
    });

    const filtered: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: `/api/admin/export?accountId=${accountId}&groupId=${groupId}&keyword=needle&format=json`,
    });
    assert.equal(filtered.statusCode, 200);
    assert.deepEqual(
      JSON.parse(filtered.body).map((row: { messageId: string }) => row.messageId),
      ['1'],
    );
    assert.match(filtered.headers['content-disposition'] as string, /keyword_needle/);

    for (const blankKeyword of ['%20', '%2C', '%00']) {
      const blank: LightMyRequestResponse = await app.inject({
        method: 'GET',
        url: `/api/admin/export?accountId=${accountId}&groupId=${groupId}&keyword=${blankKeyword}&format=json`,
      });
      assert.equal(blank.statusCode, 400);
      assert.equal(blank.json().code, 'INVALID_KEYWORD');
    }
  });

  test('v1 date-filtered routes reject invalid calendar dates and reversed ranges', async () => {
    const invalidRequests: string[] = [
      '/api/v1/messages?from=2026-02-31',
      '/api/v1/messages/jump?accountId=a&groupId=g&from=2026-02-31&to=2026-03-01',
      '/api/v1/messages/timeline?from=2026-13-01',
    ];
    for (const url of invalidRequests) {
      const response: LightMyRequestResponse = await app.inject({ method: 'GET', url });
      assert.equal(response.statusCode, 400, url);
      assert.equal(response.json().code, 'INVALID_DATE', url);
    }

    const reversed: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: '/api/v1/messages?from=2026-07-10&to=2026-07-01',
    });
    assert.equal(reversed.statusCode, 400);
    assert.equal(reversed.json().code, 'INVALID_RANGE');
  });

  test('admin date filters reject invalid dates instead of dropping the filter', async () => {
    for (const url of ['/api/admin/export?accountId=a&groupId=g&from=2026-02-31']) {
      const response: LightMyRequestResponse = await app.inject({ method: 'GET', url });
      assert.equal(response.statusCode, 400, url);
      assert.equal(response.json().code, 'INVALID_DATE', url);
    }
  });

  test('timeline and keyword buckets use the configured application timezone', async () => {
    const accountId = 'api-timezone-account' satisfies string;
    const groupId = 'api-timezone-group' satisfies string;
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId,
      profileDir: `/tmp/${accountId}`,
    });
    await db.groups.upsertGroup(accountId, groupId, 'Timezone Group');
    await db.messages.upsertMessage({
      accountId,
      groupId,
      messageId: 'api-timezone-message',
      // 2026-07-05 00:30 Asia/Shanghai, but still 2026-07-04 in UTC.
      messageTime: Date.parse('2026-07-04T16:30:00Z') / 1000,
      senderUid: 'api-timezone-user',
      content: 'timezone-boundary-keyword',
      rawJson: {},
    });

    const timeline: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: `/api/v1/messages/timeline?accountId=${accountId}&groupId=${groupId}&from=2026-07-05&to=2026-07-05&period=daily`,
    });
    assert.equal(timeline.statusCode, 200);
    assert.deepEqual(timeline.json().buckets, [{ label: '2026-07-05', count: 1 }]);

    const keywords: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: `/api/v1/analytics/keyword-stats?accountId=${accountId}&groupId=${groupId}&keyword=timezone-boundary-keyword&period=daily`,
    });
    assert.equal(keywords.statusCode, 200);
    assert.deepEqual(keywords.json().buckets, [{ label: '2026-07-05', count: 1 }]);
  });

  test('GET /api/v1/users rejects groupId without its accountId scope', async () => {
    const response: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: '/api/v1/users?groupId=group-without-account',
    });
    assert.equal(response.statusCode, 400);
    assert.equal(response.json().code, 'ACCOUNT_ID_REQUIRED');
    assert.equal(
      response.json().ok,
      undefined,
      'error responses must match the public {code,error} envelope',
    );
  });

  test('group-member total counts only profiles that the endpoint can return', async () => {
    const accountId = 'api-member-total-account' satisfies string;
    const groupId = 'api-member-total-group' satisfies string;
    const profiledUid = 'api-member-profiled' satisfies string;
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId,
      profileDir: `/tmp/${accountId}`,
    });
    await db.groups.upsertGroup(accountId, groupId, 'Member Total Group');
    await db.users.upsertGroupMember(accountId, groupId, profiledUid);
    await db.users.upsertGroupMember(accountId, groupId, 'api-member-not-yet-scraped');
    await db.users.upsertUserProfile({ uid: profiledUid, screenName: 'Profiled Member' });

    const response: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: `/api/v1/accounts/${accountId}/groups/${groupId}/members?limit=1&offset=0`,
    });
    assert.equal(response.statusCode, 200);
    assert.equal(response.json().members.length, 1);
    assert.equal(response.json().members[0]?.uid, profiledUid);
    assert.equal(response.json().total, 1);
  });

  test('v1 path identifiers are decoded exactly once', async () => {
    const user: LightMyRequestResponse = await app.inject({ method: 'GET', url: '/api/v1/users/%25' });
    assert.equal(user.statusCode, 404);
    assert.equal(user.json().code, 'USER_NOT_FOUND');

    const members: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: '/api/v1/accounts/%25/groups/%25/members',
    });
    assert.equal(members.statusCode, 200);
    assert.deepEqual(members.json(), { members: [], total: 0 });
  });

  test('admin path identifiers are decoded exactly once', async () => {
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId: '%',
      profileDir: '/tmp/api-percent-account',
    });
    await db.groups.upsertGroup('%', '%', 'Percent group');
    await db.messages.upsertMessage({
      accountId: '%',
      groupId: '%',
      messageId: 'percent-message',
      messageTime: 100,
      rawJson: {},
    });

    const account: LightMyRequestResponse = await app.inject({
      method: 'PATCH',
      url: '/api/admin/accounts/%25',
      payload: { label: 'Percent account' },
    });
    assert.equal(account.statusCode, 200);
    assert.equal(account.json().account.accountId, '%');
    assert.equal(account.json().account.label, 'Percent account');

    const group: LightMyRequestResponse = await app.inject({
      method: 'PATCH',
      url: '/api/admin/accounts/%25/groups/%25',
      payload: { tracked: true },
    });
    assert.equal(group.statusCode, 200);

    const deleted: LightMyRequestResponse = await app.inject({
      method: 'DELETE',
      url: '/api/admin/accounts/%25/messages?groupId=%25',
    });
    assert.equal(deleted.statusCode, 200);
    assert.equal(deleted.json().deleted, 1);
  });

  test('all account-scoped AI queries reject groupId without accountId', async () => {
    const requests: string[] = [
      '/api/v1/messages?groupId=g',
      '/api/v1/messages/timeline?groupId=g',
      '/api/v1/analytics/keyword-stats?groupId=g&keyword=x',
    ];
    for (const url of requests) {
      const response: LightMyRequestResponse = await app.inject({ method: 'GET', url });
      assert.equal(response.statusCode, 400, url);
      assert.equal(response.json().code, 'ACCOUNT_ID_REQUIRED', url);
      assert.equal(response.json().ok, undefined, url);
    }
  });

  test('v1 query routes reject ambiguous or empty filters instead of silently broadening them', async () => {
    const blankKeyword: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: '/api/v1/analytics/keyword-stats?keyword=%20',
    });
    assert.equal(blankKeyword.statusCode, 400);
    assert.equal(blankKeyword.json().code, 'INVALID_KEYWORD');

    for (const url of ['/api/v1/messages?q=%20', '/api/v1/messages/timeline?q=%20']) {
      const blankSearch: LightMyRequestResponse = await app.inject({ method: 'GET', url });
      assert.equal(blankSearch.statusCode, 400, url);
      assert.equal(blankSearch.json().code, 'INVALID_SEARCH', url);
    }

    for (const url of ['/api/v1/messages?q=foo%20OR', '/api/v1/messages/timeline?q=%28foo']) {
      const invalidSearch: LightMyRequestResponse = await app.inject({ method: 'GET', url });
      assert.equal(invalidSearch.statusCode, 400, url);
      assert.equal(invalidSearch.json().code, 'INVALID_SEARCH', url);
    }

    const ambiguousWindow: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: '/api/v1/messages/window?accountId=a&groupId=g&beforeMessageId=m1&afterMessageId=m2',
    });
    assert.equal(ambiguousWindow.statusCode, 400);
    assert.equal(ambiguousWindow.json().code, 'AMBIGUOUS_CURSOR');

    for (const url of [
      '/api/v1/messages?cursor=',
      '/api/v1/messages?senderUid=',
      '/api/v1/messages?accountId=%20',
      '/api/v1/messages?accountId=..',
      '/api/v1/messages?senderUid=%20',
      '/api/v1/groups?accountId=%20',
      '/api/v1/groups?accountId=.',
      '/api/v1/users?accountId=%20',
      '/api/v1/messages/window?accountId=a&groupId=g&beforeMessageId=',
      '/api/v1/messages/window?accountId=a&groupId=g&afterMessageId=',
      '/api/v1/messages/window?accountId=a&groupId=g&senderUid=',
      '/api/v1/messages/window?accountId=a&groupId=g&senderUid=%20',
    ]) {
      const blankFilter: LightMyRequestResponse = await app.inject({ method: 'GET', url });
      assert.equal(blankFilter.statusCode, 400, url);
      assert.equal(blankFilter.json().code, 'INVALID_REQUEST', url);
    }

    const missingContext: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: '/api/v1/messages/context?accountId=a&groupId=g&messageId=does-not-exist',
    });
    assert.equal(missingContext.statusCode, 404);
    assert.equal(missingContext.json().code, 'MESSAGE_NOT_FOUND');
  });

  test('AI query strings reject control characters before reaching PostgreSQL', async () => {
    for (const url of [
      '/api/v1/groups?accountId=%00',
      '/api/v1/messages?q=%00',
      '/api/v1/analytics/keyword-stats?keyword=%00',
    ]) {
      const response: LightMyRequestResponse = await app.inject({ method: 'GET', url });
      assert.equal(response.statusCode, 400, url);
      assert.equal(response.json().code, 'INVALID_REQUEST', url);
      assert.doesNotMatch(response.body, /select |Failed query/i, url);
    }
  });

  test('AI offsets reject values outside the database integer boundary', async () => {
    const unsafeOffset = '999999999999999999999999' satisfies string;
    for (const url of [
      `/api/v1/users?offset=${unsafeOffset}`,
      `/api/v1/analytics/user-messages?accountId=offset-account&offset=${unsafeOffset}`,
    ]) {
      const response: LightMyRequestResponse = await app.inject({ method: 'GET', url });
      assert.equal(response.statusCode, 400, url);
      assert.equal(response.json().code, 'INVALID_REQUEST', url);
    }
  });

  test('AI routes reject unknown query fields instead of silently broadening a query', async () => {
    for (const url of [
      '/api/v1/messages?accountID=typo',
      '/api/v1/analytics/stats?unexpected=1',
      '/api/v1/users?groupID=typo',
    ]) {
      const response: LightMyRequestResponse = await app.inject({ method: 'GET', url });
      assert.equal(response.statusCode, 400, url);
      assert.equal(response.json().code, 'INVALID_REQUEST', url);
    }
  });

  test('admin query routes reject unknown or blank fields instead of broadening operations', async () => {
    for (const url of [
      '/api/admin/stats?unexpected=1',
      '/api/admin/stats/users?accountID=typo',
      '/api/admin/stats/timeseries?perod=daily',
      '/api/admin/stats/keyword?keyword=x&groupID=typo',
      '/api/admin/export?accountId=a&groupId=g&formt=json',
      '/api/admin/stats/overview?platfrom=telegram',
      '/api/admin/stats/by-chat?chatID=1',
      '/api/admin/stats/by-rule?channelId=',
      '/api/admin/stats/by-keyword?chatId=',
      '/api/admin/history-jobs?accountID=typo',
      '/api/admin/channels?platfrom=telegram',
      '/api/admin/targets?channelId=',
      '/api/admin/whitelist?level=not-a-level',
      '/api/admin/rules?enabled=maybe',
      '/api/admin/rules/1/hits?limit=',
      '/api/admin/push-jobs?limt=20',
      '/api/admin/activity-logs?from=not-an-integer',
      '/api/admin/activity-logs?chatId=',
    ]) {
      const response: LightMyRequestResponse = await app.inject({ method: 'GET', url });
      assert.equal(response.statusCode, 400, url);
      assert.equal(response.json().code, 'INVALID_REQUEST', url);
    }
    for (const url of [
      '/api/admin/accounts/a/messages?groupID=typo',
      '/api/admin/accounts/a/messages?groupId=',
    ]) {
      const response: LightMyRequestResponse = await app.inject({ method: 'DELETE', url });
      assert.equal(response.statusCode, 400, url);
      assert.equal(response.json().code, 'INVALID_REQUEST', url);
    }
  });

  test('admin notification stats reject reversed epoch ranges', async () => {
    const response: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: '/api/admin/stats/overview?from=2&to=1',
    });
    assert.equal(response.statusCode, 400);
    assert.equal(response.json().code, 'INVALID_RANGE');
  });

  test('admin user stats require accountId when groupId is supplied', async () => {
    const response: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: '/api/admin/stats/users?groupId=group-without-account',
    });
    assert.equal(response.statusCode, 400);
    assert.equal(response.json().code, 'ACCOUNT_ID_REQUIRED');
    assert.equal(response.json().ok, undefined);
  });

  test('admin user stats returns every sender and aggregates account-wide rows', async () => {
    const accountId = 'api-admin-user-stats' satisfies string;
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId,
      profileDir: `/tmp/${accountId}`,
    });
    await db.groups.upsertGroup(accountId, 'admin-stats-g1', 'Admin Stats One');
    await db.groups.upsertGroup(accountId, 'admin-stats-g2', 'Admin Stats Two');
    for (let i: number = 1; i <= 200; i += 1) {
      await db.messages.upsertMessage({
        accountId,
        groupId: 'admin-stats-g1',
        messageId: `admin-stats-${i}`,
        messageTime: 1000 + i,
        senderUid: `sender-${i}`,
        senderName: `Sender ${i}`,
        content: `message ${i}`,
        rawJson: {},
      });
    }
    await db.messages.upsertMessage({
      accountId,
      groupId: 'admin-stats-g1',
      messageId: 'admin-stats-shared-1',
      messageTime: 2000,
      senderUid: 'shared-sender',
      senderName: 'Shared Sender',
      content: 'one',
      rawJson: {},
    });
    await db.messages.upsertMessage({
      accountId,
      groupId: 'admin-stats-g2',
      messageId: 'admin-stats-shared-2',
      messageTime: 3000,
      senderUid: 'shared-sender',
      senderName: 'Shared Sender',
      content: 'two',
      rawJson: {},
    });

    const accountWide: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: `/api/admin/stats/users?accountId=${accountId}`,
    });
    assert.equal(accountWide.statusCode, 200);
    const accountUsers = accountWide.json().users as Array<Record<string, unknown>>;
    assert.equal(accountUsers.length, 201);
    assert.deepEqual(
      accountUsers.find((row) => row.uid === 'shared-sender'),
      {
        uid: 'shared-sender',
        screenName: 'Shared Sender',
        msgCount: 2,
        lastMessageTime: 3000,
      },
    );

    const group: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: `/api/admin/stats/users?accountId=${accountId}&groupId=admin-stats-g1`,
    });
    assert.equal(group.statusCode, 200);
    const groupUser: Record<string, unknown> | undefined = (
      group.json().users as Array<Record<string, unknown>>
    ).find((row) => row.uid === 'shared-sender');
    assert.deepEqual(groupUser, {
      uid: 'shared-sender',
      screenName: 'Shared Sender',
      msgCount: 1,
      lastMessageTime: 2000,
    });
  });

  test('GET /api/v1/analytics/user-messages exposes deterministic pagination', async () => {
    const accountId = 'api-acc-user-page' satisfies string;
    const groupId = 'api-grp-user-page' satisfies string;
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId,
      profileDir: `/tmp/${accountId}`,
    });
    await db.groups.upsertGroup(accountId, groupId, 'User Page Group');
    for (let i: number = 1; i <= 3; i += 1) {
      await db.messages.upsertMessage({
        accountId,
        groupId,
        messageId: `api-user-page-${i}`,
        messageTime: 100 + i,
        senderUid: `api-user-page-sender-${i}`,
        senderName: `Sender ${i}`,
        content: `message ${i}`,
        rawJson: {},
      });
    }

    const first: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: `/api/v1/analytics/user-messages?accountId=${accountId}&groupId=${groupId}&limit=2&offset=0`,
    });
    assert.equal(first.statusCode, 200);
    assert.equal(first.json().users.length, 2);
    assert.equal(first.json().nextOffset, 2);

    const second: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: `/api/v1/analytics/user-messages?accountId=${accountId}&groupId=${groupId}&limit=2&offset=2`,
    });
    assert.equal(second.statusCode, 200);
    assert.equal(second.json().users.length, 1);
    assert.equal(second.json().nextOffset, null);
  });

  test('export responses disclose truncation metadata', async () => {
    const accountId = 'api-acc-truncation' satisfies string;
    const groupId = 'api-grp-truncation' satisfies string;
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId,
      profileDir: `/tmp/${accountId}`,
    });
    await db.groups.upsertGroup(accountId, groupId, 'Truncation Group');
    for (let i: number = 1; i <= 2; i += 1) {
      await db.messages.upsertMessage({
        accountId,
        groupId,
        messageId: `api-truncation-${i}`,
        messageTime: 200 + i,
        senderUid: 'api-truncation-user',
        content: `alpha beta ${i}`,
        rawJson: {},
      });
    }

    const exported: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: `/api/admin/export?accountId=${accountId}&groupId=${groupId}&format=json&limit=1`,
    });
    assert.equal(exported.statusCode, 200);
    assert.equal(exported.headers['x-result-count'], '1');
    assert.equal(exported.headers['x-result-limit'], '1');
    assert.equal(exported.headers['x-result-truncated'], 'true');
    assert.equal(JSON.parse(exported.body).length, 1);
  });

  test('date-bounded sender ranking and literal keyword counts share strict calendar and deletion filters', async () => {
    const accountId = 'api-range-ranking' satisfies string;
    const groupId = 'range-g' satisfies string;
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId,
      profileDir: '/tmp/range-ranking',
    });
    await db.groups.upsertGroup(accountId, groupId, 'Range ranking');
    const before: number = Date.parse('2026-11-03T23:59:59+08:00') / 1000;
    const start: number = Date.parse('2026-11-04T00:00:00+08:00') / 1000;
    const end: number = Date.parse('2026-11-10T23:59:59+08:00') / 1000;
    for (let i: number = 0; i < 4; i++)
      await db.messages.upsertMessage({
        accountId,
        groupId,
        messageId: `old-a-${i}`,
        messageTime: before,
        senderUid: 'range-a',
        senderName: 'Alice',
        content: '美股 old',
        rawJson: {},
      });
    for (const [messageId, messageTime, senderUid, senderName, content] of [
      ['in-a', start, 'range-a', 'Alice', '美股 current'],
      ['in-b1', start, 'range-b', 'Bob', 'current one'],
      ['in-b2', end, 'range-b', 'Bob', 'current two'],
      ['anonymous', start, '', '', 'anonymous'],
    ] as const)
      await db.messages.upsertMessage({
        accountId,
        groupId,
        messageId,
        messageTime,
        senderUid,
        senderName,
        content,
        rawJson: {},
      });
    const scope: 'accountId=api-range-ranking&groupId=range-g' = `accountId=${accountId}&groupId=${groupId}`;
    const range = 'from=2026-11-04&to=2026-11-10' satisfies string;
    const first: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: `/api/v1/analytics/user-messages?${scope}&${range}&limit=1`,
    });
    assert.equal(first.statusCode, 200, first.body);
    assert.equal(first.json().users[0].uid, 'range-b');
    assert.equal(first.json().users[0].msgCount, 2);
    assert.equal(first.json().nextOffset, 1);
    const last: { users: { uid: string; msgCount: number }[]; nextOffset: number | null } = (
      await app.inject({
        method: 'GET',
        url: `/api/v1/analytics/user-messages?${scope}&${range}&limit=1&offset=1`,
      })
    ).json();
    assert.equal(last.users[0].uid, 'range-a');
    assert.equal(last.users[0].msgCount, 1);
    assert.equal(last.nextOffset, null);
    const full: { users: { uid: string; msgCount: number }[]; nextOffset: number | null } = (
      await app.inject({ method: 'GET', url: `/api/v1/analytics/user-messages?${scope}&limit=1` })
    ).json();
    assert.equal(full.users[0].uid, 'range-a');
    assert.equal(full.users[0].msgCount, 5);
    const keyword: { buckets: { count: number }[] } = (
      await app.inject({
        method: 'GET',
        url: `/api/v1/analytics/keyword-stats?${scope}&${range}&keyword=${encodeURIComponent('美股')}`,
      })
    ).json();
    assert.equal(
      keyword.buckets.reduce((sum: number, row: { count: number }) => sum + row.count, 0),
      1,
    );
    for (const endpoint of ['user-messages', 'keyword-stats']) {
      const invalid: LightMyRequestResponse = await app.inject({
        method: 'GET',
        url: `/api/v1/analytics/${endpoint}?${scope}&keyword=x&from=2026-11-10&to=2026-11-04`.replace(
          endpoint === 'user-messages' ? '&keyword=x' : 'unused',
          '',
        ),
      });
      assert.equal(invalid.statusCode, 400);
      assert.equal(invalid.json().code, 'INVALID_RANGE');
    }
  });

  test('POST /api/admin/onboarding creates a session; GET polls it', async () => {
    const created: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/admin/onboarding',
      payload: { mode: 'qr', label: 'api-test' },
    });
    assert.equal(created.statusCode, 200);
    const id = created.json().session.id as number;
    assert.ok(id > 0);

    const polled: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: `/api/admin/onboarding/${id}`,
    });
    assert.equal(polled.statusCode, 200);
    assert.equal(polled.json().session.status, 'pending');

    const missing: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: '/api/admin/onboarding/9999999',
    });
    assert.equal(missing.statusCode, 404);
  });

  test('onboarding SMS resend is accepted only while awaiting a code', async () => {
    const created: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/admin/onboarding',
      payload: { mode: 'sms', phone: '13800138000' },
    });
    assert.equal(created.statusCode, 200);
    const id = created.json().session.id as number;

    const tooEarly: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: `/api/admin/onboarding/${id}/resend-code`,
    });
    assert.equal(tooEarly.statusCode, 409);

    await db.onboarding.update(id, { status: 'awaiting_code' });
    const resent: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: `/api/admin/onboarding/${id}/resend-code`,
    });
    assert.equal(resent.statusCode, 200);
    assert.ok(resent.json().session.smsResendRequestedAt);
  });

  test('verification actions reject implicitly coerced coordinates', async () => {
    const invalidSession: Awaited<ReturnType<typeof db.onboarding.createSession>> =
      await db.onboarding.createSession({ ownerUserId: BOOTSTRAP_OWNER_ID, mode: 'qr' });
    await db.onboarding.update(invalidSession.id, { status: 'awaiting_verification' });
    const response: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: `/api/admin/onboarding/${invalidSession.id}/verification-action`,
      payload: { type: 'click', xRatio: null, yRatio: '' },
    });
    assert.equal(response.statusCode, 400);
    assert.equal((await db.onboarding.getSession(invalidSession.id))?.verificationInput, undefined);

    const session: Awaited<ReturnType<typeof db.onboarding.createSession>> =
      await db.onboarding.createSession({ ownerUserId: BOOTSTRAP_OWNER_ID, mode: 'qr' });
    await db.onboarding.update(session.id, { status: 'awaiting_verification' });
    const valid: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: `/api/admin/onboarding/${session.id}/verification-action`,
      payload: { type: 'click', xRatio: 0.25, yRatio: 0.75 },
    });
    assert.equal(valid.statusCode, 200);
    assert.equal(
      (await db.onboarding.getSession(session.id))?.verificationInput,
      JSON.stringify({ type: 'click', xRatio: 0.25, yRatio: 0.75 }),
    );
  });

  test('onboarding session IDs reject values outside the database integer boundary', async () => {
    const unsafeId = '999999999999999999999999' satisfies string;
    const url: '/api/admin/onboarding/999999999999999999999999' = `/api/admin/onboarding/${unsafeId}`;
    const response: LightMyRequestResponse = await app.inject({ method: 'GET', url });
    assert.equal(response.statusCode, 400, url);
    assert.equal(response.json().code, 'INVALID_REQUEST', url);
  });

  test('admin auth-code endpoints create, mask, and revoke binding codes', async () => {
    const created: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/admin/auth-codes',
      payload: { level: 'admin', maxUses: 1 },
    });
    assert.equal(created.statusCode, 200);
    const createdBody = created.json() as { id: number; code: string; expiresAt: number };
    assert.match(createdBody.code, /^[A-Z2-9]{8}$/);
    assert.ok(createdBody.expiresAt > Math.floor(Date.now() / 1000));

    const listed: LightMyRequestResponse = await app.inject({ method: 'GET', url: '/api/admin/auth-codes' });
    assert.equal(listed.statusCode, 200);
    const rows: { id: number; code: string }[] = (
      listed.json() as { codes: Array<{ id: number; code: string }> }
    ).codes;
    const row: { id: number; code: string } | undefined = rows.find((item) => item.id === createdBody.id);
    assert.ok(row);
    assert.notEqual(row.code, createdBody.code);

    const revoked: LightMyRequestResponse = await app.inject({
      method: 'DELETE',
      url: `/api/admin/auth-codes/${createdBody.id}`,
    });
    assert.equal(revoked.statusCode, 200);
  });

  test('admin discord config, target and whitelist flow works through notify API', async () => {
    const created: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/admin/channels',
      payload: {
        platform: 'discord',
        label: 'Discord API test',
        botToken: 'discord-token',
        applicationId: '123456789012345678',
        defaultTarget: '222222222222222222',
      },
    });
    assert.equal(created.statusCode, 200);
    const channelId = created.json().id as number;

    const listed: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: '/api/admin/channels?platform=discord',
    });
    assert.equal(listed.statusCode, 200);
    assert.ok(
      listed
        .json()
        .channels.some(
          (row: { id: number; botToken: string }) => row.id === channelId && row.botToken !== 'discord-token',
        ),
    );

    const parsed: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/admin/targets/parse',
      payload: { platform: 'discord', lines: ['https://discord.com/channels/111/222'] },
    });
    assert.equal(parsed.statusCode, 200);
    assert.deepEqual(parsed.json().targets, ['222']);

    const target: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/admin/targets',
      payload: { platform: 'discord', channelConfigId: channelId, chatId: '222', source: 'manual' },
    });
    assert.equal(target.statusCode, 200);

    const grant: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/admin/whitelist',
      payload: {
        platform: 'discord',
        channelConfigId: channelId,
        chatId: '222',
        userId: '333',
        level: 'owner',
      },
    });
    assert.equal(grant.statusCode, 200);
    const grants: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: `/api/admin/whitelist?platform=discord&channelId=${channelId}`,
    });
    assert.equal(grants.statusCode, 200);
    assert.ok(
      grants
        .json()
        .grants.some(
          (row: { chatId: string; userId: string; level: string }) =>
            row.chatId === '222' && row.userId === '333' && row.level === 'owner',
        ),
    );
  });

  test('state-only channel patches preserve existing labels', async () => {
    const telegram: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/admin/channels',
      payload: { platform: 'telegram', label: 'Telegram preserved', botToken: '12345678:telegram-token' },
    });
    assert.equal(telegram.statusCode, 200);
    const telegramId = telegram.json().id as number;

    const discord: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/admin/channels',
      payload: { platform: 'discord', label: 'Discord preserved', botToken: 'discord-token' },
    });
    assert.equal(discord.statusCode, 200);
    const discordId = discord.json().id as number;

    assert.equal(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/admin/channels/telegram/${telegramId}`,
          payload: { enabled: false },
        })
      ).statusCode,
      200,
    );
    assert.equal(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/admin/channels/discord/${discordId}`,
          payload: { enabled: false },
        })
      ).statusCode,
      200,
    );

    const telegramRows: Record<string, unknown>[] = jsonRows(
      jsonObject(
        await app.inject({
          method: 'GET',
          url: '/api/admin/channels?platform=telegram',
        }),
      ).channels,
    );
    const discordRows: Record<string, unknown>[] = jsonRows(
      jsonObject(
        await app.inject({
          method: 'GET',
          url: '/api/admin/channels?platform=discord',
        }),
      ).channels,
    );
    assert.equal(telegramRows.find((row) => Number(row.id) === telegramId)?.label, 'Telegram preserved');
    assert.equal(discordRows.find((row) => Number(row.id) === discordId)?.label, 'Discord preserved');
  });

  test('boolean admin patches never interpret the JSON string "false" as true', async () => {
    const channel: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/admin/channels',
      payload: { platform: 'telegram', label: 'Boolean channel', botToken: '12345678:boolean' },
    });
    const channelId = channel.json().id as number;
    const target: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/admin/targets',
      payload: { platform: 'telegram', channelConfigId: channelId, chatId: '-100-boolean' },
    });
    const targetId = target.json().id as number;
    const grant: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/admin/whitelist',
      payload: {
        platform: 'telegram',
        channelConfigId: channelId,
        chatId: '-100-boolean',
        userId: 'boolean-user',
      },
    });
    const grantId = grant.json().id as number;

    assert.equal(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/admin/channels/telegram/${channelId}`,
          payload: { enabled: 'false' },
        })
      ).statusCode,
      200,
    );
    assert.equal(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/admin/targets/${targetId}`,
          payload: { enabled: 'false' },
        })
      ).statusCode,
      200,
    );
    assert.equal(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/admin/whitelist/${grantId}`,
          payload: { enabled: 'false' },
        })
      ).statusCode,
      200,
    );

    const channels: Record<string, unknown>[] = jsonRows(
      jsonObject(
        await app.inject({
          method: 'GET',
          url: '/api/admin/channels?platform=telegram',
        }),
      ).channels,
    );
    const targets: Record<string, unknown>[] = jsonRows(
      jsonObject(
        await app.inject({
          method: 'GET',
          url: `/api/admin/targets?platform=telegram&channelId=${channelId}`,
        }),
      ).targets,
    );
    const grants: Record<string, unknown>[] = jsonRows(
      jsonObject(
        await app.inject({
          method: 'GET',
          url: `/api/admin/whitelist?platform=telegram&channelId=${channelId}`,
        }),
      ).grants,
    );
    assert.equal(channels.find((row) => row.id === channelId)?.enabled, 0);
    assert.equal(targets.find((row) => row.id === targetId)?.enabled, 0);
    assert.equal(grants.find((row) => row.id === grantId)?.enabled, 0);
  });

  test('notification resource updates and deletes return 404 for unknown IDs', async () => {
    const requests: (
      | { method: 'PATCH'; url: string; payload: { enabled: boolean } }
      | { method: 'DELETE'; url: string; payload?: undefined }
    )[] = [
      { method: 'PATCH' as const, url: '/api/admin/targets/2147483647', payload: { enabled: false } },
      { method: 'DELETE' as const, url: '/api/admin/targets/2147483647' },
      { method: 'PATCH' as const, url: '/api/admin/whitelist/2147483647', payload: { enabled: false } },
      { method: 'DELETE' as const, url: '/api/admin/whitelist/2147483647' },
      { method: 'PATCH' as const, url: '/api/admin/rules/2147483647', payload: { enabled: false } },
      { method: 'DELETE' as const, url: '/api/admin/rules/2147483647' },
    ];
    for (const request of requests) {
      const response: LightMyRequestResponse = await app.inject(request);
      assert.equal(response.statusCode, 404, `${request.method} ${request.url}`);
    }
  });

  test('legacy channel-anchored creates reject mismatches while patches can move routes across bots', async () => {
    const firstChannel: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/admin/channels',
      payload: { platform: 'telegram', label: 'Rule channel A', botToken: '12345678:rule-a' },
    });
    const secondChannel: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/admin/channels',
      payload: { platform: 'telegram', label: 'Rule channel B', botToken: '12345678:rule-b' },
    });
    const firstChannelId = firstChannel.json().id as number;
    const secondChannelId = secondChannel.json().id as number;

    const ownedTarget: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/admin/targets',
      payload: { platform: 'telegram', channelConfigId: firstChannelId, chatId: '-100-rule-a' },
    });
    const foreignTarget: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/admin/targets',
      payload: { platform: 'telegram', channelConfigId: secondChannelId, chatId: '-100-rule-b' },
    });
    const ownedTargetId = ownedTarget.json().id as number;
    const foreignTargetId = foreignTarget.json().id as number;

    const invalidCreate: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/admin/rules',
      payload: {
        platform: 'telegram',
        channelConfigId: firstChannelId,
        targetId: foreignTargetId,
        name: 'Wrong target',
        keywords: ['scope'],
        ingestSources: ['realtime'],
      },
    });
    assert.equal(invalidCreate.statusCode, 400);

    const validCreate: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/admin/rules',
      payload: {
        platform: 'telegram',
        channelConfigId: firstChannelId,
        targetId: ownedTargetId,
        name: 'Scoped target',
        keywords: ['scope'],
        ingestSources: ['realtime'],
      },
    });
    assert.equal(validCreate.statusCode, 200);
    const ruleId = validCreate.json().id as number;

    const crossBotPatch: LightMyRequestResponse = await app.inject({
      method: 'PATCH',
      url: `/api/admin/rules/${ruleId}`,
      payload: { targetId: foreignTargetId },
    });
    assert.equal(crossBotPatch.statusCode, 200);

    const preview: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/admin/rules/import',
      payload: {
        rows: [
          {
            platform: 'telegram',
            channelConfigId: firstChannelId,
            targetId: foreignTargetId,
            name: 'Imported wrong target',
            keywords: ['scope'],
            ingestSources: ['realtime'],
          },
        ],
      },
    });
    assert.equal(preview.statusCode, 200);
    assert.equal(preview.json().results[0].ok, false);

    const apply: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/admin/rules/import',
      payload: {
        apply: true,
        rows: [
          {
            platform: 'telegram',
            channelConfigId: firstChannelId,
            targetId: foreignTargetId,
            name: 'Imported wrong target',
            keywords: ['scope'],
            ingestSources: ['realtime'],
          },
        ],
      },
    });
    assert.equal(apply.statusCode, 400);

    const [stored]: Awaited<ReturnType<typeof db.rules.listRules>> = await db.rules.listRules({
      platform: 'telegram',
      targetId: foreignTargetId,
    });
    assert.equal(stored.id, ruleId);
    assert.equal(stored.destinations[0].targetId, foreignTargetId);
  });

  test('admin permission writes reject explicit invalid levels without changing grants', async () => {
    const created: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/admin/whitelist',
      payload: {
        platform: 'discord',
        channelConfigId: 1,
        chatId: 'permission-validation-chat',
        userId: 'permission-validation-user',
        level: 'owner',
      },
    });
    assert.equal(created.statusCode, 200);
    const grantId = created.json().id as number;

    const invalidCreate: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/admin/whitelist',
      payload: {
        platform: 'discord',
        channelConfigId: 1,
        chatId: 'invalid-permission-chat',
        level: 'superuser',
      },
    });
    assert.equal(invalidCreate.statusCode, 400);

    const invalidPatch: LightMyRequestResponse = await app.inject({
      method: 'PATCH',
      url: `/api/admin/whitelist/${grantId}`,
      payload: { level: 'superuser' },
    });
    assert.equal(invalidPatch.statusCode, 400);
    assert.equal((await db.whitelist.getGrant(grantId))?.level, 'owner');

    const invalidAuthCode: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/admin/auth-codes',
      payload: { level: 'superuser' },
    });
    assert.equal(invalidAuthCode.statusCode, 400);
  });

  test('admin notification stats, whitelist overview, and import preview/apply work through notify API', async () => {
    const channel: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/admin/channels',
      payload: {
        platform: 'telegram',
        label: 'Stats bot',
        botToken: '12345678:ABCDEF-token',
      },
    });
    assert.equal(channel.statusCode, 200);
    const channelId = channel.json().id as number;

    const target: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/admin/targets',
      payload: { platform: 'telegram', channelConfigId: channelId, chatId: '-100777', source: 'manual' },
    });
    assert.equal(target.statusCode, 200);
    const targetId = target.json().id as number;

    const grant: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/admin/whitelist',
      payload: {
        platform: 'telegram',
        channelConfigId: channelId,
        chatId: '-100777',
        userId: '42',
        level: 'owner',
      },
    });
    assert.equal(grant.statusCode, 200);
    const grantId = grant.json().id as number;

    const preview: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/admin/rules/import',
      payload: {
        rows: [
          {
            platform: 'telegram',
            channelConfigId: channelId,
            chatId: '-100777',
            name: 'Imported rule',
            keywords: ['apple', 'banana'],
            matchType: 'contains',
            ingestSources: ['catchup'],
          },
        ],
      },
    });
    assert.equal(preview.statusCode, 200);
    assert.equal(preview.json().results[0].ok, true);

    const applied: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/admin/rules/import',
      payload: {
        apply: true,
        rows: [
          {
            platform: 'telegram',
            channelConfigId: channelId,
            targetId,
            name: 'Imported rule',
            keywords: ['apple', 'banana'],
            matchType: 'contains',
            ingestSources: ['catchup'],
          },
        ],
      },
    });
    assert.equal(applied.statusCode, 200);
    assert.equal(applied.json().applied, true);

    const [rule]: Awaited<ReturnType<typeof db.rules.listRules>> = await db.rules.listRules({
      platform: 'telegram',
      channelConfigId: channelId,
    });
    assert.ok(rule);
    assert.deepEqual(rule.ingestSources, ['catchup']);
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId: 'api-acc-stats',
      profileDir: '/tmp/api-acc-stats',
    });
    await db.groups.upsertGroup('api-acc-stats', 'api-grp-stats', 'API Stats Group');
    await db.messages.upsertMessage({
      accountId: 'api-acc-stats',
      groupId: 'api-grp-stats',
      messageId: 'api-msg-stats',
      messageTime: 100,
      senderUid: 'api-user',
      senderName: 'API User',
      content: 'apple banana',
      rawJson: {},
    });
    await db.rules.recordRuleHits([
      {
        ruleId: rule.id,
        accountId: 'api-acc-stats',
        groupId: 'api-grp-stats',
        messageId: 'api-msg-stats',
        matchedKeyword: 'apple',
        messageTime: 100,
      },
    ]);
    const alertEventId: number = await createAlertEvent('stats');
    await db.rules.insertPushJobs([
      {
        ownerUserId: BOOTSTRAP_OWNER_ID,
        alertEventId,
        platform: 'telegram',
        channelConfigId: channelId,
        ruleId: rule.id,
        targetChat: '-100777',
        ruleHitIds: [],
        alertJson: JSON.stringify({ content: 'apple banana' }),
      },
    ]);
    const [job]: Awaited<ReturnType<typeof db.rules.claimPushJobs>> = await db.rules.claimPushJobs(
      'telegram',
      1,
    );
    assert.ok(job);
    await db.rules.markPushJobDead(job.id, job.claimToken!, 'network');

    const overview: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: `/api/admin/stats/overview?platform=telegram&channelId=${channelId}`,
    });
    assert.equal(overview.statusCode, 200);
    assert.equal(overview.json().totals.pushCount, 1);
    assert.equal(overview.json().totals.failedCount, 1);
    assert.equal(overview.json().channels.length, 1);
    assert.equal(overview.json().failures.length, 1);

    const byChat: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: `/api/admin/stats/by-chat?platform=telegram&channelId=${channelId}`,
    });
    assert.equal(byChat.statusCode, 200);
    assert.equal(byChat.json().buckets[0].chatId, '-100777');

    const byRule: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: `/api/admin/stats/by-rule?platform=telegram&channelId=${channelId}`,
    });
    assert.equal(byRule.statusCode, 200);
    assert.equal(byRule.json().buckets[0].ruleId, rule.id);

    const byKeyword: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: `/api/admin/stats/by-keyword?platform=telegram&channelId=${channelId}`,
    });
    assert.equal(byKeyword.statusCode, 200);
    assert.equal(byKeyword.json().buckets[0].keyword, 'apple');

    const hits: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: `/api/admin/rules/${rule.id}/hits?limit=5`,
    });
    assert.equal(hits.statusCode, 200);
    assert.equal(hits.json().hits.length, 1);

    const grantOverview: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: `/api/admin/whitelist/${grantId}/overview`,
    });
    assert.equal(grantOverview.statusCode, 200);
    assert.equal(grantOverview.json().grant.chatId, '-100777');
    assert.equal(grantOverview.json().rules.length, 1);
    assert.equal(grantOverview.json().pushes.length, 1);
  });

  async function monitorFixture(suffix: string) {
    const bot: { id: number } = await db.telegram.upsertTelegramBot({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      label: `Monitor ${suffix}`,
      botToken: `monitor-secret-${suffix}`,
    });
    const target: Awaited<ReturnType<typeof db.targets.upsertTarget>> = await db.targets.upsertTarget({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      platform: 'telegram',
      channelConfigId: bot.id,
      chatId: `-monitor-${suffix}`,
      displayName: `Monitor target ${suffix}`,
    });
    return {
      bot,
      target,
      payload: {
        platform: 'telegram',
        name: `Monitor ${suffix}`,
        keywords: ['apple', 'banana'],
        enabled: false,
        destinations: [{ targetId: target.id, template: '{content}', pushStrategy: { throttleSec: 60 } }],
      },
    };
  }

  test('monitor API and management UI share rules, routes and the actual matcher', async () => {
    const { payload, target }: Awaited<ReturnType<typeof monitorFixture>> = await monitorFixture('shared');
    const create: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/v1/monitor-rules',
      payload,
    });
    assert.equal(create.statusCode, 201, create.body);
    const rule: {
      id: number;
      destinations: { targetId: number; pushStrategy: { throttleSec: number } }[];
      ingestSources: string[];
    } = create.json().rule;
    assert.equal(rule.destinations[0].targetId, target.id);
    assert.equal(rule.destinations[0].pushStrategy.throttleSec, 60);
    assert.deepEqual(rule.ingestSources, ['realtime', 'latest-poll']);
    assert.ok(!('ownerUserId' in rule));
    const ui: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: '/api/admin/rules?q=Monitor%20shared',
    });
    assert.equal(ui.json().rules[0].id, rule.id);
    const uiUpdate: LightMyRequestResponse = await app.inject({
      method: 'PATCH',
      url: `/api/admin/rules/${rule.id}`,
      payload: { enabled: true, sourceSenderUids: ['watch-uid'] },
    });
    assert.equal(uiUpdate.statusCode, 200, uiUpdate.body);
    const current: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: `/api/v1/monitor-rules/${rule.id}`,
    });
    assert.equal(current.json().rule.enabled, 1);
    const matcherRule: MatcherRule = (await db.rules.listEnabledRulesForMatcher(BOOTSTRAP_OWNER_ID)).find(
      (item) => item.id === rule.id,
    )!;
    const event: { id: number; accountId: string; groupId: string; messageId: string; source: string } = {
      id: 1,
      accountId: 'owned',
      groupId: 'group',
      messageId: 'message',
      source: 'realtime',
    };
    assert.deepEqual(
      buildRuleMatch(matcherRule, event, { content: 'APPLE banana', senderUid: 'watch-uid' })
        ?.matchedKeywords,
      ['apple', 'banana'],
    );
    assert.equal(
      buildRuleMatch(matcherRule, event, { content: 'APPLE banana', senderUid: 'someone-else' }),
      undefined,
    );
    const update: LightMyRequestResponse = await app.inject({
      method: 'PATCH',
      url: `/api/v1/monitor-rules/${rule.id}`,
      payload: { enabled: false, keywords: [], sourceSenderUids: ['watch-uid'] },
    });
    assert.equal(update.statusCode, 200, update.body);
    assert.deepEqual(update.json().rule.keywords, []);
    assert.equal(
      update.json().rule.destinations[0].targetId,
      target.id,
      'partial patch preserves destinations',
    );
    const targets: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: '/api/v1/notification-targets?q=Monitor%20target%20shared',
    });
    assert.equal(targets.statusCode, 200, targets.body);
    assert.equal(targets.json().targets[0].id, target.id);
    assert.doesNotMatch(targets.body, /botToken|monitor-secret|ownerUserId/);
    const deletion: LightMyRequestResponse = await app.inject({
      method: 'DELETE',
      url: `/api/v1/monitor-rules/${rule.id}`,
    });
    assert.equal(deletion.statusCode, 200, deletion.body);
    assert.equal(
      (await app.inject({ method: 'GET', url: `/api/v1/monitor-rules/${rule.id}` })).statusCode,
      404,
    );
  });

  test('monitor writes enforce scopes, ownership and strict input without altering existing rules', async () => {
    const { payload }: Awaited<ReturnType<typeof monitorFixture>> = await monitorFixture('scope');
    const create: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/v1/monitor-rules',
      payload,
    });
    assert.equal(create.statusCode, 201, create.body);
    const id: number = create.json().rule.id;
    const readToken: string = generateApiToken();
    await db.apiTokens.create({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      name: 'monitor read',
      tokenHash: hashApiToken(readToken),
      prefix: apiTokenPrefix(readToken),
      scopes: ['api:read'],
    });
    const headers: { authorization: string } = { authorization: `Bearer ${readToken}` };
    for (const method of ['POST', 'PATCH', 'DELETE'] as const) {
      const response: LightMyRequestResponse = await app.inject({
        method,
        url: method === 'POST' ? '/api/v1/monitor-rules' : `/api/v1/monitor-rules/${id}`,
        headers,
        ...(method === 'DELETE' ? {} : { payload }),
      });
      assert.equal(response.statusCode, 403, response.body);
    }
    const other: Awaited<ReturnType<typeof db.auth.register>> = await db.auth.register({
      username: 'monitor-other',
      passwordHash: 'test-only',
      registrationEnabled: true,
    });
    const token: string = generateApiToken();
    await db.apiTokens.create({
      ownerUserId: other.id,
      name: 'monitor other',
      tokenHash: hashApiToken(token),
      prefix: apiTokenPrefix(token),
      scopes: ['api:read', 'api:write'],
    });
    const foreignHeaders: { authorization: string } = { authorization: `Bearer ${token}` };
    for (const suffix of ['', '/hits', '/push-jobs']) {
      assert.equal(
        (
          await app.inject({
            method: 'GET',
            url: `/api/v1/monitor-rules/${id}${suffix}`,
            headers: foreignHeaders,
          })
        ).statusCode,
        404,
      );
    }
    for (const method of ['PATCH', 'DELETE'] as const) {
      assert.equal(
        (
          await app.inject({
            method,
            url: `/api/v1/monitor-rules/${id}`,
            headers: foreignHeaders,
            ...(method === 'PATCH' ? { payload: { enabled: true } } : {}),
          })
        ).statusCode,
        404,
      );
    }
    const foreignCreate: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/v1/monitor-rules',
      headers: foreignHeaders,
      payload,
    });
    assert.equal(foreignCreate.statusCode, 400, foreignCreate.body);
    assert.equal(foreignCreate.json().code, 'MONITOR_TARGET_SCOPE');
    assert.deepEqual(
      (
        await app.inject({ method: 'GET', url: '/api/v1/notification-targets', headers: foreignHeaders })
      ).json().targets,
      [],
    );
    for (const bad of [
      { ...payload, ownerUserId: other.id },
      { ...payload, keywords: [], sourceSenderUids: [] },
      { ...payload, matchType: 'regex', keywords: ['['] },
      { ...payload, matchType: 'regex', keywords: ['a'.repeat(201)] },
      { ...payload, sourceAccounts: ['not-owned'] },
      { ...payload, ingestSources: ['unknown'] },
      { ...payload, destinations: [...payload.destinations, ...payload.destinations] },
      {
        ...payload,
        destinations: [{ targetId: payload.destinations[0].targetId, pushStrategy: { silentFrom: '23:00' } }],
      },
    ]) {
      const invalid: LightMyRequestResponse = await app.inject({
        method: 'POST',
        url: '/api/v1/monitor-rules',
        payload: bad,
      });
      assert.equal(invalid.statusCode, 400, invalid.body);
    }
    const emptyPatch: LightMyRequestResponse = await app.inject({
      method: 'PATCH',
      url: `/api/v1/monitor-rules/${id}`,
      payload: { keywords: [] },
    });
    assert.equal(emptyPatch.statusCode, 400, emptyPatch.body);
    assert.equal(
      (await app.inject({ method: 'GET', url: `/api/v1/monitor-rules/${id}` })).json().rule.enabled,
      0,
    );
    assert.equal(
      (await app.inject({ method: 'GET', url: '/api/v1/monitor-rules/9999999999' })).statusCode,
      404,
    );
  });

  test('monitor pages, hit rows and redacted push outcomes have explicit coverage', async () => {
    const { payload, bot }: Awaited<ReturnType<typeof monitorFixture>> = await monitorFixture('pages');
    const ids: number[] = [];
    for (let index: number = 0; index < 3; index++) {
      const created: LightMyRequestResponse = await app.inject({
        method: 'POST',
        url: '/api/v1/monitor-rules',
        payload: { ...payload, name: `Monitor pages ${index}` },
      });
      assert.equal(created.statusCode, 201, created.body);
      ids.push(created.json().rule.id);
    }
    const first: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: '/api/v1/monitor-rules?q=Monitor%20pages&limit=2',
    });
    assert.equal(first.json().rules.length, 2);
    assert.deepEqual(first.json().pagination, { nextOffset: 2, truncated: true });
    const second: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: '/api/v1/monitor-rules?q=Monitor%20pages&limit=2&offset=2',
    });
    assert.equal(second.json().rules.length, 1);
    assert.deepEqual(second.json().pagination, { nextOffset: null, truncated: false });
    assert.equal(
      new Set([...first.json().rules, ...second.json().rules].map((item: { id: number }) => item.id)).size,
      3,
    );
    const eventId: number = await createAlertEvent('monitor-pages');
    await db.rules.recordRuleHits(
      ['apple', 'banana'].map((matchedKeyword) => ({
        ruleId: ids[0],
        accountId: 'api-acc-monitor-pages',
        groupId: 'api-grp-monitor-pages',
        messageId: 'api-msg-monitor-pages',
        matchedKeyword,
        messageTime: 100,
      })),
    );
    await db.rules.insertPushJobs([
      {
        ownerUserId: BOOTSTRAP_OWNER_ID,
        alertEventId: eventId,
        platform: 'telegram',
        channelConfigId: bot.id,
        ruleId: ids[0],
        targetChat: '-monitor-pages',
        ruleHitIds: [],
        alertJson: '{"content":"private payload"}',
      },
    ]);
    const hits: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: `/api/v1/monitor-rules/${ids[0]}/hits?limit=1`,
    });
    assert.equal(hits.statusCode, 200, hits.body);
    assert.equal(hits.json().hits.length, 1);
    assert.equal(hits.json().pagination.nextOffset, 1);
    const detail: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: `/api/v1/monitor-rules/${ids[0]}`,
    });
    assert.equal(detail.json().rule.hitCount, 2, 'two keyword hit rows are not two messages');
    const pushes: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: `/api/v1/monitor-rules/${ids[0]}/push-jobs`,
    });
    assert.equal(pushes.statusCode, 200, pushes.body);
    assert.equal(pushes.json().jobs.length, 1);
    assert.doesNotMatch(pushes.body, /alertJson|private payload|claimToken|lastError/);
    const unrelated: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: `/api/v1/monitor-rules/${ids[1]}/push-jobs`,
    });
    assert.deepEqual(unrelated.json().jobs, []);
    const operations: ReturnType<typeof publishedOperations> = publishedOperations(app);
    assert.equal(requireOperation(operations, 'createMonitorRule').method, 'post');
    assert.equal(requireOperation(operations, 'deleteMonitorRule')['x-mcp-destructive'], true);
    assert.equal(requireOperation(operations, 'updateMonitorRule')['x-weibogroup-capability'], 'monitor');
  });
});
