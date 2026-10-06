import { expect, test, type Page } from 'playwright/test';
import { normalizeMessage } from '../../src/weibo/normalizer';
import { assetMetadata } from '../../src/weibo/asset-presentation';
import type { WeiboMessage } from '../../src/weibo/api';
import type { Asset, Message } from '../src/types';
import { assertMountedWithoutErrors, installMockApi } from './support/mock-api';
import { presentWeiboShare } from '../src/utils/weibo-share';
import { messageCategory } from '../src/utils/message-types';

function message(raw: WeiboMessage): Message {
  const normalized = normalizeMessage('acc-1', 'group-1', raw);
  return {
    accountId: 'acc-1', groupId: 'group-1', groupName: '产品群',
    messageId: String(raw.id), content: raw.content ?? null,
    messageTime: normalized.message.messageTime ?? 1_700_000_100,
    senderUid: normalized.message.senderUid ?? '80001', senderName: normalized.message.senderName ?? '张三',
    senderAvatarUrl: null, senderProfileUrl: null,
    messageType: normalized.message.messageType ?? null, subType: normalized.message.subType ?? null,
    mediaType: normalized.message.mediaType ?? null, recallStatus: normalized.message.recallStatus ?? null,
    isSystem: normalized.message.isSystem ?? false, messageKind: normalized.message.messageKind ?? 'user_message', isRecalled: false,
    assets: normalized.assets.map((asset): Asset => ({
      accountId: asset.accountId, groupId: asset.groupId, messageId: asset.messageId,
      assetType: asset.assetType, assetKey: asset.assetKey, title: asset.title ?? null, url: asset.url ?? null,
      metadata: assetMetadata(asset.assetType, asset.rawJson),
    })),
  };
}

async function mount(page: Page, rows: Message[]): Promise<void> {
  await installMockApi(page);
  await page.route((url) => ['/api/ui/messages', '/api/ui/messages/window', '/api/ui/messages/context'].includes(url.pathname), route => route.fulfill({ json: { messages: rows, nextCursor: null } }));
  await assertMountedWithoutErrors(page, '/');
}

test('recognizes all observed media codes and structured card overrides', () => {
  const categories = [[0, 'text'], [1, 'image'], [4, 'audio'], [5, 'file'], [9, 'emoticon_card'], [10, 'video'], [11, 'link'], [13, 'red_envelope'], [14, 'weibo_status'], [15, 'animated_emoji']] as const;
  for (const [media_type, expected] of categories) expect(messageCategory(message({ id: '1001', media_type }))).toBe(expected);
  const row = message({ id: '1001', media_type: 13, url_objects: [{ object: { object: { object_type: 'ai_summary', title_main: '主题', summary: '摘要', target_url: 'https://weibo.com/p/123' } } }] });
  expect(messageCategory(row)).toBe('card');
  const forward = message({ id: '1001', forward: { mid: '100', text: '摘要', longText: { longTextContent: '完整正文' }, user: { idstr: '123', screen_name: '作者' } } });
  expect(presentWeiboShare(forward).share).toMatchObject({ texts: ['完整正文'], author: '作者' });
  expect(presentWeiboShare(forward).share?.quotes).toEqual([]);
});

test('renders real mobile voice, collection sticker, location and AI-card shapes', async ({ page }, testInfo) => {
  const rows = [
    message({ id: '1001', media_type: 4, content: '分享语音', fids: ['voice-fid'] }),
    message({ id: '1002', media_type: 9, content: 'http://t.cn/sticker', url_objects: [{ object: { object: { id: 'sticker-1', object_type: 'collection', gif_name: '开心', emoticon_type: '1', pic_ids: ['6acf865f8ly1gez0zyvh3tg2074074415'], target_url: 'https://photo.weibo.com/sticker' } } }] }),
    message({ id: '1003', media_type: 0, content: '分享位置', latitude: '23.13334', longitude: '113.263281', location_address: '广东科学馆' }),
    message({ id: '1004', media_type: 13, content: 'http://t.cn/ai', url_objects: [{ object: { object: { id: 'ai-1', object_type: 'ai_summary', title_main: '今日主题', summary: '这是一段摘要', image: { url: 'https://wx1.sinaimg.cn/cover.jpg' }, target_url: 'https://weibo.com/p/123' } } }] }),
  ];
  await mount(page, rows);
  await expect(page.locator('#message-1001 audio')).toHaveAttribute('src', /fid%3Dvoice-fid/);
  const sticker = page.locator('#message-1002 .rich-sticker');
  await expect(sticker).toHaveCount(1);
  await expect(sticker).toContainText('开心');
  await expect(sticker.locator('.asset-image')).toHaveCount(1);
  await expect(sticker.locator('.asset-image')).toHaveAttribute('src', /6acf865f8ly1gez0zyvh3tg2074074415.gif/);
  await sticker.getByRole('button').click();
  await expect(page.locator('.lightbox-overlay')).toBeVisible();
  await page.getByRole('button', { name: '关闭', exact: true }).click();
  const location = page.locator('#message-1003 .rich-location');
  await expect(location).toContainText('广东科学馆');
  await expect(location.getByRole('link', { name: '在地图中查看' })).toHaveAttribute('href', /position=113.263281,23.13334/);
  const card = page.locator('#message-1004 .rich-card');
  await expect(card).toHaveCount(1);
  await expect(card).toContainText('今日主题');
  await expect(card).toContainText('这是一段摘要');
  await expect(card.locator('.rich-card-cover')).toBeVisible();
  await expect(page.locator('#message-1004 .rich-red_envelope')).toHaveCount(0);
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 1000 });
    await expect.poll(() => card.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    await card.screenshot({ path: testInfo.outputPath(`card-${width}.png`), animations: 'disabled' });
  }
});

