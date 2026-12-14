import { expect, test, type Page } from 'playwright/test';
import type { Asset } from '../src/types';
import { presentWeiboShare, splitWeiboReposts } from '../src/utils/weibo-share';
import { presentMessageAssets } from '../src/utils/asset-presentation';
import { canonicalMediaUrl, isHevcVideoUrl, mediaUrlExpires } from '../src/utils/assets';
import { assertMountedWithoutErrors, installMockApi, messages } from './support/mock-api';

const sourceUrl = 'http://weibo.com/1111681197/Rl6fij8pQ' satisfies string;
const imageUrl = 'http://wx1.sinaimg.cn/large/583a5a24gy1ihov6yg6rzj20h09mu4qq.jpg' satisfies string;
const articleUrl = 'http://t.cn/AXWYCKw7' satisfies string;
const articleBody: '【世相】李春平“世纪骗局”：没有百亿遗产，文物盗卖大案与他有关http://t.cn/AXWYCKw7' = `【世相】李春平“世纪骗局”：没有百亿遗产，文物盗卖大案与他有关${articleUrl}`;
const articleText: '【世相】李春平“世纪骗局”：没有百亿遗产，文物盗卖大案与他有关http://t.cn/AXWYCKw7 ​' = `${articleBody} ​`;
const repostText =
  '//@出版人周筠://@老曲-LQ:外号“大虾米”，住甘家口百万庄一带的50/60后，都知道他的“传奇”是编的//@夏语冰96:听过李春平的传奇故事[允悲][允悲]……' satisfies string;

function asset(
  assetType: string,
  url: string | null,
  title: string | null,
  assetKey = url ?? assetType,
): Asset {
  return { accountId: 'acc-1', groupId: 'group-1', messageId: '1001', assetType, assetKey, url, title };
}

const shareAssets: Asset[] = [
  asset('card', articleUrl, articleText),
  asset('url', imageUrl, imageUrl),
  asset('url', sourceUrl, '老简宁'),
  asset('weibo_status', 'https://weibo.com/detail/1234567890', repostText),
];

const authorUrl = 'http://blog.sina.com.cn/u/1480219172' satisfies string;
const actualShareAssets: Asset[] = [
  asset('content_url', sourceUrl, sourceUrl),
  asset('forward', 'https://weibo.com/detail/5349850992345488', articleText),
  asset('image', null, null, '5350231694377748'),
  asset('image', imageUrl, null),
  asset('url', sourceUrl, null),
  asset('url', authorUrl, '老简宁'),
  asset('weibo_status', 'https://weibo.com/detail/5350289004560586', repostText),
];

test('prefers structured full posts over duplicate legacy summaries regardless of asset order', () => {
  const url = 'https://weibo.com/detail/123' satisfies string;
  const legacy: Asset = asset('weibo_status', url, '旧摘要', 'legacy');
  const rich: {
    metadata: { kind: 'post'; targetUrl: string; text: string; author: { name: string }; images: string[] };
    accountId: string;
    groupId: string;
    messageId: string;
    assetKey: string;
    assetType: string;
    url: string | null;
    title: string | null;
  } = {
    ...asset('red_envelope', null, null, 'old-placeholder'),
    metadata: {
      kind: 'post' as const,
      targetUrl: url,
      text: '完整正文',
      author: { name: '作者' },
      images: [imageUrl],
    },
  };
  for (const assets of [
    [legacy, rich],
    [rich, legacy],
  ]) {
    const result: ReturnType<typeof presentWeiboShare> = presentWeiboShare({ content: url, assets });
    expect(result.share).toMatchObject({ texts: ['完整正文'], author: '作者' });
    expect(result.share?.images).toHaveLength(1);
    expect(result.assets).toEqual([]);
  }
  const summary: {
    assetKey: string;
    metadata: {
      text: string;
      truncated: boolean;
      kind: 'post';
      targetUrl: string;
      author: { name: string };
      images: string[];
    };
    accountId: string;
    groupId: string;
    messageId: string;
    assetType: string;
    url: string | null;
    title: string | null;
  } = {
    ...rich,
    assetKey: 'summary',
    metadata: { ...rich.metadata, text: '结构化摘要', truncated: true },
  };
  for (const assets of [
    [summary, rich],
    [rich, summary],
  ]) {
    expect(presentWeiboShare({ content: url, assets }).share?.texts).toEqual(['完整正文']);
  }
});

