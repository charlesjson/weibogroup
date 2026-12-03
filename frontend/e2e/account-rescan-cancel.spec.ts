import type {} from '../../src/viewer/fastify';
import type {} from '@fastify/swagger';
import { test, expect } from 'playwright/test';
import Fastify from 'fastify';
import { randomUUID } from 'node:crypto';
import { installMockApi } from './support/mock-api';
import { createTestDatabase } from '../../src/db/testing';
import { BOOTSTRAP_OWNER_ID } from '../../src/db/ownership';
import { registerOnboardingRoutes } from '../../src/viewer/routes/onboarding';
import type { ViewerContext } from '../../src/viewer/context';

test('503 keeps rescan visible until the owned attempt really cancels; a late phone confirmation cannot replace cookies', async ({
  page,
}) => {
  test.skip(!process.env.WEIBO_CHAT_TEST_DATABASE_URL, 'Requires an explicitly isolated PostgreSQL database');
  const db = await createTestDatabase(),
    app = Fastify();
  const owner = BOOTSTRAP_OWNER_ID,
    accountId = 'acc-1',
    uid = '10001';
  const old = [{ name: 'fixture', value: randomUUID() }];
  await db.accounts.upsertAccount({ accountId, ownerUserId: owner, uid, profileDir: '/fixture' });
  await db.accounts.updateAccountCookies(accountId, old);
  await db.auth.register({ username: 'owner-fixture', passwordHash: 'unused', registrationEnabled: true });
  const other = await db.auth.register({
    username: 'other-fixture',
    passwordHash: 'unused',
    registrationEnabled: true,
  });
  app.addHook('onRequest', async (request) => {
    request.principal = {
      userId: request.headers['x-other'] ? other.id : owner,
      username: 'fixture',
      role: 'user',
      credential: 'session',
    };
  });
  registerOnboardingRoutes(app, { db } as ViewerContext);
  let id = 0,
    attempts = 0,
    release!: () => void;
  let confirmBeforeCancel = false;
  const refreshed = [{ name: 'fixture', value: randomUUID() }];
  const wait = new Promise<void>((r) => {
    release = r;
  });
  try {
    await installMockApi(page);
    await page.route('**/api/admin/onboarding**', async (route) => {
      const req = route.request(),
        url = new URL(req.url()).pathname;
      if (url.endsWith('/cancel')) {
        if (++attempts === 1) return route.fulfill({ status: 503, json: { error: 'unavailable' } });
        await wait;
        if (confirmBeforeCancel)
          await db.onboarding.completeQr(
            id,
            { accountId, ownerUserId: owner, uid, profileDir: '/fixture' },
            refreshed,
          );
      }
      const response = await app.inject({
        url,
        method: req.method() as 'GET' | 'POST',
        ...(req.postData() ? { payload: req.postDataJSON() } : {}),
      });
      if (req.method() === 'POST' && url === '/api/admin/onboarding') {
        id = response.json().session.id;
        await db.onboarding.update(id, {
          status: 'awaiting_confirm',
          qrExpiresAt: (await db.groups.currentEpoch()) + 60,
        });
      }
      await route.fulfill({
        status: response.statusCode,
        contentType: 'application/json',
        body: response.body,
      });
    });
    await page.goto('/admin.html');
    await page.getByRole('button', { name: '重新扫码 · 测试账号' }).click();
    const dialog = page.getByRole('dialog', { name: '重新扫码' });
    await dialog.getByRole('button', { name: /扫码登录/ }).click();
    await expect(dialog.getByText('等待在微博 App 中确认')).toBeVisible();
    await dialog.getByRole('button', { name: '关闭' }).click();
    await expect(dialog.getByText(/尚未确认取消/)).toBeVisible();
    expect((await db.onboarding.getSession(id, owner))?.status).toBe('awaiting_confirm');
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/admin/onboarding/${id}/cancel`,
          headers: { 'x-other': 'yes' },
        })
      ).statusCode,
    ).toBe(404);
    expect((await db.accounts.getAccount(accountId, owner))?.cookiesJson).toBe(JSON.stringify(old));
    await dialog.getByRole('button', { name: '重试取消' }).click();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('button', { name: '关闭' })).toBeDisabled();
    release();
    await expect(dialog).toBeHidden();
    expect(attempts).toBe(2);
    expect((await db.onboarding.getSession(id, owner))?.status).toBe('canceled');
    expect(
      await db.onboarding.completeQr(id, { accountId, ownerUserId: owner, uid, profileDir: '/fixture' }, [
        { name: 'fixture', value: randomUUID() },
      ]),
    ).toBe(false);
    expect((await db.accounts.getAccount(accountId, owner))?.cookiesJson).toBe(JSON.stringify(old));
    confirmBeforeCancel = true;
    await page.getByRole('button', { name: '重新扫码 · 测试账号' }).click();
    await dialog.getByRole('button', { name: /扫码登录/ }).click();
    await expect(dialog.getByText('等待在微博 App 中确认')).toBeVisible();
    await dialog.getByRole('button', { name: '关闭' }).click();
    await expect(dialog.getByText('取消前已完成扫码确认，账户会话已更新。')).toBeVisible();
    expect((await db.onboarding.getSession(id, owner))?.status).toBe('success');
    expect((await db.accounts.getAccount(accountId, owner))?.cookiesJson).toBe(JSON.stringify(refreshed));
    await dialog.getByRole('button', { name: '关闭' }).click();
    await expect(dialog).toBeHidden();
  } finally {
    release();
    await app.close();
    await db.close();
  }
});
