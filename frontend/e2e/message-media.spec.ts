import { expect, test, type Page } from 'playwright/test';
import { normalizeMessage } from '../../src/weibo/normalizer';
import { assetMetadata, linkedShareMetadata, presentAsset } from '../../src/weibo/asset-presentation';
import type { WeiboMessage } from '../../src/weibo/api';
import type { Asset, Message } from '../src/types';
import { assertMountedWithoutErrors, installMockApi } from './support/mock-api';
import { presentWeiboShare } from '../src/utils/weibo-share';
import { messageCategory } from '../src/utils/message-types';
import type { Locator } from 'playwright';

function message(raw: WeiboMessage): Message {
  const normalized: ReturnType<typeof normalizeMessage> = normalizeMessage('acc-1', 'group-1', raw);
  const linkedShares: ReturnType<typeof linkedShareMetadata> = linkedShareMetadata(raw);
  return {
    accountId: 'acc-1',
    groupId: 'group-1',
    groupName: '产品群',
    messageId: String(raw.id),
    content: raw.content ?? null,
    messageTime: normalized.message.messageTime ?? 1_700_000_100,
    senderUid: normalized.message.senderUid ?? '80001',
    senderName: normalized.message.senderName ?? '张三',
    senderAvatarUrl: null,
    senderProfileUrl: null,
    messageType: normalized.message.messageType ?? null,
    subType: normalized.message.subType ?? null,
    mediaType: normalized.message.mediaType ?? null,
    recallStatus: normalized.message.recallStatus ?? null,
    isSystem: normalized.message.isSystem ?? false,
    messageKind: normalized.message.messageKind ?? 'user_message',
    isRecalled: false,
    assets: normalized.assets.map(
      (asset): Asset => ({
        accountId: asset.accountId,
        groupId: asset.groupId,
        messageId: asset.messageId,
        assetType: asset.assetType,
        assetKey: asset.assetKey,
        title: asset.title ?? null,
        url: asset.url ?? null,
        metadata: assetMetadata(asset.assetType, asset.rawJson, linkedShares),
      }),
    ),
  };
}

async function mount(page: Page, rows: Message[]): Promise<void> {
  await installMockApi(page);
  await page.route(
    (url) =>
      ['/api/ui/messages', '/api/ui/messages/window', '/api/ui/messages/context'].includes(url.pathname),
    (route) => route.fulfill({ json: { messages: rows, nextCursor: null } }),
  );
  await assertMountedWithoutErrors(page, '/');
}

