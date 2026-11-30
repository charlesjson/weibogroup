import { expect, test, type Page } from 'playwright/test';
import { openAdminTab, requestJson, respondToConfirmDialog } from './support/mock-api';
import type { Locator } from 'playwright';

function collectErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  return errors;
}

test.describe('notification center', () => {
  test('presents channels, targets, grants and rules as structured entities', async ({ page }) => {
    await openAdminTab(page, '通知系统');
    const channelCard: Locator = page.locator('.channel-card').filter({ hasText: '通知机器人' });
    await expect(channelCard).toContainText('启用');
    await page.route('**/api/admin/channels/telegram/2/test', (route) =>
      route.fulfill({ json: { ok: false } }),
    );
    await channelCard.getByRole('button', { name: /测试/ }).click();
    await expect(channelCard.locator('.entity-notice.error')).toContainText('测试失败');

    await page.getByRole('tab', { name: '推送目标' }).click();
    await expect(page.locator('.entity-list-row')).toHaveCount(2);

    await page.getByRole('tab', { name: '白名单' }).click();
    await expect(page.getByText('授权码', { exact: true })).toBeVisible();
    await expect(page.getByText('访问授权', { exact: true })).toBeVisible();

    await page.getByRole('tab', { name: '监控规则' }).click();
    const ruleCard: Locator = page.locator('.rule-card').filter({ hasText: '故障告警' });
    await expect(ruleCard.locator('.rule-metric strong')).toHaveText('3');

    await ruleCard.getByRole('checkbox').check();
    await expect(page.getByRole('button', { name: '批量删除' })).toBeEnabled();
    await page.getByLabel('平台').selectOption('discord');
    await expect(page.getByRole('button', { name: '批量删除' })).toBeDisabled();
  });

  test('walks every section without killing the pane', async ({ page }) => {
    await openAdminTab(page, '通知系统');
    const errors: string[] = collectErrors(page);

    // Regression: the Targets placeholder starts with a literal @ that used to
    // crash vue-i18n message compilation and unmount the whole <main>.
    for (const section of ['推送目标', '白名单', '监控规则', '统计与日志', '通知渠道']) {
      await page.getByRole('tab', { name: section }).click();
      await expect(page.locator('main')).not.toBeEmpty();
    }
    await page.getByRole('tab', { name: '推送目标' }).click();
    await page.getByRole('button', { name: '添加推送目标' }).click();
    await expect(
      page.getByRole('dialog', { name: '添加推送目标' }).getByPlaceholder(/@用户名/),
    ).toBeVisible();

    expect(errors, `browser errors: ${errors.join('; ')}`).toEqual([]);
  });

  test('channel selector reflects the loaded channel', async ({ page }) => {
    await openAdminTab(page, '通知系统');
    const channelSelect: Locator = page.locator('.panel select').nth(1);
    await expect(channelSelect).toHaveValue('2');
    await expect(channelSelect.locator('option:checked')).toHaveText('通知机器人');
  });

  test('target deletion asks for confirmation first', async ({ page }) => {
    const api: Awaited<ReturnType<typeof openAdminTab>> = await openAdminTab(page, '通知系统');
    await page.getByRole('tab', { name: '推送目标' }).click();
    const deleteButton: Locator = page
      .locator('.allow-chip', { hasText: '8258536521' })
      .getByRole('button', { name: '删除' });

    await deleteButton.click();
    await respondToConfirmDialog(page, { action: 'cancel', expectText: '8258536521' });
    expect(api.requestsFor('DELETE', '/api/admin/targets/11')).toHaveLength(0);

    await deleteButton.click();
    await respondToConfirmDialog(page, { expectText: '8258536521' });
    await expect.poll(() => api.requestsFor('DELETE', '/api/admin/targets/11').length).toBe(1);
  });

  test('target add parses and posts from the modal', async ({ page }) => {
    const api: Awaited<ReturnType<typeof openAdminTab>> = await openAdminTab(page, '通知系统');
    await page.getByRole('tab', { name: '推送目标' }).click();
    await page.getByRole('button', { name: '添加推送目标' }).click();
    const dialog: ReturnType<typeof page.getByRole> = page.getByRole('dialog', { name: '添加推送目标' });
    await expect(dialog).toBeVisible();

    await dialog.getByPlaceholder(/@用户名/).fill('@tester');
    await dialog.getByRole('button', { name: '添加' }).click();

    await expect.poll(() => api.requestsFor('POST', '/api/admin/targets/parse').length).toBe(1);
    await expect.poll(() => api.requestsFor('POST', '/api/admin/targets').length).toBe(1);
    expect(requestJson(api.requestsFor('POST', '/api/admin/targets')[0]).chatId).toBe('8258536521');
    await expect(dialog).toBeHidden();
  });

  test('rule deletion asks for confirmation and shows the rule name', async ({ page }) => {
    const api: Awaited<ReturnType<typeof openAdminTab>> = await openAdminTab(page, '通知系统');
    await page.getByRole('tab', { name: '监控规则' }).click();
    const ruleRow: ReturnType<typeof page.locator> = page.locator('.route-row', { hasText: '故障告警' });

    await ruleRow.getByRole('button', { name: '删除' }).click();
    await respondToConfirmDialog(page, { expectText: '故障告警' });
    await expect.poll(() => api.requestsFor('DELETE', '/api/admin/rules/31').length).toBe(1);
  });

  test('rule create posts from the modal form', async ({ page }) => {
    const api: Awaited<ReturnType<typeof openAdminTab>> = await openAdminTab(page, '通知系统');
    await page.getByRole('tab', { name: '监控规则' }).click();
    await page.getByRole('button', { name: '创建规则' }).click();
    const dialog: ReturnType<typeof page.getByRole> = page.getByRole('dialog', { name: '创建规则' });
    await expect(dialog).toBeVisible();

    await dialog.getByPlaceholder('规则名').fill('新告警');
    await dialog.getByPlaceholder('关键词，逗号或换行分隔').fill('新故障');
    await dialog.getByLabel('最短推送间隔（秒）').fill('30');
    await dialog.getByLabel('每小时上限').fill('12');
    await dialog.getByLabel('停机断档补爬').check();
    await dialog.getByLabel(/备用机器人.*备用群/).check();
    await dialog.getByRole('button', { name: '创建规则' }).click();

    await expect.poll(() => api.requestsFor('POST', '/api/admin/rules').length).toBe(1);
    const payload: Record<string, unknown> = requestJson(api.requestsFor('POST', '/api/admin/rules')[0]);
    const destinations = payload.destinations as Array<{
      targetId: number;
      pushStrategy: Record<string, unknown>;
    }>;
    expect(payload.name).toBe('新告警');
    expect(payload.keywords).toEqual(['新故障']);
    expect(payload.ingestSources).toEqual(['realtime', 'latest-poll', 'catchup']);
    expect(destinations.map((destination) => destination.targetId)).toEqual([11, 12]);
    expect(destinations[0].pushStrategy).toMatchObject({ throttleSec: 30, maxPerHour: 12 });
    expect(destinations[1].pushStrategy).toEqual({});
  });

  test('rule edit patches from the modal form', async ({ page }) => {
    const api: Awaited<ReturnType<typeof openAdminTab>> = await openAdminTab(page, '通知系统');
    await page.getByRole('tab', { name: '监控规则' }).click();
    await page.locator('.route-row', { hasText: '故障告警' }).getByRole('button', { name: '编辑' }).click();
    const dialog: ReturnType<typeof page.getByRole> = page.getByRole('dialog', { name: '编辑规则' });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByPlaceholder('规则名')).toHaveValue('故障告警');
    await expect(dialog.getByLabel('实时消息')).toBeChecked();
    await expect(dialog.getByLabel('停机断档补爬')).not.toBeChecked();

    await dialog.getByPlaceholder('规则名').fill('改名告警');
    await dialog.getByLabel('最新页轮询').uncheck();
    await dialog.getByLabel('停机断档补爬').check();
    // Reassign across bots — the condition stays one rule while its delivery
    // route moves from the primary Bot to the backup Bot.
    await dialog.getByLabel(/通知机器人.*测试目标/).uncheck();
    await dialog.getByLabel(/备用机器人.*备用群/).check();
    await dialog.getByRole('button', { name: '更新规则' }).click();

    await expect.poll(() => api.requestsFor('PATCH', '/api/admin/rules/31').length).toBe(1);
    const payload: Record<string, unknown> = requestJson(api.requestsFor('PATCH', '/api/admin/rules/31')[0]);
    const destinations = payload.destinations as Array<{ targetId: number }>;
    expect(payload.name).toBe('改名告警');
    expect(payload.ingestSources).toEqual(['realtime', 'catchup']);
    expect(destinations.map((destination) => destination.targetId)).toEqual([12]);
    await expect(dialog).toBeHidden();
  });

  test('disabled targets cannot be newly selected but existing routes can be removed', async ({ page }) => {
    const api: Awaited<ReturnType<typeof openAdminTab>> = await openAdminTab(page, '通知系统');
    api.setNotifyTargetEnabled(11, false);

    const channelSelect: Locator = page.locator('.panel select').nth(1);
    const requestsBeforeRefresh: number = api.requestsFor('GET', '/api/admin/targets').length;
    await channelSelect.selectOption('3');
    // Channel-only views no longer fetch targets until a section needs them.
    await page.getByRole('tab', { name: '监控规则' }).click();
    await expect
      .poll(() => api.requestsFor('GET', '/api/admin/targets').length)
      .toBeGreaterThan(requestsBeforeRefresh);
    await page.getByRole('button', { name: '创建规则' }).click();
    const createDialog: ReturnType<typeof page.getByRole> = page.getByRole('dialog', { name: '创建规则' });
    const disabledTarget: ReturnType<typeof createDialog.getByLabel> =
      createDialog.getByLabel(/通知机器人.*测试目标/);
    const enabledTarget: ReturnType<typeof createDialog.getByLabel> =
      createDialog.getByLabel(/备用机器人.*备用群/);
    await expect(disabledTarget).toBeDisabled();
    await expect(disabledTarget).not.toBeChecked();
    await expect(enabledTarget).toBeChecked();
    await createDialog.getByRole('button', { name: '关闭', exact: true }).last().click();

    await page.locator('.route-row', { hasText: '故障告警' }).getByRole('button', { name: '编辑' }).click();
    const editDialog: ReturnType<typeof page.getByRole> = page.getByRole('dialog', { name: '编辑规则' });
    const existingDisabledTarget: ReturnType<typeof editDialog.getByLabel> =
      editDialog.getByLabel(/通知机器人.*测试目标/);
    await expect(existingDisabledTarget).toBeChecked();
    await expect(existingDisabledTarget).toBeEnabled();
    await editDialog.getByLabel(/备用机器人.*备用群/).check();
    await existingDisabledTarget.uncheck();
    await editDialog.getByRole('button', { name: '更新规则' }).click();

    await expect.poll(() => api.requestsFor('PATCH', '/api/admin/rules/31').length).toBe(1);
    const payload: Record<string, unknown> = requestJson(api.requestsFor('PATCH', '/api/admin/rules/31')[0]);
    const destinations = payload.destinations as Array<{ targetId: number }>;
    expect(destinations.map((destination) => destination.targetId)).toEqual([12]);
  });

  test('rule import previews and applies from the modal', async ({ page }) => {
    const api: Awaited<ReturnType<typeof openAdminTab>> = await openAdminTab(page, '通知系统');
    await page.getByRole('tab', { name: '监控规则' }).click();
    await page.getByRole('button', { name: '导入规则' }).click();
    const dialog: ReturnType<typeof page.getByRole> = page.getByRole('dialog', { name: '导入规则' });
    await expect(dialog).toBeVisible();

    await dialog
      .getByPlaceholder('JSON 数组，或 CSV: chatId,name,keywords,matchType')
      .fill('8258536521,导入告警,故障,contains');
    await dialog.getByRole('button', { name: '预览导入' }).click();
    await expect.poll(() => api.requestsFor('POST', '/api/admin/rules/import').length).toBe(1);
    expect(requestJson(api.requestsFor('POST', '/api/admin/rules/import')[0])).not.toHaveProperty('apply');

    await dialog.getByRole('button', { name: '确认导入' }).click();
    await expect.poll(() => api.requestsFor('POST', '/api/admin/rules/import').length).toBe(2);
    expect(requestJson(api.requestsFor('POST', '/api/admin/rules/import')[1]).apply).toBe(true);
    await expect(dialog).toBeHidden();
  });

  test('grant add posts from the modal and closes', async ({ page }) => {
    const api: Awaited<ReturnType<typeof openAdminTab>> = await openAdminTab(page, '通知系统');
    await page.getByRole('tab', { name: '白名单' }).click();
    await page.getByRole('button', { name: '添加白名单' }).click();
    const dialog: ReturnType<typeof page.getByRole> = page.getByRole('dialog', { name: '添加白名单' });
    await expect(dialog).toBeVisible();

    await dialog.getByPlaceholder('会话 ID').fill('8258536521');
    await dialog.getByPlaceholder('Telegram 用户 ID（可选）').fill('999');
    await dialog.getByRole('button', { name: '添加' }).click();

    await expect.poll(() => api.requestsFor('POST', '/api/admin/whitelist').length).toBe(1);
    const payload: Record<string, unknown> = requestJson(api.requestsFor('POST', '/api/admin/whitelist')[0]);
    expect(payload.chatId).toBe('8258536521');
    expect(payload.userId).toBe('999');
    await expect(dialog).toBeHidden();
  });

  test('whitelist grants show names and typed fallbacks instead of bare ids', async ({ page }) => {
    await openAdminTab(page, '通知系统');
    await page.getByRole('tab', { name: '白名单' }).click();

    // Named private grant: display name + nickname, ids kept in parens.
    await expect(page.locator('.allow-chip', { hasText: '测试目标 (8258536521)' })).toContainText(
      'tester (999)',
    );
    // Nameless group grant: typed id fallback, chat-wide scope.
    await expect(page.locator('.allow-chip', { hasText: '群组 -1004326684077' })).toContainText('整个会话');
  });

  test('whitelist overview shows concrete rule details', async ({ page }) => {
    await openAdminTab(page, '通知系统');
    await page.getByRole('tab', { name: '白名单' }).click();
    await page.locator('.allow-chip', { hasText: '测试目标' }).getByRole('button', { name: '概览' }).click();

    const overview: ReturnType<typeof page.locator> = page.locator('.route-list', { hasText: '白名单概览' });
    await expect(overview).toContainText('测试目标 (8258536521)');
    await expect(overview).toContainText('#31 故障告警');
    await expect(overview).toContainText('关键词：故障');
    await expect(overview).toContainText('消息来源：实时消息 · 最新页轮询');
    await expect(overview).toContainText('账号：全部 · 群组：全部');
  });

  test('auth-code modal stays open after generation and shows the code', async ({ page }) => {
    const api: Awaited<ReturnType<typeof openAdminTab>> = await openAdminTab(page, '通知系统');
    await page.getByRole('tab', { name: '白名单' }).click();
    await page.getByRole('button', { name: '生成授权码' }).click();
    const dialog: ReturnType<typeof page.getByRole> = page.getByRole('dialog', { name: '生成授权码' });
    await expect(dialog).toBeVisible();

    await dialog.getByPlaceholder('授权码备注').fill('测试授权');
    await dialog.getByRole('button', { name: '生成授权码' }).click();

    await expect.poll(() => api.requestsFor('POST', '/api/admin/auth-codes').length).toBe(1);
    expect(requestJson(api.requestsFor('POST', '/api/admin/auth-codes')[0]).note).toBe('测试授权');
    await expect(dialog).toContainText('AUTH-GENERATED');
    await expect(dialog).toBeVisible();
  });

  test('channel edit prefills the form and keeps the token when left blank', async ({ page }) => {
    const api: Awaited<ReturnType<typeof openAdminTab>> = await openAdminTab(page, '通知系统');
    const channelRow: ReturnType<typeof page.locator> = page.locator('.route-row', { hasText: '通知机器人' });
    await channelRow.getByRole('button', { name: '编辑' }).click();

    // The API only returns a masked token, so the edit form must start with an
    // empty token input instead of round-tripping the mask back to the server.
    await expect(page.getByPlaceholder('渠道名称')).toHaveValue('通知机器人');
    const tokenInput: ReturnType<typeof page.getByPlaceholder> =
      page.getByPlaceholder('Bot Token（留空则保持不变）');
    await expect(tokenInput).toHaveValue('');

    await page.getByPlaceholder('渠道名称').fill('改名机器人');
    await page.getByRole('button', { name: '更新渠道' }).click();
    await expect.poll(() => api.requestsFor('PATCH', '/api/admin/channels/telegram/2').length).toBe(1);
    const payload: Record<string, unknown> = requestJson(
      api.requestsFor('PATCH', '/api/admin/channels/telegram/2')[0],
    );
    expect(payload.label).toBe('改名机器人');
    expect(payload).not.toHaveProperty('botToken');

    // After a successful update the form drops back to create mode.
    await expect(page.getByRole('button', { name: '添加渠道' })).toBeVisible();
  });

  test('channel edit sends a replacement token when one is typed', async ({ page }) => {
    const api: Awaited<ReturnType<typeof openAdminTab>> = await openAdminTab(page, '通知系统');
    await page.locator('.route-row', { hasText: '通知机器人' }).getByRole('button', { name: '编辑' }).click();
    await page.getByPlaceholder('Bot Token（留空则保持不变）').fill('999:new-token');
    await page.getByRole('button', { name: '更新渠道' }).click();
    await expect.poll(() => api.requestsFor('PATCH', '/api/admin/channels/telegram/2').length).toBe(1);
    expect(requestJson(api.requestsFor('PATCH', '/api/admin/channels/telegram/2')[0]).botToken).toBe(
      '999:new-token',
    );
  });

  test('channel modal close discards edit state', async ({ page }) => {
    await openAdminTab(page, '通知系统');
    await page.locator('.route-row', { hasText: '通知机器人' }).getByRole('button', { name: '编辑' }).click();
    const editDialog: ReturnType<typeof page.getByRole> = page.getByRole('dialog', { name: '编辑渠道' });
    await expect(editDialog).toBeVisible();
    await expect(editDialog.getByPlaceholder('渠道名称')).toHaveValue('通知机器人');

    await editDialog.getByRole('button', { name: '关闭' }).click();
    await expect(editDialog).toBeHidden();
    await page.getByRole('button', { name: '添加渠道' }).click();

    const createDialog: ReturnType<typeof page.getByRole> = page.getByRole('dialog', { name: '添加渠道' });
    await expect(createDialog).toBeVisible();
    await expect(createDialog.getByPlaceholder('渠道名称')).toHaveValue('');
    await expect(createDialog.getByPlaceholder('Bot Token')).toBeVisible();
    await expect(createDialog.getByRole('button', { name: '添加渠道' })).toBeVisible();
  });

  test('empty platform shows empty states instead of blank space', async ({ page }) => {
    await openAdminTab(page, '通知系统');
    await page.locator('.panel select').first().selectOption('discord');
    await expect(page.locator('.empty')).toContainText('暂无渠道');
  });
});
