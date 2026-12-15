import { expect, test } from 'playwright/test';
import {
  assertMountedWithoutErrors,
  groups,
  installMockApi,
  openAdminTab,
  requestJson,
  respondToConfirmDialog,
} from './support/mock-api';
import type { LlmSettingsResponse } from '../src/api/llmSettings';
import type { Download, Locator, Request as PlaywrightRequest } from 'playwright';

test('account collection status refreshes automatically without replacing an edited settings draft', async ({
  page,
}) => {
  await page.clock.install();
  const api: Awaited<ReturnType<typeof installMockApi>> = await installMockApi(page);
  let active: boolean = false;
  let fail: boolean = false;
  let reads: number = 0;
  await page.route('**/api/ui/groups?*', async (route) => {
    reads++;
    if (fail) return route.fulfill({ status: 503, json: { error: 'temporary failure' } });
    return route.fulfill({
      json: { groups: groups.map((g) => ({ ...g, active: g.tracked ? active : false })), nextCursor: null },
    });
  });
  await assertMountedWithoutErrors(page, '/admin.html');
  const badge: Locator = page.locator('.group-row').filter({ hasText: '产品群' }).locator('.fetch-badge');
  await expect(badge).toHaveText('◌ 待采集');
  await page.locator('.account-settings input[type=text]').first().fill('未保存的备注');
  const statsReads: number = api.requestsFor('GET', '/api/admin/stats').length;
  active = true;
  await page.clock.fastForward(15_000);
  await expect(badge).toHaveText('● 采集中');
  await expect(page.locator('.account-settings input[type=text]').first()).toHaveValue('未保存的备注');
  expect(api.requestsFor('GET', '/api/admin/stats')).toHaveLength(statsReads);
  fail = true;
  const beforeFailure: number = reads;
  await page.clock.fastForward(15_000);
  await expect.poll(() => reads).toBeGreaterThan(beforeFailure);
  await expect(badge).toHaveText('● 采集中');
  fail = false;
  active = false;
  await page.clock.fastForward(15_000);
  await expect(badge).toHaveText('◌ 待采集');
});

test('account status coalesces realtime events and stops refreshes on another management tab', async ({
  page,
}) => {
  await page.clock.install();
  const api: Awaited<ReturnType<typeof installMockApi>> = await installMockApi(page);
  let active: boolean = false;
  let reads: number = 0;
  await page.route('**/api/ui/groups?*', (route) => {
    reads++;
    return route.fulfill({
      json: { groups: groups.map((g) => ({ ...g, active: g.tracked ? active : false })), nextCursor: null },
    });
  });
  await assertMountedWithoutErrors(page, '/admin.html');
  const before: number = reads;
  active = true;
  for (let i: number = 0; i < 5; i++)
    api.sendWebSocketEvent({ type: 'group-updated', accountId: 'acc-1', groupId: 'group-1' });
  await page.clock.fastForward(1000);
  await expect(page.locator('.group-row').filter({ hasText: '产品群' }).locator('.fetch-badge')).toHaveText(
    '● 采集中',
  );
  expect(reads).toBe(before + 1);
  await page.getByRole('tab', { name: '数据统计', exact: true }).click();
  const after: number = reads;
  await page.clock.fastForward(30_000);
  expect(reads).toBe(after);
});

test('account management toggles tracking, opens members and deletes messages', async ({ page }) => {
  const api: Awaited<ReturnType<typeof installMockApi>> = await installMockApi(page);
  await assertMountedWithoutErrors(page, '/admin.html');
  await expect(page.getByText('产品群', { exact: true })).toBeVisible();

  await page.getByRole('button', { name: '查看成员' }).click();
  await expect(page.getByText('张三', { exact: true })).toBeVisible();
  await page.locator('.member-row').first().click();
  await expect(page.getByRole('button', { name: '关闭' })).toBeVisible();
  await page.getByRole('button', { name: '关闭' }).click();

  await page.getByRole('button', { name: '停止抓取' }).click();
  await expect
    .poll(() => api.requestsFor('PATCH', '/api/admin/accounts/acc-1/groups/group-1').length)
    .toBe(1);

  await page
    .locator('.group-row')
    .filter({ hasText: '产品群' })
    .getByRole('button', { name: '删除消息' })
    .click();
  await respondToConfirmDialog(page, { expectText: '产品群' });
  await expect.poll(() => api.requestsFor('DELETE', '/api/admin/accounts/acc-1/messages').length).toBe(1);
});

test('user database filters users and opens profile details', async ({ page }) => {
  await openAdminTab(page, '用户数据库');
  await expect(page.getByText('张三', { exact: true })).toBeVisible();

  const avatarBox = await page.locator('.users-table .row-avatar').first().boundingBox();
  expect(avatarBox).not.toBeNull();
  expect(avatarBox!.width).toBeGreaterThanOrEqual(27);
  expect(Math.abs(avatarBox!.width - avatarBox!.height)).toBeLessThanOrEqual(1);

  const nicknameHeader = page.locator('.users-table th[data-col="nickname"]');
  const initialBox = await nicknameHeader.boundingBox();
  expect(initialBox).not.toBeNull();
  const handle = nicknameHeader.locator('.col-resize-handle');
  const handleBox = await handle.boundingBox();
  expect(handleBox).not.toBeNull();
  await page.mouse.move(handleBox!.x + handleBox!.width / 2, handleBox!.y + handleBox!.height / 2);
  await page.mouse.down();
  await page.mouse.move(handleBox!.x + handleBox!.width / 2 + 80, handleBox!.y + handleBox!.height / 2);
  await page.mouse.up();
  const resizedBox = await nicknameHeader.boundingBox();
  expect(resizedBox!.width).toBeGreaterThan(initialBox!.width + 40);
  await handle.dblclick();
  const resetBox = await nicknameHeader.boundingBox();
  expect(Math.abs(resetBox!.width - initialBox!.width)).toBeLessThanOrEqual(2);

  await page.getByPlaceholder('搜索昵称 / UID / 地区…').fill('北京');
  await expect(page.getByText('1 / 1')).toBeVisible();
  await page.locator('.user-row').click();
  await expect(page.getByText('测试认证')).toBeVisible();
  await page.getByRole('button', { name: '关闭' }).click();
});

