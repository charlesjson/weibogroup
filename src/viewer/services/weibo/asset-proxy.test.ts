import assert from 'node:assert/strict';
import { afterEach, describe, test } from 'node:test';
import type { ViewerContext } from '../../context.js';
import { AssetProxyError, proxyAsset } from './asset-proxy.js';
import {
  MAX_AMR_INPUT_BYTES,
  MAX_MP3_OUTPUT_BYTES,
  AmrTranscodeError,
  transcodeAmrToMp3,
} from './amr-transcoder.js';

const originalFetch: typeof fetch = globalThis.fetch;
const testAmr: Buffer<ArrayBuffer> = Buffer.from('#!AMR\namr');

function testContext(cookiesJson = '[]'): ViewerContext {
  return {
    db: {
      accounts: {
        getAccount: async () => ({ accountId: 'a', cookiesJson }),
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
  test('proxies Weibo video CDN ranges without sending the account cookie to the CDN', async () => {
    const context: ViewerContext = testContext(
      JSON.stringify([{ name: 'SUB', value: 'private', domain: '.weibo.com' }]),
    );
    globalThis.fetch = async (input, init) => {
      assert.equal(String(input), 'https://f.video.weibocdn.com/movie.mp4?Expires=123&ssig=original');
      const headers: Headers = new Headers(init?.headers);
      assert.equal(headers.get('range'), 'bytes=0-31');
      assert.equal(headers.has('cookie'), false);
      return new Response('video', {
        status: 206,
        headers: { 'content-type': 'video/mp4', 'content-range': 'bytes 0-31/1000' },
      });
    };
    const result: Awaited<ReturnType<typeof proxyAsset>> = await proxyAsset(
      context,
      'a',
      'https://f.video.weibocdn.com/movie.mp4?Expires=123&ssig=original',
      { rangeHeader: 'bytes=0-31' },
    );
    assert.equal(result.status, 206);
    assert.equal(result.headers['content-range'], 'bytes 0-31/1000');
    await assert.rejects(
      proxyAsset(context, 'a', 'https://f.video.weibocdn.com.evil.test/movie.mp4'),
      (error: unknown) => error instanceof AssetProxyError && error.code === 'ASSET_URL_NOT_ALLOWED',
    );
  });
  test('refresh still checks account ownership before accessing cached or upstream bytes', async () => {
    const context: ViewerContext = testContext();
    let cacheReads: number = 0;
    let fetches: number = 0;
    context.db.accounts.getAccount = async () => undefined;
    context.assetCache.get = async () => {
      cacheReads++;
      return undefined;
    };
    globalThis.fetch = async () => {
      fetches++;
      return new Response('unexpected');
    };
    await assert.rejects(
      proxyAsset(context, 'a', 'https://wx1.sinaimg.cn/a.jpg', { refresh: true, ownerUserId: 'other' }),
      (error: unknown) => error instanceof AssetProxyError && error.code === 'ACCOUNT_NOT_FOUND',
    );
    assert.equal(cacheReads, 0);
    assert.equal(fetches, 0);
  });
  test('explicit refresh bypasses cached image bytes while preserving the signed upstream URL', async () => {
    const context: ViewerContext = testContext();
    const rawUrl = 'https://wx1.sinaimg.cn/file.jpg?Expires=1234567890&ssig=original' satisfies string;
    let fetchCount: number = 0;
    let cacheWrites: number = 0;
    context.assetCache.get = async () => ({
      contentType: 'image/png',
      data: Buffer.from('old'),
      expiresAt: Date.now() + 1000,
    });
    context.assetCache.set = async (url, namespace, entry) => {
      assert.equal(url, rawUrl);
      assert.equal(namespace, 'a');
      assert.equal(entry.data.toString(), 'fresh');
      cacheWrites++;
    };
    globalThis.fetch = async (input, init) => {
      assert.equal(String(input), rawUrl);
      assert.equal(new Headers(init?.headers).get('cache-control'), 'no-cache');
      fetchCount++;
      return new Response('fresh', { headers: { 'content-type': 'image/png' } });
    };
    assert.equal((await proxyAsset(context, 'a', rawUrl)).body.toString(), 'old');
    assert.equal(fetchCount, 0);
    const result: Awaited<ReturnType<typeof proxyAsset>> = await proxyAsset(context, 'a', rawUrl, {
      refresh: true,
    });
    assert.equal(result.body.toString(), 'fresh');
    assert.equal(result.headers['cache-control'], 'no-store');
    assert.equal(fetchCount, 1);
    assert.equal(cacheWrites, 1);
  });

  test('failed refresh stays an error and does not replace a cached image', async () => {
    const context: ViewerContext = testContext();
    let cacheWrites: number = 0;
    context.assetCache.get = async () => ({
      contentType: 'image/png',
      data: Buffer.from('old'),
      expiresAt: Date.now() + 1000,
    });
    context.assetCache.set = async () => {
      cacheWrites++;
    };
    globalThis.fetch = async () => new Response('does not exist', { status: 404 });
    const result: Awaited<ReturnType<typeof proxyAsset>> = await proxyAsset(
      context,
      'a',
      'https://wx1.sinaimg.cn/file.jpg',
      { refresh: true },
    );
    assert.equal(result.status, 404);
    assert.equal(result.headers['cache-control'], 'no-store');
    assert.equal(cacheWrites, 0);
  });
  test('transcodes a complete AMR response without forwarding browser ranges', async () => {
    let requestedHeaders: Record<string, string> | undefined;
    globalThis.fetch = async (_input, init) => {
      requestedHeaders = init?.headers as Record<string, string>;
      return new Response(testAmr, {
        status: 200,
        headers: { 'content-type': 'audio/amr' },
      });
    };
    const result: Awaited<ReturnType<typeof proxyAsset>> = await proxyAsset(
      testContext(),
      'a',
      'https://wx1.sinaimg.cn/voice',
      {
        rangeHeader: 'bytes=0-10',
        transcode: 'mp3',
        sourceFilename: 'voice.amr',
        transcodeRunner: async () => Buffer.from('mp3-bytes'),
      },
    );
    assert.equal(requestedHeaders?.range, undefined);
    assert.equal(result.status, 200);
    assert.equal(result.headers['content-type'], 'audio/mpeg');
    assert.equal(result.headers['cache-control'], 'no-store');
    assert.equal(result.headers['accept-ranges'], undefined);
    assert.equal(result.body.toString(), 'mp3-bytes');
  });

  test('rejects transcode requests without an AMR filename hint', async () => {
    let called: boolean = false;
    globalThis.fetch = async () => {
      called = true;
      return new Response('unexpected');
    };
    await assert.rejects(
      proxyAsset(testContext(), 'a', 'https://wx1.sinaimg.cn/voice.mp3', { transcode: 'mp3' }),
      (error: unknown) => error instanceof AssetProxyError && error.code === 'ASSET_TRANSCODE_NOT_ALLOWED',
    );
    assert.equal(called, false);
  });

  test('does not invoke the converter for a forged AMR filename on non-AMR bytes', async () => {
    let runnerCalled: boolean = false;
    globalThis.fetch = async () =>
      new Response('not-amr', {
        status: 200,
        headers: { 'content-type': 'audio/mpeg' },
      });
    await assert.rejects(
      proxyAsset(testContext(), 'a', 'https://wx1.sinaimg.cn/voice', {
        transcode: 'mp3',
        sourceFilename: 'voice.amr',
        transcodeRunner: async () => {
          runnerCalled = true;
          return Buffer.from('mp3');
        },
      }),
      (error: unknown) =>
        error instanceof AssetProxyError &&
        error.statusCode === 415 &&
        error.code === 'ASSET_TRANSCODE_UNSUPPORTED',
    );
    assert.equal(runnerCalled, false);
  });

  test('upgrades legacy HTTP Sina image URLs before fetching', async () => {
    let requestedUrl: string = '';
    globalThis.fetch = async (input) => {
      requestedUrl = String(input);
      return new Response('gif-bytes', {
        status: 200,
        headers: { 'content-type': 'image/gif' },
      });
    };
    const result: Awaited<ReturnType<typeof proxyAsset>> = await proxyAsset(
      testContext(),
      'a',
      'http://wx1.sinaimg.cn/file.jpg',
    );
    assert.equal(requestedUrl, 'https://wx1.sinaimg.cn/file.jpg');
    assert.equal(result.status, 200);
    assert.equal(result.headers['content-type'], 'image/gif');
    assert.equal(result.body.toString(), 'gif-bytes');
  });

  test('unwraps a Weibo compic page before returning its animated image', async () => {
    const dynamicUrl =
      'https://photo.weibo.com/h5/comment/compic_id/1022:2305976acf865f8ly1geywlxltceg2074074tbp' satisfies string;
    const imageUrl = 'https://wx1.sinaimg.cn/bmiddle/acf865f8ly1geywlxltceg2074074tbp.gif' satisfies string;
    const requestedUrls: string[] = [];
    const requestedHeaders: Array<Record<string, string>> = [];
    globalThis.fetch = async (input, init) => {
      requestedUrls.push(String(input));
      requestedHeaders.push((init?.headers ?? {}) as Record<string, string>);
      if (requestedUrls.length === 1) {
        return new Response(`<html><body><img src="${imageUrl}"></body></html>`, {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      }
      return new Response('gif-bytes', {
        status: 200,
        headers: { 'content-type': 'image/gif' },
      });
    };

    const result: Awaited<ReturnType<typeof proxyAsset>> = await proxyAsset(
      testContext(JSON.stringify([{ name: 'SUB', value: 'cookie', domain: '.weibo.com' }])),
      'a',
      dynamicUrl,
    );
    assert.deepEqual(requestedUrls, [dynamicUrl, imageUrl]);
    assert.equal(requestedHeaders[0]?.cookie, 'SUB=cookie');
    assert.equal(result.status, 200);
    assert.equal(result.headers['content-type'], 'image/gif');
    assert.equal(result.body.toString(), 'gif-bytes');
  });

  test('rejects a compic wrapper that points outside the Sina image CDN', async () => {
    const dynamicUrl =
      'https://photo.weibo.com/h5/comment/compic_id/1022:2305976acf865f8ly1geywlxltceg2074074tbp' satisfies string;
    let requestCount: number = 0;
    globalThis.fetch = async () => {
      requestCount += 1;
      return new Response('<html><body><img src="https://example.com/not-an-emoji.gif"></body></html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    };

    await assert.rejects(
      proxyAsset(
        testContext(JSON.stringify([{ name: 'SUB', value: 'cookie', domain: '.weibo.com' }])),
        'a',
        dynamicUrl,
      ),
      (error: unknown) => error instanceof AssetProxyError && error.code === 'INVALID_DYNAMIC_EMOJI_IMAGE',
    );
    assert.equal(requestCount, 1);
  });

  test('keeps Range forwarding and partial responses for ordinary proxy requests', async () => {
    let requestedHeaders: Record<string, string> | undefined;
    globalThis.fetch = async (_input, init) => {
      requestedHeaders = init?.headers as Record<string, string>;
      return new Response('partial-image', {
        status: 206,
        headers: { 'content-type': 'image/jpeg', 'content-range': 'bytes 0-12/100' },
      });
    };
    const result: Awaited<ReturnType<typeof proxyAsset>> = await proxyAsset(
      testContext(),
      'a',
      'https://wx1.sinaimg.cn/file.jpg',
      {
        rangeHeader: 'bytes=0-12',
      },
    );
    assert.equal(requestedHeaders?.range, 'bytes=0-12');
    assert.equal(result.status, 206);
    assert.equal(result.headers['content-range'], 'bytes 0-12/100');
    assert.equal(result.headers['content-type'], 'image/jpeg');
  });

  test('rejects non-HTTPS URLs for untrusted hosts before fetching', async () => {
    let called: boolean = false;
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
    globalThis.fetch = async () =>
      new Response('x', {
        status: 200,
        headers: { 'content-type': 'image/jpeg', 'content-length': String(200 * 1024 * 1024 + 1) },
      });
    await assert.rejects(
      proxyAsset(testContext(), 'a', 'https://wx1.sinaimg.cn/file.jpg'),
      (error: unknown) => error instanceof AssetProxyError && error.statusCode === 413,
    );
  });
});

describe('AMR transcoder boundaries', () => {
  test('returns runner output for a successful conversion', async () => {
    const result: Buffer<ArrayBufferLike> = await transcodeAmrToMp3(testAmr, {
      runner: async (input) => {
        assert.equal(input, testAmr);
        return Buffer.from('mp3');
      },
    });
    assert.equal(result.toString(), 'mp3');
  });

  test('enforces input and output limits', async () => {
    await assert.rejects(
      transcodeAmrToMp3(Buffer.alloc(MAX_AMR_INPUT_BYTES + 1), { runner: async () => Buffer.from('mp3') }),
      (error: unknown) => error instanceof AmrTranscodeError && error.code === 'AMR_INPUT_TOO_LARGE',
    );
    await assert.rejects(
      transcodeAmrToMp3(testAmr, {
        runner: async () => Buffer.alloc(MAX_MP3_OUTPUT_BYTES + 1),
      }),
      (error: unknown) => error instanceof AmrTranscodeError && error.code === 'AMR_OUTPUT_TOO_LARGE',
    );
  });

  test('maps runner failures and timeout to stable errors', async () => {
    await assert.rejects(
      transcodeAmrToMp3(testAmr, {
        runner: async () => {
          throw new Error('private ffmpeg detail');
        },
      }),
      (error: unknown) =>
        error instanceof AmrTranscodeError &&
        error.code === 'AMR_TRANSCODE_FAILED' &&
        !error.message.includes('private'),
    );
    await assert.rejects(
      transcodeAmrToMp3(testAmr, {
        timeoutMs: 5,
        runner: async (_input, { signal }) =>
          new Promise<Buffer>((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
          }),
      }),
      (error: unknown) => error instanceof AmrTranscodeError && error.code === 'AMR_TRANSCODE_TIMEOUT',
    );
  });

  test('returns a busy error at the independent transcode concurrency limit', async () => {
    let started: number = 0;
    const pending = (): Promise<Buffer<ArrayBufferLike>> =>
      transcodeAmrToMp3(testAmr, {
        timeoutMs: 100,
        runner: async (_input, { signal }) => {
          started += 1;
          return new Promise<Buffer>((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
          });
        },
      });
    const first: Promise<Buffer<ArrayBufferLike>> = pending();
    const second: Promise<Buffer<ArrayBufferLike>> = pending();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(started, 2);
    await assert.rejects(
      transcodeAmrToMp3(testAmr, { runner: async () => Buffer.from('mp3') }),
      (error: unknown) => error instanceof AmrTranscodeError && error.code === 'AMR_TRANSCODE_BUSY',
    );
    await Promise.allSettled([first, second]);
  });

  test('keeps timed-out slots occupied until runners settle', async () => {
    let started: number = 0;
    const releases: Array<(output: Buffer) => void> = [];
    const runner = async (): Promise<Buffer> => {
      started += 1;
      return new Promise<Buffer>((resolve) => releases.push(resolve));
    };
    const first: Promise<Buffer<ArrayBufferLike>> = transcodeAmrToMp3(testAmr, { timeoutMs: 5, runner });
    const second: Promise<Buffer<ArrayBufferLike>> = transcodeAmrToMp3(testAmr, { timeoutMs: 5, runner });
    await assert.rejects(
      first,
      (error: unknown) => error instanceof AmrTranscodeError && error.code === 'AMR_TRANSCODE_TIMEOUT',
    );
    await assert.rejects(
      second,
      (error: unknown) => error instanceof AmrTranscodeError && error.code === 'AMR_TRANSCODE_TIMEOUT',
    );
    assert.equal(started, 2);

    await assert.rejects(
      transcodeAmrToMp3(testAmr, { runner: async () => Buffer.from('mp3') }),
      (error: unknown) => error instanceof AmrTranscodeError && error.code === 'AMR_TRANSCODE_BUSY',
    );

    for (const release of releases) release(Buffer.from('mp3'));
    await new Promise<void>((resolve) => setImmediate(resolve));
    const third: Buffer<ArrayBufferLike> = await transcodeAmrToMp3(testAmr, {
      runner: async () => {
        started += 1;
        return Buffer.from('mp3');
      },
    });
    assert.equal(third.toString(), 'mp3');
    assert.equal(started, 3);
  });
});

test('cancels a queued image fetch immediately without waiting for an upstream slot', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started!: () => void;
  const allStarted = new Promise<void>((resolve) => {
    started = resolve;
  });
  let calls: number = 0;
  globalThis.fetch = async () => {
    if (++calls === 10) started();
    await gate;
    return new Response('image', { headers: { 'content-type': 'image/png' } });
  };
  const occupying: Promise<{ status: number; headers: Record<string, string>; body: Buffer }>[] = Array.from(
    { length: 10 },
    (_, i) => proxyAsset(testContext(), 'a', `https://wx1.sinaimg.cn/${i}.png`),
  );
  await allStarted;
  const controller: AbortController = new AbortController();
  const queued: ReturnType<typeof proxyAsset> = proxyAsset(
    testContext(),
    'a',
    'https://wx1.sinaimg.cn/queued.png',
    {
      signal: controller.signal,
    },
  );
  const rejected: Promise<boolean> = assert.rejects(queued, { name: 'AbortError' }).then(() => true);
  await new Promise<void>((resolve) => setImmediate(resolve));
  controller.abort();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    assert.equal(
      await Promise.race([
        rejected,
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), 100);
        }),
      ]),
      true,
    );
    assert.equal(calls, 10);
  } finally {
    clearTimeout(timer);
    release();
    await Promise.all(occupying);
  }
});

test('applies an export image limit to cache hits as well as new downloads', async () => {
  const context: ViewerContext = testContext();
  context.assetCache.get = async () => ({
    data: Buffer.alloc(8192),
    contentType: 'image/png',
    expiresAt: Date.now() + 1000,
  });
  await assert.rejects(
    proxyAsset(context, 'a', 'https://wx1.sinaimg.cn/cached.png', { maxBytes: 4096 }),
    (error: unknown) => error instanceof AssetProxyError && error.statusCode === 413,
  );
});

test('partial image responses are never committed as complete cached rasters', async () => {
  const context: ViewerContext = testContext();
  let cacheWrites: number = 0;
  context.assetCache.set = async () => {
    cacheWrites++;
  };
  globalThis.fetch = async () =>
    new Response(Buffer.from('partial'), {
      status: 206,
      headers: { 'content-type': 'image/jpeg', 'content-range': 'bytes 0-6/1000' },
    });
  const result: Awaited<ReturnType<typeof proxyAsset>> = await proxyAsset(
    context,
    'a',
    'https://wx1.sinaimg.cn/large/partial.jpg',
  );
  assert.equal(result.status, 206);
  assert.equal(cacheWrites, 0);
});
