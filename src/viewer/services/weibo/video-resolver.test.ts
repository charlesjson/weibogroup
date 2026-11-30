import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { AssetProxyError } from './asset-proxy.js';
import { resolveWeiboVideo } from './video-resolver.js';

const originalFetch: typeof fetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});
function context(found = true) {
  return {
    db: {
      accounts: {
        getAccount: async (_id: string, owner?: string) => {
          assert.equal(owner, 'owner');
          return found
            ? { cookiesJson: JSON.stringify([{ name: 'SUB', value: 'saved-cookie', domain: '.weibo.com' }]) }
            : undefined;
        },
      },
    },
  };
}

test('resolves the actual short-link shape and uses the redirected video ID, not the status fid', async () => {
  const calls: string[] = [];
  globalThis.fetch = async (input, init) => {
    const url: string = String(input);
    calls.push(url);
    if (url.startsWith('https://t.cn/')) {
      assert.equal(new Headers(init?.headers).has('cookie'), false);
      assert.equal(init?.redirect, 'manual');
      return new Response('<a href="https://video.weibo.com/show?fid=1034:5351098072891420">here</a>');
    }
    assert.equal(new URL(url).hostname, 'weibo.com');
    assert.equal(new Headers(init?.headers).get('cookie'), 'SUB=saved-cookie');
    assert.deepEqual(JSON.parse(new URLSearchParams(String(init?.body)).get('data')!), {
      Component_Play_Playinfo: { oid: '1034:5351098072891420' },
    });
    return Response.json({
      code: '100000',
      data: {
        Component_Play_Playinfo: {
          title: '微博视频',
          duration: 61,
          urls: {
            '标清 480P': '//f.video.weibocdn.com/low.mp4?Expires=1',
            '高清 720P': '//f.video.weibocdn.com/high.mp4?Expires=1',
          },
          cover_image: 'https://wx1.sinaimg.cn/cover.jpg',
          user: { cookie: 'private' },
        },
      },
    });
  };
  const result: Awaited<ReturnType<typeof resolveWeiboVideo>> = await resolveWeiboVideo(
    context(),
    'a',
    'http://t.cn/AXWeNIWW',
    'owner',
  );
  assert.deepEqual(result, {
    videoUrl: 'https://f.video.weibocdn.com/high.mp4?Expires=1',
    title: '微博视频',
    durationSeconds: 61,
    thumbnailUrl: 'https://wx1.sinaimg.cn/cover.jpg',
  });
  assert.equal(calls.length, 2);
  assert.equal(JSON.stringify(result).includes('private'), false);
});

test('rejects unowned accounts, arbitrary source URLs and unsafe short-link redirects before fetching them', async () => {
  let calls: number = 0;
  globalThis.fetch = async () => {
    calls++;
    return new Response('', { status: 302, headers: { location: 'http://127.0.0.1/private' } });
  };
  await assert.rejects(
    resolveWeiboVideo(context(false), 'a', 'https://t.cn/AXWeNIWW', 'owner'),
    (error: unknown) => error instanceof AssetProxyError && error.code === 'ACCOUNT_NOT_FOUND',
  );
  await assert.rejects(
    resolveWeiboVideo(context(), 'a', 'https://evil.test/video', 'owner'),
    (error: unknown) => error instanceof AssetProxyError && error.code === 'VIDEO_LINK_NOT_SUPPORTED',
  );
  assert.equal(calls, 0);
  await assert.rejects(
    resolveWeiboVideo(context(), 'a', 'https://t.cn/AXWeNIWW', 'owner'),
    (error: unknown) => error instanceof AssetProxyError && error.code === 'VIDEO_LINK_NOT_SUPPORTED',
  );
  assert.equal(calls, 1);
});

test('rejects untrusted streams and oversized metadata and does not leak upstream errors', async () => {
  const page = 'https://video.weibo.com/show?fid=1034:5351098072891420' satisfies string;
  for (const url of ['https://evil.test/video.mp4', 'http://127.0.0.1/video.mp4', 'javascript:alert(1)']) {
    globalThis.fetch = async () =>
      Response.json({ code: '100000', data: { Component_Play_Playinfo: { urls: { HD: url } } } });
    await assert.rejects(
      resolveWeiboVideo(context(), 'a', page, 'owner'),
      (error: unknown) => error instanceof AssetProxyError && error.code === 'VIDEO_UNAVAILABLE',
    );
  }
  globalThis.fetch = async () =>
    new Response('private', { headers: { 'content-length': String(3 * 1024 * 1024) } });
  await assert.rejects(
    resolveWeiboVideo(context(), 'a', page, 'owner'),
    (error: unknown) => error instanceof AssetProxyError && error.code === 'VIDEO_METADATA_TOO_LARGE',
  );
});
