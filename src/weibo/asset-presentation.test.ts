import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assetMetadata, linkedShareMetadata, presentAsset, weiboPlainText } from './asset-presentation.js';

test('does not turn explicit media into location or card assets because of incidental fields', () => {
  for (const type of ['fid', 'image', 'audio', 'video', 'file']) {
    const metadata: ReturnType<typeof assetMetadata> = assetMetadata(type, {
      latitude: 23,
      longitude: 113,
      object_type: 'video',
      title: '媒体标题',
      cover_url: 'https://example.com/cover.jpg',
    });
    assert.equal(metadata?.kind, undefined, type);
    assert.equal(metadata?.title, '媒体标题');
  }
});

test('corrects legacy sparse linked cards and status placeholders without losing their destinations', () => {
  const card: {
    media_type: number;
    url_objects: { info: { url_long: string }; object: { object: { object_type: string } } }[];
  } = {
    media_type: 13,
    url_objects: [
      { info: { url_long: 'https://example.com/share' }, object: { object: { object_type: 'webpage' } } },
    ],
  };
  assert.deepEqual(assetMetadata('red_envelope', card), {
    kind: 'card',
    targetUrl: 'https://example.com/share',
  });
  const post: { media_type: number; url_objects: { status: { mid: string; text: string } }[] } = {
    media_type: 13,
    url_objects: [{ status: { mid: '123', text: '微博正文' } }],
  };
  assert.equal(assetMetadata('red_envelope', post)?.kind, 'post');
  assert.equal(presentAsset({ assetType: 'red_envelope', rawJson: post }).assetType, 'red_envelope'); // resource key stays stable
});

test('presents legacy synthetic red envelopes carrying a user-profile object as profiles', () => {
  const raw: {
    type: number;
    media_type: number;
    content: string;
    url_objects: {
      info: { url_long: string };
      user: { idstr: string; screen_name: string; description: string; verified_contact_mobile: string };
    }[];
  } = {
    type: 321,
    media_type: 13,
    content: 'http://weibo.com/u/5464236560',
    url_objects: [
      {
        info: { url_long: 'http://weibo.com/u/5464236560' },
        user: {
          idstr: '5464236560',
          screen_name: '分享的用户',
          description: '用户简介',
          verified_contact_mobile: 'private',
        },
      },
    ],
  };
  const metadata: ReturnType<typeof assetMetadata> = assetMetadata('red_envelope', raw);
  assert.equal(metadata?.kind, 'profile');
  assert.equal(metadata?.title, '分享的用户');
  assert.equal(metadata?.targetUrl, 'https://weibo.com/u/5464236560');
  assert.equal(JSON.stringify(metadata).includes('private'), false);
});

test('projects full text, author and quoted pictures without exposing upstream user data', () => {
  const raw = {
    mid: '100',
    text: '摘要',
    isLongText: true,
    longText: { longTextContent: '完整正文<br>第二行 [笑而不语]' },
    user: {
      idstr: '123',
      screen_name: '作者',
      avatar_large: 'https://wx1.sinaimg.cn/avatar.jpg',
      verified_contact_mobile: 'secret',
      access_token: 'secret',
    },
    retweeted_status: {
      mid: 101,
      text: '原文摘要',
      isLongText: true,
      user: { id: 456, screen_name: '原作者' },
      original_pic: 'https://wx1.sinaimg.cn/large/pic.gif',
    },
  } satisfies {
    mid: string;
    text: string;
    isLongText: boolean;
    longText: { longTextContent: string };
  } & Record<string, unknown>;
  const asset: Record<string, unknown> = presentAsset({
    assetType: 'weibo_status',
    title: '摘要',
    rawJson: raw,
  });
  assert.equal('rawJson' in asset, false);
  assert.deepEqual(asset.metadata, {
    kind: 'post',
    targetUrl: 'https://weibo.com/detail/100',
    text: '完整正文\n第二行 [笑而不语]',
    author: { name: '作者', url: 'https://weibo.com/u/123', avatarUrl: 'https://wx1.sinaimg.cn/avatar.jpg' },
    quotedPost: {
      url: 'https://weibo.com/detail/101',
      text: '原文摘要',
      truncated: true,
      author: { name: '原作者', url: 'https://weibo.com/u/456' },
      images: ['https://wx1.sinaimg.cn/large/pic.gif'],
    },
  });
  assert.equal(JSON.stringify(asset).includes('secret'), false);
});

test('renders the nested collection shape used by media_type=9 stickers', () => {
  const result: ReturnType<typeof assetMetadata> = assetMetadata('url', {
    object: {
      object: {
        object_type: 'collection',
        gif_name: '开心',
        emoticon_type: '1',
        pic_ids: ['6acf865f8ly1gez0zyvh3tg2074074415'],
        target_url: 'https://photo.weibo.com/sticker',
      },
    },
  });
  assert.equal(result?.kind, 'sticker');
  assert.deepEqual(result?.images, ['https://wx1.sinaimg.cn/large/6acf865f8ly1gez0zyvh3tg2074074415.gif']);
  assert.equal(result?.title, '开心');
});

