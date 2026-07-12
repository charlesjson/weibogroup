import { expect, test } from 'playwright/test';
import { assertMountedWithoutErrors, installMockApi, openAdminTab } from './support/mock-api';

test('account management toggles tracking, opens members and deletes messages', async ({ page }) => {
  const api = await installMockApi(page);
  await assertMountedWithoutErrors(page, '/admin.html');
  await expect(page.getByText('产品群', { exact: true })).toBeVisible();

  await page.getByRole('button', { name: '查看成员' }).click();
  await expect(page.getByText('张三', { exact: true })).toBeVisible();
  await page.locator('.member-row').first().click();
  await expect(page.getByRole('button', { name: '关闭' })).toBeVisible();
  await page.getByRole('button', { name: '关闭' }).click();

  await page.getByRole('button', { name: '停止抓取' }).click();
  await expect.poll(() => api.requestsFor('PATCH', '/api/admin/accounts/acc-1/groups/group-1').length).toBe(1);

  page.once('dialog', (dialog) => dialog.accept());
  await page.locator('.group-row').filter({ hasText: '产品群' }).getByRole('button', { name: '删除消息' }).click();
  await expect.poll(() => api.requestsFor('DELETE', '/api/admin/accounts/acc-1/messages').length).toBe(1);
});

test('user database filters users and opens profile details', async ({ page }) => {
  await openAdminTab(page, '用户数据库');
  await expect(page.getByText('张三', { exact: true })).toBeVisible();
  await page.getByPlaceholder('搜索昵称 / UID / 地区…').fill('北京');
  await expect(page.getByText('1 / 1')).toBeVisible();
  await page.locator('.user-row').click();
  await expect(page.getByText('测试认证')).toBeVisible();
  await page.getByRole('button', { name: '关闭' }).click();
});

test('renders message, user and keyword analytics', async ({ page }) => {
  await openAdminTab(page, '消息统计');
  await expect(page.locator('.chart-svg')).toBeVisible();
  await expect(page.getByText(/共 5 条消息/)).toBeVisible();

  await page.getByRole('tab', { name: '用户发言' }).click();
  await page.locator('.user-stats select').first().selectOption('acc-1');
  await expect(page.getByText('9', { exact: true })).toBeVisible();

  await page.getByRole('tab', { name: '关键词统计' }).click();
  await page.getByPlaceholder('输入关键词搜索趋势…').fill('故障');
  await expect(page.locator('.kw-stats .chart-svg')).toBeVisible();
});

test('generates word cloud with account and date filters', async ({ page }) => {
  const api = await openAdminTab(page, '词云');
  await page.locator('.wordcloud-view select').first().selectOption('acc-1');
  const dates = page.locator('.wordcloud-view input[type="date"]');
  await dates.nth(0).fill('2026-07-10');
  await dates.nth(1).fill('2026-07-01');
  await expect(page.getByText('结束日期不能早于开始日期')).toBeVisible();
  await expect(page.getByRole('button', { name: '生成词云' })).toBeDisabled();
  expect(api.requestsFor('GET', '/api/admin/stats/wordcloud')).toHaveLength(0);
  await page.getByRole('button', { name: '近7天' }).click();
  await page.getByRole('button', { name: '生成词云' }).click();
  await expect(page.getByText('微博', { exact: true })).toBeVisible();
  await expect.poll(() => api.requestsFor('GET', '/api/admin/stats/wordcloud').length).toBe(1);
});

test('exports a selected group as CSV', async ({ page }) => {
  await openAdminTab(page, '导出数据');
  const selects = page.locator('.export-panel select');
  await selects.nth(0).selectOption('acc-1');
  await selects.nth(1).selectOption('group-1');
  await page.getByRole('button', { name: 'CSV (.csv)' }).click();
  const download = page.waitForEvent('download');
  await page.locator('.export-panel input[type="date"]').first().press('Enter');
  expect((await download).suggestedFilename()).toBe('messages.csv');
  await expect(page.getByText('导出成功')).toBeVisible();
});

test('switches admin navigation and title to English', async ({ page }) => {
  await installMockApi(page);
  await assertMountedWithoutErrors(page, '/admin.html');
  await page.getByRole('combobox', { name: '语言' }).selectOption('en');
  await expect(page.getByRole('tab', { name: 'Accounts' })).toBeVisible();
  await expect(page).toHaveTitle('Weibo Group Admin');
});

test('validates SMS onboarding and submits the verification code', async ({ page }) => {
  const api = await installMockApi(page);
  await assertMountedWithoutErrors(page, '/admin.html');
  await page.getByRole('button', { name: '+ 添加账号' }).click();
  await page.getByRole('button', { name: /短信验证码/ }).click();
  await page.getByRole('button', { name: '发送验证码' }).click();
  await expect(page.getByText('请输入有效的手机号')).toBeVisible();
  await page.getByPlaceholder('11 位手机号').fill('13800138000');
  await page.getByRole('button', { name: '发送验证码' }).click();
  await expect(page.getByText('请输入短信验证码')).toBeVisible();
  await page.getByRole('button', { name: '重新发送' }).click();
  await expect.poll(() => api.requestsFor('POST', '/api/admin/onboarding/55/resend-code').length).toBe(1);
  await page.getByRole('button', { name: '提交验证码' }).click();
  await expect(page.getByText('请输入验证码')).toBeVisible();
  await page.getByPlaceholder('收到的验证码').fill('123456');
  await page.getByRole('button', { name: '提交验证码' }).click();
  await expect.poll(() => api.requestsFor('POST', '/api/admin/onboarding/55/code').length).toBe(1);
});

test('renders the initial API error instead of a blank admin shell', async ({ page }) => {
  await installMockApi(page);
  await page.route('**/api/v1/accounts', (route) => route.fulfill({ status: 500, json: { error: '账号接口失败' } }));
  await page.goto('/admin.html');
  await expect(page.getByText('账号接口失败')).toBeVisible();
});
