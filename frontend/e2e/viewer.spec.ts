import { expect, test, type Page } from 'playwright/test';
import { assertMountedWithoutErrors, dynamicEmojiUrl, installMockApi } from './support/mock-api';
import type { Locator, Request as PlaywrightRequest } from 'playwright';

async function startReply(page: Page, messageId = '1001', menuLabel = '回复该消息'): Promise<void> {
  await page.locator(`#message-${messageId}`).click({ button: 'right' });
  await page.getByRole('menuitem', { name: menuLabel }).click();
}

test.beforeEach(async ({ page }) => {
  await installMockApi(page);
  await assertMountedWithoutErrors(page, '/');
});

test('keeps messages and composer inside their column when the viewport changes', async ({ page }) => {
  for (const width of [2560, 1982, 1440, 1280, 1024, 960, 768, 390, 1440]) {
    await page.setViewportSize({ width, height: 1000 });
    await expect
      .poll(
        async () =>
          page.evaluate(() => {
            const column: DOMRect = document.querySelector('.message-column')!.getBoundingClientRect();
            const selectors: string[] = [
              '.composer',
              '.composer textarea',
              '.composer-actions',
              '.messages-wrapper',
            ];
            return selectors.every((selector) => {
              const element: Element = document.querySelector(selector)!;
              const rect: DOMRect = element.getBoundingClientRect();
              return (
                rect.left >= column.left - 1 &&
                rect.right <= column.right + 1 &&
                element.scrollWidth <= element.clientWidth + 1
              );
            });
          }),
        { message: `Chat contents must fit at ${width}px` },
      )
      .toBe(true);
  }
});

test('loads accounts, groups, messages, links and recalled state', async ({ page }) => {
  await expect(page.getByRole('heading', { name: '产品群' })).toBeVisible();
  await expect(page.getByText('测试账号 · 5 条消息')).toBeVisible();
  await expect(page.locator('#message-1001').getByText('服务运行正常')).toBeVisible();
  await expect(
    page.locator('#message-1001').getByRole('link', { name: 'https://example.com' }),
  ).toHaveAttribute('target', '_blank');
  await expect(page.getByText('已撤回', { exact: true })).toBeVisible();
  await expect(page.getByText('系统提示', { exact: true })).toBeVisible();
  await expect(page.getByText('张三加入群聊')).toBeVisible();
  const systemLabel: Locator = page.locator('.system-label').first();
  const systemContent: Locator = page.locator('.system-content').first();
  await expect(systemContent).toHaveCSS('white-space', 'nowrap');
  const systemLabelBox: Awaited<ReturnType<typeof systemLabel.boundingBox>> = await systemLabel.boundingBox();
  const systemContentBox: Awaited<ReturnType<typeof systemContent.boundingBox>> =
    await systemContent.boundingBox();
  expect(systemLabelBox).not.toBeNull();
  expect(systemContentBox).not.toBeNull();
  expect(Math.abs(systemLabelBox!.y - systemContentBox!.y)).toBeLessThan(3);
  await expect(page.getByRole('link', { name: /测试报告.pdf/ })).toHaveAttribute('download', '测试报告.pdf');
  await page.getByRole('button', { name: '测试图片' }).click();
  await expect(page.locator('.lightbox-overlay')).toBeVisible();
  await page.getByRole('button', { name: '关闭' }).click();
  const expandedWorkspaceX: number = (await page.locator('.workspace').boundingBox())?.x ?? 0;
  await page.getByTitle('收起', { exact: true }).click();
  await expect(page.locator('.account-rail')).toHaveClass(/collapsed/);
  await expect(page.locator('.app-shell')).toHaveClass(/rail-collapsed/);
  await expect
    .poll(async () => (await page.locator('.workspace').boundingBox())?.x ?? 0)
    .toBeLessThan(expandedWorkspaceX - 150);
});

test('plays AMR audio through the mp3 proxy while original actions stay unchanged', async ({ page }) => {
  const audio: ReturnType<typeof page.locator> = page.locator('#message-1005 .audio-player');
  await expect(audio).toHaveAttribute('src', /transcode=mp3/);
  const actions: ReturnType<typeof page.locator> = page.locator(
    '#message-1005 .audio-player-wrap .media-actions a',
  );
  await expect(actions).toHaveCount(2);
  await expect(actions.nth(0)).not.toHaveAttribute('href', /transcode=mp3/);
  await expect(actions.nth(1)).not.toHaveAttribute('href', /transcode=mp3/);
  await expect(actions.nth(1)).toHaveAttribute('download', 'voice.amr');
});

test('renders a Weibo dynamic emoji through the account-scoped asset proxy', async ({ page }) => {
  await installMockApi(page, { includeDynamicEmoji: true });
  await page.reload();

  const link: ReturnType<typeof page.locator> = page.locator('#message-1001 .weibo-dynamic-emoji');
  await expect(link).toHaveAttribute('href', dynamicEmojiUrl);
  await expect(link.locator('img')).toHaveAttribute('alt', '微博动态表情');
  await expect(link.locator('img')).toHaveAttribute(
    'src',
    `/api/ui/assets/proxy?accountId=acc-1&url=${encodeURIComponent(dynamicEmojiUrl)}`,
  );
  await expect(
    page.locator('#message-1005 .message-content > .quote-block .weibo-dynamic-emoji img'),
  ).toHaveAttribute('alt', '微博动态表情');
  await expect(
    page.locator('#message-1005 .message-content > .quote-block .weibo-dynamic-emoji img'),
  ).toHaveAttribute('src', `/api/ui/assets/proxy?accountId=acc-1&url=${encodeURIComponent(dynamicEmojiUrl)}`);
});