test('keeps author, full text and each quote image with the correct status in a multi-post message', async ({ page }) => {
  const row = message({ id: '2001', media_type: 14, content: '看看这两条微博', url_objects: [
    { status: { mid: '101', text: '摘要', isLongText: true, longText: { longTextContent: '第一条完整正文<br>第二行' }, user: { screen_name: '甲作者', idstr: '123' }, original_pic: 'https://wx1.sinaimg.cn/large/root.jpg', retweeted_status: { mid: '103', text: '引用摘要', isLongText: true, user: { screen_name: '原作者', idstr: '456' }, original_pic: 'https://wx1.sinaimg.cn/large/quote.jpg' } } },
    { status: { mid: '102', text: '第二条正文', user: { screen_name: '乙作者', idstr: '789' }, original_pic: 'https://wx1.sinaimg.cn/large/second.jpg' } },
  ] });
  await mount(page, [row]);
  const cards = page.locator('#message-2001 .weibo-share-card');
  await expect(cards).toHaveCount(2);
  await expect(cards.nth(0)).toContainText('第一条完整正文');
  await expect(cards.nth(0).getByRole('link', { name: '甲作者', exact: true })).toHaveAttribute('href', 'https://weibo.com/u/123');
  const quote = cards.nth(0).locator('.share-quote');
  await expect(quote).toContainText('@原作者');
  await expect(quote).toContainText('当前为原文摘要');
  await expect(quote.locator('.asset-image')).toHaveAttribute('src', /quote.jpg/);
  await expect(cards.nth(1)).toContainText('乙作者');
  await expect(cards.nth(1).locator('.asset-image')).toHaveAttribute('src', /second.jpg/);
  await expect(page.locator('#message-2001 > div > .assets > .asset-image-wrap')).toHaveCount(0);
});

test('shows actionable red envelopes, file sizes, video posters, and media failures', async ({ page }) => {
  const file = message({ id: '3001', media_type: 5, file: { file_url: 'https://example.com/report.pdf', name: '报告.pdf', file_size: 2097152 } });
  const audio = message({ id: '3002', media_type: 4, voice: { audio_url: 'https://wx1.sinaimg.cn/voice.amr', duration: 61 } });
  const video = message({ id: '3003', media_type: 10, video: { play_url: 'https://wx1.sinaimg.cn/video.mp4', cover_url: 'https://wx1.sinaimg.cn/poster.jpg', duration: 125 } });
  const red = message({ id: '3004', media_type: 13, content: '祝福红包', red_envelope: { target_url: 'sinaweibo://redpacket?id=123', description: '恭喜发财' } });
  await mount(page, [file, audio, video, red]);
  await expect(page.locator('#message-3001 .file-card')).toContainText('2.0 MB');
  await expect(page.locator('#message-3002 .media-meta')).toContainText('1:01');
  await page.locator('#message-3002 audio').evaluate(el => el.dispatchEvent(new Event('error')));
  await expect(page.locator('#message-3002')).toContainText('语音暂时无法播放');
  await expect(page.locator('#message-3002 a[download]')).toHaveCount(1);
  await expect(page.locator('#message-3003 .video-poster')).toHaveAttribute('src', /poster.jpg/);
  await page.locator('#message-3003 .video-placeholder').click();
  await expect(page.locator('#message-3003 video')).toHaveAttribute('src', /video.mp4/);
  await page.locator('#message-3003 video').evaluate(el => el.dispatchEvent(new Event('error')));
  await expect(page.locator('#message-3003 .video-hint-error')).toBeVisible();
  await expect(page.locator('#message-3004 .rich-red_envelope')).toContainText('恭喜发财');
  await expect(page.locator('#message-3004').getByRole('link', { name: '用微博打开' })).toHaveAttribute('href', 'sinaweibo://redpacket?id=123');
});

test('keeps unknown files downloadable and incomplete or unsafe assets visible without executable links', async ({ page }) => {
  const row: Message = { ...message({ id: '4001', media_type: 999 }), assets: [
    { accountId: 'acc-1', groupId: 'group-1', messageId: '4001', assetType: 'fid', assetKey: 'unknown-fid', title: null, url: null },
    { accountId: 'acc-1', groupId: 'group-1', messageId: '4001', assetType: 'card', assetKey: 'missing', title: null, url: 'javascript:alert(1)' },
    { accountId: 'acc-1', groupId: 'group-1', messageId: '4001', assetType: 'image', assetKey: 'missing-image', title: null, url: null },
  ] };
  await mount(page, [row]);
  await expect(page.locator('#message-4001 .file-card')).toHaveAttribute('href', /fid%3Dunknown-fid/);
  await expect(page.locator('#message-4001 .rich-card')).toContainText('附件内容暂不可用');
  await expect(page.locator('#message-4001 .asset-missing')).toBeVisible();
  await expect(page.locator('a[href^="javascript:"]')).toHaveCount(0);
  await mount(page, [message({ id: '1001', media_type: 999 })]);
  await expect(page.locator('#message-1001')).toContainText('未知消息类型');
});
