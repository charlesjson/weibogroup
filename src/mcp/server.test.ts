import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { loadMcpConfig } from './server.js';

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
  });

  test('rejects missing credentials, unsafe URLs, and implicit numeric coercion', () => {
    assert.throws(() => loadMcpConfig({}), /WEIBOGROUP_API_TOKEN is required/u);
    assert.throws(() => loadMcpConfig({
      WEIBOGROUP_API_TOKEN: 'token',
      WEIBOGROUP_API_BASE_URL: 'file:///tmp/api',
    }), /must use http or https/u);
    assert.throws(() => loadMcpConfig({
      WEIBOGROUP_API_TOKEN: 'token',
      WEIBOGROUP_MCP_TIMEOUT_MS: '10seconds',
    }), /must be an integer/u);
  });
});