test('exposes a video short link when a shared status contains video metadata but no stream', () => {
  const result: ReturnType<typeof assetMetadata> = assetMetadata('weibo_status', {
    mid: '5351098169952633',
    fid: 5351098079772887,
    biz_ids: [230444],
    text: '贾志国终于暴露了本性…… http://t.cn/AXWeNIWW ​',
  });
  assert.equal(result?.videoPageUrl, 'http://t.cn/AXWeNIWW');
  assert.equal(result?.videoUrl, undefined);
  assert.equal(
    assetMetadata('weibo_status', { mid: '100', text: '普通文章 http://t.cn/AXWeNIWW' })?.videoPageUrl,
    undefined,
  );
});

test('recovers only the matching archived post aliases and keeps asset resource keys stable', () => {
  const shortUrl = 'http://t.cn/video' satisfies string;
  const sourceUrl = 'https://weibo.com/123/Ro9Yx7SBN' satisfies string;
  const status: {
    mid: string;
    text: string;
    user: { idstr: string; screen_name: string; access_token: string };
  } = {
    mid: '100',
    text: '微博正文',
    user: { idstr: '123', screen_name: '作者', access_token: 'private' },
  };
  const linkedShares: ReturnType<typeof linkedShareMetadata> = linkedShareMetadata({
    url_objects: [
      { url_short: shortUrl, info: { url_long: sourceUrl }, status },
      { url_short: 'http://t.cn/other', status: { mid: '101', text: '另一条微博' } },
    ],
  });
  const row: {
    assetType: string;
    assetKey: string;
    url: string;
    rawJson: {
      mid: string;
      text: string;
      user: { idstr: string; screen_name: string; access_token: string };
    };
  } = {
    assetType: 'weibo_status',
    assetKey: '100',
    url: 'https://weibo.com/detail/100',
    rawJson: status,
  };
  const asset: Record<string, unknown> = presentAsset(row, linkedShares);
  assert.equal(asset.assetType, row.assetType);
  assert.equal(asset.assetKey, row.assetKey);
  assert.equal(asset.url, row.url);
  assert.deepEqual(asset.metadata, {
    kind: 'post',
    text: '微博正文',
    targetUrl: row.url,
    urlAliases: [shortUrl, sourceUrl],
    author: { name: '作者', url: 'https://weibo.com/u/123' },
  });
  assert.equal(JSON.stringify(asset).includes('private'), false);
  assert.equal('rawJson' in asset, false);
  assert.equal(
    assetMetadata('weibo_status', { mid: '102', text: '无关微博' }, linkedShares)?.urlAliases,
    undefined,
  );
});

test('keeps article URL aliases bounded to explicit navigable link fields', () => {
  const metadata: ReturnType<typeof assetMetadata> = assetMetadata('url', {
    url_short: 'http://t.cn/article',
    url_ori: 'javascript:alert(1)',
    url_long: 'https://user:password@example.com/private',
    info: { url_long: 'https://weibo.com/p/article' },
    object: { object: { object_type: 'article', title: '文章', target_url: 'https://weibo.com/p/article' } },
  });
  assert.equal(metadata?.targetUrl, 'https://weibo.com/p/article');
  assert.deepEqual(metadata?.urlAliases, ['http://t.cn/article']);
});

test('keeps AI cards using a red-envelope code as cards and preserves location_address', () => {
  const card: ReturnType<typeof assetMetadata> = assetMetadata('red_envelope', {
    url_objects: [
      {
        object: {
          object: {
            object_type: 'ai_summary',
            title_main: '主题',
            summary: '摘要',
            image: { url: 'https://wx1.sinaimg.cn/cover.jpg' },
            target_url: 'https://weibo.com/p/123',
          },
        },
      },
    ],
  });
  assert.equal(card?.kind, 'card');
  assert.equal(card?.thumbnailUrl, 'https://wx1.sinaimg.cn/cover.jpg');
  assert.deepEqual(
    assetMetadata('location', { latitude: '0', longitude: '0', location_address: '赤道' })?.location,
    { latitude: 0, longitude: 0, address: '赤道' },
  );
  assert.equal(assetMetadata('location', { latitude: '91', longitude: '0' })?.location, undefined);
});

test('bounds recursive quotes and text and rejects active HTML and unsafe URLs', () => {
  assert.equal(
    weiboPlainText(
      '<script>alert(1)</script><a href="javascript:alert(1)">点击</a><img alt="[笑]" src="bad">&amp;',
    ),
    '点击[笑]&',
  );
  const raw: Record<string, unknown> = {
    mid: '100',
    text: 'x'.repeat(25_000),
    user: { name: 'test', avatar_large: 'javascript:alert(1)' },
    url: 'data:text/html,bad',
  };
  raw.retweeted_status = raw;
  const result: ReturnType<typeof assetMetadata> = assetMetadata('weibo_status', raw);
  assert.equal(result?.text?.length, 20_000);
  assert.equal(result?.truncated, true);
  assert.equal(result?.author?.avatarUrl, undefined);
  assert.equal(result?.quotedPost, undefined);
  assert.equal(result?.targetUrl, 'https://weibo.com/detail/100');
});