test('keeps the original dynamic emoji URL when its image cannot be loaded', async ({ page }) => {
  await installMockApi(page, { includeDynamicEmoji: true });
  await page.route('**/api/ui/assets/proxy?*', async (route) => {
    const url: URL = new URL(route.request().url());
    if (url.searchParams.get('url') === dynamicEmojiUrl) {
      await route.fulfill({ status: 404, body: 'not found' });
      return;
    }
    await route.fallback();
  });
  await page.reload();

  const link: ReturnType<typeof page.locator> = page.locator('#message-1001 .weibo-dynamic-emoji');
  await expect(link).toHaveAttribute('href', dynamicEmojiUrl);
  await expect(link.locator('img')).toHaveCount(0);
  await expect(link).toHaveText(dynamicEmojiUrl);
});

test('renders a quoted sender inline and jumps to the linked source', async ({ page }) => {
  const quote: ReturnType<typeof page.locator> = page.locator(
    '#message-1005 .message-content > .quote-block',
  );
  const sender: ReturnType<typeof quote.locator> = quote.locator(':scope > .quote-line .quote-sender');
  const body: ReturnType<typeof quote.locator> = quote.locator(':scope > .quote-line .quote-body');

  await expect(sender).toHaveText('@张三');
  await expect(quote.locator(':scope > .quote-line')).toContainText('@张三：服务运行正常');
  await expect(body).toContainText('服务运行正常 https://example.com');
  await expect(quote.locator('.quote-nested .quote-sender')).toHaveText('@李四');
  await expect(quote.getByRole('button', { name: '跳转到被引用的消息' })).toHaveCount(2);
  const senderBox: Awaited<ReturnType<typeof sender.boundingBox>> = await sender.boundingBox();
  const bodyBox: Awaited<ReturnType<typeof body.boundingBox>> = await body.boundingBox();
  expect(senderBox).not.toBeNull();
  expect(bodyBox).not.toBeNull();
  expect(Math.abs(senderBox!.y - bodyBox!.y)).toBeLessThan(3);

  await quote.getByRole('button', { name: '跳转到被引用的消息' }).first().click();
  await expect(page.locator('#message-1001')).toHaveClass(/message-highlight/);
});

test('loads a quoted source through the context window when it is outside the current history window', async ({
  page,
}) => {
  await page.goto('/?accountId=acc-1&groupId=group-1&messageId=1005');
  const quote: ReturnType<typeof page.locator> = page.locator(
    '#message-1005 .message-content > .quote-block',
  );
  await expect(quote).toBeVisible();
  await expect(page.locator('#message-1001')).toHaveCount(0);

  await quote.getByRole('button', { name: '跳转到被引用的消息' }).first().click();
  await expect(page.locator('#message-1001')).toHaveClass(/message-highlight/);
});

test('reorders accounts by dragging the account rail', async ({ page }) => {
  const api: Awaited<ReturnType<typeof installMockApi>> = await installMockApi(page);
  const rows: ReturnType<typeof page.locator> = page.locator('.account-row');
  await expect(rows).toHaveCount(2);

  await rows.nth(1).dragTo(rows.nth(0));

  await expect.poll(() => api.requestsFor('PATCH', '/api/admin/accounts/order').length).toBe(1);
  expect(api.requestsFor('PATCH', '/api/admin/accounts/order')[0].postDataJSON()).toEqual({
    accountIds: ['acc-2', 'acc-1'],
  });
  await expect(rows.nth(0)).toContainText('第二账号');
});

test('keeps scheduled digest management out of the message viewer', async ({ page }) => {
  await expect(page.getByRole('heading', { name: '定时群聊日报' })).toHaveCount(0);
});

test('logs in with the shared username and password session', async ({ page }) => {
  let authenticated: boolean = false;
  let submitted: Record<string, unknown> = {};
  await page.route('**/api/auth/me', async (route) => {
    return authenticated
      ? route.fulfill({ json: { user: { id: 'viewer-user', username: 'viewer', role: 'user' } } })
      : route.fulfill({
          status: 401,
          json: { code: 'AUTHENTICATION_REQUIRED', error: 'A valid user session is required' },
        });
  });
  await page.route('**/api/auth/login', async (route) => {
    submitted = route.request().postDataJSON() as Record<string, unknown>;
    authenticated = true;
    return route.fulfill({
      json: { user: { id: 'viewer-user', username: 'viewer', role: 'user' } },
      headers: { 'set-cookie': 'wg_session=opaque-session; Path=/; HttpOnly; SameSite=Lax' },
    });
  });

  await page.reload();
  await expect(page.getByRole('heading', { name: '登录 WeiboGroup' })).toBeVisible();
  await page.getByLabel('用户名').fill('viewer');
  await page.locator('input[name="password"]').fill('viewer-password-123');
  await page.getByRole('button', { name: '登录', exact: true }).click();

  await expect(page.getByRole('heading', { name: '产品群' })).toBeVisible();
  expect(submitted).toEqual({ username: 'viewer', password: 'viewer-password-123' });
  const browserState: { cookie: string; localValues: unknown[] } = await page.evaluate(() => ({
    cookie: document.cookie,
    localValues: Object.values(localStorage),
  }));
  expect(browserState.cookie).not.toContain('wg_session');
  expect(browserState.cookie).not.toContain('viewer-password-123');
  expect(browserState.localValues).not.toContain('viewer-password-123');
});