for (const width of [1440, 390]) {
  test(`shows complete image previews at ${width}px for attachments, shared posts and quotes`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width, height: 844 });
    const dimensions: { width: number; height: number }[] = [
      { width: 1200, height: 8000 },
      { width: 8000, height: 1200 },
      { width: 1600, height: 900 },
      { width: 900, height: 1600 },
      { width: 240, height: 120 },
    ];
    const imageUrl = (index: number): string => `https://wx1.sinaimg.cn/large/sizing-${index}.jpg`;
    const rows: Message[] = dimensions.map((_, index) => ({
      ...message({ id: String(5000 + index), media_type: 1, content: '分享图片' }),
      assets: [
        {
          accountId: 'acc-1',
          groupId: 'group-1',
          messageId: String(5000 + index),
          assetType: 'image',
          assetKey: imageUrl(index),
          url: imageUrl(index),
          title: '分享图片',
        },
      ],
    }));
    rows.push(message({ id: '5010', media_type: 1, fids: ['sizing-fid'] }));
    rows.push(
      message({
        id: '5011',
        media_type: 14,
        url_objects: [
          {
            status: {
              mid: '101',
              text: '多图微博',
              pic_infos: [{ original_pic: imageUrl(0) }, { original_pic: imageUrl(1) }],
              retweeted_status: { mid: '102', text: '引用微博', original_pic: imageUrl(0) },
            },
          },
        ],
      }),
    );
    rows.push(
      message({
        id: '5012',
        media_type: 14,
        url_objects: [
          {
            status: {
              mid: '103',
              text: '单图微博',
              original_pic: imageUrl(0),
            },
          },
        ],
      }),
    );
    await installMockApi(page);
    await page.route(
      (url) => ['/api/ui/messages', '/api/ui/messages/window'].includes(url.pathname),
      (route) => route.fulfill({ json: { messages: rows, nextCursor: null } }),
    );
    await page.route('**/api/ui/assets/proxy?**', (route) => {
      const source: string = new URL(route.request().url()).searchParams.get('url') ?? '';
      const index: number = Number(source.match(/sizing-(\d+)/)?.[1] ?? 0);
      const size: (typeof dimensions)[number] = dimensions[index];
      return route.fulfill({
        contentType: 'image/svg+xml',
        body: `<svg xmlns="http://www.w3.org/2000/svg" width="${size.width}" height="${size.height}"><rect width="100%" height="100%" fill="#ddd"/><rect y="${size.height - 80}" width="100%" height="80" fill="red"/></svg>`,
      });
    });
    await assertMountedWithoutErrors(page, '/');
    const images: ReturnType<typeof page.locator> = page.locator('.asset-image');
    await expect(images).toHaveCount(10);
    for (const image of await images.all()) {
      await image.scrollIntoViewIfNeeded();
      await expect.poll(() => image.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBeGreaterThan(0);
      const geometry: {
        ratio: number;
        naturalRatio: number;
        width: number;
        height: number;
        maxWidth: number;
        fit: string;
      } = await image.evaluate((el: HTMLImageElement) => {
        const style: CSSStyleDeclaration = getComputedStyle(el);
        const rect: DOMRect = el.getBoundingClientRect();
        return {
          ratio: el.clientWidth / el.clientHeight,
          naturalRatio: el.naturalWidth / el.naturalHeight,
          width: rect.width,
          height: rect.height,
          maxWidth: el.closest('.assets')!.clientWidth,
          fit: style.objectFit,
        };
      });
      expect(geometry.fit).toBe('contain');
      expect(geometry.ratio).toBeCloseTo(geometry.naturalRatio, 1);
      expect(geometry.width).toBeLessThanOrEqual(Math.min(400, geometry.maxWidth) + 1);
      expect(geometry.height).toBeLessThanOrEqual(281);
    }
    await page
      .locator('#message-5000')
      .screenshot({ path: testInfo.outputPath(`complete-long-image-${width}.png`) });
    await page
      .locator('#message-5011')
      .screenshot({ path: testInfo.outputPath(`complete-shared-images-${width}.png`) });
  });
}

test('renders sparse shared cards and legacy status placeholders without red-envelope cards', async ({
  page,
}) => {
  const card: Message = message({
    id: '4020',
    media_type: 13,
    url_objects: [
      { info: { url_long: 'https://example.com/share' }, object: { object: { object_type: 'webpage' } } },
    ],
  });
  const raw: {
    id: string;
    media_type: number;
    url_objects: { status: { mid: string; text: string; user: { idstr: string; screen_name: string } } }[];
  } = {
    id: '4021',
    media_type: 13,
    url_objects: [{ status: { mid: '123', text: '微博正文', user: { idstr: '456', screen_name: '作者' } } }],
  };
  const post: Message = message(raw);
  post.assets.push(
    presentAsset({
      accountId: 'acc-1',
      groupId: 'group-1',
      messageId: '4021',
      assetType: 'red_envelope',
      assetKey: 'legacy',
      title: null,
      url: null,
      rawJson: raw,
    }) as unknown as Asset,
  );
  await mount(page, [card, post]);
  await expect(page.locator('#message-4020')).not.toContainText('红包消息');
  await expect(page.locator('#message-4020 .rich-card')).toHaveCount(1);
  await expect(page.locator('#message-4020').getByRole('link', { name: '打开原文件' })).toHaveAttribute(
    'href',
    'https://example.com/share',
  );
  await expect(page.locator('#message-4021 .weibo-share-card')).toHaveCount(1);
  await expect(page.locator('#message-4021')).not.toContainText('红包消息');
});

