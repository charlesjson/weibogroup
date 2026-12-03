import { test, expect } from 'playwright/test';
import { installMockApi } from './support/mock-api';
import trace from '../../contracts/viewer/rescan.json';

test('503 keeps rescan visible until cancellation is acknowledged, including confirmation before retry', async ({
  page,
}) => {
  let attempts = 0;
  let step = 0;
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.clock.setFixedTime(trace[0].body.session.createdAt * 1000);
  await installMockApi(page);
  await page.route('**/api/admin/onboarding**', async (route) => {
    const req = route.request();
    const url = new URL(req.url()).pathname;
    if (url.endsWith('/cancel')) {
      if (++attempts === 1) return route.fulfill({ status: 503, json: { error: 'unavailable' } });
      await wait;
    }
    // Polling can repeat while the retry is in flight.
    const exchange = req.method() === 'GET' && trace[step - 1]?.url === url ? trace[step - 1] : trace[step++];
    expect([req.method(), url, req.postDataJSON()]).toEqual([
      exchange.method,
      exchange.url,
      exchange.payload,
    ]);
    await route.fulfill({
      status: exchange.status,
      json: exchange.body,
      headers: { 'cache-control': 'no-store' },
    });
  });
  try {
    await page.goto('/admin.html');
    await page.getByRole('button', { name: '重新扫码 · 测试账号' }).click();
    const dialog = page.getByRole('dialog', { name: '重新扫码' });
    await dialog.getByRole('button', { name: /扫码登录/ }).click();
    await expect(dialog.getByText('等待在微博 App 中确认')).toBeVisible();
    await dialog.getByRole('button', { name: '关闭' }).click();
    await expect(dialog.getByText(/尚未确认取消/)).toBeVisible();
    await dialog.getByRole('button', { name: '重试取消' }).click();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('button', { name: '关闭' })).toBeDisabled();
    release();
    await expect(dialog).toBeHidden();
    expect(attempts).toBe(2);
    await page.getByRole('button', { name: '重新扫码 · 测试账号' }).click();
    await dialog.getByRole('button', { name: /扫码登录/ }).click();
    await expect(dialog.getByText('等待在微博 App 中确认')).toBeVisible();
    await dialog.getByRole('button', { name: '关闭' }).click();
    await expect(dialog.getByText('取消前已完成扫码确认，账户会话已更新。')).toBeVisible();
    await dialog.getByRole('button', { name: '关闭' }).click();
    await expect(dialog).toBeHidden();
    expect(step).toBe(trace.length);
  } finally {
    release();
  }
});