test('registers an ordinary intranet user after the administrator exists', async ({ page }) => {
  let authenticated: boolean = false;
  let submitted: Record<string, unknown> = {};
  await page.route('**/api/auth/me', (route) =>
    authenticated
      ? route.fulfill({ json: { user: { id: 'member-user', username: 'member', role: 'user' } } })
      : route.fulfill({ status: 401, json: { code: 'AUTHENTICATION_REQUIRED' } }),
  );
  await page.route('**/api/auth/status', (route) =>
    route.fulfill({
      json: { setupRequired: false, registrationEnabled: true },
    }),
  );
  await page.route('**/api/auth/register', (route) => {
    submitted = route.request().postDataJSON() as Record<string, unknown>;
    authenticated = true;
    return route.fulfill({ json: { user: { id: 'member-user', username: 'member', role: 'user' } } });
  });

  await page.reload();
  await page.getByRole('button', { name: '没有账号？注册' }).click();
  await expect(page.getByRole('heading', { name: '注册 WeiboGroup' })).toBeVisible();
  await page.getByLabel('用户名').fill('member');
  await page.locator('input[name="password"]').fill('member-password-123');
  await page.locator('input[name="confirmPassword"]').fill('member-password-123');
  await page.getByRole('button', { name: '注册', exact: true }).click();

  await expect(page.getByRole('heading', { name: '产品群' })).toBeVisible();
  expect(submitted).toEqual({ username: 'member', password: 'member-password-123' });
});

test('returns to the login gate when the established browser session expires', async ({ page }) => {
  await page.route('**/api/auth/me', (route) =>
    route.fulfill({
      status: 401,
      json: { code: 'AUTHENTICATION_REQUIRED', error: 'A valid user session is required' },
    }),
  );
  await page.route('**/api/ui/accounts/*/groups/*/messages', (route) =>
    route.fulfill({
      status: 401,
      json: { code: 'UI_SESSION_REQUIRED', error: 'A signed browser session is required' },
    }),
  );

  await page.locator('.composer textarea').fill('session expired');
  await page.getByRole('button', { name: '发送', exact: true }).click();

  await expect(page.getByRole('heading', { name: '登录 WeiboGroup' })).toBeVisible();
  await expect(page.locator('input[name="password"]')).toBeVisible();
});

test('first intranet setup registers the administrator without a deployment token', async ({ page }) => {
  let authenticated: boolean = false;
  let submitted: Record<string, unknown> = {};
  await page.route('**/api/auth/me', (route) =>
    authenticated
      ? route.fulfill({ json: { user: { id: 'legacy-owner', username: 'first-admin', role: 'admin' } } })
      : route.fulfill({
          status: 401,
          json: { code: 'AUTHENTICATION_REQUIRED', error: 'A valid user session is required' },
        }),
  );
  await page.route('**/api/auth/status', (route) =>
    route.fulfill({
      json: { setupRequired: true, registrationEnabled: true },
    }),
  );
  await page.route('**/api/auth/register', (route) => {
    submitted = route.request().postDataJSON() as Record<string, unknown>;
    authenticated = true;
    return route.fulfill({ json: { user: { id: 'legacy-owner', username: 'first-admin', role: 'admin' } } });
  });

  await page.reload();
  await expect(page.getByRole('heading', { name: '创建首个管理员' })).toBeVisible();
  await page.getByLabel('用户名').fill('first-admin');
  await page.locator('input[name="password"]').fill('first-admin-password');
  await page.locator('input[name="confirmPassword"]').fill('first-admin-password');
  await page.getByRole('button', { name: '创建管理员' }).click();
  await expect(page.getByRole('heading', { name: '产品群' })).toBeVisible();
  expect(submitted).toEqual({
    username: 'first-admin',
    password: 'first-admin-password',
  });
});

test('searches, navigates to a result and supports Ctrl+F focus', async ({ page }) => {
  const search: ReturnType<typeof page.getByPlaceholder> = page.getByPlaceholder(/搜索消息/);
  await expect(search).toBeVisible();
  await expect(search).toHaveAttribute('placeholder', /\|\|/u);
  await page.keyboard.press('Control+f');
  await expect(search).toBeFocused();
  await search.fill('运行');
  await expect(page.getByText('搜索命中的消息')).toBeVisible();
  // The one-shot focus is consumed after rendering the message window. Listen
  // before clicking so a fast response cannot hide the intervening navigation.
  const navigation: Promise<void> = page.waitForURL(/accountId=acc-1.*groupId=group-1.*messageId=1001/);
  await page.getByText('搜索命中的消息').click();
  await navigation;
});

test('includes the browser session cookie on message search requests', async ({ page }) => {
  const api: Awaited<ReturnType<typeof installMockApi>> = await installMockApi(page);
  await page.context().addCookies([
    {
      name: 'wg_session',
      value: 'e2e-session',
      url: 'http://127.0.0.1:5173',
      httpOnly: true,
    },
  ]);
  await page.evaluate(() => {
    const originalFetch: typeof window.fetch = window.fetch.bind(window);
    const state = window as Window & { __searchCredentials?: RequestCredentials };
    window.fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const requestUrl: string =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (new URL(requestUrl, window.location.origin).pathname === '/api/ui/messages') {
        state.__searchCredentials = init?.credentials;
      }
      return originalFetch(input, init);
    };
  });

  await page.getByPlaceholder(/搜索消息/).fill('运行');
  await expect
    .poll(
      async (): Promise<string> =>
        await page.evaluate(
          () => (window as Window & { __searchCredentials?: RequestCredentials }).__searchCredentials ?? '',
        ),
    )
    .toBe('include');
  await expect
    .poll(async (): Promise<string> => {
      const request: PlaywrightRequest | undefined = api
        .requestsFor('GET', '/api/ui/messages')
        .find((candidate) => new URL(candidate.url()).searchParams.get('q') === '运行');
      if (!request) return '';
      const headers: Record<string, string> = await request.allHeaders();
      return headers.cookie ?? '';
    })
    .toContain('wg_session=e2e-session');
});

test('does not issue duplicate message searches for one input value', async ({ page }) => {
  const api: Awaited<ReturnType<typeof installMockApi>> = await installMockApi(page);
  await page.getByPlaceholder(/搜索消息/).fill('辅');

  await expect
    .poll(
      () =>
        api
          .requestsFor('GET', '/api/ui/messages')
          .filter((request) => new URL(request.url()).searchParams.get('q') === '辅').length,
    )
    .toBe(1);
});