test('prefers individual fid filenames over envelope media hints for mixed attachments', async ({ page }) => {
  const row: Message = message({ id: '4030', media_type: 10, fids: ['photo', 'document', 'voice', 'movie'] });
  row.assets.forEach((asset, index) => {
    asset.title = ['photo.jpg', 'report.pdf', 'voice.mp3', 'movie.mp4?Expires=1'][index];
  });
  await mount(page, [row]);
  const rendered: ReturnType<typeof page.locator> = page.locator('#message-4030');
  await expect(rendered.locator('.asset-image')).toHaveCount(1);
  await expect(rendered.locator('.file-card')).toHaveCount(1);
  await expect(rendered.locator('audio')).toHaveCount(1);
  await expect(rendered.locator('.video-player-wrap')).toHaveCount(1);
});

test('recognizes all observed media codes and structured card overrides', () => {
  const categories = [
    [0, 'text'],
    [1, 'image'],
    [4, 'audio'],
    [5, 'file'],
    [9, 'emoticon_card'],
    [10, 'video'],
    [11, 'link'],
    [13, 'red_envelope'],
    [14, 'weibo_status'],
    [15, 'animated_emoji'],
  ] as const;
  for (const [media_type, expected] of categories)
    expect(messageCategory(message({ id: '1001', media_type }))).toBe(expected);
  const row: Message = message({
    id: '1001',
    media_type: 13,
    url_objects: [
      {
        object: {
          object: {
            object_type: 'ai_summary',
            title_main: '主题',
            summary: '摘要',
            target_url: 'https://weibo.com/p/123',
          },
        },
      },
    ],
  });
  expect(messageCategory(row)).toBe('card');
  const forward: Message = message({
    id: '1001',
    forward: {
      mid: '100',
      text: '摘要',
      longText: { longTextContent: '完整正文' },
      user: { idstr: '123', screen_name: '作者' },
    },
  });
  expect(presentWeiboShare(forward).share).toMatchObject({ texts: ['完整正文'], author: '作者' });
  expect(presentWeiboShare(forward).share?.quotes).toEqual([]);
});

test('renders a profile share with a legacy red-envelope asset as one user card', async ({ page }) => {
  const source = 'http://weibo.com/u/5464236560' satisfies string;
  const linked: {
    info: { type: number; url_long: string };
    url_ori: string;
    user: { idstr: string; screen_name: string; profile_url: string; description: string };
  } = {
    info: { type: 0, url_long: source },
    url_ori: source,
    user: {
      idstr: '5464236560',
      screen_name: '分享的用户',
      profile_url: 'u/5464236560',
      description: '用户简介',
    },
  };
  const raw: {
    id: string;
    type: number;
    media_type: number;
    content: string;
    url_objects: {
      info: { type: number; url_long: string };
      url_ori: string;
      user: { idstr: string; screen_name: string; profile_url: string; description: string };
    }[];
  } = { id: '4010', type: 321, media_type: 13, content: source, url_objects: [linked] };
  const row: Message = message(raw);
  const legacy: (typeof row.assets)[number] = {
    accountId: 'acc-1',
    groupId: 'group-1',
    messageId: '4010',
    assetType: 'red_envelope',
    assetKey: '4010:red-envelope',
    title: source,
    url: null,
    metadata: assetMetadata('red_envelope', raw),
  };
  row.assets = [
    legacy,
    {
      ...legacy,
      assetType: 'url',
      assetKey: source,
      url: source,
      title: null,
      metadata: assetMetadata('url', linked),
    },
  ];
  await mount(page, [row]);
  const rendered: ReturnType<typeof page.locator> = page.locator('#message-4010');
  await expect(rendered).not.toContainText('红包消息');
  await expect(rendered.locator('.rich-profile')).toHaveCount(1);
  await expect(rendered.locator('.rich-profile')).toContainText('分享的用户');
  await expect(rendered.getByRole('link', { name: '查看主页' })).toHaveAttribute(
    'href',
    'https://weibo.com/u/5464236560',
  );
});

