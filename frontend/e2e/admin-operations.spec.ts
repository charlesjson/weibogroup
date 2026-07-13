import { expect, test } from 'playwright/test';
import { openAdminTab } from './support/mock-api';

test('starts a backfill and cancels a running history job', async ({ page }) => {
  const api = await openAdminTab(page, '抓取日志');
  await expect(page.getByText('已暂停（采集器离线）')).toBeVisible();
  await expect(page.locator('.jobs-table .col-dur')).toHaveText('1m0s');
  const form = page.locator('.start-bar');
  await form.locator('select').nth(0).selectOption('acc-1');
  await form.locator('select').nth(1).selectOption('group-1');
  await form.getByRole('button', { name: '开始抓取历史' }).click();
  await expect.poll(() => api.requestsFor('POST', '/api/history/jobs/backfill').length).toBe(1);
  await expect(page.getByText('已开始抓取历史')).toBeVisible();

  await page.getByRole('button', { name: '停止', exact: true }).click();
  await expect.poll(() => api.requestsFor('POST', '/api/history/jobs/21/cancel').length).toBe(1);
});

test('creates, disables and deletes keyword alerts', async ({ page }) => {
  const api = await openAdminTab(page, '关键词提醒');
  await expect(page.getByText('故障', { exact: true })).toBeVisible();
  const input = page.getByPlaceholder('输入关键词…');
  await input.fill('宕机');
  await page.getByRole('button', { name: '添加关键词' }).click();
  await expect.poll(() => api.requestsFor('POST', '/api/admin/keyword-alerts').length).toBe(1);

  await page.getByRole('button', { name: '暂停' }).click();
  await expect.poll(() => api.requestsFor('PATCH', '/api/admin/keyword-alerts/7').length).toBe(1);
  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('button', { name: '删除' }).click();
  await expect.poll(() => api.requestsFor('DELETE', '/api/admin/keyword-alerts/7').length).toBe(1);
});

test('validates and creates a Telegram bot', async ({ page }) => {
  const api = await openAdminTab(page, 'Telegram 配置');
  await page.getByRole('button', { name: '+ 添加 Bot' }).click();
  const form = page.locator('.bot-editor');
  await form.getByRole('button', { name: '保存 Bot' }).click();
  await expect(page.getByText('请输入 Bot 名称')).toBeVisible();
  await form.getByLabel('名称').fill('新 Bot');
  await form.getByLabel('Bot Token').fill('123456:token');
  await form.getByRole('button', { name: '保存 Bot' }).click();
  await expect.poll(() => api.requestsFor('POST', '/api/admin/telegram-bots').length).toBe(1);
  expect(api.requestsFor('POST', '/api/admin/telegram-bots')[0].postDataJSON()).toMatchObject({
    label: '新 Bot', botToken: '123456:token',
  });
});
