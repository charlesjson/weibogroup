import { readFile } from 'node:fs/promises';
import { expect, test } from 'playwright/test';
import { openAdminTab, respondToConfirmDialog } from './support/mock-api';
import type { Download, Locator } from 'playwright';

test('starts a backfill and cancels a running history job', async ({ page }) => {
  const api: Awaited<ReturnType<typeof openAdminTab>> = await openAdminTab(page, '抓取日志');
  await expect(page.getByText('已暂停（采集器离线）')).toBeVisible();
  await expect(page.locator('.jobs-table .col-dur')).toHaveText('1m0s');
  const form: ReturnType<typeof page.locator> = page.locator('.start-bar');
  await form.locator('select').nth(0).selectOption('acc-1');
  await form.locator('select').nth(1).selectOption('group-1');
  await form.getByRole('button', { name: '开始抓取历史' }).click();
  await expect.poll(() => api.requestsFor('POST', '/api/admin/history/jobs/backfill').length).toBe(1);
  await expect(page.getByText('已开始抓取历史')).toBeVisible();

  await page.getByRole('button', { name: '停止', exact: true }).click();
  await expect.poll(() => api.requestsFor('POST', '/api/admin/history/jobs/21/cancel').length).toBe(1);
});

test('opens AI query logs and expands a completed answer', async ({ page }) => {
  await openAdminTab(page, 'AI问答日志');
  await expect(page.getByRole('heading', { name: 'AI 提问日志' })).toBeVisible();
  await expect(page.getByText('总结昨天群内发言')).toBeVisible();
  await page.getByRole('button', { name: '详情' }).click();
  const answer: Locator = page.locator('.job-answer').filter({ hasText: '核心讨论话题' });
  await expect(answer).toBeVisible();
  await expect(answer.getByRole('link', { name: '[1001]' })).toHaveAttribute(
    'href',
    /accountId=acc-1.*groupId=group-1.*messageId=1001/u,
  );
  const messageHref: string | null = await answer.getByRole('link', { name: '[1001]' }).getAttribute('href');
  expect(new URL(messageHref!).pathname).toBe('/');

  const markdownDownload: Promise<Download> = page.waitForEvent('download');
  await page.getByRole('button', { name: '导出 Markdown' }).click();
  const markdown: Download = await markdownDownload;
  await expect(markdown.suggestedFilename()).toMatch(/\.md$/u);
  const markdownPath: string = await markdown.path();
  expect(markdownPath).not.toBeNull();
  await expect(await readFile(markdownPath!, 'utf8')).toContain('测试回答');
  await expect(page.getByRole('button', { name: '导出 PDF' })).toHaveCount(0);
});

test('creates and runs an editable scheduled chat digest from the admin console', async ({ page }) => {
  const api: Awaited<ReturnType<typeof openAdminTab>> = await openAdminTab(page, '定时日报');
  await expect(page).toHaveURL(/\/admin\/ai-schedules$/);
  await expect(page.getByRole('heading', { name: '定时群聊日报' })).toBeVisible();

  const profileManager: ReturnType<typeof page.locator> = page.locator('.ai-profile-manager');
  await profileManager.getByPlaceholder('配置名称（最多80字）').fill('待办关注');
  await profileManager
    .getByPlaceholder('关注点内容（最多2000字）')
    .fill('只列明确的待办、负责人和截止时间。');
  await profileManager.getByRole('button', { name: '新建配置' }).click();
  await expect.poll(() => api.requestsFor('POST', '/api/ui/ai/prompt-profiles').length).toBe(1);
  expect(api.requestsFor('POST', '/api/ui/ai/prompt-profiles')[0].postDataJSON()).toEqual({
    name: '待办关注',
    promptOverlay: '只列明确的待办、负责人和截止时间。',
  });

  const scheduleForm: ReturnType<typeof page.locator> = page.locator('.ai-schedule-create');
  await scheduleForm.getByLabel('账号').selectOption('acc-1');
  await scheduleForm.getByLabel('群组').selectOption('group-1');
  await scheduleForm.locator('input[type="time"]').fill('00:10');
  await scheduleForm.getByPlaceholder('应用默认时区').fill('Asia/Shanghai');
  await scheduleForm.getByPlaceholder('例如：只列明确的待办、负责人和截止时间').fill('只列明确的待办。');
  await scheduleForm.getByLabel('提示词配置').selectOption('profile-1');
  await scheduleForm.getByRole('button', { name: '创建每日任务' }).click();

  await expect.poll(() => api.requestsFor('POST', '/api/ui/ai/schedules').length).toBe(1);
  expect(api.requestsFor('POST', '/api/ui/ai/schedules')[0].postDataJSON()).toEqual({
    accountId: 'acc-1',
    groupId: 'group-1',
    time: '00:10',
    timezone: 'Asia/Shanghai',
    prompt: '只列明确的待办。',
    promptProfileId: 'profile-1',
  });
  const schedule: ReturnType<typeof page.locator> = page.locator('.ai-schedule-card');
  await expect(schedule).toHaveCount(1);
  await expect(schedule).toContainText('产品群');
  await expect(schedule).toContainText('已启用');
  await expect(schedule.locator('input[type="time"]')).toHaveValue('00:10');
  await expect(schedule.locator('textarea')).toHaveValue('只列明确的待办。');
  await schedule.getByRole('button', { name: '立即总结昨天' }).click();
  expect(api.requestsFor('GET', '/api/ui/ai/schedules/schedule-1/runs')).toHaveLength(0);
  await schedule.getByText('最近执行结果').click();
  await expect.poll(() => api.requestsFor('GET', '/api/ui/ai/schedules/schedule-1/runs').length).toBe(1);
  await expect(schedule).toContainText('2026-08-01');
});

