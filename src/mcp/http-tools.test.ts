import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { after, before, beforeEach, describe, test } from 'node:test';
import { buildMcpToolCatalog } from './openapi-tools.js';
import { executeMcpTool } from './http-tools.js';

interface CapturedRequest {
  method: string;
  url: string;
  authorization: string | undefined;
  contentType: string | undefined;
  body: string;
}

async function readRequestBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

function json(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(value));
}

const openApiFixture = {
  openapi: '3.0.3',
  paths: {
    '/api/v1/accounts/{accountId}/messages': {
      get: {
        operationId: 'listAccountMessages',
        parameters: [
          { in: 'path', name: 'accountId', required: true, schema: { type: 'string', minLength: 1 } },
          { in: 'query', name: 'q', schema: { type: 'string', minLength: 1 } },
          { in: 'query', name: 'limit', schema: { type: 'integer', minimum: 1, maximum: 1000 } },
        ],
        responses: {
          200: {
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['messages'],
                  properties: { messages: { type: 'array', items: { type: 'object' } } },
                },
              },
            },
          },
        },
      },
    },
    '/api/v1/messages': {
      get: {
        operationId: 'searchMessages',
        parameters: [
          { in: 'query', name: 'accountId', schema: { type: 'string', minLength: 1 } },
          { in: 'query', name: 'groupId', schema: { type: 'string', minLength: 1 } },
          { in: 'query', name: 'from', schema: { type: 'string', minLength: 10 } },
          { in: 'query', name: 'to', schema: { type: 'string', minLength: 10 } },
          { in: 'query', name: 'q', schema: { type: 'string' } },
          { in: 'query', name: 'order', schema: { type: 'string' } },
          { in: 'query', name: 'sort', schema: { type: 'string' } },
          { in: 'query', name: 'raw', schema: { type: 'string' } },
          { in: 'query', name: 'limit', schema: { type: 'integer', minimum: 1, maximum: 1000 } },
          { in: 'query', name: 'cursor', schema: { type: 'string' } },
        ],
        responses: {
          200: {
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['messages', 'nextCursor', 'search', 'pagination'],
                  properties: {
                    messages: { type: 'array', items: { type: 'object' } },
                    nextCursor: { anyOf: [{ type: 'string' }, { type: 'null' }] },
                    search: { type: 'null' },
                    pagination: {
                      type: 'object',
                      additionalProperties: false,
                      required: ['complete', 'pagesFetched', 'returnedMessageCount', 'truncated'],
                      properties: {
                        complete: { type: 'boolean' },
                        pagesFetched: { type: 'integer' },
                        returnedMessageCount: { type: 'integer' },
                        truncated: { type: 'boolean' },
                      },
                    },
                  },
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
                      required: ['messageId'],
                      properties: { messageId: { type: 'string' } },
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
    '/api/v1/fail': {
      get: {
        operationId: 'failRequest',
        responses: { 200: { description: 'not reached' } },
      },
    },
    '/api/v1/large': {
      get: {
        operationId: 'getLargeResponse',
        responses: { 200: { description: 'large' } },
      },
    },
    '/api/v1/slow': {
      get: {
        operationId: 'getSlowResponse',
        responses: { 200: { description: 'slow' } },
      },
    },
    '/api/v1/empty': {
      get: {
        operationId: 'getEmptyResponse',
        responses: { 200: { description: 'empty' } },
      },
    },
    '/api/v1/invalid-shape': {
      get: {
        operationId: 'getInvalidShape',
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
  },
} as const;

describe('MCP HTTP tool execution', () => {
  const requests: CapturedRequest[] = [];
  let server: Server;
  let baseUrl: URL;

  before(async () => {
    server = createServer(async (request, response) => {
      const body = await readRequestBody(request);
      requests.push({
        method: request.method ?? '',
        url: request.url ?? '',
        authorization: request.headers.authorization,
        contentType: request.headers['content-type'],
        body,
      });
      if (request.url?.endsWith('/api/v1/messages/batch')) return json(response, 200, { received: JSON.parse(body) });
      if (request.url?.startsWith('/gateway/api/v1/messages?')) {
        const url = new URL(request.url, 'http://localhost');
        const hasCursor = url.searchParams.has('cursor');
        const pageMessages = hasCursor
          ? [{ messageId: 'm101' }]
          : Array.from({ length: 100 }, (_, index) => ({ messageId: `m${index + 1}` }));
        return json(response, 200, {
          messages: pageMessages,
          nextCursor: hasCursor ? null : 'cursor-page-2',
          search: null,
          pagination: {
            complete: hasCursor,
            pagesFetched: 1,
            returnedMessageCount: pageMessages.length,
            truncated: false,
          },
        });
      }
      if (request.url?.endsWith('/api/v1/fail')) {
        return json(response, 400, {
          code: 'INVALID_DATE',
          error: 'Invalid calendar date',
          detail: 'sensitive postgres://user:password@example.test/database stack trace',
        });
      }
      if (request.url?.endsWith('/api/v1/large')) return json(response, 200, { value: 'x'.repeat(4096) });
      if (request.url?.endsWith('/api/v1/slow')) {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.write('{"value":');
        setTimeout(() => response.end('"late"}'), 200);
        return;
      }
      if (request.url?.endsWith('/api/v1/empty')) {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end();
        return;
      }
      if (request.url?.endsWith('/api/v1/invalid-shape')) return json(response, 200, { unexpected: true });
      json(response, 200, { messages: [{ messageId: 'm1' }] });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('test server did not expose a TCP address');
    baseUrl = new URL(`http://127.0.0.1:${address.port}/gateway/`);
  });

  after(async () => {
    server.close();
    await once(server, 'close');
  });

  beforeEach(() => {
    requests.length = 0;
  });

  test('maps typed path/query arguments, adds Bearer auth, and returns structured JSON', async () => {
    const catalog = buildMcpToolCatalog(openApiFixture);
    const result = await executeMcpTool(catalog, 'listAccountMessages', {
      accountId: 'account/一',
      q: '故障 report',
      limit: 25,
    }, {
      apiBaseUrl: baseUrl,
      apiToken: 'wg_ai_test-secret',
      timeoutMs: 2000,
      maxResponseBytes: 1024 * 1024,
    });

    assert.equal(result.isError, undefined);
    assert.deepEqual(result.structuredContent, { messages: [{ messageId: 'm1' }] });
    assert.deepEqual(result._meta, { operationId: 'listAccountMessages', httpStatus: 200 });
    assert.deepEqual(result.content, [{
      type: 'text',
      text: JSON.stringify({ messages: [{ messageId: 'm1' }] }),
    }]);
    assert.deepEqual(requests, [{
      method: 'GET',
      url: '/gateway/api/v1/accounts/account%2F%E4%B8%80/messages?q=%E6%95%85%E9%9A%9C+report&limit=25',
      authorization: 'Bearer wg_ai_test-secret',
      contentType: undefined,
      body: '',
    }]);
  });

  test('automatically follows chronological search pages for a complete summary input', async () => {
    const catalog = buildMcpToolCatalog(openApiFixture);
    const result = await executeMcpTool(catalog, 'searchMessages', {
      accountId: 'account-1',
      groupId: 'group-1',
      from: '2026-08-03',
      to: '2026-08-03',
      order: 'asc',
      limit: 100,
    }, {
      apiBaseUrl: baseUrl,
      apiToken: 'wg_ai_test-secret',
      timeoutMs: 2000,
      maxResponseBytes: 1024 * 1024,
    });

    assert.equal(result.isError, undefined);
    const structured = result.structuredContent as {
      messages: Array<{ messageId: string }>;
      nextCursor: string | null;
      search: null;
      pagination: {
        complete: boolean;
        pagesFetched: number;
        returnedMessageCount: number;
        truncated: boolean;
      };
    };
    assert.equal(structured.messages.length, 101);
    assert.equal(structured.messages[0]?.messageId, 'm1');
    assert.equal(structured.messages.at(-1)?.messageId, 'm101');
    assert.equal(structured.nextCursor, null);
    assert.equal(structured.search, null);
    assert.deepEqual(structured.pagination, {
      complete: true,
      pagesFetched: 2,
      returnedMessageCount: 101,
      truncated: false,
    });
    assert.deepEqual(requests.map((request) => request.url), [
      '/gateway/api/v1/messages?accountId=account-1&groupId=group-1&from=2026-08-03&to=2026-08-03&order=asc&limit=100',
      '/gateway/api/v1/messages?accountId=account-1&groupId=group-1&from=2026-08-03&to=2026-08-03&order=asc&limit=100&cursor=cursor-page-2',
    ]);
  });

  test('reports a structured partial result when the MCP message budget is reached', async () => {
    const catalog = buildMcpToolCatalog(openApiFixture);
    const result = await executeMcpTool(catalog, 'searchMessages', {
      accountId: 'account-1',
      groupId: 'group-1',
      from: '2026-08-03',
      to: '2026-08-03',
      order: 'asc',
      limit: 100,
    }, {
      apiBaseUrl: baseUrl,
      apiToken: 'wg_ai_test-secret',
      timeoutMs: 2000,
      maxResponseBytes: 1024 * 1024,
      maxAutoPaginatedMessages: 100,
    });

    assert.equal(result.isError, undefined);
    const structured = result.structuredContent as {
      messages: Array<{ messageId: string }>;
      nextCursor: string | null;
      pagination: {
        complete: boolean;
        pagesFetched: number;
        returnedMessageCount: number;
        truncated: boolean;
      };
    };
    assert.equal(structured.messages.length, 100);
    assert.equal(structured.messages.at(-1)?.messageId, 'm100');
    assert.equal(structured.nextCursor, 'cursor-page-2');
    assert.deepEqual(structured.pagination, {
      complete: false,
      pagesFetched: 1,
      returnedMessageCount: 100,
      truncated: true,
    });
    assert.equal(requests.length, 1, 'do not fetch and discard another page after reaching the budget');
  });

  test('sizes the last request to the remaining message budget', async () => {
    const limits: number[] = [];
    let count = 0;
    const result = await executeMcpTool(buildMcpToolCatalog(openApiFixture), 'searchMessages', { limit: 2 }, {
      apiBaseUrl: baseUrl, apiToken: 'fixture-token', timeoutMs: 2000,
      maxResponseBytes: 100000, maxAutoPaginatedMessages: 5,
      fetch: async (input) => {
        const limit = Number(new URL(String(input)).searchParams.get('limit'));
        limits.push(limit);
        const messages = Array.from({ length: limit }, () => ({ messageId: String(++count) }));
        return Response.json({ messages, nextCursor: `next-${count}`, search: null,
          pagination: { complete: false, pagesFetched: 1, returnedMessageCount: limit, truncated: false } });
      },
    });
    assert.deepEqual(limits, [2, 2, 1]);
    assert.equal((result.structuredContent?.messages as unknown[]).length, 5);
    assert.equal(result.structuredContent?.nextCursor, 'next-5');
  });

  test('incremental byte accounting preserves a resumable page at a UTF-8 response boundary', async () => {
    const first = { messages: [{ messageId: '一', content: '红包 "证据" \\'.repeat(4) }], nextCursor: 'next-1', search: null,
      pagination: { complete: false, pagesFetched: 1, returnedMessageCount: 1, truncated: false } };
    const expected = { ...first, pagination: { ...first.pagination, truncated: true } };
    const budget = Math.max(Buffer.byteLength(JSON.stringify(expected)), Buffer.byteLength(JSON.stringify(first)));
    let calls = 0;
    const result = await executeMcpTool(buildMcpToolCatalog(openApiFixture), 'searchMessages', { limit: 1 }, {
      apiBaseUrl: baseUrl, apiToken: 'fixture-token', timeoutMs: 2000,
      maxResponseBytes: budget, maxAutoPaginatedMessages: 3,
      fetch: async () => Response.json(++calls === 1 ? first : {
        ...first, messages: [{ messageId: '二', content: '继续' }], nextCursor: 'next-2',
      }),
    });
    assert.equal(result.isError, undefined);
    assert.equal(result.structuredContent?.nextCursor, 'next-1');
    assert.equal((result.structuredContent?.messages as unknown[]).length, 1);
    assert.ok(Buffer.byteLength(JSON.stringify(result.structuredContent)) <= budget);
  });

  test('keeps relevance searches page-oriented instead of aggregating discovery results', async () => {
    const catalog = buildMcpToolCatalog(openApiFixture);
    const result = await executeMcpTool(catalog, 'searchMessages', {
      accountId: 'account-1',
      groupId: 'group-1',
      q: '关键字',
      sort: 'relevance',
      order: 'desc',
      limit: 100,
    }, {
      apiBaseUrl: baseUrl,
      apiToken: 'wg_ai_test-secret',
      timeoutMs: 2000,
      maxResponseBytes: 1024 * 1024,
    });

    assert.equal(result.isError, undefined);
    assert.equal((result.structuredContent as { messages: unknown[] }).messages.length, 100);
    assert.equal((result.structuredContent as { nextCursor: string | null }).nextCursor, 'cursor-page-2');
    assert.equal(requests.length, 1);
  });

  test('applies the MCP timeout to the entire automatic pagination walk', async () => {
    const catalog = buildMcpToolCatalog(openApiFixture);
    const delayedFetch: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.searchParams.has('cursor')) {
        await new Promise<void>((resolve) => setTimeout(resolve, 200));
      }
      return fetch(input, init);
    };
    const result = await executeMcpTool(catalog, 'searchMessages', {
      accountId: 'account-1',
      groupId: 'group-1',
      order: 'asc',
      limit: 100,
    }, {
      apiBaseUrl: baseUrl,
      apiToken: 'wg_ai_test-secret',
      timeoutMs: 100,
      maxResponseBytes: 1024 * 1024,
      fetch: delayedFetch,
    });

    assert.equal(result.isError, true);
    assert.equal(result._meta?.errorCode, 'UPSTREAM_TIMEOUT');
  });

  test('reconstructs flattened JSON body arguments without implicit coercion', async () => {
    const catalog = buildMcpToolCatalog(openApiFixture);
    const result = await executeMcpTool(catalog, 'getMessagesBatch', {
      messages: [{ messageId: 'm1' }, { messageId: 'm2' }],
    }, {
      apiBaseUrl: baseUrl,
      apiToken: 'wg_ai_test-secret',
      timeoutMs: 2000,
      maxResponseBytes: 1024 * 1024,
    });

    assert.equal(result.isError, undefined);
    assert.deepEqual(result.structuredContent, {
      received: { messages: [{ messageId: 'm1' }, { messageId: 'm2' }] },
    });
    assert.deepEqual(requests, [{
      method: 'POST',
      url: '/gateway/api/v1/messages/batch',
      authorization: 'Bearer wg_ai_test-secret',
      contentType: 'application/json',
      body: JSON.stringify({ messages: [{ messageId: 'm1' }, { messageId: 'm2' }] }),
    }]);
  });

  test('preserves machine-readable REST errors as MCP tool errors', async () => {
    const catalog = buildMcpToolCatalog(openApiFixture);
    const result = await executeMcpTool(catalog, 'failRequest', {}, {
      apiBaseUrl: baseUrl,
      apiToken: 'wg_ai_test-secret',
      timeoutMs: 2000,
      maxResponseBytes: 1024 * 1024,
    });

    assert.equal(result.isError, true);
    assert.equal(result.structuredContent, undefined);
    assert.deepEqual(result.content, [{
      type: 'text',
      text: JSON.stringify({ code: 'INVALID_DATE', error: 'REST API returned HTTP 400' }),
    }]);
    assert.deepEqual(result._meta, { operationId: 'failRequest', httpStatus: 400, errorCode: 'INVALID_DATE' });
  });

  test('rejects invalid typed arguments before issuing an HTTP request', async () => {
    const catalog = buildMcpToolCatalog(openApiFixture);
    await assert.rejects(
      executeMcpTool(catalog, 'listAccountMessages', { accountId: 'a', limit: '25' }, {
        apiBaseUrl: baseUrl,
        apiToken: 'wg_ai_test-secret',
        timeoutMs: 2000,
        maxResponseBytes: 1024 * 1024,
      }),
      /invalid arguments.*limit/u,
    );
    assert.equal(requests.length, 0);
  });

  test('rejects path arguments that a URL parser would rewrite as dot segments', async () => {
    const catalog = buildMcpToolCatalog(openApiFixture);
    await assert.rejects(
      executeMcpTool(catalog, 'listAccountMessages', { accountId: '..' }, {
        apiBaseUrl: baseUrl,
        apiToken: 'wg_ai_test-secret',
        timeoutMs: 2000,
        maxResponseBytes: 1024 * 1024,
      }),
      /unsafe dot-segment path argument: accountId/u,
    );
    assert.equal(requests.length, 0);
  });

  test('bounds REST response bodies before returning them to an AI client', async () => {
    const catalog = buildMcpToolCatalog(openApiFixture);
    const result = await executeMcpTool(catalog, 'getLargeResponse', {}, {
      apiBaseUrl: baseUrl,
      apiToken: 'wg_ai_test-secret',
      timeoutMs: 2000,
      maxResponseBytes: 100,
    });

    assert.equal(result.isError, true);
    assert.equal(result.structuredContent, undefined);
    assert.deepEqual(result._meta, {
      operationId: 'getLargeResponse',
      httpStatus: 200,
      errorCode: 'UPSTREAM_RESPONSE_TOO_LARGE',
    });
  });

  test('keeps the timeout active while reading a streamed response body', async () => {
    const catalog = buildMcpToolCatalog(openApiFixture);
    const result = await executeMcpTool(catalog, 'getSlowResponse', {}, {
      apiBaseUrl: baseUrl,
      apiToken: 'wg_ai_test-secret',
      timeoutMs: 50,
      maxResponseBytes: 1024 * 1024,
    });

    assert.equal(result.isError, true);
    assert.deepEqual(result._meta, {
      operationId: 'getSlowResponse',
      httpStatus: 200,
      errorCode: 'UPSTREAM_TIMEOUT',
    });
  });

  test('rejects an empty 2xx body instead of inventing a structured JSON object', async () => {
    const catalog = buildMcpToolCatalog(openApiFixture);
    const result = await executeMcpTool(catalog, 'getEmptyResponse', {}, {
      apiBaseUrl: baseUrl,
      apiToken: 'wg_ai_test-secret',
      timeoutMs: 2000,
      maxResponseBytes: 1024 * 1024,
    });

    assert.equal(result.isError, true);
    assert.equal(result.structuredContent, undefined);
    assert.deepEqual(result.content, [{
      type: 'text',
      text: JSON.stringify({
        code: 'UPSTREAM_INVALID_JSON',
        error: 'REST API returned a non-JSON success response',
      }),
    }]);
    assert.deepEqual(result._meta, {
      operationId: 'getEmptyResponse',
      httpStatus: 200,
      errorCode: 'UPSTREAM_INVALID_JSON',
    });
  });

  test('rejects a success payload that violates the advertised MCP output schema', async () => {
    const catalog = buildMcpToolCatalog(openApiFixture);
    const result = await executeMcpTool(catalog, 'getInvalidShape', {}, {
      apiBaseUrl: baseUrl,
      apiToken: 'wg_ai_test-secret',
      timeoutMs: 2000,
      maxResponseBytes: 1024 * 1024,
    });

    assert.equal(result.isError, true);
    assert.equal(result.structuredContent, undefined);
    assert.deepEqual(result.content, [{
      type: 'text',
      text: JSON.stringify({
        code: 'UPSTREAM_INVALID_RESPONSE',
        error: 'REST API success response did not match the advertised output schema',
      }),
    }]);
    assert.deepEqual(result._meta, {
      operationId: 'getInvalidShape',
      httpStatus: 200,
      errorCode: 'UPSTREAM_INVALID_RESPONSE',
    });
  });
});
