import {
  createHistoryBackfillContract as browserBackfill,
  createHistoryJobContract as browserPages,
} from './history.js';
import {
  createHistoryBackfillContract as apiBackfill,
  createHistoryJobContract as apiPages,
} from './collection.js';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import Fastify from 'fastify';
import type { FastifyInstance, FastifySchema } from 'fastify';
import {
  MAX_PASSWORD_LENGTH,
  MAX_USERNAME_LENGTH,
  MIN_PASSWORD_LENGTH,
  MIN_USERNAME_LENGTH,
} from '../../auth/password.js';
import type { ViewerContext } from '../context.js';
import { createOpenApiOptions, registerViewerDocumentation } from '../openapi.js';
import { registerEmojiRoutes } from '../routes/emojis.js';
import { registerQueryRoutes } from '../routes/v1.js';
import { passwordSchema, usernameSchema } from './common.js';
import { getWeiboEmojiManifestContract } from './emojis.js';
import { aiV1Contracts, viewerRouteRegistrations } from './index.js';
import {
  checkDirectMessageBlockContract,
  deleteDirectMessageContract,
  destroyAllPublicDirectMessagesContract,
  fetchDirectMessagesLiveContract,
  fetchGroupMessagesLiveContract,
  getGroupNotificationSettingContract,
  listBilateralFriendsContract,
  lookupWeiboUserContract,
  recallDirectMessageContract,
  resolveShortUrlContract,
  sendDirectMessageVideoContract,
  setConversationPinContract,
  setDirectMessageBlockContract,
  setGroupNotificationSettingContract,
  setPublicDirectMessageBlockContract,
  syncWeiboEmojisContract,
} from './v1/routes.js';

function schemaObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : undefined;
}