test('runs the full message search when the query is submitted', async ({ page }) => {
  const api: Awaited<ReturnType<typeof installMockApi>> = await installMockApi(page);
  const search: ReturnType<typeof page.getByPlaceholder> = page.getByPlaceholder(/搜索消息/);
  await search.fill('辅');
  await search.press('Enter');

  await expect
    .poll(
      () =>
        api
          .requestsFor('GET', '/api/ui/messages')
          .filter((request) => new URL(request.url()).searchParams.get('q') === '辅').length,
    )
    .toBe(1);
  const fullSearch: PlaywrightRequest | undefined = api
    .requestsFor('GET', '/api/ui/messages')
    .find((request) => {
      const params: URLSearchParams = new URL(request.url()).searchParams;
      return params.get('q') === '辅' && params.get('limit') === '120';
    });
  expect(fullSearch).toBeDefined();
  expect(new URL(fullSearch!.url()).searchParams.get('order')).toBeNull();
});

test('ignores a date jump from the previous group', async ({ page }) => {
  const requests: string[] = [];
  page.on('request', (request) => {
    if (request.url().includes('/messages/context?')) requests.push(request.url());
  });
  let release!: () => void;
  const delayed = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/api/ui/messages/jump?*', async (route) => {
    await delayed;
    await route.fulfill({ json: { messageId: '1001' } });
  });

  const started: ReturnType<typeof page.waitForRequest> = page.waitForRequest('**/api/ui/messages/jump?*');
  await page.getByRole('button', { name: '定位消息' }).click();
  const date: ReturnType<typeof page.getByPlaceholder> = page.getByPlaceholder('跳转到指定日期');
  await date.click();
  await date.fill('2026-07-01');
  await date.press('Enter');
  await started;
  await page.locator('.group-row').filter({ hasText: '闲聊群' }).click();
  await expect(page.getByRole('heading', { name: '闲聊群' })).toBeVisible();
  const finished: Promise<PlaywrightRequest> = page.waitForEvent('requestfinished', (request) =>
    request.url().includes('/messages/jump?'),
  );
  release();
  await finished;
  await page.evaluate(
    () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
  );

  expect(requests).toEqual([]);
  expect(new URL(page.url()).searchParams.get('groupId')).toBe('group-2');
  expect(new URL(page.url()).searchParams.get('messageId')).toBeNull();
});

test('jumps by date and sends a text message', async ({ page }) => {
  const api: Awaited<ReturnType<typeof installMockApi>> = await installMockApi(page);
  await page.getByRole('button', { name: '定位消息' }).click();
  const date: ReturnType<typeof page.getByPlaceholder> = page.getByPlaceholder('跳转到指定日期');
  await date.click();
  await date.fill('2026-07-01');
  await date.press('Enter');
  await expect.poll(() => api.requestsFor('GET', '/api/ui/messages/jump').length).toBe(1);

  const composer: ReturnType<typeof page.locator> = page.locator('.composer textarea');
  await composer.fill('浏览器测试消息');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  const sendPath = '/api/ui/accounts/acc-1/groups/group-1/messages' satisfies string;
  await expect.poll(() => api.requestsFor('POST', sendPath).length).toBe(1);
  expect(api.requestsFor('POST', sendPath)[0].postDataJSON()).toEqual({
    content: '浏览器测试消息',
  });
  await expect(page.locator('.composer-status')).toHaveText('已发送');
});

test('previews and sends an image from the selected group', async ({ page }) => {
  const api: Awaited<ReturnType<typeof installMockApi>> = await installMockApi(page);
  const image: Buffer<ArrayBuffer> = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108000000003a7e9b55' +
      '0000000a49444154789c636800000082008177cd72b60000000049454e44ae426082',
    'hex',
  );
  await page.evaluate(() => {
    const state = window as Window & { __revokedObjectUrls?: string[] };
    state.__revokedObjectUrls = [];
    const revoke: (url: string) => void = URL.revokeObjectURL.bind(URL);
    URL.revokeObjectURL = (url: string): void => {
      state.__revokedObjectUrls!.push(url);
      revoke(url);
    };
  });

  await page.locator('input[type="file"][accept="image/*"]').setInputFiles({
    name: 'viewer-test.png',
    mimeType: 'image/png',
    buffer: image,
  });

  await expect(page.locator('.composer-image-preview img')).toBeVisible();
  const firstPreviewUrl: string | null = await page
    .locator('.composer-image-preview img')
    .getAttribute('src');
  expect(firstPreviewUrl).toMatch(/^blob:/u);
  const sendPath = '/api/ui/accounts/acc-1/groups/group-1/messages/image' satisfies string;
  expect(api.requestsFor('POST', sendPath)).toHaveLength(0);

  await page.locator('input[type="file"][accept="image/*"]').setInputFiles({
    name: 'viewer-test-repick.png',
    mimeType: 'image/png',
    buffer: image,
  });
  await expect
    .poll(async () =>
      page.evaluate(() => (window as Window & { __revokedObjectUrls?: string[] }).__revokedObjectUrls ?? []),
    )
    .toContain(firstPreviewUrl);

  await page.locator('.composer-image-preview .image-cancel').click();
  await expect(page.locator('.composer-image-preview')).toHaveCount(0);
  expect(api.requestsFor('POST', sendPath)).toHaveLength(0);

  await page.locator('input[type="file"][accept="image/*"]').setInputFiles({
    name: 'viewer-test.png',
    mimeType: 'image/png',
    buffer: image,
  });
  await expect(page.locator('.composer-image-preview img')).toBeVisible();
  const sendImageButton: ReturnType<typeof page.locator> = page.locator(
    '.composer-image-preview .image-send',
  );
  await expect(sendImageButton).toHaveText('发送图片');
  await sendImageButton.click();

  await expect.poll(() => api.requestsFor('POST', sendPath).length).toBe(1);
  const payload = api.requestsFor('POST', sendPath)[0]!.postDataJSON() as {
    image: string;
    fileName: string;
  };
  expect(payload.fileName).toBe('viewer-test.png');
  expect(Buffer.from(payload.image, 'base64')).toEqual(image);
  await expect(page.locator('.composer-image-preview')).toHaveCount(0);
  await expect(page.locator('.composer-status')).toHaveText('已发送');
});

