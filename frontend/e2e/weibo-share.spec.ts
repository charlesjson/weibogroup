import { expect, test, type Page } from 'playwright/test';
import type { Asset } from '../src/types';
import { presentWeiboShare, splitWeiboReposts } from '../src/utils/weibo-share';
import { assertMountedWithoutErrors, installMockApi, messages } from './support/mock-api';

const sourceUrl = 'http://weibo.com/1111681197/Rl6fij8pQ';
const imageUrl = 'http://wx1.sinaimg.cn/large/583a5a24gy1ihov6yg6rzj20h09mu4qq.jpg';
const articleUrl = 'http://t.cn/AXWYCKw7';
const articleBody = `【世相】李春平“世纪骗局”：没有百亿遗产，文物盗卖大案与他有关${articleUrl}`;
const articleText = `${articleBody} ​`;
const repostText = '//@出版人周筠://@老曲-LQ:外号“大虾米”，住甘家口百万庄一带的50/60后，都知道他的“传奇”是编的//@夏语冰96:听过李春平的传奇故事[允悲][允悲]……';

function asset(assetType: string, url: string | null, title: string | null, assetKey = url ?? assetType): Asset {
  return { accountId: 'acc-1', groupId: 'group-1', messageId: '1001', assetType, assetKey, url, title };
}

const shareAssets = [
  asset('card', articleUrl, articleText),
  asset('url', imageUrl, imageUrl),
  asset('url', sourceUrl, '老简宁'),
  asset('weibo_status', 'https://weibo.com/detail/1234567890', repostText),
];

const authorUrl = 'http://blog.sina.com.cn/u/1480219172';
const actualShareAssets = [
  asset('content_url', sourceUrl, sourceUrl),
  asset('forward', 'https://weibo.com/detail/5349850992345488', articleText),
  asset('image', null, null, '5350231694377748'),
  asset('image', imageUrl, null),
  asset('url', sourceUrl, null),
  asset('url', authorUrl, '老简宁'),
  asset('weibo_status', 'https://weibo.com/detail/5350289004560586', repostText),
];

test('reassembles the supplied share while preserving unrelated attachments', () => {
  const file = asset('file', 'https://example.com/report.pdf', '报告.pdf');
  const duplicateImage = asset('image', imageUrl, null, 'pic-1');
  const result = presentWeiboShare({ content: sourceUrl, assets: [...shareAssets, duplicateImage, file] });
  expect(result.share).toMatchObject({ url: sourceUrl, author: '老简宁', texts: [articleBody, repostText], links: [] });
  expect(result.share?.images).toHaveLength(1);
  expect(result.assets).toEqual([file]);
  expect(result.hideContent).toBe(true);
});

test('recognizes the author profile and nested original post in the production asset shape', () => {
  const result = presentWeiboShare({ content: sourceUrl, assets: actualShareAssets });
  expect(result.share).toMatchObject({
    url: sourceUrl, author: '老简宁', authorUrl, texts: [articleBody, repostText],
    links: ['https://weibo.com/detail/5349850992345488'],
  });
  expect(result.share?.images).toHaveLength(1);
  expect(result.assets).toEqual([actualShareAssets[2]]);
});

test('keeps each repost sender and comment, including empty forwarding remarks', () => {
  expect(splitWeiboReposts(repostText)).toEqual([
    { sender: '出版人周筠', text: '' },
    { sender: '老曲-LQ', text: '外号“大虾米”，住甘家口百万庄一带的50/60后，都知道他的“传奇”是编的' },
    { sender: '夏语冰96', text: '听过李春平的传奇故事[允悲][允悲]……' },
  ]);
  expect(splitWeiboReposts('我的评论\n//@张三：原帖\n第二行')).toEqual([
    { sender: null, text: '我的评论' },
    { sender: '张三', text: '原帖\n第二行' },
  ]);
});

test('keeps plain links, profiles and ambiguous multiple shares in their original form', () => {
  for (const content of ['https://example.com', 'https://weibo.com/1111681197', 'https://weibo.com.evil.test/111/Rl6fij8pQ']) {
    const input = { content, assets: [asset('card', content, '普通卡片')] };
    expect(presentWeiboShare(input)).toEqual({ share: null, assets: input.assets, hideContent: false });
  }
  const assets = [...shareAssets, asset('weibo_status', 'https://weibo.com/detail/222222', '另一条微博')];
  expect(presentWeiboShare({ content: sourceUrl, assets })).toEqual({ share: null, assets, hideContent: false });
});

