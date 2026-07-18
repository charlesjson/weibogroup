import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { buildMcpToolCatalog } from './openapi-tools.js';

const openApiFixture = {
  openapi: '3.0.3',
  paths: {
    '/api/v1/accounts/{accountId}/messages': {
      get: {
        operationId: 'listAccountMessages',
        summary: 'List account messages',
        description: 'Returns a bounded message page.',
        parameters: [
          {
            in: 'path',
            name: 'accountId',
            required: true,
            description: 'Account returned by listAccounts.',
            schema: { type: 'string', minLength: 1 },
          },
          {
            in: 'query',
            name: 'limit',
            schema: { type: 'integer', minimum: 1, maximum: 1000, default: 100 },
          },
        ],
        responses: {
          200: {
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['messages'],
                  properties: { messages: { type: 'array', items: { type: 'object' } } },
                },
              },
            },
          },
        },
      },
    },
    '/api/v1/messages/batch': {
      post: {
        operationId: 'getMessagesBatch',
        summary: 'Batch get messages',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                additionalProperties: false,
                required: ['messages'],
                properties: {
                  messages: {
                    type: 'array',
                    minItems: 1,
                    items: {
                      type: 'object',
                      required: ['accountId', 'groupId', 'messageId'],
                      properties: {
                        accountId: { type: 'string' },
                        groupId: { type: 'string' },
                        messageId: { type: 'string' },
                      },
                    },
                  },
                },
              },
            },
          },
        },
        responses: { 200: { description: 'ok' } },
      },
    },
    '/api/admin/secret': {
      get: {
        operationId: 'listSecrets',
        responses: { 200: { description: 'hidden' } },
      },
    },
  },
} as const;

describe('OpenAPI MCP tool catalog', () => {
  test('turns AI-visible operationIds into strict tools and flattens JSON bodies', () => {
    const catalog = buildMcpToolCatalog(openApiFixture);

    assert.deepEqual(catalog.tools.map((tool) => tool.name), [
      'listAccountMessages',
      'getMessagesBatch',
    ]);

    const listTool = catalog.tools[0];
    assert.equal(listTool.description, 'List account messages\n\nReturns a bounded message page.');
    assert.deepEqual(listTool.inputSchema.required, ['accountId']);
    assert.equal(listTool.inputSchema.additionalProperties, false);
    assert.deepEqual(listTool.inputSchema.properties?.accountId, {
      type: 'string',
      minLength: 1,
      description: 'Account returned by listAccounts.',
    });
    assert.deepEqual(listTool.annotations, {
      title: 'List account messages',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    assert.deepEqual(listTool.outputSchema, {
      type: 'object',
      additionalProperties: false,
      required: ['messages'],
      properties: { messages: { type: 'array', items: { type: 'object' } } },
    });

    const batchTool = catalog.tools[1];
    assert.deepEqual(batchTool.inputSchema.required, ['messages']);
    assert.deepEqual(Object.keys(batchTool.inputSchema.properties ?? {}), ['messages']);
    assert.equal(catalog.operations.get('getMessagesBatch')?.method, 'POST');
    assert.equal(catalog.operations.get('getMessagesBatch')?.routePath, '/api/v1/messages/batch');
  });

  test('fails startup for missing operationIds or flattened argument collisions', () => {
    assert.throws(() => buildMcpToolCatalog({
      openapi: '3.0.3',
      paths: {
        '/api/v1/accounts': { get: { responses: { 200: { description: 'ok' } } } },
      },
    }), /operationId is required/u);

    assert.throws(() => buildMcpToolCatalog({
      openapi: '3.0.3',
      paths: {
        '/api/v1/accounts/{accountId}': {
          post: {
            operationId: 'collidingArguments',
            parameters: [
              { in: 'path', name: 'accountId', required: true, schema: { type: 'string' } },
            ],
            requestBody: {
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: { accountId: { type: 'string' } },
                  },
                },
              },
            },
            responses: { 200: { description: 'ok' } },
          },
        },
      },
    }), /argument name collides: accountId/u);
  });

  test('rejects route templates that can normalize outside the AI API prefix', () => {
    for (const routePath of [
      '/api/v1/../../api/admin/api-tokens',
      '/api/v1/%2e%2e/%2e%2e/api/admin/api-tokens',
      '/api/v1/..\\..\\api\\admin\\api-tokens',
    ]) {
      assert.throws(() => buildMcpToolCatalog({
        openapi: '3.0.3',
        paths: {
          [routePath]: {
            get: {
              operationId: 'unsafeRoute',
              responses: { 200: { description: 'not allowed' } },
            },
          },
        },
      }), /unsafe MCP route path/u);
    }
  });
});