test('distinguishes a date-jump request failure from an empty date', async ({ page }) => {
  await page.route('**/api/ui/messages/jump?*', (route) =>
    route.fulfill({
      status: 500,
      json: { code: 'INTERNAL_ERROR', error: 'Internal server error' },
    }),
  );

  await page.getByRole('button', { name: '定位消息' }).click();
  const date: ReturnType<typeof page.getByPlaceholder> = page.getByPlaceholder('跳转到指定日期');
  await date.click();
  await date.fill('2026-07-01');
  await date.press('Enter');

  await expect(page.getByText(/跳转失败：.*请求失败.*HTTP 500/)).toBeVisible();
  await expect(page.getByText('该日期没有消息')).toHaveCount(0);
});

test('replies to a message from its context menu', async ({ page }) => {
  const api: Awaited<ReturnType<typeof installMockApi>> = await installMockApi(page);

  await startReply(page);

  const composer: ReturnType<typeof page.locator> = page.locator('.composer textarea');
  expect(api.requestsFor('GET', '/api/ui/messages/context')).toHaveLength(0);
  await expect(page.locator('.composer-reply')).toContainText('张三');
  await expect(page.locator('.composer-reply')).toContainText('服务运行正常 https://example.com');
  await expect(composer).toBeFocused();

  await page.getByRole('heading', { name: '产品群' }).click();
  await expect(composer).not.toBeFocused();
  await startReply(page);
  await expect(composer).toBeFocused();

  await composer.fill('保留这段草稿');
  await page.getByRole('button', { name: '取消回复' }).click();
  await expect(page.locator('.composer-reply')).toHaveCount(0);
  await expect(composer).toHaveValue('保留这段草稿');

  await startReply(page);
  await composer.fill(' 收到 ');
  await page.getByRole('button', { name: '发送', exact: true }).click();

  const sendPath = '/api/ui/accounts/acc-1/groups/group-1/messages' satisfies string;
  await expect.poll(() => api.requestsFor('POST', sendPath).length).toBe(1);
  expect(api.requestsFor('POST', sendPath)[0].postDataJSON()).toEqual({
    content: '「@张三:服务运行正常 https://example.com」\n- - - - - - - - - - - - - - -\n 收到 ',
  });
  await expect(page.locator('.composer-reply')).toHaveCount(0);
});

test('fetches raw quote content before replying to a nested message', async ({ page }) => {
  const api: Awaited<ReturnType<typeof installMockApi>> = await installMockApi(page);

  await startReply(page, '1005');
  await expect.poll(() => api.requestsFor('GET', '/api/ui/messages/context').length).toBe(1);
  const contextRequest: PlaywrightRequest = api.requestsFor('GET', '/api/ui/messages/context')[0]!;
  const contextUrl: URL = new URL(contextRequest.url());
  expect(contextUrl.searchParams.get('messageId')).toBe('1005');
  expect(contextUrl.searchParams.get('before')).toBe('0');
  expect(contextUrl.searchParams.get('after')).toBe('0');
  expect(contextUrl.searchParams.get('raw')).toBe('1');

  await expect(page.locator('.composer-reply')).toContainText('王五');
  await page.locator('.composer textarea').fill('再次回复');
  await page.getByRole('button', { name: '发送', exact: true }).click();

  const sendPath = '/api/ui/accounts/acc-1/groups/group-1/messages' satisfies string;
  await expect.poll(() => api.requestsFor('POST', sendPath).length).toBe(1);
  expect(api.requestsFor('POST', sendPath)[0]!.postDataJSON()).toEqual({
    content:
      '「@王五:「服务运行正常 https://example.com」\n' +
      '- - - - - - - - - - - - - - -\n' +
      '@王五 引用后的回复」\n' +
      '- - - - - - - - - - - - - - -\n' +
      '再次回复',
  });
});

test('normalizes an image placeholder inside the native sender-prefixed quote', async ({ page }) => {
  const api: Awaited<ReturnType<typeof installMockApi>> = await installMockApi(page);

  await startReply(page, '1004');
  await expect(page.locator('.composer-reply')).toContainText('楼雨晴Lo');
  await expect(page.locator('.composer-reply')).toContainText('图片');
  await page.locator('.composer textarea').fill('可惜那会没空调');
  await page.getByRole('button', { name: '发送', exact: true }).click();

  const sendPath = '/api/ui/accounts/acc-1/groups/group-1/messages' satisfies string;
  await expect.poll(() => api.requestsFor('POST', sendPath).length).toBe(1);
  expect(api.requestsFor('POST', sendPath)[0].postDataJSON()).toEqual({
    content: '「@楼雨晴Lo:图片」\n- - - - - - - - - - - - - - -\n可惜那会没空调',
  });
});