test('plays a short-linked Weibo video on demand inside its shared-post card', async ({ page }) => {
  const row: Message = message({
    id: '4002',
    media_type: 14,
    content: 'http://weibo.com/1401527553/RlrioFL8l',
    url_objects: [
      {
        status: {
          mid: '5351098169952633',
          fid: 5351098079772887,
          biz_ids: [230444],
          text: '贾志国终于暴露了本性…… http://t.cn/AXWeNIWW ​',
          user: { screen_name: 'tombkeeper', idstr: '1401527553' },
        },
      },
    ],
  });
  let resolutions: number = 0;
  await mount(page, [row]);
  await page.route('**/api/ui/assets/video?*', (route) => {
    resolutions++;
    expect(new URL(route.request().url()).searchParams.get('url')).toBe('http://t.cn/AXWeNIWW');
    return route.fulfill({
      json: { videoUrl: 'https://f.video.weibocdn.com/high.mp4?Expires=1', title: 'tombkeeper的微博视频' },
    });
  });
  const card: ReturnType<typeof page.locator> = page.locator('#message-4002 .weibo-share-card');
  await expect(card.getByRole('button', { name: '播放视频', exact: true })).toBeVisible();
  expect(resolutions).toBe(0);
  await card.getByRole('button', { name: '播放视频', exact: true }).click();
  await expect(card.locator('video')).toHaveAttribute('src', /api\/ui\/assets\/proxy.*f.video.weibocdn.com/);
  expect(resolutions).toBe(1);
});

const shortVideoUrl = 'http://t.cn/AXjtpKYu' satisfies string;
const sharedVideoUrl = 'https://weibo.com/6068626801/Ro9Yx7SBN' satisfies string;
function shortLinkedVideoMessage(): Message {
  return message({
    id: '4004',
    media_type: 14,
    content: shortVideoUrl,
    url_objects: [
      {
        url_short: shortVideoUrl,
        info: { url_long: sharedVideoUrl },
        status: {
          mid: '1234567890',
          biz_ids: [230444],
          text: '《摇摆狂潮》\n\n（素材来源于网络，侵权删除）\nBGM：My Promise—Earth, Wind & Fire http://t.cn/AXWeNIWW',
          user: { idstr: '6068626801', screen_name: '神龙士力架0517' },
        },
      },
    ],
  });
}

test('folds the short link and resolved URL into one shared video', () => {
  const row: Message = shortLinkedVideoMessage();
  const presentation: ReturnType<typeof presentWeiboShare> = presentWeiboShare(row);
  expect(presentation.share?.author).toBe('神龙士力架0517');
  expect(presentation.assets.filter((asset) => asset.url === sharedVideoUrl)).toEqual([]);
  expect(presentation.hideContent).toBe(true);
});

test('renders a short-linked video without bare URLs outside its share card', async ({ page }, testInfo) => {
  await mount(page, [shortLinkedVideoMessage()]);
  const rendered: ReturnType<typeof page.locator> = page.locator('#message-4004');
  const card: ReturnType<typeof rendered.locator> = rendered.locator('.weibo-share-card');
  await expect(card).toHaveCount(1);
  await expect(card).toContainText('《摇摆狂潮》');
  await expect(card.getByRole('button', { name: '播放视频', exact: true })).toBeVisible();
  await expect(rendered.locator('.message-content a')).toHaveCount(0);
  await expect(rendered.locator('a.asset')).toHaveCount(0);
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 1000 });
    await expect.poll(() => card.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    await rendered.screenshot({
      path: testInfo.outputPath(`short-linked-video-${width}.png`),
      animations: 'disabled',
    });
  }
});

test('keeps a highlighted short link visible above its shared video', async ({ page }) => {
  const row: Message = shortLinkedVideoMessage();
  row.search = {
    score: 1,
    mode: 'lexical',
    lexicalScore: 1,
    semanticScore: null,
    snippet: shortVideoUrl,
    highlights: [{ field: 'content', start: 0, end: shortVideoUrl.length, matchedText: shortVideoUrl }],
  };
  await mount(page, [row]);
  const rendered: ReturnType<typeof page.locator> = page.locator('#message-4004');
  await expect(rendered.locator('.message-content .search-term-highlight')).toHaveText(shortVideoUrl);
  await expect(rendered.locator('.weibo-share-card')).toHaveCount(1);
});