test('disables and deletes a notification rule', async ({ page }) => {
  const api: Awaited<ReturnType<typeof openAdminTab>> = await openAdminTab(page, '通知系统');
  await page.getByRole('tab', { name: '监控规则' }).click();
  const rule: ReturnType<typeof page.locator> = page.locator('.rule-card', { hasText: '故障告警' });
  await rule.getByRole('button', { name: /停用.*故障告警/ }).click();
  await expect.poll(() => api.requestsFor('PATCH', '/api/admin/rules/31').length).toBe(1);
  expect(api.requestsFor('PATCH', '/api/admin/rules/31')[0].postDataJSON()).toMatchObject({ enabled: false });

  await rule.getByRole('button', { name: /删除.*故障告警/ }).click();
  await respondToConfirmDialog(page, { expectText: '故障告警' });
  await expect.poll(() => api.requestsFor('DELETE', '/api/admin/rules/31').length).toBe(1);
});

test('validates and creates a Telegram notification channel', async ({ page }) => {
  const api: Awaited<ReturnType<typeof openAdminTab>> = await openAdminTab(page, '通知系统');
  await page.getByRole('button', { name: '添加渠道', exact: true }).click();
  const dialog: ReturnType<typeof page.getByRole> = page.getByRole('dialog', { name: '添加渠道' });
  await dialog.getByRole('button', { name: '添加渠道', exact: true }).click();
  expect(api.requestsFor('POST', '/api/admin/channels')).toHaveLength(0);
  await expect(dialog).toBeVisible();

  await dialog.getByPlaceholder('渠道名称').fill('新 Bot');
  await dialog.getByPlaceholder('Bot Token').fill('123456:token');
  await dialog.getByRole('button', { name: '添加渠道', exact: true }).click();
  await expect.poll(() => api.requestsFor('POST', '/api/admin/channels').length).toBe(1);
  expect(api.requestsFor('POST', '/api/admin/channels')[0].postDataJSON()).toMatchObject({
    platform: 'telegram',
    label: '新 Bot',
    botToken: '123456:token',
  });
});

test('archives an account and manually queues a group profile sync', async ({ page }) => {
  const api: Awaited<ReturnType<typeof openAdminTab>> = await openAdminTab(page, '账号管理');
  await page.getByRole('button', { name: '归档账号' }).click();
  await respondToConfirmDialog(page);
  await expect.poll(() => api.requestsFor('POST', '/api/admin/accounts/acc-1/archive').length).toBe(1);

  await page.getByRole('button', { name: '刷新成员资料' }).first().click();
  await expect
    .poll(() => api.requestsFor('POST', '/api/admin/accounts/acc-1/groups/group-1/profile-sync').length)
    .toBe(1);
  await expect(page.getByText('资料同步已排队')).toBeVisible();
});

test('opens message trash and pauses an active history job', async ({ page }) => {
  const api: Awaited<ReturnType<typeof openAdminTab>> = await openAdminTab(page, '消息回收站');
  await expect(page.getByRole('heading', { name: '消息回收站' })).toBeVisible();
  await expect(page.getByText('回收站为空')).toBeVisible();

  await page.getByRole('tab', { name: '抓取日志' }).click();
  await page.getByRole('button', { name: '暂停', exact: true }).click();
  await expect.poll(() => api.requestsFor('POST', '/api/admin/history/jobs/21/pause').length).toBe(1);
});