test('copies mouse-selected text from the message context menu', async ({ page }) => {
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);

  // Without a text selection the menu has no copy-selected-text entry.
  await page.locator('#message-1004').click({ button: 'right' });
  await expect(page.getByRole('menuitem', { name: '复制选中文字' })).toHaveCount(0);
  await page.keyboard.press('Escape');

  const content: ReturnType<typeof page.locator> = page.locator('#message-1001 .message-content');
  await content.scrollIntoViewIfNeeded();
  // Use the first line of text: the whole content block can wrap on narrower
  // layouts, putting its vertical midpoint on a link or a different line.
  const box: { x: number; y: number; height: number } = await content.evaluate((element) => {
    const walker: TreeWalker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT, {
      acceptNode: (node) => (node.textContent?.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP),
    });
    const text: Node = walker.nextNode()!;
    const range: Range = document.createRange();
    range.setStart(text, 0);
    range.setEnd(text, Math.min(text.textContent!.length, 8));
    const rect: DOMRect = range.getClientRects()[0]!;
    return { x: rect.x, y: rect.y, height: rect.height };
  });
  const y: number = box.y + box.height / 2;
  await page.mouse.move(box.x + 8, y);
  await page.mouse.down();
  await page.mouse.move(box.x + 120, y, { steps: 12 });
  await page.mouse.up();

  const selectedText: string = await page.evaluate(() => window.getSelection()?.toString() ?? '');
  expect(selectedText.trim()).not.toBe('');

  // Right-click inside the selection, on plain text: a Playwright locator click
  // targets the article center (the image button), whose mousedown steals focus
  // and clears the document selection before the contextmenu event fires.
  await page.mouse.click(box.x + 40, y, { button: 'right' });
  await page.getByRole('menuitem', { name: '复制选中文字' }).click();

  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(selectedText);
});

test('switches the complete viewer UI to English', async ({ page }) => {
  await page.getByRole('combobox', { name: '语言' }).selectOption('en');
  await expect(page.getByRole('link', { name: 'Messages' })).toBeVisible();
  await expect(page.getByText('Accounts', { exact: true })).toBeVisible();
  await expect(page.getByPlaceholder(/Search messages/)).toBeVisible();
  await expect(page).toHaveTitle('Weibo Group Messages');
  await startReply(page, '1004', 'Reply to message');
  await expect(page.locator('.composer-reply')).toContainText('Image');
});

test('shows request failures and remains usable at a mobile viewport', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route('**/api/ui/accounts/*/groups/*/messages', (route) =>
    route.fulfill({ status: 500, json: { error: '发送被拒绝' } }),
  );
  await startReply(page);
  const composer: ReturnType<typeof page.locator> = page.locator('.composer textarea');
  await composer.fill('失败消息');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  // User-facing errors are localized and do not expose raw backend detail.
  await expect(page.getByText(/发送失败：.*请求失败.*HTTP 500/)).toBeVisible();
  await expect(page.locator('.composer-reply')).toBeVisible();
  await expect(composer).toHaveValue('失败消息');
  await expect(page.locator('.app-shell')).toBeVisible();
});

test('keeps AI job errors recoverable and separates retry from status polling', async ({ page }) => {
  let summaryAttempts: number = 0;
  let secondJobPolls: number = 0;
  await page.route('**/api/ui/ai/context', (route) =>
    route.fulfill({
      json: {
        enabled: true,
        provider: 'custom',
        baseUrl: 'https://provider.test/v1',
        configured: true,
        model: 'test-model',
        groupName: '产品群',
        from: '2026-07-01',
        to: '2026-07-01',
        messageCount: 4,
        sampledMessageCount: 4,
        truncated: false,
        openGapCount: 0,
      },
    }),
  );
  await page.route('**/api/ui/ai/summary', (route) => {
    summaryAttempts += 1;
    return route.fulfill({
      status: 202,
      json: {
        id: summaryAttempts === 1 ? 'ai-failed-job' : 'ai-retry-job',
        reused: false,
        kind: 'summary',
        status: 'queued',
        question: null,
        messageCount: 4,
        sampledMessageCount: 4,
        processedChunks: 0,
        totalChunks: 0,
        usedMessageCount: 0,
        truncated: false,
        model: null,
        content: null,
        error: null,
      },
    });
  });
  await page.route('**/api/ui/ai/jobs/ai-failed-job', (route) =>
    route.fulfill({
      json: {
        id: 'ai-failed-job',
        reused: false,
        kind: 'summary',
        status: 'failed',
        question: null,
        messageCount: 4,
        sampledMessageCount: 4,
        processedChunks: 0,
        totalChunks: 1,
        usedMessageCount: 0,
        truncated: false,
        model: null,
        content: null,
        errorCode: 'LLM_PROVIDER_TIMEOUT',
        error: 'provider unavailable',
      },
    }),
  );
  await page.route('**/api/ui/ai/jobs/ai-retry-job', (route) => {
    secondJobPolls += 1;
    const succeeded: boolean = secondJobPolls > 1;
    return route.fulfill({
      json: {
        id: 'ai-retry-job',
        reused: false,
        kind: 'summary',
        status: succeeded ? 'succeeded' : 'running',
        question: null,
        messageCount: 4,
        sampledMessageCount: 4,
        processedChunks: succeeded ? 1 : 0,
        totalChunks: 1,
        usedMessageCount: succeeded ? 4 : 0,
        truncated: false,
        model: succeeded ? 'test-model' : null,
        content: succeeded ? '可恢复的群聊总结' : null,
        error: null,
      },
    });
  });
  await page.reload();
  await page.waitForLoadState('networkidle');
  await page.locator('.ai-toggle-btn').click();

  const summaryButton: ReturnType<typeof page.getByRole> = page.getByRole('button', { name: '生成时段总结' });
  await expect(summaryButton).toBeEnabled();
  await summaryButton.click();
  await expect(page.getByRole('button', { name: '重试分析' })).toBeVisible();
  await expect(page.getByText('大模型服务响应超时，请稍后重试或缩小请求范围。')).toBeVisible();

  await page.getByRole('button', { name: '重试分析' }).click();
  await expect.poll(() => summaryAttempts).toBe(2);
  await expect(page.getByText('正在分段整理聊天记录：0 / 1')).toBeVisible();
  await expect(page.getByText('分析完成。')).toBeVisible();
  await expect(page.getByText('可恢复的群聊总结')).toBeVisible();
  expect(secondJobPolls).toBeGreaterThanOrEqual(2);
});