test('renders article card media once and folds its short and resolved links', async ({ page }, testInfo) => {
  const shortUrl = 'http://t.cn/AXjbmoB5' satisfies string;
  const targetUrl = 'http://weibo.com/p/232964b298504c650e86cfe0c04e474dbf5be8' satisfies string;
  const coverUrl = 'https://wx1.sinaimg.cn/large/article-cover.jpg' satisfies string;
  const imageUrl = 'https://wx1.sinaimg.cn/large/article-body.jpg' satisfies string;
  const row: Message = message({
    id: '4005',
    media_type: 13,
    content: shortUrl,
    url_objects: [
      {
        url_short: shortUrl,
        info: { url_long: targetUrl },
        object: {
          object: {
            object_type: 'article',
            title: '澎湃新闻三问问界被删',
            description: '10月23日，澎湃新闻发布文章。',
            thumbnail_pic: coverUrl,
            images: [{ url: imageUrl }],
          },
        },
      },
    ],
  });
  await mount(page, [row]);
  const rendered: ReturnType<typeof page.locator> = page.locator('#message-4005');
  const card: ReturnType<typeof rendered.locator> = rendered.locator('.rich-card');
  await expect(card).toHaveCount(1);
  await expect(card.locator('.rich-card-cover')).toBeVisible();
  await expect(card.locator('.asset-image')).toHaveCount(1);
  await expect(rendered.locator('.message-content a')).toHaveCount(0);
  await expect(rendered.locator('a.asset')).toHaveCount(0);
  await expect(rendered.locator('.asset-image')).toHaveCount(1);
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 1000 });
    await expect.poll(() => card.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    await rendered.screenshot({
      path: testInfo.outputPath(`article-card-${width}.png`),
      animations: 'disabled',
    });
  }
});

test('keeps video parsing bounded to one click and offers retry and the original page after a failure', async ({
  page,
}) => {
  await mount(page, [
    message({
      id: '4003',
      media_type: 14,
      content: 'https://weibo.com/detail/101',
      url_objects: [
        {
          status: {
            mid: '101',
            biz_ids: [230444],
            text: '视频 http://t.cn/AXWeNIWW',
          },
        },
      ],
    }),
  ]);
  let calls: number = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/api/ui/assets/video?*', async (route) => {
    calls++;
    if (calls === 1) {
      await gate;
      return route.fulfill({ status: 502, json: { code: 'VIDEO_UNAVAILABLE', error: 'unavailable' } });
    }
    return route.fulfill({ json: { videoUrl: 'https://f.video.weibocdn.com/high.mp4' } });
  });
  const card: ReturnType<typeof page.locator> = page.locator('#message-4003 .weibo-share-card');
  const button: ReturnType<typeof card.getByRole> = card.getByRole('button', {
    name: '播放视频',
    exact: true,
  });
  await button.press('Enter');
  await expect(button).toHaveAttribute('aria-disabled', 'true');
  await expect(card).toContainText('正在加载视频');
  expect(calls).toBe(1);
  release();
  await expect(card).toContainText('视频暂时无法加载');
  await expect(card.getByRole('link', { name: '打开原视频', exact: true })).toHaveAttribute(
    'href',
    'http://t.cn/AXWeNIWW',
  );
  await expect(button).toHaveAttribute('aria-disabled', 'false');
  await button.click();
  await expect(card.locator('video')).toBeVisible();
  expect(calls).toBe(2);
});