test('administrator creates and manages registered application users', async ({ page }) => {
  const api: Awaited<ReturnType<typeof openAdminTab>> = await openAdminTab(page, '注册用户');
  await expect(page.getByRole('heading', { name: '注册用户管理' })).toBeVisible();
  await expect(page.getByText('member', { exact: true })).toBeVisible();

  const create: ReturnType<typeof page.locator> = page.locator('.create-card');
  await create.getByPlaceholder('用户名').fill('NewMember');
  await create.getByPlaceholder('初始密码（至少 12 位）').fill('new member password');
  await create.locator('select').selectOption('user');
  await create.getByRole('button', { name: '创建' }).click();
  await expect.poll(() => api.requestsFor('POST', '/api/admin/application-users').length).toBe(1);
  expect(requestJson(api.requestsFor('POST', '/api/admin/application-users')[0])).toEqual({
    username: 'NewMember',
    password: 'new member password',
    role: 'user',
  });
  await expect(page.getByRole('heading', { name: 'newmember' })).toBeVisible();

  const editor: ReturnType<typeof page.locator> = page.locator('.editor-card');
  await editor.getByLabel('角色').selectOption('admin');
  await editor.getByLabel('状态').selectOption('disabled');
  await editor.getByRole('button', { name: '保存修改' }).click();
  await expect
    .poll(() => api.requestsFor('PATCH', '/api/admin/application-users/mock-user-3').length)
    .toBe(1);
  await expect(page.getByText('用户设置已保存', { exact: true })).toBeVisible();

  await editor.getByLabel('新密码').fill('replacement password');
  await editor.getByRole('button', { name: '重置密码' }).click();
  await respondToConfirmDialog(page);
  await expect
    .poll(() => api.requestsFor('POST', '/api/admin/application-users/mock-user-3/reset-password').length)
    .toBe(1);

  await editor.getByRole('button', { name: '撤销全部 Session' }).click();
  await respondToConfirmDialog(page);
  await expect
    .poll(() => api.requestsFor('POST', '/api/admin/application-users/mock-user-3/revoke-sessions').length)
    .toBe(1);

  await editor.getByRole('button', { name: '删除用户' }).click();
  await respondToConfirmDialog(page);
  await expect
    .poll(() => api.requestsFor('DELETE', '/api/admin/application-users/mock-user-3').length)
    .toBe(1);
  await expect(page.getByText('用户已删除', { exact: true })).toBeVisible();
  await expect(page.locator('.user-list')).not.toContainText('newmember');
});

test('registered users list scrolls cleanly for 15+ users and supports batch deletion', async ({ page }) => {
  const api: Awaited<ReturnType<typeof openAdminTab>> = await openAdminTab(page, '注册用户');
  const seededUsers = [
    {
      id: 'mock-admin',
      username: 'admin',
      role: 'admin',
      status: 'active',
      lastLoginAt: 1_700_000_500,
      createdAt: 1_699_000_000,
      updatedAt: 1_700_000_500,
      accountCount: 1,
      apiTokenCount: 1,
      ruleCount: 1,
      activeSessionCount: 1,
    },
    ...Array.from({ length: 15 }, (_, idx) => ({
      id: `mock-user-${idx + 2}`,
      username: `batchuser${String(idx + 1).padStart(2, '0')}`,
      role: 'user',
      status: 'active',
      lastLoginAt: null,
      createdAt: 1_700_000_000 + idx,
      updatedAt: 1_700_000_000 + idx,
      accountCount: 0,
      apiTokenCount: 0,
      ruleCount: 0,
      activeSessionCount: 0,
    })),
  ];
  await page.route('**/api/admin/application-users', async (route) => {
    if (route.request().method() === 'GET') {
      return route.fulfill({ json: { users: seededUsers } });
    }
    return route.fallback();
  });
  const batchDeletePayloads: unknown[] = [];
  await page.route('**/api/admin/application-users/batch-delete', async (route) => {
    const body = requestJson(route.request());
    batchDeletePayloads.push(body);
    const ids = Array.isArray(body.userIds) ? body.userIds : [];
    for (const id of ids) {
      const idx = seededUsers.findIndex((u) => u.id === id);
      if (idx >= 0) seededUsers.splice(idx, 1);
    }
    return route.fulfill({ json: { ok: true, deletedUserIds: ids, deletedCount: ids.length } });
  });
  await page.reload();
  await expect(page.locator('.user-list-scroll .user-row-wrap')).toHaveCount(16);

  const scrollBox = page.locator('.user-list-scroll');
  await expect(scrollBox.getByText('batchuser15', { exact: true })).toBeAttached();
  const isScrollable = await scrollBox.evaluate((el) => el.scrollHeight > el.clientHeight);
  expect(isScrollable).toBe(true);
  await scrollBox.getByText('batchuser15', { exact: true }).scrollIntoViewIfNeeded();
  await expect(scrollBox.getByText('batchuser15', { exact: true })).toBeVisible();

  // Select batchuser01 and batchuser02 for batch deletion
  await page.getByLabel('batchuser01').check();
  await page.getByLabel('batchuser02').check();
  const batchBtn = page.getByRole('button', { name: '批量删除 (2)' });
  await expect(batchBtn).toBeEnabled();
  await batchBtn.click();
  await respondToConfirmDialog(page, { expectText: '2 个用户' });

  await expect.poll(() => batchDeletePayloads.length).toBe(1);
  expect(batchDeletePayloads[0]).toEqual({
    userIds: ['mock-user-2', 'mock-user-3'],
  });
  await expect(page.getByText('已批量删除 2 个用户', { exact: true })).toBeVisible();
  await expect(scrollBox).not.toContainText('batchuser01');
  await expect(scrollBox).not.toContainText('batchuser02');
});

