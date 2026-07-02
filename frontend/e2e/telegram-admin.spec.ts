import { expect, test, type Page, type Request } from 'playwright/test';

const bots = [
  {
    id: 1,
    label: '告警 Bot',
    botToken: '123:***',
    chatId: '',
    adminChatIds: '',
    enabled: 1,
    proxyType: '',
    proxyHost: '',
    proxyPort: 0,
    proxyUsername: '',
    createdAt: 1_700_000_000,
    updatedAt: 1_700_000_000,
  },
  {
    id: 2,
    label: '审计 Bot',
    botToken: '456:***',
    chatId: '',
    adminChatIds: '',
    enabled: 1,
    proxyType: '',
    proxyHost: '',
    proxyPort: 0,
    proxyUsername: '',
    createdAt: 1_700_000_100,
    updatedAt: 1_700_000_100,
  },
];

const routes = [{
  id: 11,
  botId: 1,
  label: '产品告警',
  targetChats: '@product_alerts',
  keywords: '故障',
  messageTemplate: '',
  enabled: 1,
  filterAccounts: '',
  filterGroups: '',
  filterSenderUids: '',
  filterSenderNames: '',
  commandManaged: 0,
  createdAt: 1_700_000_000,
  updatedAt: 1_700_000_000,
}];

async function mockAdminApi(page: Page): Promise<void> {
  await page.addInitScript(() => localStorage.setItem('weibogroup-locale', 'zh-CN'));
  await page.route('**/*', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (!path.startsWith('/api/')) {
      await route.continue();
    } else if (path === '/api/accounts') {
      await route.fulfill({ json: { accounts: [{ accountId: 'acc-1', label: '测试账号' }] } });
    } else if (path === '/api/admin/stats') {
      await route.fulfill({ json: { trackedGroups: 1, totalMessages: 10, scrapedUsers: 2, totalMembers: 3 } });
    } else if (path === '/api/accounts/acc-1/groups') {
      await route.fulfill({ json: { groups: [{ groupId: 'group-1', name: '测试群', tracked: 1 }] } });
    } else if (path === '/api/admin/telegram-bots') {
      await route.fulfill({ json: { bots } });
    } else if (path === '/api/admin/telegram-routes') {
      await route.fulfill({ json: { routes } });
    } else if (path === '/api/admin/telegram-jobs') {
      await route.fulfill({ json: { jobs: [{
        id: 91,
        routeId: 11,
        routeLabel: '产品告警',
        botId: 1,
        botLabel: '告警 Bot',
        targetChat: '@product_alerts',
        status: 'sent',
        attempts: 1,
        lastError: null,
        createdAt: 1_700_000_200,
        updatedAt: 1_700_000_201,
        sentAt: 1_700_000_201,
        alertJson: JSON.stringify({ senderName: '张三', groupName: '测试群', content: '服务故障' }),
      }] } });
    } else if (/\/api\/admin\/telegram-bots\/\d+\/test$/.test(path)) {
      await route.fulfill({ json: { ok: true, botUsername: 'alert_bot', botName: 'Alert Bot' } });
    } else {
      await route.fulfill({ json: {} });
    }
  });
}

async function openTelegram(page: Page): Promise<void> {
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') pageErrors.push(message.text());
  });
  page.on('requestfailed', (request) => pageErrors.push(`${request.url()}: ${request.failure()?.errorText}`));
  await mockAdminApi(page);
  await page.goto('/admin.html');
  await page.waitForLoadState('networkidle');
  expect(pageErrors, `browser errors while mounting admin page: ${pageErrors.join('; ')}`).toEqual([]);
  expect(await page.locator('body').innerText()).toContain('账号管理');
  await page.getByRole('tab', { name: 'Telegram 配置' }).click();
  await expect(page.getByRole('heading', { name: '管理 Bot 与推送规则' })).toBeVisible();
}

test('renders bots and loads delivery history only after expansion', async ({ page }) => {
  let deliveryRequests = 0;
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/admin/telegram-jobs') deliveryRequests += 1;
  });
  await openTelegram(page);

  await expect(page.locator('.bot-card').filter({ hasText: '告警 Bot' })).toBeVisible();
  await expect(page.locator('.bot-card').filter({ hasText: '审计 Bot' })).toBeVisible();
  await expect(page.getByText('产品告警', { exact: true })).toBeVisible();
  expect(deliveryRequests).toBe(0);

  await page.getByRole('button', { name: '查看最近投递结果' }).click();
  await expect(page.getByText('张三 · 测试群 · 服务故障')).toBeVisible();
  expect(deliveryRequests).toBe(1);
});

test('creates a route with parsed keyword and sender conditions', async ({ page }) => {
  let createRequest: Request | undefined;
  await openTelegram(page);
  page.on('request', (request) => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/admin/telegram-routes') {
      createRequest = request;
    }
  });

  await page.getByRole('button', { name: '新增规则' }).first().click();
  const editor = page.locator('.bot-card').first().locator('.editor');
  await editor.getByLabel('规则名称').fill('负责人告警');
  await editor.getByLabel('推送目标').fill('https://t.me/ops_alerts');
  await expect(editor.getByText('@ops_alerts', { exact: true })).toBeVisible();
  await editor.getByLabel('命中条件').fill('宕机\nfrom:8014516591\nfrom:值班员');
  await editor.getByRole('button', { name: '保存规则' }).click();

  await expect.poll(() => createRequest?.postDataJSON()).toMatchObject({
    botId: 1,
    label: '负责人告警',
    targetChats: 'https://t.me/ops_alerts',
    keywords: '宕机',
    filterSenderUids: '8014516591',
    filterSenderNames: '值班员',
  });
});

test('keeps labels associated with the correct fields when two route forms are open', async ({ page }) => {
  await openTelegram(page);
  const addButtons = page.getByRole('button', { name: '新增规则' });
  await addButtons.nth(0).click();
  await addButtons.nth(1).click();

  const editors = page.locator('.bot-card .editor');
  await expect(editors).toHaveCount(2);
  const ids = await editors.getByLabel('规则名称').evaluateAll((elements) => elements.map((element) => element.id));
  expect(new Set(ids).size).toBe(2);

  await editors.nth(1).getByLabel('规则名称').fill('第二个 Bot 的规则');
  await expect(editors.nth(0).getByLabel('规则名称')).toHaveValue('');
  await expect(editors.nth(1).getByLabel('规则名称')).toHaveValue('第二个 Bot 的规则');
});

test('tests, toggles and edits an existing bot', async ({ page }) => {
  const mutations: Request[] = [];
  await openTelegram(page);
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (request.method() !== 'GET' && path.includes('/api/admin/telegram-bots/1')) mutations.push(request);
  });
  const card = page.locator('.bot-card').first();
  await card.getByRole('button', { name: '测试' }).click();
  await expect(page.getByText(/Bot 可用：@alert_bot/)).toBeVisible();
  await card.getByRole('button', { name: '停用' }).click();
  await card.getByRole('button', { name: '编辑', exact: true }).click();
  const editor = page.locator('.bot-editor');
  await editor.getByLabel('名称').fill('告警 Bot 2');
  await editor.getByRole('button', { name: '保存 Bot' }).click();
  await expect.poll(() => mutations.filter((request) => request.method() === 'PATCH').length).toBeGreaterThanOrEqual(2);
});