test('renders real mobile voice, collection sticker, location and AI-card shapes', async ({
  page,
}, testInfo) => {
  const rows: Message[] = [
    message({ id: '1001', media_type: 4, content: '分享语音', fids: ['voice-fid'] }),
    message({
      id: '1002',
      media_type: 9,
      content: 'http://t.cn/sticker',
      url_objects: [
        {
          object: {
            object: {
              id: 'sticker-1',
              object_type: 'collection',
              gif_name: '开心',
              emoticon_type: '1',
              pic_ids: ['6acf865f8ly1gez0zyvh3tg2074074415'],
              target_url: 'https://photo.weibo.com/sticker',
            },
          },
        },
      ],
    }),
    message({
      id: '1003',
      media_type: 0,
      content: '分享位置',
      latitude: '23.13334',
      longitude: '113.263281',
      location_address: '广东科学馆',
    }),
    message({
      id: '1004',
      media_type: 13,
      content: 'http://t.cn/ai',
      url_objects: [
        {
          object: {
            object: {
              id: 'ai-1',
              object_type: 'ai_summary',
              title_main: '今日主题',
              summary: '这是一段摘要',
              image: { url: 'https://wx1.sinaimg.cn/cover.jpg' },
              target_url: 'https://weibo.com/p/123',
            },
          },
        },
      ],
    }),
  ];
  await mount(page, rows);
  await expect(page.locator('#message-1001 audio')).toHaveAttribute('src', /fid%3Dvoice-fid/);
  const sticker: ReturnType<typeof page.locator> = page.locator('#message-1002 .rich-sticker');
  await expect(sticker).toHaveCount(1);
  await expect(sticker).toContainText('开心');
  await expect(sticker.locator('.asset-image')).toHaveCount(1);
  await expect(sticker.locator('.asset-image')).toHaveAttribute(
    'src',
    /6acf865f8ly1gez0zyvh3tg2074074415.gif/,
  );
  await sticker.getByRole('button').click();
  await expect(page.locator('.lightbox-overlay')).toBeVisible();
  await page.getByRole('button', { name: '关闭', exact: true }).click();
  const location: ReturnType<typeof page.locator> = page.locator('#message-1003 .rich-location');
  await expect(location).toContainText('广东科学馆');
  await expect(location.getByRole('link', { name: '在地图中查看' })).toHaveAttribute(
    'href',
    /position=113.263281,23.13334/,
  );
  const card: ReturnType<typeof page.locator> = page.locator('#message-1004 .rich-card');
  await expect(card).toHaveCount(1);
  await expect(card).toContainText('今日主题');
  await expect(card).toContainText('这是一段摘要');
  await expect(card.locator('.rich-card-cover')).toBeVisible();
  await expect(page.locator('#message-1004 .rich-red_envelope')).toHaveCount(0);
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 1000 });
    await expect.poll(() => card.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    await card.screenshot({ path: testInfo.outputPath(`card-${width}.png`), animations: 'disabled' });
  }
});

test('keeps author, full text and each quote image with the correct status in a multi-post message', async ({
  page,
}) => {
  const row: Message = message({
    id: '2001',
    media_type: 14,
    content: '看看这两条微博',
    url_objects: [
      {
        status: {
          mid: '101',
          text: '摘要',
          isLongText: true,
          longText: { longTextContent: '第一条完整正文<br>第二行' },
          user: { screen_name: '甲作者', idstr: '123' },
          original_pic: 'https://wx1.sinaimg.cn/large/root.jpg',
          retweeted_status: {
            mid: '103',
            text: '引用摘要',
            isLongText: true,
            user: { screen_name: '原作者', idstr: '456' },
            original_pic: 'https://wx1.sinaimg.cn/large/quote.jpg',
          },
        },
      },
      {
        status: {
          mid: '102',
          text: '第二条正文',
          user: { screen_name: '乙作者', idstr: '789' },
          original_pic: 'https://wx1.sinaimg.cn/large/second.jpg',
        },
      },
    ],
  });
  await mount(page, [row]);
  const cards: ReturnType<typeof page.locator> = page.locator('#message-2001 .weibo-share-card');
  await expect(cards).toHaveCount(2);
  await expect(cards.nth(0)).toContainText('第一条完整正文');
  await expect(cards.nth(0).getByRole('link', { name: '甲作者', exact: true })).toHaveAttribute(
    'href',
    'https://weibo.com/u/123',
  );
  const quote: Locator = cards.nth(0).locator('.share-quote');
  await expect(quote).toContainText('@原作者');
  await expect(quote).toContainText('当前为原文摘要');
  await expect(quote.locator('.asset-image')).toHaveAttribute('src', /quote.jpg/);
  await expect(cards.nth(1)).toContainText('乙作者');
  await expect(cards.nth(1).locator('.asset-image')).toHaveAttribute('src', /second.jpg/);
  await expect(page.locator('#message-2001 > div > .assets > .asset-image-wrap')).toHaveCount(0);
});