test('changes the current password and shows administrator security audit events', async ({ page }) => {
  const api: Awaited<ReturnType<typeof openAdminTab>> = await openAdminTab(page, '账户安全');
  await expect(page.getByRole('heading', { name: '账户与密码' })).toBeVisible();
  await expect(page.getByText('user.login', { exact: true })).toBeVisible();
  await expect(page.getByText('203.0.113.8', { exact: true })).toBeVisible();
  const secOverflowY = await page.locator('.security-page').evaluate((el) => getComputedStyle(el).overflowY);
  expect(secOverflowY).toBe('auto');

  await page.getByLabel('当前密码').fill('current sufficiently long password');
  await page.getByLabel('新密码（至少 12 位）').fill('replacement sufficiently long password');
  await page.getByLabel('确认新密码').fill('replacement sufficiently long password');
  await page.getByRole('button', { name: '修改密码' }).click();

  await expect.poll(() => api.requestsFor('POST', '/api/auth/change-password').length).toBe(1);
  expect(requestJson(api.requestsFor('POST', '/api/auth/change-password')[0])).toEqual({
    currentPassword: 'current sufficiently long password',
    newPassword: 'replacement sufficiently long password',
  });
  await expect(page.getByText('密码已修改，其他登录会话已撤销', { exact: true })).toBeVisible();
});

