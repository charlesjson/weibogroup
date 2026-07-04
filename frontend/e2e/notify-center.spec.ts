import { expect, test, type Page } from 'playwright/test';
import { openAdminTab } from './support/mock-api';

function collectErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });
  return errors;
}

test.describe('notification center', () => {
  test('walks every section without killing the pane', async ({ page }) => {
    await openAdminTab(page, '通知系统');
    const errors = collectErrors(page);

    // Regression: the Targets placeholder starts with a literal @ that used to
    // crash vue-i18n message compilation and unmount the whole <main>.
    for (const section of ['推送目标', '白名单', '监控规则', '统计与日志', '通知渠道']) {
      await page.getByRole('tab', { name: section }).click();
      await expect(page.locator('main')).not.toBeEmpty();
    }
    await page.getByRole('tab', { name: '推送目标' }).click();
    await expect(page.getByPlaceholder(/@name/)).toBeVisible();

    expect(errors, `browser errors: ${errors.join('; ')}`).toEqual([]);
  });

  test('channel selector reflects the loaded channel', async ({ page }) => {
    await openAdminTab(page, '通知系统');
    const channelSelect = page.locator('.panel select').nth(1);
    await expect(channelSelect).toHaveValue('2');
    await expect(channelSelect.locator('option:checked')).toHaveText('通知机器人');
  });

  test('target deletion asks for confirmation first', async ({ page }) => {
    const api = await openAdminTab(page, '通知系统');
    await page.getByRole('tab', { name: '推送目标' }).click();
    const deleteButton = page.locator('.allow-chip', { hasText: '8258536521' }).getByRole('button', { name: '删除' });

    page.once('dialog', (dialog) => dialog.dismiss());
    await deleteButton.click();
    expect(api.requestsFor('DELETE', '/api/admin/targets/11')).toHaveLength(0);

    page.once('dialog', (dialog) => {
      expect(dialog.message()).toContain('8258536521');
      void dialog.accept();
    });
    await deleteButton.click();
    await expect.poll(() => api.requestsFor('DELETE', '/api/admin/targets/11').length).toBe(1);
  });

  test('rule deletion asks for confirmation and shows the rule name', async ({ page }) => {
    const api = await openAdminTab(page, '通知系统');
    await page.getByRole('tab', { name: '监控规则' }).click();
    const ruleRow = page.locator('.route-row', { hasText: '故障告警' });

    page.once('dialog', (dialog) => {
      expect(dialog.message()).toContain('故障告警');
      void dialog.accept();
    });
    await ruleRow.getByRole('button', { name: '删除' }).click();
    await expect.poll(() => api.requestsFor('DELETE', '/api/admin/rules/31').length).toBe(1);
  });

  test('channel edit prefills the form and keeps the token when left blank', async ({ page }) => {
    const api = await openAdminTab(page, '通知系统');
    const channelRow = page.locator('.route-row', { hasText: '通知机器人' });
    await channelRow.getByRole('button', { name: '编辑' }).click();

    // The API only returns a masked token, so the edit form must start with an
    // empty token input instead of round-tripping the mask back to the server.
    await expect(page.getByPlaceholder('渠道名称')).toHaveValue('通知机器人');
    const tokenInput = page.getByPlaceholder('Bot Token（留空则保持不变）');
    await expect(tokenInput).toHaveValue('');

    await page.getByPlaceholder('渠道名称').fill('改名机器人');
    await page.getByRole('button', { name: '更新渠道' }).click();
    await expect.poll(() => api.requestsFor('PATCH', '/api/admin/channels/telegram/2').length).toBe(1);
    const payload = api.requestsFor('PATCH', '/api/admin/channels/telegram/2')[0].postDataJSON();
    expect(payload.label).toBe('改名机器人');
    expect(payload).not.toHaveProperty('botToken');

    // After a successful update the form drops back to create mode.
    await expect(page.getByRole('button', { name: '添加渠道' })).toBeVisible();
  });

  test('channel edit sends a replacement token when one is typed', async ({ page }) => {
    const api = await openAdminTab(page, '通知系统');
    await page.locator('.route-row', { hasText: '通知机器人' }).getByRole('button', { name: '编辑' }).click();
    await page.getByPlaceholder('Bot Token（留空则保持不变）').fill('999:new-token');
    await page.getByRole('button', { name: '更新渠道' }).click();
    await expect.poll(() => api.requestsFor('PATCH', '/api/admin/channels/telegram/2').length).toBe(1);
    expect(api.requestsFor('PATCH', '/api/admin/channels/telegram/2')[0].postDataJSON().botToken).toBe('999:new-token');
  });

  test('empty platform shows empty states instead of blank space', async ({ page }) => {
    await openAdminTab(page, '通知系统');
    await page.locator('.panel select').first().selectOption('discord');
    await expect(page.locator('.empty')).toContainText('暂无渠道');
  });
});
