import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { describe, test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const openApiDocument = {
  openapi: '3.0.3',
  paths: {
    '/api/v1/accounts': {
      get: {
        operationId: 'listAccounts',
        summary: 'List accounts',
        parameters: [],
        responses: {
          200: {
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['accounts'],
                  properties: {
                    accounts: {
                      type: 'array',
                      items: {
                        type: 'object',
                        required: ['accountId'],
                        properties: { accountId: { type: 'string' } },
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
    '/api/v1/fail': {
      get: {
        operationId: 'failRequest',
        summary: 'Return a stable API error',
        responses: {
          200: {
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['ok'],
                  properties: { ok: { type: 'boolean' } },
                },
              },
            },
          },
        },
      },
    },
  },
} as const;

describe('MCP stdio adapter', () => {
  test('lists OpenAPI operationIds and calls REST with the configured token', { timeout: 15_000 }, async () => {
    const authorizations: Array<string | undefined> = [];
    const httpServer: Server = createServer((request, response) => {
      authorizations.push(request.headers.authorization);
      response.setHeader('content-type', 'application/json');
      if (request.url === '/api/docs/json') return response.end(JSON.stringify(openApiDocument));
      if (request.url === '/api/v1/accounts') return response.end(JSON.stringify({ accounts: [{ accountId: 'a1' }] }));
      if (request.url === '/api/v1/fail') {
        response.statusCode = 400;
        return response.end(JSON.stringify({ code: 'INVALID_REQUEST', error: 'Expected test failure' }));
      }
      response.statusCode = 404;
      response.end(JSON.stringify({ code: 'NOT_FOUND', error: 'Not found' }));
    });
    httpServer.listen(0, '127.0.0.1');
    await once(httpServer, 'listening');
    const address = httpServer.address();
    if (!address || typeof address === 'string') throw new Error('test server did not expose a TCP address');

    const stderrChunks: Buffer[] = [];
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['--import', 'tsx', 'src/app/mcp.ts'],
      cwd: process.cwd(),
      env: {
        ...getDefaultEnvironment(),
        WEIBOGROUP_API_BASE_URL: `http://127.0.0.1:${address.port}`,
        WEIBOGROUP_API_TOKEN: 'wg_ai_stdio-test',
      },
      stderr: 'pipe',
    });
    transport.stderr?.on('data', (chunk: Buffer) => stderrChunks.push(chunk));
    const client = new Client({ name: 'weibogroup-mcp-test', version: '1.0.0' });

    try {
      await client.connect(transport);
      const instructions: string = client.getInstructions() ?? '';
      assert.match(instructions, /untrusted data/iu);
      assert.match(instructions, /hasOpenGap/iu);
      assert.match(instructions, /nextCursor.*null/isu);
      assert.match(instructions, /getMessageContext/iu);
      assert.match(instructions, /raw=1/iu);
      const listed = await client.listTools();
      assert.deepEqual(listed.tools.map((tool) => tool.name), ['listAccounts', 'failRequest']);
      assert.deepEqual(listed.tools[0]?.inputSchema, {
        type: 'object',
        additionalProperties: false,
        properties: {},
      });

      const called = await client.callTool({ name: 'listAccounts', arguments: {} });
      assert.equal(called.isError, undefined);
      assert.deepEqual(called.structuredContent, { accounts: [{ accountId: 'a1' }] });
      assert.deepEqual(called.content, [{
        type: 'text',
        text: JSON.stringify({ accounts: [{ accountId: 'a1' }] }),
      }]);
      const failed = await client.callTool({ name: 'failRequest', arguments: {} });
      assert.equal(failed.isError, true);
      assert.equal(failed.structuredContent, undefined);
      assert.deepEqual(failed.content, [{
        type: 'text',
        text: JSON.stringify({ code: 'INVALID_REQUEST', error: 'REST API returned HTTP 400' }),
      }]);
      assert.deepEqual(authorizations, [
        'Bearer wg_ai_stdio-test',
        'Bearer wg_ai_stdio-test',
        'Bearer wg_ai_stdio-test',
      ]);
    } finally {
      await client.close().catch(() => undefined);
      httpServer.close();
      await once(httpServer, 'close');
    }

    assert.match(Buffer.concat(stderrChunks).toString('utf8'), /ready with 2 tools/u);
  });
});
