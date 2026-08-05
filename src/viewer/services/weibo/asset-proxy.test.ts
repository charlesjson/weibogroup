import assert from 'node:assert/strict';
import { afterEach, describe, test } from 'node:test';
import type { ViewerContext } from '../../context.js';
import { AssetProxyError, proxyAsset } from './asset-proxy.js';

const originalFetch = globalThis.fetch;

function testContext(): ViewerContext {
  return {
    db: {
      accounts: {
        getAccount: async () => ({ accountId: 'a', cookiesJson: '[]' }),
      },
    },
    assetCache: {
      get: async () => undefined,
      set: async () => undefined,
    },
  } as unknown as ViewerContext;
}

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe('asset proxy resource boundaries', () => {
  test('upgrades legacy HTTP Sina image URLs before fetching', async () => {
    let requestedUrl = '';
    globalThis.fetch = async (input) => {
      requestedUrl = String(input);
      return new Response('gif-bytes', {
        status: 200,
        headers: { 'content-type': 'image/gif' },
      });
    };
    const result = await proxyAsset(testContext(), 'a', 'http://wx1.sinaimg.cn/file.jpg');
    assert.equal(requestedUrl, 'https://wx1.sinaimg.cn/file.jpg');
    assert.equal(result.status, 200);
    assert.equal(result.headers['content-type'], 'image/gif');
    assert.equal(result.body.toString(), 'gif-bytes');
  });

  test('rejects non-HTTPS URLs for untrusted hosts before fetching', async () => {
    let called = false;
    globalThis.fetch = async () => {
      called = true;
      return new Response('unexpected');
    };
    await assert.rejects(
      proxyAsset(testContext(), 'a', 'http://untrusted.example/file.jpg'),
      (error: unknown) => error instanceof AssetProxyError && error.statusCode === 400,
    );
    assert.equal(called, false);
  });

  test('does not follow a redirect to a disallowed host', async () => {
    globalThis.fetch = async (_input, init) => {
      assert.equal(init?.redirect, 'manual');
      return new Response(null, {
        status: 302,
        headers: { location: 'https://untrusted.example/file.jpg' },
      });
    };
    await assert.rejects(
      proxyAsset(testContext(), 'a', 'https://wx1.sinaimg.cn/file.jpg'),
      (error: unknown) => error instanceof AssetProxyError && error.code === 'ASSET_URL_NOT_ALLOWED',
    );
  });

  test('rejects oversized responses from Content-Length without buffering them', async () => {
    globalThis.fetch = async () => new Response('x', {
      status: 200,
      headers: { 'content-type': 'image/jpeg', 'content-length': String(200 * 1024 * 1024 + 1) },
    });
    await assert.rejects(
      proxyAsset(testContext(), 'a', 'https://wx1.sinaimg.cn/file.jpg'),
      (error: unknown) => error instanceof AssetProxyError && error.statusCode === 413,
    );
  });
});