test('renders message, user and keyword analytics', async ({ page }) => {
  await openAdminTab(page, '数据统计');
  await expect(page.getByRole('tab', { name: '用户发言', exact: true })).toHaveCount(0);
  await expect(page.getByRole('tab', { name: '关键词统计', exact: true })).toHaveCount(0);
  await expect(page.getByRole('tab', { name: '词云', exact: true })).toHaveCount(0);
  await expect(page.locator('.chart-svg')).toBeVisible();
  await expect(page.getByText(/共 5 条消息/)).toBeVisible();

  await page.locator('.stats-chart .chart-type-bar').getByRole('button', { name: '折线图' }).click();
  await expect(page.locator('.stats-chart .line-svg')).toBeVisible();
  await page.locator('.stats-chart .chart-type-bar').getByRole('button', { name: '饼状图' }).click();
  await expect(page.locator('.stats-chart .pie-svg')).toBeVisible();
  await page.locator('.stats-chart .chart-type-bar').getByRole('button', { name: '树状图' }).click();
  await expect(page.locator('.stats-chart .treemap-svg')).toBeVisible();
  await page.locator('.stats-chart .chart-type-bar').getByRole('button', { name: '柱状图' }).click();
  await expect(page.locator('.chart-svg')).toBeVisible();

  await page.getByRole('button', { name: '用户发言', exact: true }).click();
  await page.locator('.user-stats select').first().selectOption('acc-1');
  await expect(page.getByText('9', { exact: true })).toBeVisible();
  await expect(page.locator('.user-stats .row-avatar').first()).toHaveAttribute('src', /avatar=1/);

  await page.locator('.user-stats select').last().selectOption('count_asc');
  await expect(page.locator('.user-stats tbody tr').first()).toContainText('李四');
  await expect(page.locator('.user-stats tbody tr').first().locator('.msg-count')).toHaveText('3');

  await page.locator('.user-stats .view-switcher').getByRole('button', { name: '饼状图' }).click();
  await expect(page.locator('.user-stats .pie-svg')).toBeVisible();
  await page.locator('.user-stats .view-switcher').getByRole('button', { name: '树状图' }).click();
  await expect(page.locator('.user-stats .treemap-svg')).toBeVisible();

  await page.getByRole('button', { name: '关键词统计', exact: true }).click();
  await page.getByPlaceholder('输入关键词搜索趋势…').fill('故障');
  await expect(page.locator('.kw-stats .chart-svg')).toBeVisible();
  await expect(page).toHaveURL(/\/admin\/stats\?view=keywords$/);
  await page.goBack();
  await expect(page.getByRole('button', { name: '用户发言', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await page.goForward();
  await expect(page.getByRole('button', { name: '关键词统计', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
});

for (const [path, section, canonical] of [
  ['/admin/userstats/', '用户发言', '/admin/stats?view=users'],
  ['/admin/keywords', '关键词统计', '/admin/stats?view=keywords'],
  ['/admin/stats?view=users', '用户发言', '/admin/stats?view=users'],
] as const) {
  test(`opens and reloads statistics bookmark ${path}`, async ({ page }) => {
    await installMockApi(page);
    await assertMountedWithoutErrors(page, path);
    await expect(page).toHaveURL(canonical);
    await expect(page.getByRole('tab', { name: '数据统计', exact: true })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await expect(page.getByRole('button', { name: section, exact: true })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await page.reload();
    await expect(page.getByRole('button', { name: section, exact: true })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
  });
}

test('refreshes user activity when the selected group receives a realtime update', async ({ page }) => {
  const api: Awaited<ReturnType<typeof openAdminTab>> = await openAdminTab(page, '数据统计');
  await page.getByRole('button', { name: '用户发言', exact: true }).click();
  await page.locator('.user-stats select').first().selectOption('acc-1');
  await expect(page.locator('.msg-count').first()).toHaveText('9');
  await expect.poll(() => api.requestsFor('GET', '/api/admin/stats/users').length).toBe(1);

  api.sendWebSocketEvent({
    type: 'group-updated',
    accountId: 'acc-1',
    groupId: 'group-1',
    newestMessageId: '1005',
    source: 'read-position',
  });
  await page.waitForTimeout(350);
  expect(api.requestsFor('GET', '/api/admin/stats/users')).toHaveLength(1);

  api.delayNextUserStatsResponse(250);
  api.setUserStatsMessageCount(10);
  api.sendWebSocketEvent({
    type: 'group-updated',
    accountId: 'acc-1',
    groupId: 'group-1',
    newestMessageId: '1006',
    source: 'test',
  });
  api.sendWebSocketEvent({
    type: 'group-updated',
    accountId: 'acc-1',
    groupId: 'group-1',
    newestMessageId: '1007',
    source: 'test',
  });
  await expect.poll(() => api.requestsFor('GET', '/api/admin/stats/users').length).toBe(2);
  await expect(page.locator('.user-stats .stats-table')).toBeVisible();
  await expect(page.locator('.msg-count').first()).toHaveText('10');
});

test('queues a selected group CSV and downloads it from export history', async ({ page }) => {
  const api: Awaited<ReturnType<typeof openAdminTab>> = await openAdminTab(page, '导出数据');
  const selects: ReturnType<typeof page.locator> = page.locator('.export-panel select');
  await selects.nth(0).selectOption('acc-1');
  await selects.nth(1).selectOption('group-1');
  await expect(page.getByText('全部消息', { exact: true })).toBeVisible();
  await page.getByPlaceholder('输入关键词；多个关键词用逗号或换行分隔').fill('故障');
  await expect(page.getByText('已启用筛选', { exact: true })).toBeVisible();
  await expect(page.locator('.keyword-chip')).toHaveText(['故障']);
  await page.getByRole('button', { name: '重置筛选' }).click();
  await expect(page.getByText('全部消息', { exact: true })).toBeVisible();
  await expect(page.getByPlaceholder('输入关键词；多个关键词用逗号或换行分隔')).toHaveValue('');
  await page.getByPlaceholder('输入关键词；多个关键词用逗号或换行分隔').fill('故障');
  await page.getByRole('button', { name: 'CSV (.csv)' }).click();
  await page.locator('form.export-panel').first().locator('button[type="submit"]').click();
  await expect(page.getByText('导出任务已提交，完成后可在下方下载。')).toBeVisible();
  await expect(page.getByText('可下载')).toBeVisible();
  const download: Promise<Download> = page.waitForEvent('download');
  await page.getByRole('button', { name: '下载', exact: true }).click();
  expect((await download).suggestedFilename()).toBe('messages.csv');
  const exportRequest: PlaywrightRequest | undefined = api
    .requestsFor('POST', '/api/admin/export/jobs/messages')
    .at(-1);
  expect(exportRequest).toBeDefined();
  expect(exportRequest!.postDataJSON().keyword).toBe('故障');
});

test('user exports validate dates, recover after a rejected submission and avoid duplicate requests', async ({
  page,
}) => {
  const api: Awaited<ReturnType<typeof openAdminTab>> = await openAdminTab(page, '导出数据');
  const form: Locator = page.locator('form.export-panel').nth(1);
  await form.locator('select').nth(0).selectOption('acc-1');
  await form.locator('select').nth(1).selectOption('group-1');
  await form.getByRole('button', { name: '手动输入 UID' }).click();
  await form.getByPlaceholder('输入微博 UID').fill('80001');
  await expect(form.getByRole('button', { name: 'PDF 文档' })).toHaveCount(0);
  const dates: ReturnType<typeof form.locator> = form.locator('.ant-picker input');
  await dates.nth(0).click();
  await dates.nth(0).fill('2026-07-10');
  await dates.nth(0).press('Enter');
  await dates.nth(1).click();
  await dates.nth(1).fill('2026-07-31');
  await expect(
    page.locator('.ant-picker-dropdown:visible td.ant-picker-cell-disabled[title="2026-07-01"]'),
  ).toBeVisible();
  expect(api.requestsFor('POST', '/api/admin/export/jobs/user')).toHaveLength(0);
  await dates.nth(1).press('Enter');

  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let attempts: number = 0;
  await page.route('**/api/admin/export/jobs/user', async (route) => {
    attempts++;
    if (attempts === 1) {
      return route.fulfill({
        status: 429,
        json: { code: 'EXPORT_QUEUE_FULL', error: 'Export queue is full' },
      });
    }
    await gate;
    return route.fallback();
  });

  await form.getByRole('button', { name: '导出该用户发言' }).click();
  await expect(form.locator('.feedback.error')).toBeVisible();
  await form.getByPlaceholder('输入微博 UID').fill('80002');
  await expect(form.locator('.feedback')).toHaveCount(0);
  try {
    await form.getByRole('button', { name: '导出该用户发言' }).click();
    await expect(form.getByRole('button', { name: '提交中…' })).toBeDisabled();
    await form.getByPlaceholder('输入微博 UID').press('Enter');
    expect(attempts).toBe(2);
    release();
    await expect(form.getByText('导出任务已提交，完成后可在下方下载。')).toBeVisible();
    await expect(page.getByText('messages.zip', { exact: true })).toBeVisible();
    expect(requestJson(api.requestsFor('POST', '/api/admin/export/jobs/user')[0])).toMatchObject({
      accountId: 'acc-1',
      groupId: 'group-1',
      senderUid: '80002',
      format: 'zip',
      from: '2026-07-10',
      to: '2026-07-31',
    });
  } finally {
    release();
  }
});

test('keeps the export controls usable on a narrow viewport', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await installMockApi(page);
  await assertMountedWithoutErrors(page, '/admin.html');
  await page.getByRole('button', { name: '打开导航' }).click();
  const exportTab: ReturnType<typeof page.getByRole> = page.getByRole('tab', { name: '导出数据' });
  await exportTab.scrollIntoViewIfNeeded();
  await exportTab.click();
  const panel: Locator = page.locator('.export-panel').first();
  await expect(panel.locator('.panel-heading')).toBeVisible();
  await expect(panel.getByRole('button', { name: '重置筛选' })).toBeVisible();
  await expect(panel.getByRole('button', { name: /生成 XLSX 导出/ })).toBeVisible();
  const overflow: boolean = await panel.evaluate((element) => element.scrollWidth > element.clientWidth);
  expect(overflow).toBe(false);
});

test('switches admin navigation and title to English', async ({ page }) => {
  await installMockApi(page);
  await assertMountedWithoutErrors(page, '/admin.html');
  await page.getByRole('combobox', { name: '语言' }).selectOption('en');
  await expect(page.getByRole('tab', { name: 'Accounts' })).toBeVisible();
  await expect(page).toHaveTitle('Weibo Group Admin');
});

test('keeps the complete desktop admin menu reachable in a short viewport', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 520 });
  await installMockApi(page);
  await assertMountedWithoutErrors(page, '/admin.html');

  const sidebar: ReturnType<typeof page.locator> = page.locator('.admin-sidebar');
  await expect(page.getByRole('tab', { name: '市场数据' })).toHaveCount(0);
  const lastTab: ReturnType<typeof page.getByRole> = page.getByRole('tab', { name: '大模型配置' });
  const scrolling: { clientHeight: number; scrollHeight: number; overflowY: string } = await sidebar.evaluate(
    (element) => ({
      clientHeight: element.clientHeight,
      scrollHeight: element.scrollHeight,
      overflowY: getComputedStyle(element).overflowY,
    }),
  );
  expect(scrolling.scrollHeight).toBeGreaterThan(scrolling.clientHeight);
  expect(scrolling.overflowY).toBe('auto');

  await lastTab.scrollIntoViewIfNeeded();
  const lastTabBox: Awaited<ReturnType<typeof lastTab.boundingBox>> = await lastTab.boundingBox();
  expect(lastTabBox).not.toBeNull();
  expect(lastTabBox!.y + lastTabBox!.height).toBeLessThanOrEqual(520);
});

test('opens the AI API token admin page and lists token metadata without its secret', async ({ page }) => {
  const api: Awaited<ReturnType<typeof openAdminTab>> = await openAdminTab(page, 'AI API Token');

  await expect(page).toHaveURL(/\/admin\/api-tokens$/);
  await expect(page.getByText('API 访问', { exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'AI API Token' })).toBeVisible();
  await expect(page.getByText('Claude 研究助手', { exact: true })).toBeVisible();
  await expect(page.getByText('wg_ai_AbCdEf12', { exact: true })).toBeVisible();
  await expect.poll(() => api.requestsFor('GET', '/api/admin/api-tokens').length).toBe(1);
  await expect(page.getByText(/^wg_ai_[A-Za-z0-9_-]{43}$/)).toHaveCount(0);
});

test('shows API token usage metrics and filters its request audit log', async ({ page }) => {
  const api: Awaited<ReturnType<typeof openAdminTab>> = await openAdminTab(page, 'AI API Token');
  const tokenRow: Locator = page.getByRole('row').filter({ hasText: 'Claude 研究助手' });

  await expect(tokenRow).toContainText('12');
  await expect(tokenRow).toContainText('8.3%');
  await expect(tokenRow).toContainText('42.5 ms');
  await expect(tokenRow).toContainText('HTTP 200');
  await tokenRow.getByRole('button', { name: '调用审计' }).click();

  await expect.poll(() => api.requestsFor('GET', '/api/admin/api-tokens/91/audit').length).toBe(1);
  await expect(page.getByRole('heading', { name: '“Claude 研究助手”调用审计' })).toBeVisible();
  await expect(page.getByText('listAccounts', { exact: true })).toBeVisible();
  await expect(page.getByText('INVALID_REQUEST', { exact: true })).toBeVisible();

  await page.getByRole('button', { name: '错误', exact: true }).click();
  await expect.poll(() => api.requestsFor('GET', '/api/admin/api-tokens/91/audit').length).toBe(2);
  await expect(page.getByText('listAccounts', { exact: true })).toHaveCount(0);
  await expect(page.getByText('getMessagesBatch', { exact: true })).toBeVisible();
});

test('shows semantic index coverage and supports run and rebuild controls', async ({ page }) => {
  const api: Awaited<ReturnType<typeof openAdminTab>> = await openAdminTab(page, 'AI API Token');

  await expect(page.getByRole('heading', { name: '语义与混合检索' })).toBeVisible();
  await expect(page.getByText('text-embedding-3-small', { exact: true })).toBeVisible();
  await expect(page.getByText('90.0%', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '立即处理一批' }).click();
  await expect.poll(() => api.requestsFor('POST', '/api/admin/semantic-search/run').length).toBe(1);
  await expect(page.getByText('96.4%', { exact: true })).toBeVisible();

  await page.getByRole('button', { name: '完整重建' }).click();
  await respondToConfirmDialog(page, { expectText: '重置全部消息 Embedding' });
  await expect.poll(() => api.requestsFor('POST', '/api/admin/semantic-search/reindex').length).toBe(1);
  await expect(page.getByText('0.0%', { exact: true })).toBeVisible();
});

test('manages LLM providers from templates, models with reasoning, default switch, and connection tests', async ({
  page,
}) => {
  await installMockApi(page);
  const profileId = '11111111-1111-4111-8111-111111111111' satisfies string;
  const secondProfileId = '22222222-2222-4222-8222-222222222222' satisfies string;

  let currentSettings: Omit<Partial<LlmSettingsResponse>, 'savedProfiles'> & {
    savedProfiles: Array<Record<string, unknown>>;
  } = {
    enabled: true,
    provider: 'custom',
    protocol: 'chat-completions',
    baseUrl: 'https://provider.test/v1',
    model: 'old-model',
    profiles: {
      openai: {
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-4o-mini',
        protocol: 'responses',
        apiKeyConfigured: false,
        apiKeyHint: null,
      },
      deepseek: {
        baseUrl: 'https://api.deepseek.com',
        model: 'deepseek-chat',
        protocol: 'chat-completions',
        apiKeyConfigured: false,
        apiKeyHint: null,
      },
      volcengine: {
        baseUrl: 'https://ark.cn-beijing.volces.com/api/coding/v3',
        model: 'ark-code-latest',
        protocol: 'chat-completions',
        apiKeyConfigured: false,
        apiKeyHint: null,
      },
      opencodego: {
        baseUrl: 'https://opencode.ai/zen/go/v1',
        model: 'deepseek-v4-flash',
        protocol: 'chat-completions',
        apiKeyConfigured: false,
        apiKeyHint: null,
      },
      custom: {
        baseUrl: 'https://provider.test/v1',
        model: 'old-model',
        protocol: 'chat-completions',
        apiKeyConfigured: true,
        apiKeyHint: 'sk-t…1234',
      },
    },
    savedProfiles: [
      {
        id: profileId,
        name: '测试配置',
        provider: 'custom',
        templateId: 'custom',
        protocol: 'chat-completions',
        baseUrl: 'https://provider.test/v1',
        model: 'old-model',
        enabled: true,
        models: [
          {
            id: 'old-model',
            name: 'Old Model',
            enabled: true,
            protocol: 'chat-completions',
            supportsReasoning: false,
            reasoningWireMode: 'none',
            contextWindow: 128_000,
          },
        ],
        apiKeyConfigured: true,
        apiKeyHint: 'sk-t…1234',
        isActive: true,
      },
    ],
    updatedAt: 1_700_000_000,
  };

  let modelsRequest: Record<string, unknown> | undefined;
  let saveRequest: Record<string, unknown> | undefined;
  let activateRequest: Record<string, unknown> | undefined;
  let testRequest: Record<string, unknown> | undefined;

  await page.route('**/api/admin/llm-settings', (route) =>
    route.request().method() === 'GET' ? route.fulfill({ json: currentSettings }) : route.continue(),
  );
  await page.route('**/api/admin/llm-settings/models', (route) => {
    modelsRequest = requestJson(route.request());
    return route.fulfill({
      json: {
        models: ['old-model', 'model-b'],
        modelDetails: [
          {
            id: 'old-model',
            name: 'Old Model',
            enabled: true,
            supportsReasoning: false,
            reasoningWireMode: 'none',
            contextWindow: 128_000,
          },
          {
            id: 'model-b',
            name: 'Model B Reasoner',
            enabled: true,
            supportsReasoning: true,
            reasoningWireMode: 'openai_effort',
            reasoningEfforts: ['low', 'medium', 'high'],
            defaultReasoningEffort: 'medium',
            contextWindow: 200_000,
          },
        ],
      },
    });
  });
  await page.route('**/api/admin/llm-settings/test', (route) => {
    testRequest = requestJson(route.request());
    return route.fulfill({
      json: {
        ok: true,
        model: String(testRequest.model ?? 'old-model'),
        latencyMs: 128,
      },
    });
  });
  await page.route('**/api/admin/llm-settings/profiles/*/activate', (route) => {
    const rawBody = route.request().postData();
    activateRequest = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
    const targetId = route.request().url().split('/profiles/')[1]?.split('/activate')[0] ?? profileId;
    const targetModel = typeof activateRequest.model === 'string' ? activateRequest.model : undefined;
    currentSettings = {
      ...currentSettings,
      model: targetModel ?? currentSettings.model,
      savedProfiles: currentSettings.savedProfiles.map((p) => ({
        ...p,
        isActive: p.id === targetId,
        ...(p.id === targetId && targetModel ? { model: targetModel } : {}),
      })),
    };
    return route.fulfill({ json: currentSettings });
  });
  await page.route('**/api/admin/llm-settings/profiles', (route) => {
    saveRequest = requestJson(route.request());
    const payload: Record<string, unknown> = saveRequest;
    if (payload.profileId) {
      currentSettings = {
        ...currentSettings,
        savedProfiles: currentSettings.savedProfiles.map((p) =>
          p.id === payload.profileId
            ? {
                ...p,
                name: payload.name ?? p.name,
                protocol: payload.protocol ?? p.protocol,
                baseUrl: payload.baseUrl ?? p.baseUrl,
                model: payload.model ?? p.model,
                enabled: payload.enabled !== undefined ? payload.enabled : p.enabled,
                models: payload.models ?? p.models,
              }
            : p,
        ),
      };
      return route.fulfill({ json: currentSettings });
    }
    const created: Record<string, unknown> = {
      id: secondProfileId,
      name: payload.name,
      provider: payload.provider,
      templateId: payload.templateId ?? payload.provider,
      baseUrl: payload.baseUrl,
      model: payload.model,
      protocol: payload.protocol,
      enabled: payload.enabled !== false,
      models: payload.models ?? [],
      apiKeyConfigured: Boolean(payload.apiKey),
      apiKeyHint: payload.apiKey ? 'sk-d…9999' : null,
      isActive: payload.activate === true,
    };
    currentSettings = {
      ...currentSettings,
      ...(payload.activate === true
        ? { provider: String(payload.provider), model: String(payload.model) }
        : {}),
      savedProfiles: [
        ...currentSettings.savedProfiles.map((p) => ({
          ...p,
          isActive: payload.activate === true ? false : p.isActive,
        })),
        created,
      ],
    };
    return route.fulfill({ json: currentSettings });
  });

  await assertMountedWithoutErrors(page, '/admin.html');
  await page.getByRole('tab', { name: '大模型配置' }).click();

  // Existing provider auto-selected with saved key hint visible
  await expect(page.locator('.conn-form input[type="text"]').first()).toHaveValue('测试配置');
  await expect(page.getByText('已保存 API Key：sk-t…1234（留空将复用）')).toBeVisible();

  // Provider connection test shows inline latency badge
  await page.getByRole('button', { name: '测试连接' }).click();
  await expect.poll(() => testRequest).toBeTruthy();
  expect(testRequest).toMatchObject({ baseUrl: 'https://provider.test/v1', profileId, model: 'old-model' });
  await expect(page.getByText('128ms · 连接成功')).toBeVisible();

  // Fetch remote models -> multi-select modal -> add model-b reusing saved key
  await page.getByRole('button', { name: '拉取远端模型' }).click();
  await expect.poll(() => modelsRequest).toBeTruthy();
  expect(modelsRequest).toMatchObject({ baseUrl: 'https://provider.test/v1', profileId });
  const fetchDialog: Locator = page.locator('dialog[open]');
  await expect(fetchDialog.getByText('Model B Reasoner')).toBeVisible();
  await fetchDialog.locator('.fetch-row', { hasText: 'model-b' }).click();
  await fetchDialog.getByRole('button', { name: '添加所选 (1)' }).click();
  await expect.poll(() => saveRequest).toBeTruthy();
  expect(saveRequest).toMatchObject({ name: '测试配置', profileId });
  expect(saveRequest).not.toHaveProperty('apiKey');
  await expect(page.locator('.model-row', { hasText: 'Model B Reasoner' })).toBeVisible();

  // Add a custom model with reasoning capabilities via ModelEditorModal
  saveRequest = undefined;
  await page.getByRole('button', { name: '+ 添加模型' }).click();
  const modelDialog: Locator = page.locator('dialog[open]');
  await modelDialog.locator('input[required]').fill('my-reasoner');
  await modelDialog.locator('label.cap-card', { hasText: '深度思考 / 推理' }).click();
  await modelDialog.getByRole('button', { name: '极致', exact: true }).click();
  await modelDialog.getByRole('button', { name: '保存模型' }).click();
  await expect.poll(() => saveRequest).toBeTruthy();
  await expect(page.locator('.model-row', { hasText: 'my-reasoner' })).toBeVisible();

  // Set my-reasoner as default model
  const reasonerRow: Locator = page.locator('.model-row', { hasText: 'my-reasoner' });
  await reasonerRow.getByRole('button', { name: '设为默认' }).click();
  await expect.poll(() => activateRequest).toBeTruthy();
  expect(activateRequest).toEqual({ model: 'my-reasoner' });
  await expect(reasonerRow.getByText('当前默认')).toBeVisible();

  // Toggle model-b enabled/disabled switch
  saveRequest = undefined;
  const modelBRow: Locator = page.locator('.model-row', { hasText: 'Model B Reasoner' });
  await modelBRow.getByRole('switch').click();
  await expect.poll(() => saveRequest).toBeTruthy();
  await expect(modelBRow.getByRole('switch')).toHaveAttribute('aria-checked', 'false');

  // Open Provider Template Gallery Modal, pick DeepSeek, customize & save
  saveRequest = undefined;
  await page.locator('.add-provider-cta').click();
  const tplDialog: Locator = page.locator('dialog[open]');
  await expect(tplDialog.getByRole('tab', { name: /国内主流/ })).toBeVisible();
  await tplDialog.locator('.tpl-card', { hasText: 'DeepSeek' }).first().click();
  await tplDialog.locator('.setup-grid input[type="text"]').first().fill('DeepSeek 主力');
  await tplDialog.locator('.secret-input-wrap input').fill('sk-deepseek-9999');
  await tplDialog.getByRole('button', { name: '保存', exact: true }).click();
  await expect.poll(() => saveRequest).toBeTruthy();
  expect(saveRequest).toMatchObject({
    name: 'DeepSeek 主力',
    provider: 'deepseek',
    templateId: 'deepseek',
    apiKey: 'sk-deepseek-9999',
  });
  expect(saveRequest).not.toHaveProperty('profileId');
  await expect(page.locator('.provider-card', { hasText: 'DeepSeek 主力' })).toBeVisible();
});

test('opens token management directly without loading unrelated account data', async ({ page }) => {
  await installMockApi(page);
  await page.addInitScript(() => window.history.replaceState({}, '', '/admin/api-tokens'));
  await page.route('**/api/ui/accounts', (route) =>
    route.fulfill({ status: 500, json: { error: 'unrelated account failure' } }),
  );

  await assertMountedWithoutErrors(page, '/admin.html');
  await expect(page).toHaveURL(/\/admin\/api-tokens$/);
  await expect(page.getByRole('heading', { name: 'AI API Token' })).toBeVisible();
  await expect(page.getByText('unrelated account failure')).toHaveCount(0);
});

test.describe('AI API token creation', () => {
  test.use({ timezoneId: 'Asia/Singapore' });

  test('creates a scoped token and exposes its full value only once', async ({ page }) => {
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    const api: Awaited<ReturnType<typeof openAdminTab>> = await openAdminTab(page, 'AI API Token');

    await page.getByLabel('Token 名称').fill('OpenAI 分析助手');
    await expect(page.getByLabel('读取 API')).toBeChecked();
    await page.getByLabel('写入 API').check();
    await page.getByLabel('到期时间').fill('2030-01-02T03:04');
    await page.getByRole('button', { name: '生成 Token' }).click();

    await expect.poll(() => api.requestsFor('POST', '/api/admin/api-tokens').length).toBe(1);
    expect(requestJson(api.requestsFor('POST', '/api/admin/api-tokens')[0])).toEqual({
      name: 'OpenAI 分析助手',
      scopes: ['api:read', 'api:write'],
      expiresAt: 1_893_524_640,
    });

    const secret: ReturnType<typeof page.getByText> = page.getByText(/^wg_ai_[A-Za-z0-9_-]{43}$/);
    await expect(secret).toBeVisible();
    await expect(page.getByText('请立即复制并安全保存，关闭后无法再次查看。')).toBeVisible();
    await page.getByRole('button', { name: '复制 Token' }).click();
    await expect(page.getByText('已复制')).toBeVisible();
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toMatch(/^wg_ai_[A-Za-z0-9_-]{43}$/);
    await expect(page.getByText('OpenAI 分析助手', { exact: true })).toBeVisible();

    await page.getByRole('button', { name: '我已保存' }).click();
    await expect(secret).toHaveCount(0);
    await expect(page.getByText(/^wg_ai_[A-Za-z0-9_-]{43}$/)).toHaveCount(0);
  });
});

test('revokes and permanently deletes an AI API token after confirmation', async ({ page }) => {
  const api: Awaited<ReturnType<typeof openAdminTab>> = await openAdminTab(page, 'AI API Token');
  let tokenRow: Locator = page.getByRole('row').filter({ hasText: 'Claude 研究助手' });

  await tokenRow.getByRole('button', { name: '撤销' }).click();
  await respondToConfirmDialog(page, {
    expectText: '撤销 Token「Claude 研究助手」？撤销后将立即无法调用 API。',
  });
  await expect.poll(() => api.requestsFor('POST', '/api/admin/api-tokens/91/revoke').length).toBe(1);
  tokenRow = page.getByRole('row').filter({ hasText: 'Claude 研究助手' });
  await expect(tokenRow.getByText('已撤销', { exact: true })).toBeVisible();
  await expect(tokenRow.getByRole('button', { name: '撤销' })).toHaveCount(0);

  await tokenRow.getByRole('button', { name: '永久删除' }).click();
  await respondToConfirmDialog(page, {
    expectText: '永久删除 Token「Claude 研究助手」？此操作无法撤销。',
  });
  await expect.poll(() => api.requestsFor('DELETE', '/api/admin/api-tokens/91').length).toBe(1);
  await expect(page.getByText('Claude 研究助手', { exact: true })).toHaveCount(0);
  await expect(page.getByText('暂无 API Token。')).toBeVisible();
});

test('localizes the AI API token management page in English', async ({ page }) => {
  await openAdminTab(page, 'AI API Token');
  await page.getByRole('combobox', { name: '语言' }).selectOption('en');

  await expect(page.getByRole('tab', { name: 'AI API Tokens' })).toBeVisible();
  await expect(page.getByText('API access', { exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'AI API Tokens' })).toBeVisible();
  await expect(page.getByLabel('Token name')).toBeVisible();
  await expect(page.getByLabel('Read API')).toBeChecked();
  await expect(page.getByRole('button', { name: 'Generate token' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Semantic and hybrid search' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Process one batch' })).toBeVisible();
  const tokenRow: Locator = page.getByRole('row').filter({ hasText: 'Claude 研究助手' });
  await expect(tokenRow.getByText('Active', { exact: true })).toBeVisible();
  await expect(tokenRow.getByRole('button', { name: 'Delete permanently' })).toBeVisible();
});

test('localizes token API failures without exposing backend error text', async ({ page }) => {
  await installMockApi(page);
  await page.route('**/api/admin/api-tokens', (route) =>
    route.fulfill({
      status: 500,
      json: { error: 'backend token failure' },
    }),
  );
  await assertMountedWithoutErrors(page, '/admin.html');
  await page.getByRole('combobox', { name: '语言' }).selectOption('en');
  await page.getByRole('tab', { name: 'AI API Tokens' }).click();

  await expect(page.getByText('Failed to load API tokens. Try again.')).toBeVisible();
  await expect(page.getByText('backend token failure')).toHaveCount(0);
});

test('rejects empty scopes and unsupported token expiry without broadening the request', async ({ page }) => {
  const api: Awaited<ReturnType<typeof openAdminTab>> = await openAdminTab(page, 'AI API Token');
  await page.getByLabel('Token 名称').fill('边界校验');
  await page.getByLabel('读取 API').uncheck();
  await page.getByRole('button', { name: '生成 Token' }).click();
  await expect(page.getByText('至少选择一个权限范围')).toBeVisible();
  expect(api.requestsFor('POST', '/api/admin/api-tokens')).toHaveLength(0);

  await page.getByLabel('读取 API').check();
  await page.getByLabel('到期时间').fill('2040-01-01T00:00');
  await page.getByRole('button', { name: '生成 Token' }).click();
  await expect(page.getByText('到期时间超出支持范围')).toBeVisible();
  expect(api.requestsFor('POST', '/api/admin/api-tokens')).toHaveLength(0);
});

test('account card rescan displays and submits the selected account without creating an add attempt', async ({
  page,
}) => {
  const api = await installMockApi(page);
  await assertMountedWithoutErrors(page, '/admin.html');
  await page.getByRole('button', { name: '重新扫码 · 测试账号' }).click();
  const modal = page.getByRole('dialog', { name: '重新扫码' });
  await expect(modal.getByText('重新扫码 · 测试账号 (10001)')).toBeVisible();
  await modal.getByRole('button', { name: /扫码登录/ }).click();
  await expect.poll(() => api.requestsFor('POST', '/api/admin/onboarding').length).toBe(1);
  expect(requestJson(api.requestsFor('POST', '/api/admin/onboarding')[0])).toEqual({
    mode: 'qr',
    targetAccountId: 'acc-1',
  });
});

test('QR onboarding shows mobile confirmation and offers a fresh code after expiry', async ({ page }) => {
  const api = await installMockApi(page);
  let state = 'awaiting_confirm';
  await page.route('**/api/admin/onboarding/55', (route) =>
    route.fulfill({
      json: {
        session: {
          id: 55,
          mode: 'qr',
          status: state,
          qrImage: null,
          accountId: null,
          error: null,
        },
      },
    }),
  );
  await assertMountedWithoutErrors(page, '/admin.html');
  await page.getByRole('button', { name: '+ 添加账号' }).click();
  await page.getByRole('button', { name: /扫码登录/ }).click();
  await expect(page.getByText('等待在微博 App 中确认')).toBeVisible();
  state = 'expired';
  await page.getByRole('button', { name: '重新获取二维码' }).click();
  await expect.poll(() => api.requestsFor('POST', '/api/admin/onboarding').length).toBe(2);
});

test('renders the initial API error instead of a blank admin shell', async ({ page }) => {
  await installMockApi(page);
  await page.route('**/api/admin/accounts**', (route) =>
    route.fulfill({ status: 500, json: { error: '账号接口失败' } }),
  );
  await page.goto('/admin.html');
  await expect(page.getByText(/请求失败.*HTTP 500/)).toBeVisible();
});

test('statistics keep the newest filter when an older response arrives late', async ({ page }) => {
  await openAdminTab(page, '数据统计');
  let release!: () => void;
  const delayed = new Promise<void>((resolve) => {
    release = resolve;
  });
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  await page.route('**/api/admin/stats/timeseries?*', async (route) => {
    const period: string | null = new URL(route.request().url()).searchParams.get('period');
    if (period === 'monthly') {
      markStarted();
      await delayed;
    }
    await route
      .fulfill({ json: { buckets: [{ label: '2026-08-03', count: period === 'monthly' ? 12345 : 98765 }] } })
      .catch(() => {});
  });
  await page.getByRole('button', { name: '按月', exact: true }).click();
  await started;
  await page.getByRole('button', { name: '按周', exact: true }).click();
  await expect(page.locator('.stats-chart')).toContainText('98,765');
  release();
  await expect(page.locator('.stats-chart')).not.toContainText('12,345');
});