test('reassembles the supplied share while preserving unrelated attachments', () => {
  const file: Asset = asset('file', 'https://example.com/report.pdf', '报告.pdf');
  const duplicateImage: Asset = asset('image', imageUrl, null, 'pic-1');
  const result: ReturnType<typeof presentWeiboShare> = presentWeiboShare({
    content: sourceUrl,
    assets: [...shareAssets, duplicateImage, file],
  });
  expect(result.share).toMatchObject({
    url: sourceUrl,
    author: '老简宁',
    texts: [repostText],
    quotes: [{ text: articleBody, url: articleUrl }],
    links: [],
  });
  expect(result.share?.images).toHaveLength(1);
  expect(result.assets).toEqual([file]);
  expect(result.hideContent).toBe(true);
});

test('recognizes the author profile and nested original post in the production asset shape', () => {
  const result: ReturnType<typeof presentWeiboShare> = presentWeiboShare({
    content: sourceUrl,
    assets: actualShareAssets,
  });
  expect(result.share).toMatchObject({
    url: sourceUrl,
    author: '老简宁',
    authorUrl,
    texts: [repostText],
    quotes: [{ text: articleBody, url: 'https://weibo.com/detail/5349850992345488' }],
    links: [],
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

test('keeps plain links and profiles, and gives multiple statuses separate cards', () => {
  for (const content of [
    'https://example.com',
    'https://weibo.com/1111681197',
    'https://weibo.com.evil.test/111/Rl6fij8pQ',
  ]) {
    const input: { content: string; assets: Asset[] } = {
      content,
      assets: [asset('card', content, '普通卡片')],
    };
    expect(presentWeiboShare(input)).toEqual({ share: null, assets: input.assets, hideContent: false });
  }
  const assets: Asset[] = [
    ...shareAssets,
    asset('weibo_status', 'https://weibo.com/detail/222222', '另一条微博'),
  ];
  const result: ReturnType<typeof presentWeiboShare> = presentWeiboShare({ content: sourceUrl, assets });
  expect(result.shares).toHaveLength(2);
  expect(result.shares?.map((share) => share.texts)).toEqual([[repostText], ['另一条微博']]);
  expect(result.assets).toContain(shareAssets[1]);
  expect(result.hideContent).toBe(false);
});

test('preserves a user comment and only folds a standalone permalink', () => {
  const content: '推荐看看 http://weibo.com/1111681197/Rl6fij8pQ' = `推荐看看 ${sourceUrl}`;
  const result: ReturnType<typeof presentWeiboShare> = presentWeiboShare({ content, assets: shareAssets });
  expect(result.share).not.toBeNull();
  expect(result.hideContent).toBe(false);
  const older: ReturnType<typeof presentWeiboShare> = presentWeiboShare({
    content: sourceUrl,
    assets: shareAssets.filter((item) => item.assetType !== 'weibo_status'),
  });
  expect(older.share?.texts).toEqual([articleBody]);
  expect(older.hideContent).toBe(true);
});

test('folds only card-owned links and media while preserving comments and unrelated attachments', () => {
  const shortUrl = 'http://t.cn/article' satisfies string;
  const targetUrl = 'https://weibo.com/p/article' satisfies string;
  const coverUrl = 'https://wx1.sinaimg.cn/large/cover.jpg' satisfies string;
  const card: Asset = {
    ...asset('card', targetUrl, '文章'),
    metadata: {
      kind: 'card',
      targetUrl,
      urlAliases: [shortUrl],
      thumbnailUrl: coverUrl,
      images: [imageUrl],
    },
  };
  const file: Asset = asset('file', 'https://example.com/report.pdf', '报告.pdf');
  const image: Asset = asset('image', 'https://wx1.sinaimg.cn/large/unrelated.jpg', null);
  const link: Asset = asset('url', 'https://example.com/related', '补充链接');
  const assets: Asset[] = [
    card,
    asset('url', targetUrl, null),
    asset('image', coverUrl, null),
    asset('url', imageUrl, null),
    file,
    image,
    link,
  ];
  for (const content of [shortUrl, `推荐看看 ${shortUrl}`, 'http://t.cn/unrelated', null]) {
    const result: ReturnType<typeof presentMessageAssets> = presentMessageAssets({ content, assets });
    expect(result.assets).toEqual([card, file, image, link]);
    expect(result.hideContent).toBe(content === shortUrl);
  }
});

test('preserves media from an unused legacy summary when the selected full post does not display it', () => {
  const url = 'https://weibo.com/detail/123' satisfies string;
  const summary: Asset = {
    ...asset('weibo_status', url, '摘要', 'summary'),
    metadata: {
      kind: 'post',
      targetUrl: url,
      text: '摘要',
      truncated: true,
      images: [imageUrl],
    },
  };
  const full: Asset = {
    ...asset('weibo_status', url, '全文', 'full'),
    metadata: {
      kind: 'post',
      targetUrl: url,
      text: '全文',
    },
  };
  const image: Asset = asset('image', imageUrl, null);
  const result: ReturnType<typeof presentMessageAssets> = presentMessageAssets({
    content: url,
    assets: [summary, full, image],
  });
  expect(result.share?.texts).toEqual(['全文']);
  expect(result.share?.images).toEqual([]);
  expect(result.assets).toEqual([image]);
});

test('merges red envelope card, placeholder, and duplicate links into one red_envelope card', () => {
  const targetUrl = 'https://weibo.com/p/2327026000215453318' satisfies string;
  const shortUrl = 'http://t.cn/AXH9RXvz' satisfies string;
  const iconUrl =
    'https://img.t.sinajs.cn/t4/appstyle/red_envelope/images/mobile/new_red/card_icon140_new.png' satisfies string;
  const card: Asset = {
    ...asset('card', null, 'card', '5373253423464534:card'),
    metadata: {
      kind: 'card',
      title: '愿赌服输',
      description: '@拾人牙慧的复读机的红包',
      targetUrl,
      thumbnailUrl: iconUrl,
      urlAliases: [shortUrl],
    },
  };
  const placeholder: Asset = {
    ...asset('red_envelope', null, '收到红包消息，请在手机上查看', '5373253423464534:red-envelope'),
    metadata: {
      kind: 'red_envelope',
      title: '收到红包消息，请在手机上查看',
    },
  };
  const result: ReturnType<typeof presentMessageAssets> = presentMessageAssets({
    content: '收到红包消息，请在手机上查看',
    assets: [
      card,
      placeholder,
      asset('scheme', 'sinaweibo://mpdialog?set_id=6000215453318', null),
      asset('url', iconUrl, null),
      asset('url', targetUrl, null),
      asset('url', shortUrl, null),
    ],
  });
  expect(result.hideContent).toBe(true);
  expect(result.assets).toHaveLength(1);
  expect(result.assets[0]).toMatchObject({
    assetType: 'red_envelope',
    title: '愿赌服输',
    url: targetUrl,
    metadata: {
      kind: 'red_envelope',
      title: '愿赌服输',
      description: '@拾人牙慧的复读机的红包',
      targetUrl,
      thumbnailUrl: iconUrl,
    },
  });
});

test('suppresses noisy search_topic cards and schemes when hashtag is already in message text', () => {
  const topicUrl =
    'https://s.weibo.com/weibo/%23%E5%95%86%E4%B8%9A%E5%B0%B1%E6%98%AF%E8%BF%99%E6%A0%B7%23' satisfies string;
  const topicThumb = 'http://ww2.sinaimg.cn/thumb150/c0705d58jw1ei7t3yd67nj2050050web.jpg' satisfies string;
  const musicUrl = 'https://y.music.163.com/m/program?id=3733862554' satisfies string;
  const musicShort = 'http://t.cn/AXH9mL3B' satisfies string;
  const topicCard: Asset = {
    ...asset('url', topicUrl, null, topicUrl),
    metadata: {
      kind: 'card',
      title: '商业就是这样',
      description: '@短线狙击手的微博\n专注短线+波段，追求稳步盈利！！！',
      targetUrl: topicUrl,
      thumbnailUrl: topicThumb,
    },
  };
  const musicCard: Asset = {
    ...asset('url', musicUrl, null, musicUrl),
    metadata: {
      kind: 'card',
      targetUrl: musicUrl,
      urlAliases: [musicShort],
    },
  };
  const result: ReturnType<typeof presentMessageAssets> = presentMessageAssets({
    content: '分享了#商业就是这样#的声音《声音：商业小样54》: http://t.cn/AXH9mL3B (来自@网易云音乐)',
    assets: [
      asset('content_url', `${musicShort} (来自@网易云音乐`, `${musicShort} (来自@网易云音乐`),
      asset(
        'scheme',
        'sinaweibo://searchall?containerid=231522&q=%23%E5%95%86%E4%B8%9A%E5%B0%B1%E6%98%AF%E8%BF%99%E6%A0%B7%23',
        '商业就是这样',
      ),
      asset('scheme', 'sinaweibo://sendweibo?title=参与话题&content=#商业就是这样#', null),
      topicCard,
      musicCard,
      asset('url', musicShort, null),
      asset('url', topicThumb, null),
    ],
  });
  expect(result.hideContent).toBe(false);
  expect(result.assets.filter((a) => a.assetType !== 'content_url')).toEqual([musicCard]);
});

async function mountShare(page: Page, content = sourceUrl, assets = actualShareAssets): Promise<void> {
  await installMockApi(page);
  await page.route(
    (url) =>
      ['/api/ui/messages', '/api/ui/messages/window', '/api/ui/messages/context'].includes(url.pathname),
    (route) =>
      route.fulfill({
        json: {
          messages: [{ ...messages[0], senderName: '茴字的1970种写法', content, assets }],
          nextCursor: null,
        },
      }),
  );
  await assertMountedWithoutErrors(page, '/');
}

test('renders forwarding remarks above a distinct original-post quote regardless of asset order', async ({
  page,
}, testInfo) => {
  const original =
    '2025 年初 DeepSeek R1 发布后，举国欢欣，很多单位都把私有化部署 DeepSeek R1 作为政绩，也就随之诞生了“DeepSeek 一体机”行情。很多公司甭管原本是卖啥的，只要有客户关系，都想着做这个生意。\n\n当然，买归买，用归用，大部分单位买了之后主要是放着。\n\n现在看来，放着也没什么不对——如果当初采' satisfies string;
  const comment =
    '有 h20 购买需求的可以联系我，有出售需求的也可以联系我；当然，有 h200 购买需求的可以联系我，有 h200 出售需求的也可以联系我。 h100、b200、b300、pro6000 以及 5090、4090（单卡、双卡、四卡、八卡）收售需求的都可以联系我😊' satisfies string;
  const originalUrl = 'https://weibo.com/detail/5349850992345488' satisfies string;
  const assets: Asset[] = [
    asset('forward', originalUrl, original),
    asset('weibo_status', 'https://weibo.com/detail/5350289004560586', comment),
  ];
  for (const ordered of [assets, [...assets].reverse()]) {
    expect(presentWeiboShare({ content: sourceUrl, assets: ordered }).share).toMatchObject({
      texts: [comment],
      quotes: [{ text: original, url: originalUrl }],
      links: [],
    });
  }
  await mountShare(page, sourceUrl, assets);
  const card: ReturnType<typeof page.locator> = page.locator('.weibo-share-card');
  const text: string = await card.innerText();
  expect(text.indexOf(comment)).toBeLessThan(text.indexOf(original.split('\n')[0]));
  await expect(card.locator('.share-quote')).toContainText(original);
  await expect(card.locator('.share-quote a[href="' + originalUrl + '"]')).toHaveCount(1);
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 1000 });
    await expect
      .poll(() => card.evaluate((element) => element.scrollWidth <= element.clientWidth + 1))
      .toBe(true);
    await card.screenshot({ path: testInfo.outputPath(`quoted-share-${width}.png`), animations: 'disabled' });
  }
});

test('renders one share card with a compact link, image preview and separate repost rows', async ({
  page,
}, testInfo) => {
  await mountShare(page);
  const message: ReturnType<typeof page.locator> = page.locator('#message-1001');
  const card: ReturnType<typeof message.locator> = message.locator('.weibo-share-card');
  await expect(card).toHaveCount(1);
  await expect(card).toContainText('李春平“世纪骗局”');
  await expect(card).toContainText('老简宁');
  await expect(card.getByRole('link', { name: '老简宁' })).toHaveAttribute('href', authorUrl);
  await expect(message.locator('a[href="' + sourceUrl + '"]')).toHaveCount(1);
  await expect(card.getByRole('link', { name: '查看原微博' })).toHaveAttribute('href', sourceUrl);
  await expect(card.getByRole('link', { name: '网页链接' })).toHaveAttribute('href', articleUrl);
  await expect(card.locator('.share-repost')).toHaveCount(3);
  await expect(card.locator('.weibo-emoji')).toHaveCount(2);
  await expect(card.locator('.asset-image')).toHaveAttribute(
    'src',
    `/api/ui/assets/proxy?accountId=acc-1&url=${encodeURIComponent(imageUrl)}`,
  );
  await expect(message.locator('.special-card')).toHaveCount(0);
  await expect(message.locator('.message-type-fallback')).toHaveCount(0);

  await card.getByRole('button').click();
  await expect(page.locator('.lightbox-overlay')).toBeVisible();
  await page.getByRole('button', { name: '关闭' }).click();

  for (const width of [1440, 768, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await expect
      .poll(() => card.evaluate((element) => element.scrollWidth <= element.clientWidth + 1))
      .toBe(true);
    const messageBox: Awaited<ReturnType<typeof message.boundingBox>> = await message.boundingBox();
    const cardBox: Awaited<ReturnType<typeof card.boundingBox>> = await card.boundingBox();
    expect(cardBox!.x + cardBox!.width).toBeLessThanOrEqual(messageBox!.x + messageBox!.width + 1);
    if (width === 1440 || width === 390)
      await card.screenshot({ path: testInfo.outputPath(`share-${width}.png`) });
  }
});

test('keeps user comments and highlighted source URLs visible beside the card', async ({ page }) => {
  const content: '推荐看看 http://weibo.com/1111681197/Rl6fij8pQ' = `推荐看看 ${sourceUrl}`;
  await mountShare(page, content);
  await expect(page.locator('#message-1001 .message-content')).toContainText(content);
  await expect(page.locator('.weibo-share-card')).toHaveCount(1);

  await page.route(
    (url) => ['/api/ui/messages', '/api/ui/messages/window'].includes(url.pathname),
    (route) =>
      route.fulfill({
        json: {
          messages: [
            {
              ...messages[0],
              content: sourceUrl,
              assets: shareAssets,
              search: {
                highlights: [{ field: 'content', start: 0, end: sourceUrl.length, matchedText: sourceUrl }],
              },
            },
          ],
          nextCursor: null,
        },
      }),
  );
  await page.reload();
  await expect(page.locator('#message-1001 .message-content .search-term-highlight')).toHaveText(sourceUrl);
});

test('shows a placeholder when a shared image expires', async ({ page }) => {
  await mountShare(page);
  await page.route('**/api/ui/assets/proxy?*', (route) => route.fulfill({ status: 404, body: 'expired' }));
  await page.reload();
  await expect(page.locator('.weibo-share-card .asset-missing')).toContainText('图片已过期或不可用');
  await expect(page.locator('.weibo-share-card .asset-image')).toHaveCount(0);
  await expect(page.getByRole('link', { name: '查看原微博' })).toHaveAttribute('href', sourceUrl);
});

test('consumes stale re-signed and HEVC video assets belonging to a weibo share card', () => {
  const statusUrl = 'https://weibo.com/detail/5400000000000999' satisfies string;
  const freshVideoUrl =
    'https://f.video.weibocdn.com/o0/clip.mp4?label=mp4_hd&media_id=498123456&Expires=2000&ssig=fresh&KID=unistore,video' satisfies string;
  const staleVideoUrl =
    'https://f.video.weibocdn.com/o0/clip.mp4?label=mp4_hd&media_id=498123456&Expires=1000&ssig=old1&KID=unistore,video' satisfies string;
  const hevcVariantUrl =
    'https://f.video.weibocdn.com/o0/clip_hevc.mp4?label=mp4_720p_hevc&media_id=498123456&Expires=1500&ssig=hevc1' satisfies string;
  const unrelatedVideoUrl =
    'https://g.us.sinaimg.cn/o0/other.mp4?Expires=1800&ssig=other1' satisfies string;

  const post: Asset = {
    ...asset('weibo_status', statusUrl, '分享一条带视频的微博'),
    metadata: {
      kind: 'post',
      targetUrl: statusUrl,
      text: '分享一条带视频的微博',
      videoUrl: freshVideoUrl,
    },
  };
  const result: ReturnType<typeof presentMessageAssets> = presentMessageAssets({
    content: statusUrl,
    assets: [
      post,
      asset('video', staleVideoUrl, null),
      asset('video', hevcVariantUrl, null),
      asset('video', unrelatedVideoUrl, null),
    ],
  });
  expect(result.share?.images.map((item) => item.url)).toEqual([freshVideoUrl]);
  expect(result.assets.map((item) => item.url)).toEqual([unrelatedVideoUrl]);
});

test('canonicalizes re-signed weibo media URLs while distinguishing different videos', () => {
  const a1 = 'http://g.us.sinaimg.cn/o0/gifvid.mp4?label=mp4_hd&Expires=1000&ssig=abc&KID=unistore,video';
  const a2 = 'https://g.us.sinaimg.cn/o0/gifvid.mp4?label=mp4_720p&Expires=2000&ssig=xyz&KID=unistore,video';
  const b1 = 'https://g.us.sinaimg.cn/o0/265999.mp4?Expires=2000&ssig=xyz';

  expect(canonicalMediaUrl(a1)).toBe('https://g.us.sinaimg.cn/o0/gifvid.mp4');
  expect(canonicalMediaUrl(a1)).toBe(canonicalMediaUrl(a2));
  expect(canonicalMediaUrl(b1)).toBe('https://g.us.sinaimg.cn/o0/265999.mp4');
  expect(canonicalMediaUrl(a1)).not.toBe(canonicalMediaUrl(b1));
  expect(isHevcVideoUrl(b1)).toBe(false);
  expect(isHevcVideoUrl('https://f.video.weibocdn.com/o0/v.mp4?label=mp4_720p_hevc')).toBe(true);
  expect(mediaUrlExpires(a2)).toBe(2000);
});
