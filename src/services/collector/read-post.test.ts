import assert from 'node:assert/strict';
import test from 'node:test';
import type { BrowserContext } from 'playwright';
import { postTarget, postBid, statusBody, resolvePostTarget } from '../../weibo/post.js';
import { readLivePost } from './read-post.js';

test('normalizes desktop BIDs and mobile MIDs to one post', () => {
  const mid = '3501756485200075' satisfies string;
  assert.equal(postBid(mid), 'z0JH2lOMb');
  for (const url of [
    'https://weibo.com/123/' + postBid(mid) + '?from=feed',
    'https://m.weibo.cn/status/' + mid,
    'https://weibo.com/detail/' + mid,
  ])
    assert.equal(postTarget(url)?.mid, mid);
  for (const bad of [
    'https://weibo.com@evil.invalid/detail/123',
    'https://weibo.com.evil.invalid/detail/123',
    'https://weibo.com:8443/detail/123',
    'file:///etc/passwd',
    'https://weibo.com/u/123',
    'https://t.cn/../foo/bar',
  ])
    assert.equal(postTarget(bad), undefined);
});
test('short links use anonymous requests and validate each hop before following', async () => {
  const calls: string[] = [];
  const resolver =
    (to: string): typeof fetch =>
    async (input, options) => {
      calls.push(String(input));
      assert.equal(options?.credentials, 'omit');
      assert.equal(options?.redirect, 'manual');
      return new Response(null, { status: 302, headers: { location: to } });
    };
  assert.equal(
    (await resolvePostTarget('https://t.cn/AbC', Date.now() + 2000, resolver('https://weibo.com/detail/123')))
      .mid,
    '123',
  );
  await assert.rejects(
    resolvePostTarget('https://t.cn/AbC', Date.now() + 2000, resolver('http://127.0.0.1/')),
    /UNSUPPORTED/,
  );
  await assert.rejects(
    resolvePostTarget('https://t.cn/AbC', Date.now() + 2000, resolver('/AbC')),
    /UNSUPPORTED/,
  );
  assert.deepEqual(calls, Array(3).fill('https://t.cn/AbC'));
});
const pace = <T>(op: () => Promise<T>): Promise<T> => op();
function mockSession(show: unknown, long: unknown, render?: () => unknown) {
  const urls: string[] = [];
  let opened: number = 0,
    closed: number = 0;
  const context = {
    request: {
      get: async (url: string) => {
        urls.push(url);
        return {
          ok: () => true,
          json: async () => (url.includes('/longtext') ? long : show),
          dispose: async () => {},
        };
      },
    },
    newPage: async () => {
      opened++;
      return {
        route: async () => {},
        routeWebSocket: async () => {},
        addInitScript: async () => {},
        goto: async () => {},
        waitForFunction: async () => ({ jsonValue: render, dispose: async () => {} }),
        close: async () => {
          closed++;
        },
      };
    },
  } as unknown as BrowserContext;
  return { context, urls, counts: () => [opened, closed] };
}
test('reads long text and nested repost independently, without opening a page', async () => {
  const text: string = '长文😀'.repeat(20000);
  const m: ReturnType<typeof mockSession> = mockSession(
    {
      idstr: '123',
      text_raw: '转发评论',
      retweeted_status: { idstr: '456', text: '摘要', isLongText: true },
    },
    { data: { longTextContent: text } },
  );
  const r: Awaited<ReturnType<typeof readLivePost>> = await readLivePost(
    m.context,
    'https://weibo.com/detail/123',
    Date.now() + 5000,
    pace,
  );
  assert.equal(r.complete, true);
  assert.equal(r.post.text, '转发评论');
  assert.equal(r.post.quotedPost?.text, text);
  assert.match(m.urls[1]!, /longtext\?id=456$/);
  assert.deepEqual(m.counts(), [0, 0]);
});
test('page fallback checks the ID and closes only its own page on every exit', async () => {
  for (const [render, success] of [
    [() => ({ mid: '123', text: '正文' }), true],
    [() => ({ mid: '456', text: '其他微博' }), false],
    [
      () => {
        throw new Error('timeout');
      },
      false,
    ],
  ] as const) {
    const m: ReturnType<typeof mockSession> = mockSession({ mid: '999', text: 'unexpected' }, null, render);
    const read: ReturnType<typeof readLivePost> = readLivePost(
      m.context,
      'https://weibo.com/detail/123',
      Date.now() + 5000,
      pace,
    );
    if (success) assert.equal((await read).source, 'page');
    else await assert.rejects(read, /POST_UNAVAILABLE/);
    assert.deepEqual(m.counts(), [1, 1]);
  }
  assert.equal(statusBody({ mid: '123', text: '转发', retweeted_status: { deleted: 1 } })?.complete, false);
});