test('shows actionable red envelopes, file sizes, video posters, and media failures', async ({ page }) => {
  const file: Message = message({
    id: '3001',
    media_type: 5,
    file: { file_url: 'https://example.com/report.pdf', name: '报告.pdf', file_size: 2097152 },
  });
  const audio: Message = message({
    id: '3002',
    media_type: 4,
    voice: { audio_url: 'https://wx1.sinaimg.cn/voice.amr', duration: 61 },
  });
  const video: Message = message({
    id: '3003',
    media_type: 10,
    video: {
      play_url: 'https://wx1.sinaimg.cn/video.mp4',
      cover_url: 'https://wx1.sinaimg.cn/poster.jpg',
      duration: 125,
    },
  });
  const red: Message = message({
    id: '3004',
    media_type: 13,
    content: '祝福红包',
    red_envelope: { target_url: 'sinaweibo://redpacket?id=123', description: '恭喜发财' },
  });
  await mount(page, [file, audio, video, red]);
  await expect(page.locator('#message-3001 .file-card')).toContainText('2.0 MB');
  await expect(page.locator('#message-3002 .media-meta')).toContainText('1:01');
  await page.locator('#message-3002 audio').evaluate((el) => el.dispatchEvent(new Event('error')));
  await expect(page.locator('#message-3002')).toContainText('语音暂时无法播放');
  await expect(page.locator('#message-3002 a[download]')).toHaveCount(1);
  await expect(page.locator('#message-3003 .video-poster')).toHaveAttribute('src', /poster.jpg/);
  await page.locator('#message-3003 .video-placeholder').click();
  await expect(page.locator('#message-3003 video')).toHaveAttribute('src', /video.mp4/);
  await page.locator('#message-3003 video').evaluate((el) => el.dispatchEvent(new Event('error')));
  await expect(page.locator('#message-3003 .video-hint-error')).toBeVisible();
  await expect(page.locator('#message-3004 .rich-red_envelope')).toContainText('恭喜发财');
  await expect(page.locator('#message-3004').getByRole('link', { name: '用微博打开' })).toHaveAttribute(
    'href',
    'sinaweibo://redpacket?id=123',
  );
});

test('keeps unknown files downloadable and incomplete or unsafe assets visible without executable links', async ({
  page,
}) => {
  const row: Message = {
    ...message({ id: '4001', media_type: 999 }),
    assets: [
      {
        accountId: 'acc-1',
        groupId: 'group-1',
        messageId: '4001',
        assetType: 'fid',
        assetKey: 'unknown-fid',
        title: null,
        url: null,
      },
      {
        accountId: 'acc-1',
        groupId: 'group-1',
        messageId: '4001',
        assetType: 'card',
        assetKey: 'missing',
        title: null,
        url: 'javascript:alert(1)',
      },
      {
        accountId: 'acc-1',
        groupId: 'group-1',
        messageId: '4001',
        assetType: 'image',
        assetKey: 'missing-image',
        title: null,
        url: null,
      },
    ],
  };
  await mount(page, [row]);
  await expect(page.locator('#message-4001 .file-card')).toHaveAttribute('href', /fid%3Dunknown-fid/);
  await expect(page.locator('#message-4001 .rich-card')).toContainText('附件内容暂不可用');
  await expect(page.locator('#message-4001 .asset-missing')).toBeVisible();
  await expect(page.locator('a[href^="javascript:"]')).toHaveCount(0);
  await mount(page, [message({ id: '1001', media_type: 999 })]);
  await expect(page.locator('#message-1001')).toContainText('未知消息类型');
});
