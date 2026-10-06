import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assetMetadata, presentAsset, weiboPlainText } from './asset-presentation.js';

test('projects full text, author and quoted pictures without exposing upstream user data', () => {
  const raw = {
    mid: '100', text: '摘要', isLongText: true,
    longText: { longTextContent: '完整正文<br>第二行 [笑而不语]' },
    user: { idstr: '123', screen_name: '作者', avatar_large: 'https://wx1.sinaimg.cn/avatar.jpg', verified_contact_mobile: 'secret', access_token: 'secret' },
    retweeted_status: { mid: 101, text: '原文摘要', isLongText: true, user: { id: 456, screen_name: '原作者' }, original_pic: 'https://wx1.sinaimg.cn/large/pic.gif' },
  };
  const asset = presentAsset({ assetType: 'weibo_status', title: '摘要', rawJson: raw });
  assert.equal('rawJson' in asset, false);
  assert.deepEqual(asset.metadata, {
    kind: 'post', targetUrl: 'https://weibo.com/detail/100', text: '完整正文\n第二行 [笑而不语]',
    author: { name: '作者', url: 'https://weibo.com/u/123', avatarUrl: 'https://wx1.sinaimg.cn/avatar.jpg' },
    quotedPost: { url: 'https://weibo.com/detail/101', text: '原文摘要', truncated: true, author: { name: '原作者', url: 'https://weibo.com/u/456' }, images: ['https://wx1.sinaimg.cn/large/pic.gif'] },
  });
  assert.equal(JSON.stringify(asset).includes('secret'), false);
});

test('renders the nested collection shape used by media_type=9 stickers', () => {
  const result = assetMetadata('url', { object: { object: { object_type: 'collection', gif_name: '开心', emoticon_type: '1', pic_ids: ['6acf865f8ly1gez0zyvh3tg2074074415'], target_url: 'https://photo.weibo.com/sticker' } } });
  assert.equal(result?.kind, 'sticker');
  assert.deepEqual(result?.images, ['https://wx1.sinaimg.cn/large/6acf865f8ly1gez0zyvh3tg2074074415.gif']);
  assert.equal(result?.title, '开心');
});

test('keeps AI cards using a red-envelope code as cards and preserves location_address', () => {
  const card = assetMetadata('red_envelope', { url_objects: [{ object: { object: { object_type: 'ai_summary', title_main: '主题', summary: '摘要', image: { url: 'https://wx1.sinaimg.cn/cover.jpg' }, target_url: 'https://weibo.com/p/123' } } }] });
  assert.equal(card?.kind, 'card');
  assert.equal(card?.thumbnailUrl, 'https://wx1.sinaimg.cn/cover.jpg');
  assert.deepEqual(assetMetadata('location', { latitude: '0', longitude: '0', location_address: '赤道' })?.location, { latitude: 0, longitude: 0, address: '赤道' });
  assert.equal(assetMetadata('location', { latitude: '91', longitude: '0' })?.location, undefined);
});

test('bounds recursive quotes and text and rejects active HTML and unsafe URLs', () => {
  assert.equal(weiboPlainText('<script>alert(1)</script><a href="javascript:alert(1)">点击</a><img alt="[笑]" src="bad">&amp;'), '点击[笑]&');
  const raw: Record<string, unknown> = { mid: '100', text: 'x'.repeat(25_000), user: { name: 'test', avatar_large: 'javascript:alert(1)' }, url: 'data:text/html,bad' };
  raw.retweeted_status = raw;
  const result = assetMetadata('weibo_status', raw);
  assert.equal(result?.text?.length, 20_000);
  assert.equal(result?.truncated, true);
  assert.equal(result?.author?.avatarUrl, undefined);
  assert.equal(result?.quotedPost, undefined);
  assert.equal(result?.targetUrl, 'https://weibo.com/detail/100');
});