describe('viewer HTTP contracts', () => {
  test('browser and API collection requests share bounds while retaining their duration defaults', () => {
    assert.deepEqual(browserPages.schema.body.properties.count, apiPages.schema.body.properties.count);
    assert.deepEqual(browserPages.schema.body.properties.pages, apiPages.schema.body.properties.pages);
    assert.deepEqual(
      browserBackfill.schema.body.properties.intervalSeconds,
      apiBackfill.schema.body.properties.intervalSeconds,
    );
    const browserDuration: typeof browserBackfill.schema.body.properties.durationMinutes =
      browserBackfill.schema.body.properties.durationMinutes;
    const apiDuration: typeof apiBackfill.schema.body.properties.durationMinutes =
      apiBackfill.schema.body.properties.durationMinutes;
    assert.equal(browserDuration.default, 0);
    assert.equal(apiDuration.default, 30);
    assert.deepEqual({ ...browserDuration, default: 30 }, apiDuration);
  });
  test('registered method/path pairs and AI operationIds are unique', () => {
    const routeKeys: string[] = viewerRouteRegistrations.map(
      (contract) => `${contract.method} ${contract.path}`,
    );
    assert.equal(new Set(routeKeys).size, routeKeys.length);

    const operationIds: string[] = aiV1Contracts.map((contract) => contract.operationId);
    assert.equal(operationIds.length, 78);
    assert.equal(new Set(operationIds).size, operationIds.length);
  });

  test('AI contracts own strict request schemas, success schemas, and examples', () => {
    for (const contract of aiV1Contracts) {
      const contractSchema: FastifySchema = contract.schema;
      assert.equal(contractSchema.operationId, contract.operationId, contract.operationId);
      for (const requestPart of ['params', 'querystring', 'body'] as const) {
        const requestSchema: Record<string, unknown> | undefined = schemaObject(contractSchema[requestPart]);
        if (requestSchema?.type === 'object') {
          assert.equal(
            requestSchema.additionalProperties,
            false,
            `${contract.operationId}.${requestPart} must reject unknown fields`,
          );
        }
      }
      const responses: Record<string, unknown> | undefined = schemaObject(contractSchema.response);
      assert.ok(
        Object.keys(responses ?? {}).some((status) => /^2\d\d$/.test(status)),
        `${contract.operationId} must declare a success response`,
      );
      if (schemaObject(responses?.['200'])?.format === 'binary') {
        assert.equal(schemaObject(responses?.['200'])?.format, 'binary');
      } else {
        assert.ok('success' in contract.examples, `${contract.operationId} must declare a success example`);
      }
    }
  });

  test('authentication schemas reference the password domain limits', () => {
    assert.equal(passwordSchema.minLength, MIN_PASSWORD_LENGTH);
    assert.equal(passwordSchema.maxLength, MAX_PASSWORD_LENGTH);
    assert.equal(usernameSchema.minLength, MIN_USERNAME_LENGTH);
    assert.equal(usernameSchema.maxLength, MAX_USERNAME_LENGTH);
  });

  test('production route adapters do not redeclare paths or inline schemas', async () => {
    const routeDir: string = join(process.cwd(), 'src', 'viewer', 'routes');
    const files: string[] = (await readdir(routeDir)).filter(
      (name) => name.endsWith('.ts') && !name.endsWith('.test.ts'),
    );
    for (const file of files) {
      const source: string = await readFile(join(routeDir, file), 'utf8');
      assert.doesNotMatch(source, /\bschema\s*:/, `${file} contains a route schema option`);
      assert.doesNotMatch(
        source,
        /app\.(?:get|post|put|patch|delete)\b/,
        `${file} bypasses contract-owned HTTP method registration`,
      );
      assert.doesNotMatch(
        source,
        /app\.(?:get|post|put|patch|delete)(?:<[^;]*?>)?\(\s*['"]\//s,
        `${file} contains a literal registered route path`,
      );
      assert.doesNotMatch(
        source,
        /^(?:export\s+)?const\s+\w*(?:Schema|schema)\s*=/m,
        `${file} declares a schema outside the contract layer`,
      );
      assert.doesNotMatch(
        source,
        /^(?:interface|type)\s+\w*(?:Body|Params|Query)\b/m,
        `${file} declares a request wire type outside the contract layer`,
      );
      assert.doesNotMatch(
        source,
        /(?:Body|Params|Querystring):\s*(?:unknown|Record<|\{)/,
        `${file} contains an inline request wire type`,
      );
      assert.doesNotMatch(
        source,
        /request\.(?:body|params|query)\s+as\b/,
        `${file} casts a request instead of importing its wire type`,
      );
    }
  });

  test('all AI contracts reference declared OpenAPI tags', () => {
    const openApiOptions = createOpenApiOptions();
    const declaredTags = new Set(
      (openApiOptions.openapi?.tags ?? []).map((tag: { name: string }) => tag.name),
    );
    for (const contract of aiV1Contracts) {
      const tags = (contract.schema as { tags?: readonly string[] }).tags ?? [];
      assert.ok(tags.length > 0, `${contract.operationId} must declare at least one OpenAPI tag`);
      for (const tag of tags) {
        assert.ok(
          declaredTags.has(tag),
          `${contract.operationId} references undeclared OpenAPI tag "${tag}"`,
        );
      }
    }
  });

  test('WebChat integration contracts mount cleanly, generate OpenAPI docs, and validate request schemas', async () => {
    const webChatContracts = [
      recallDirectMessageContract,
      sendDirectMessageVideoContract,
      listBilateralFriendsContract,
      lookupWeiboUserContract,
      setConversationPinContract,
      getGroupNotificationSettingContract,
      setGroupNotificationSettingContract,
      checkDirectMessageBlockContract,
      setDirectMessageBlockContract,
      setPublicDirectMessageBlockContract,
      deleteDirectMessageContract,
      destroyAllPublicDirectMessagesContract,
      fetchGroupMessagesLiveContract,
      fetchDirectMessagesLiveContract,
      resolveShortUrlContract,
      syncWeiboEmojisContract,
    ] as const;

    const registeredKeys = new Set(
      viewerRouteRegistrations.map((contract) => `${contract.method} ${contract.path}`),
    );
    assert.ok(
      registeredKeys.has(`${getWeiboEmojiManifestContract.method} ${getWeiboEmojiManifestContract.path}`),
      'emoji manifest contract must be registered',
    );
    for (const contract of webChatContracts) {
      assert.ok(registeredKeys.has(`${contract.method} /api/v1${contract.path}`), contract.operationId);
      assert.ok(registeredKeys.has(`${contract.method} /api/ui${contract.path}`), contract.operationId);
    }

    const app: FastifyInstance = Fastify();
    const stubContext = {
      db: {
        accounts: { getAccount: async () => null },
        emojis: {},
      },
    } as unknown as ViewerContext;
    try {
      await registerViewerDocumentation(app);
      registerQueryRoutes(app, stubContext, () => {}, 'external');
      registerQueryRoutes(app, stubContext, () => {}, 'browser');
      registerEmojiRoutes(app, stubContext);
      await app.ready();

      const docsResponse = await app.inject({ method: 'GET', url: '/api/docs/json' });
      assert.equal(docsResponse.statusCode, 200);
      const spec = JSON.parse(docsResponse.body) as {
        paths?: Record<string, Record<string, { operationId?: string }>>;
      };
      const specOperationIds = new Set<string>();
      for (const methods of Object.values(spec.paths ?? {})) {
        for (const op of Object.values(methods)) {
          if (op?.operationId) specOperationIds.add(op.operationId);
        }
      }
      for (const contract of webChatContracts) {
        assert.ok(
          specOperationIds.has(contract.operationId),
          `OpenAPI spec missing ${contract.operationId}`,
        );
      }

      const invalidCases: Array<{
        label: string;
        method: 'GET' | 'POST';
        url: string;
        payload?: Record<string, unknown>;
      }> = [
        {
          label: 'recallDirectMessage rejects non-numeric messageId',
          method: 'POST',
          url: '/api/ui/accounts/acc1/direct-messages/not-numeric/recall',
        },
        {
          label: 'deleteDirectMessage rejects non-numeric messageId',
          method: 'POST',
          url: '/api/ui/accounts/acc1/direct-messages/not-numeric/destroy',
        },
        {
          label: 'lookupWeiboUser requires uid or screenName',
          method: 'GET',
          url: '/api/ui/accounts/acc1/weibo-users/lookup',
        },
        {
          label: 'lookupWeiboUser rejects non-numeric uid',
          method: 'GET',
          url: '/api/ui/accounts/acc1/weibo-users/lookup?uid=abc',
        },
        {
          label: 'setConversationPin rejects unknown targetType',
          method: 'POST',
          url: '/api/ui/accounts/acc1/conversations/pin',
          payload: { targetType: 'channel', targetId: '12345', pinned: true },
        },
        {
          label: 'setGroupNotificationSetting requires boolean muted',
          method: 'POST',
          url: '/api/ui/accounts/acc1/groups/g1/notification-setting',
          payload: {},
        },
        {
          label: 'checkDirectMessageBlock rejects malformed uids CSV',
          method: 'GET',
          url: '/api/ui/accounts/acc1/direct-messages/block-status?uids=123,abc',
        },
        {
          label: 'setDirectMessageBlock rejects empty uids',
          method: 'POST',
          url: '/api/ui/accounts/acc1/direct-messages/block',
          payload: { uids: [], blocked: true },
        },
        {
          label: 'setPublicDirectMessageBlock requires blocked boolean',
          method: 'POST',
          url: '/api/ui/accounts/acc1/direct-messages/public/block-all',
          payload: {},
        },
        {
          label: 'fetchGroupMessagesLive rejects empty messageIds',
          method: 'POST',
          url: '/api/ui/accounts/acc1/groups/g1/messages/fetch-live',
          payload: { messageIds: [] },
        },
        {
          label: 'fetchDirectMessagesLive rejects >50 messageIds',
          method: 'POST',
          url: '/api/ui/accounts/acc1/direct-messages/fetch-live',
          payload: { messageIds: Array.from({ length: 51 }, (_, i) => String(1000 + i)) },
        },
        {
          label: 'resolveShortUrl rejects non-t.cn URL',
          method: 'GET',
          url: '/api/ui/accounts/acc1/short-url/info?url=https://example.com/abc',
        },
      ];

      for (const testCase of invalidCases) {
        const res = await app.inject({
          method: testCase.method,
          url: testCase.url,
          payload: testCase.payload,
        });
        assert.equal(res.statusCode, 400, `${testCase.label} should return 400, got ${res.statusCode}`);
      }
    } finally {
      await app.close();
    }
  });
});