test('preserves a user comment and only folds a standalone permalink', () => {
  const content = `推荐看看 ${sourceUrl}`;
  const result = presentWeiboShare({ content, assets: shareAssets });
  expect(result.share).not.toBeNull();
  expect(result.hideContent).toBe(false);
  const older = presentWeiboShare({ content: sourceUrl, assets: shareAssets.filter((item) => item.assetType !== 'weibo_status') });
  expect(older.share?.texts).toEqual([articleBody]);
  expect(older.hideContent).toBe(true);
});

async function mountShare(page: Page, content = sourceUrl): Promise<void> {
  await installMockApi(page);
  await page.route((url) => ['/api/ui/messages', '/api/ui/messages/window', '/api/ui/messages/context'].includes(url.pathname), (route) => route.fulfill({
    json: { messages: [{ ...messages[0], senderName: '茴字的1970种写法', content, assets: actualShareAssets }], nextCursor: null },
  }));
  await assertMountedWithoutErrors(page, '/');
}

test('renders one share card with a compact link, image preview and separate repost rows', async ({ page }, testInfo) => {
  await mountShare(page);
  const message = page.locator('#message-1001');
  const card = message.locator('.weibo-share-card');
  await expect(card).toHaveCount(1);
  await expect(card).toContainText('李春平“世纪骗局”');
  await expect(card).toContainText('老简宁');
  await expect(card.getByRole('link', { name: '老简宁' })).toHaveAttribute('href', authorUrl);
  await expect(message.locator('a[href="' + sourceUrl + '"]')).toHaveCount(1);
  await expect(card.getByRole('link', { name: '查看原微博' })).toHaveAttribute('href', sourceUrl);
  await expect(card.getByRole('link', { name: '网页链接' })).toHaveAttribute('href', articleUrl);
  await expect(card.locator('.share-repost')).toHaveCount(3);
  await expect(card.locator('.weibo-emoji')).toHaveCount(2);
  await expect(card.locator('.asset-image')).toHaveAttribute('src', `/api/ui/assets/proxy?accountId=acc-1&url=${encodeURIComponent(imageUrl)}`);
  await expect(message.locator('.special-card')).toHaveCount(0);
  await expect(message.locator('.message-type-fallback')).toHaveCount(0);

  await card.getByRole('button').click();
  await expect(page.locator('.lightbox-overlay')).toBeVisible();
  await page.getByRole('button', { name: '关闭' }).click();

  for (const width of [1440, 768, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await expect.poll(() => card.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
    const messageBox = await message.boundingBox();
    const cardBox = await card.boundingBox();
    expect(cardBox!.x + cardBox!.width).toBeLessThanOrEqual(messageBox!.x + messageBox!.width + 1);
    if (width === 1440 || width === 390) await card.screenshot({ path: testInfo.outputPath(`share-${width}.png`) });
  }
});

test('keeps user comments and highlighted source URLs visible beside the card', async ({ page }) => {
  const content = `推荐看看 ${sourceUrl}`;
  await mountShare(page, content);
  await expect(page.locator('#message-1001 .message-content')).toContainText(content);
  await expect(page.locator('.weibo-share-card')).toHaveCount(1);

  await page.route((url) => ['/api/ui/messages', '/api/ui/messages/window'].includes(url.pathname), (route) => route.fulfill({
    json: { messages: [{
      ...messages[0], content: sourceUrl, assets: shareAssets,
      search: { highlights: [{ field: 'content', start: 0, end: sourceUrl.length, matchedText: sourceUrl }] },
    }], nextCursor: null },
  }));
  await page.reload();
  await expect(page.locator('#message-1001 .message-content .search-term-highlight')).toHaveText(sourceUrl);
});

test('shows a placeholder when a shared image expires', async ({ page }) => {
  await mountShare(page);
  await page.route('**/api/ui/assets/proxy?*', (route) => route.fulfill({ status: 404, body: 'expired' }));
  await page.reload();
  await expect(page.locator('.weibo-share-card .asset-missing')).toHaveText('图片已过期或不可用');
  await expect(page.locator('.weibo-share-card .asset-image')).toHaveCount(0);
  await expect(page.getByRole('link', { name: '查看原微博' })).toHaveAttribute('href', sourceUrl);
});