test('chat search distinguishes an empty group result from a failed request', async ({ page }) => {
  const search: ReturnType<typeof page.getByPlaceholder> = page.getByPlaceholder(/搜索消息/);
  const status: ReturnType<typeof page.locator> = page.locator('.search-dropdown [role="status"]');
  await page.route('**/api/ui/messages?*', (route) =>
    route.fulfill({ json: { messages: [], nextCursor: null } }),
  );
  await search.fill('from:tombkeeper 夏天');
  await expect(status).toHaveText('当前群没有匹配的消息');
  await page.route('**/api/ui/messages?*', (route) => route.fulfill({ status: 503, json: {} }));
  await search.press('Escape');
  await search.focus();
  await expect(status).toHaveText('请求失败（HTTP 503）');
});

test('a submitted chat search retries once after the database becomes available', async ({ page }) => {
  let attempts: number = 0;
  await page.route('**/api/ui/messages?*', (route) => {
    attempts++;
    if (attempts === 1) return route.fulfill({ status: 503, json: { code: 'DATABASE_UNAVAILABLE' } });
    return route.fallback();
  });
  const search: ReturnType<typeof page.getByPlaceholder> = page.getByPlaceholder(/搜索消息/);
  await search.fill('from:tombkeeper 夏天');
  await search.press('Enter');
  await expect.poll(() => attempts).toBe(2);
  await expect(page.locator('.message-row').first()).toBeVisible();
});

test('a slow preview runs only the latest queued query when it finishes', async ({ page }) => {
  await page.clock.install();
  const queries: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/api/ui/messages?*', async (route) => {
    const q: string = new URL(route.request().url()).searchParams.get('q')!;
    queries.push(q);
    if (queries.length === 1) await gate;
    await route.fulfill({ json: { messages: [], nextCursor: null } });
  });
  const search: ReturnType<typeof page.getByPlaceholder> = page.getByPlaceholder(/搜索消息/);
  try {
    await search.fill('from:tombkeeper');
    await page.clock.fastForward(250);
    await expect.poll(() => queries.length).toBe(1);
    await search.fill('from:tombkeeper 夏');
    await page.clock.fastForward(250);
    await search.fill('from:tombkeeper 夏天');
    await page.clock.fastForward(250);
  } finally {
    release();
  }
  await expect(page.locator('.search-dropdown [role="status"]')).toBeVisible();
  expect(queries).toEqual(['from:tombkeeper', 'from:tombkeeper 夏天']);
});

test('persistent database pressure leaves an error in the chat pane after one retry', async ({ page }) => {
  let attempts: number = 0;
  await page.route('**/api/ui/messages?*', (route) => {
    attempts++;
    return route.fulfill({ status: 503, json: { code: 'DATABASE_UNAVAILABLE' } });
  });
  const search: ReturnType<typeof page.getByPlaceholder> = page.getByPlaceholder(/搜索消息/);
  await search.fill('from:tombkeeper 夏天');
  await search.press('Enter');
  await expect(page.locator('.history-hint')).toHaveText('暂时无法连接数据库，请稍后重试搜索。');
  await expect(page.locator('.messages .empty-state')).toHaveCount(0);
  expect(attempts).toBe(2);
});

test('editing a query immediately clears suggestions during the next debounce', async ({ page }) => {
  const search: ReturnType<typeof page.getByPlaceholder> = page.getByPlaceholder(/搜索消息/);
  await search.fill('运行');
  await expect(page.getByText('搜索命中的消息')).toBeVisible();
  await page.clock.install({ time: '2026-01-01T00:00:00Z' });
  await page.clock.pauseAt('2026-01-01T00:01:00Z');
  await search.fill('新的查询');
  await expect(page.locator('.search-dropdown')).toHaveCount(0);
  await page.clock.fastForward(249);
  await expect(page.locator('.search-dropdown')).toHaveCount(0);
  await page.clock.fastForward(1);
  await expect(page.getByText('搜索命中的消息')).toBeVisible();
});

test('a response from the previous query cannot reopen suggestions during debounce', async ({ page }) => {
  await page.clock.install({ time: '2026-01-01T00:00:00Z' });
  await page.clock.pauseAt('2026-01-01T00:01:00Z');
  await page.evaluate(() => {
    const original: ((input: RequestInfo | URL, init?: RequestInit) => Promise<Response>) & typeof fetch =
      window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const response: Response = await original(input, init);
      const url: URL = new URL(input instanceof Request ? input.url : String(input), location.origin);
      if (url.pathname === '/api/ui/messages' && url.searchParams.get('q') === 'old-query') {
        await new Promise<void>((resolve) => {
          (window as Window & { releaseOldSearch?: () => void }).releaseOldSearch = resolve;
        });
      }
      return response;
    };
  });
  const search: ReturnType<typeof page.getByPlaceholder> = page.getByPlaceholder(/搜索消息/);
  await search.fill('old-query');
  await page.clock.fastForward(250);
  await expect
    .poll(() =>
      page.evaluate(() => Boolean((window as Window & { releaseOldSearch?: () => void }).releaseOldSearch)),
    )
    .toBe(true);
  await search.fill('new-query');
  await page.evaluate(() => (window as Window & { releaseOldSearch?: () => void }).releaseOldSearch?.());
  await page.clock.fastForward(249);
  await expect(page.locator('.search-dropdown')).toHaveCount(0);
  await page.clock.fastForward(1);
  await expect(page.getByText('搜索命中的消息')).toBeVisible();
});

