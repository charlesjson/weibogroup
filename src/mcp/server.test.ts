import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  fetchOpenApiDocument,
  loadMcpConfig,
  mcpStartupFailureMessage,
  McpConfigurationError,
} from './server.js';
import { McpCatalogError } from './openapi-tools.js';

describe('MCP server configuration', () => {
  test('uses explicit bounded defaults and preserves a reverse-proxy base path', () => {
    const config = loadMcpConfig({
      WEIBOGROUP_API_TOKEN: '  wg_ai_test-token  ',
      WEIBOGROUP_API_BASE_URL: 'https://example.test/weibogroup',
    });

    assert.equal(config.apiToken, 'wg_ai_test-token');
    assert.equal(config.apiBaseUrl.toString(), 'https://example.test/weibogroup');
    assert.equal(config.openApiUrl.toString(), 'https://example.test/weibogroup/api/docs/json');
    assert.equal(config.timeoutMs, 30_000);
    assert.equal(config.maxResponseBytes, 4 * 1024 * 1024);
    assert.equal(config.maxAutoPaginatedMessages, 2_000);
  });

  test('rejects missing credentials, unsafe URLs, and implicit numeric coercion', () => {
    assert.throws(() => loadMcpConfig({}), /WEIBOGROUP_API_TOKEN is required/u);
    assert.throws(() => loadMcpConfig({
      WEIBOGROUP_API_TOKEN: 'token',
      WEIBOGROUP_API_BASE_URL: 'file:///tmp/api',
    }), /must use http or https/u);
    assert.throws(() => loadMcpConfig({
      WEIBOGROUP_API_TOKEN: 'token',
      WEIBOGROUP_API_BASE_URL: 'https://example.test/api?token=wrong-place',
    }), /must not contain query parameters/u);
    assert.throws(() => loadMcpConfig({
      WEIBOGROUP_API_TOKEN: 'token',
      WEIBOGROUP_MCP_TIMEOUT_MS: '10seconds',
    }), /must be an integer/u);
    assert.throws(() => loadMcpConfig({
      WEIBOGROUP_API_TOKEN: 'token',
      WEIBOGROUP_MCP_MAX_AUTO_PAGINATED_MESSAGES: '0',
    }), /must be between 1 and 10000/u);
  });

  test('never forwards the API token to a cross-origin OpenAPI URL', async () => {
    const authorizations: Array<string | null> = [];
    const fetchImpl: typeof fetch = async (_input, init) => {
      authorizations.push(new Headers(init?.headers).get('authorization'));
      return new Response(JSON.stringify({ openapi: '3.0.3', paths: {} }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
    const base = loadMcpConfig({
      WEIBOGROUP_API_TOKEN: 'wg_ai_private',
      WEIBOGROUP_API_BASE_URL: 'https://api.example.test/root',
    });
    await fetchOpenApiDocument(base, fetchImpl);
    await fetchOpenApiDocument({
      ...base,
      openApiUrl: new URL('https://docs.example.test/openapi.json'),
    }, fetchImpl);

    assert.deepEqual(authorizations, ['Bearer wg_ai_private', null]);
  });

  test('does not include an OpenAPI error body in startup errors', async () => {
    const config = loadMcpConfig({ WEIBOGROUP_API_TOKEN: 'wg_ai_private' });
    const fetchImpl: typeof fetch = async () => new Response(
      'sensitive postgres://user:password@example.test/database stack trace',
      { status: 500, headers: { 'content-type': 'text/plain' } },
    );

    await assert.rejects(
      fetchOpenApiDocument(config, fetchImpl),
      (error: unknown) => error instanceof Error
        && error.message === 'OpenAPI endpoint returned HTTP 500'
        && !error.message.includes('postgres://'),
    );
  });

  test('maps untrusted catalog and unexpected failures to stable startup log text', () => {
    assert.equal(
      mcpStartupFailureMessage(new McpCatalogError(
        'unsafe /api/v1/postgres://user:password@example.test with\ncontrol characters',
      )),
      'OpenAPI document is not compatible with MCP tool discovery',
    );
    assert.equal(
      mcpStartupFailureMessage(new Error('postgres://user:password@example.test')),
      'Unexpected MCP startup failure',
    );
    assert.equal(
      mcpStartupFailureMessage(new McpConfigurationError('WEIBOGROUP_API_TOKEN is required')),
      'WEIBOGROUP_API_TOKEN is required',
    );
  });
});