test('right-aligns the current account messages in group chat', async ({ page }) => {
  await page.route('**/api/ui/messages/window?*', (route) =>
    route.fulfill({
      json: {
        messages: [
          {
            accountId: 'acc-1',
            groupId: 'group-1',
            messageId: '2001',
            senderUid: '80001',
            senderName: '张三',
            content: '对方的消息',
            messageTime: 1_700_000_600,
          },
          {
            accountId: 'acc-1',
            groupId: 'group-1',
            messageId: '2002',
            senderUid: '10001',
            senderName: '测试账号',
            content: '我发送的消息',
            messageTime: 1_700_000_610,
          },
        ],
        nextCursor: null,
      },
    }),
  );
  await page.reload();
  await expect(page.locator('#message-2002')).toHaveClass(/is-self/);
  const otherAvatar = await page.locator('#message-2001 .avatar').boundingBox();
  const selfAvatar = await page.locator('#message-2002 .avatar').boundingBox();
  const selfContent = await page.locator('#message-2002 .message-content').boundingBox();
  expect(otherAvatar).not.toBeNull();
  expect(selfAvatar).not.toBeNull();
  expect(selfContent).not.toBeNull();
  expect(selfAvatar!.x).toBeGreaterThan(otherAvatar!.x + 150);
  expect(selfAvatar!.x).toBeGreaterThan(selfContent!.x);
});

test('drags account and conversation column dividers, persists widths, and double-clicks to reset', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const accountWidth = () =>
    page.locator('.drawer-accounts').evaluate((el) => Math.round(el.getBoundingClientRect().width));
  const groupWidth = () =>
    page.locator('.drawer-groups').evaluate((el) => Math.round(el.getBoundingClientRect().width));

  await expect.poll(accountWidth).toBe(264);
  await expect.poll(groupWidth).toBe(248);

  const accountHandle = await page.getByRole('separator', { name: '调整账号列宽度' }).boundingBox();
  expect(accountHandle).not.toBeNull();
  await page.mouse.move(accountHandle!.x + accountHandle!.width / 2, accountHandle!.y + 200);
  await page.mouse.down();
  await page.mouse.move(accountHandle!.x + 56, accountHandle!.y + 200, { steps: 6 });
  await page.mouse.up();
  await expect.poll(accountWidth).toBeGreaterThan(300);
  const resizedAccount = await accountWidth();

  const groupHandle = await page.getByRole('separator', { name: '调整会话列宽度' }).boundingBox();
  expect(groupHandle).not.toBeNull();
  await page.mouse.move(groupHandle!.x + groupHandle!.width / 2, groupHandle!.y + 200);
  await page.mouse.down();
  await page.mouse.move(groupHandle!.x + 72, groupHandle!.y + 200, { steps: 6 });
  await page.mouse.up();
  await expect.poll(groupWidth).toBeGreaterThan(300);
  const resizedGroup = await groupWidth();

  await page.reload();
  await expect.poll(accountWidth).toBe(resizedAccount);
  await expect.poll(groupWidth).toBe(resizedGroup);

  await page.getByRole('separator', { name: '调整账号列宽度' }).dblclick();
  await expect.poll(accountWidth).toBe(264);
  await page.getByRole('separator', { name: '调整会话列宽度' }).dblclick();
  await expect.poll(groupWidth).toBe(248);
});

test('opens the rescan modal directly from an offline account in the viewer rail', async ({ page }) => {
  await page.route('**/api/ui/accounts*', (route) =>
    route.fulfill({
      json: {
        accounts: [
          {
            accountId: 'acc-1',
            label: '测试账号',
            screenName: '测试账号',
            groupCount: 2,
            uid: '10001',
            avatarUrl: null,
            enabled: true,
            archivedAt: null,
            displayOrder: 0,
            messageCount: 5,
            online: true,
          },
          {
            accountId: 'acc-2',
            label: '第二账号',
            screenName: '第二账号',
            groupCount: 2,
            uid: '10002',
            avatarUrl: null,
            enabled: true,
            archivedAt: null,
            displayOrder: 1,
            messageCount: 5,
            online: false,
          },
        ],
        nextCursor: null,
      },
    }),
  );
  await page.reload();
  const rescanBtn = page.getByRole('button', { name: '重新扫码 · 第二账号' });
  await expect(rescanBtn).toBeVisible();
  await rescanBtn.click();
  const modal = page.getByRole('dialog', { name: '重新扫码' });
  await expect(modal).toBeVisible();
  await expect(modal.getByText('重新扫码 · 第二账号 (10002)')).toBeVisible();
});

test('renders proxied group avatar in sidebar and topbar', async ({ page }) => {
  await installMockApi(page);
  await assertMountedWithoutErrors(page, '/');
  const sideAvatar = page.locator('.group-row .group-avatar').first();
  await expect(sideAvatar).toBeVisible();
  await expect(sideAvatar).toHaveAttribute(
    'src',
    /\/api\/ui\/assets\/proxy\?accountId=acc-1&url=https%3A%2F%2Fwx1\.sinaimg\.cn%2Flarge%2Fmock-group-avatar\.jpg&avatar=1/,
  );
  const topAvatar = page.locator('.topbar .topbar-avatar');
  await expect(topAvatar).toBeVisible();
  await expect(topAvatar).toHaveAttribute('src', /avatar=1/);
});

test('opens the bottom-left user session menu and signs out cleanly', async ({ page }) => {
  const api = await installMockApi(page);
  await assertMountedWithoutErrors(page, '/');

  const trigger = page.locator('.account-rail .user-session-trigger');
  await expect(trigger).toBeVisible();
  await expect(trigger).toContainText('admin');
  await expect(trigger).toContainText('管理员');

  await trigger.click();
  const menu = page.locator('.user-session-popover');
  await expect(menu).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: '账号安全' })).toHaveAttribute('href', '/admin/security');
  await menu.getByRole('menuitem', { name: '退出' }).click();

  await expect.poll(() => api.requestsFor('POST', '/api/auth/logout').length).toBe(1);
  await expect(page.getByRole('heading', { name: '登录 WeiboGroup' })).toBeVisible();
});
