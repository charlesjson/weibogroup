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
      route.fulfill({ json: { ok: false, error: 'Unauthorized: invalid bot token' } }),
    );
    await channelCard.getByRole('button', { name: /测试/ }).click();
    await expect(channelCard.locator('.entity-notice.error')).toContainText('测试失败');
    await expect(channelCard.locator('.entity-notice.error')).toContainText('Unauthorized');

    await page.getByRole('tab', { name: '推送目标' }).click();
    await expect(page.locator('.entity-list-row')).toHaveCount(1);
    await expect(page.locator('.entity-list-row').first()).toContainText('8258536521');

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

  test('channel selector appears on scoped tabs and reflects the loaded channel', async ({ page }) => {
    await openAdminTab(page, '通知系统');
    // Channel selector is hidden on the channels tab itself and shown on scoped tabs.
    await expect(page.locator('.channel-toolbar select')).toHaveCount(1);
    await page.getByRole('tab', { name: '推送目标' }).click();
    const channelSelect: Locator = page.locator('.channel-toolbar select').nth(1);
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

  test('target add parses multi-line input, previews warnings, and posts valid targets', async ({ page }) => {
    const api: Awaited<ReturnType<typeof openAdminTab>> = await openAdminTab(page, '通知系统');
    await page.route('**/api/admin/targets/parse', (route) => {
      const body = route.request().postDataJSON() as { lines?: string[] };
      const lines = body.lines ?? [];
      if (lines.every((line) => line.includes('+'))) {
        return route.fulfill({
          json: {
            targets: [],
            resolved: [
              {
                raw: lines[0],
                chatId: null,
                kind: 'invite',
                warning: '邀请链接不能作为推送目标：先把 Bot 加入该群/频道，再用其数字 chat id',
              },
            ],
          },
        });
      }
      return route.fulfill({
        json: {
          targets: ['8258536521'],
          resolved: [{ raw: '@tester', chatId: '8258536521', kind: 'username' }],
        },
      });
    });

    await page.getByRole('tab', { name: '推送目标' }).click();
    await page.getByRole('button', { name: '添加推送目标' }).click();
    const dialog: ReturnType<typeof page.getByRole> = page.getByRole('dialog', { name: '添加推送目标' });
    await expect(dialog).toBeVisible();

    // Invite-only input shows warning and blocks submission.
    await dialog.getByPlaceholder(/@用户名/).fill('https://t.me/+invite123');
    await dialog.getByRole('button', { name: '解析预览' }).click();
    await expect(dialog).toContainText('邀请链接不能作为推送目标');
    await dialog.getByRole('button', { name: '添加' }).click();
    await expect(dialog).toContainText('未识别到有效推送目标');
    expect(api.requestsFor('POST', '/api/admin/targets')).toHaveLength(0);

    // Valid input parses and posts cleanly.
    await dialog.getByPlaceholder(/@用户名/).fill('@tester');
    await dialog.getByRole('button', { name: '添加' }).click();

    await expect.poll(() => api.requestsFor('POST', '/api/admin/targets').length).toBe(1);
    expect(requestJson(api.requestsFor('POST', '/api/admin/targets')[0]).chatId).toBe('8258536521');
    await expect(dialog).toBeHidden();
  });

  test('target supports test push and inline displayName rename', async ({ page }) => {
    const api: Awaited<ReturnType<typeof openAdminTab>> = await openAdminTab(page, '通知系统');
    await page.route('**/api/admin/targets/11/test', (route) =>
      route.fulfill({ json: { ok: true, messageId: '9001' } }),
    );
    await page.getByRole('tab', { name: '推送目标' }).click();
    const row: Locator = page.locator('.target-list-row', { hasText: '8258536521' });

    await row.getByRole('button', { name: '测试推送' }).click();
    await expect(row.locator('.entity-notice.ok')).toContainText('9001');

    await row.getByRole('button', { name: '重命名' }).click();
    await row.getByPlaceholder('输入显示名称').fill('值班私聊');
    await row.getByRole('button', { name: '保存' }).click();
    await expect.poll(() => api.requestsFor('PATCH', '/api/admin/targets/11').length).toBe(1);
    expect(requestJson(api.requestsFor('PATCH', '/api/admin/targets/11')[0]).displayName).toBe('值班私聊');
  });

  test('rule deletion asks for confirmation and shows the rule name', async ({ page }) => {
    const api: Awaited<ReturnType<typeof openAdminTab>> = await openAdminTab(page, '通知系统');
    await page.getByRole('tab', { name: '监控规则' }).click();
    const ruleRow: ReturnType<typeof page.locator> = page.locator('.route-row', { hasText: '故障告警' });

    await ruleRow.getByRole('button', { name: '删除' }).click();
    await respondToConfirmDialog(page, { expectText: '故障告警' });
    await expect.poll(() => api.requestsFor('DELETE', '/api/admin/rules/31').length).toBe(1);
  });

  test('rule create posts from the modal form with grouped ingest sources and template helpers', async ({
    page,
  }) => {
    const api: Awaited<ReturnType<typeof openAdminTab>> = await openAdminTab(page, '通知系统');
    await page.getByRole('tab', { name: '监控规则' }).click();
    await page.getByRole('button', { name: '创建规则' }).click();
    const dialog: ReturnType<typeof page.getByRole> = page.getByRole('dialog', { name: '创建规则' });
    await expect(dialog).toBeVisible();

    await dialog.getByPlaceholder('规则名').fill('新告警');
    await dialog.getByPlaceholder('关键词，逗号或换行分隔').fill('新故障');
    await dialog.getByLabel('最短推送间隔（秒）').fill('30');
    await dialog.getByLabel('每小时上限').fill('12');
    await dialog.getByRole('button', { name: /历史补爬 \/ Web 同步/ }).click();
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

    await dialog.getByRole('button', { name: /历史补爬 \/ Web 同步/ }).click();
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

    // Channel-only views do not fetch targets until a section needs them.
    const requestsBeforeRefresh: number = api.requestsFor('GET', '/api/admin/targets').length;
    await page.getByRole('tab', { name: '监控规则' }).click();
    await expect
      .poll(() => api.requestsFor('GET', '/api/admin/targets').length)
      .toBeGreaterThan(requestsBeforeRefresh);

    const channelSelect: Locator = page.locator('.channel-toolbar select').nth(1);
    await channelSelect.selectOption('3');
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

  test('rule import previews row errors and applies from the modal', async ({ page }) => {
    await openAdminTab(page, '通知系统');
    const importPayloads: Array<Record<string, unknown>> = [];
    await page.route('**/api/admin/rules/import', (route) => {
      const body = route.request().postDataJSON() as Record<string, unknown>;
      importPayloads.push(body);
      if (!body.apply) {
        return route.fulfill({
          json: {
            results: [
              {
                index: 0,
                ok: false,
                chatId: '8258536521',
                name: '导入告警',
                keywords: ['故障'],
                error: '目标会话尚未登记',
              },
            ],
          },
        });
      }
      return route.fulfill({
        json: {
          results: [{ index: 0, ok: true, chatId: '8258536521', name: '导入告警', keywords: ['故障'] }],
        },
      });
    });

    await page.getByRole('tab', { name: '监控规则' }).click();
    await page.getByRole('button', { name: '导入规则' }).click();
    const dialog: ReturnType<typeof page.getByRole> = page.getByRole('dialog', { name: '导入规则' });
    await expect(dialog).toBeVisible();

    await dialog
      .getByPlaceholder('JSON 数组，或 CSV: chatId,name,keywords,matchType')
      .fill('8258536521,导入告警,故障,contains');
    await dialog.getByRole('button', { name: '预览导入' }).click();
    await expect.poll(() => importPayloads.length).toBe(1);
    expect(importPayloads[0]).not.toHaveProperty('apply');
    await expect(dialog).toContainText('目标会话尚未登记');

    await dialog.getByRole('button', { name: '确认导入' }).click();
    await expect.poll(() => importPayloads.length).toBe(2);
    expect(importPayloads[1].apply).toBe(true);
    await expect(dialog).toBeHidden();
  });

  test('rule modal validates regex and quiet hours, inserts template vars, and shows friendly pickers', async ({
    page,
  }) => {
    await openAdminTab(page, '通知系统');
    await page.getByRole('tab', { name: '监控规则' }).click();
    await page.getByRole('button', { name: '创建规则' }).click();
    const dialog: Locator = page.getByRole('dialog', { name: '创建规则' });
    await expect(dialog).toBeVisible();

    // Friendly account & group pickers resolve names from AdminApp & groupDirectoryKey.
    await expect(dialog).toContainText('测试账号');
    await expect(dialog).toContainText('产品群');

    // Template variable helper & live preview.
    await dialog.getByRole('button', { name: '填入默认模板' }).click();
    await expect(dialog.locator('.template-preview-body')).toContainText('张三');

    // Regex validation blocks invalid pattern.
    await dialog.getByLabel('匹配方式').selectOption('regex');
    await dialog.getByPlaceholder('关键词，逗号或换行分隔').fill('[unclosed');
    await expect(dialog).toContainText('正则表达式语法无效');
    await expect(dialog.getByRole('button', { name: '创建规则' })).toBeDisabled();

    // Fixing regex re-enables until unpaired quiet hours are entered.
    await dialog.getByPlaceholder('关键词，逗号或换行分隔').fill('故障|超时');
    await expect(dialog.getByRole('button', { name: '创建规则' })).toBeEnabled();
    await dialog.getByLabel('静默开始 23:00').fill('23:00');
    await expect(dialog).toContainText('静默开始时间与静默结束时间必须成对填写');
    await expect(dialog.getByRole('button', { name: '创建规则' })).toBeDisabled();
  });

  test('rule list supports search filter, select all, and hit history drawer', async ({ page }) => {
    await openAdminTab(page, '通知系统');
    await page.route('**/api/admin/rules/31/hits*', (route) =>
      route.fulfill({
        json: {
          ruleId: 31,
          hits: [
            {
              id: 901,
              accountId: 'acc-1',
              groupId: 'group-1',
              messageId: '1001',
              matchedKeyword: '故障',
              messageTime: 1_700_000_500,
              senderUid: '80001',
              senderName: '张三',
              createdAt: 1_700_000_501,
            },
          ],
        },
      }),
    );

    await page.getByRole('tab', { name: '监控规则' }).click();
    await page.getByLabel('全选').check();
    await expect(page.getByRole('button', { name: '批量删除' })).toBeEnabled();

    await page.locator('.rule-card', { hasText: '故障告警' }).getByRole('button', { name: '命中记录' }).click();
    const hitsDialog: Locator = page.getByRole('dialog', { name: /命中记录/ });
    await expect(hitsDialog).toContainText('张三');
    await expect(hitsDialog).toContainText('1001');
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

  test('whitelist overview shows concrete rule details and is dismissible', async ({ page }) => {
    await openAdminTab(page, '通知系统');
    await page.getByRole('tab', { name: '白名单' }).click();
    await page.locator('.allow-chip', { hasText: '测试目标' }).getByRole('button', { name: '概览' }).click();

    const overview: ReturnType<typeof page.locator> = page.locator('.route-list', { hasText: '白名单概览' });
    await expect(overview).toContainText('测试目标 (8258536521)');
    await expect(overview).toContainText('#31 故障告警');
    await expect(overview).toContainText('关键词：故障');
    await expect(overview).toContainText('消息来源：实时消息 · 最新页轮询');
    await expect(overview).toContainText('账号：全部 · 群组：全部');

    await overview.getByRole('button', { name: '关闭概览' }).click();
    await expect(overview).toBeHidden();
  });

  test('auth-code modal stays open, shows copy and deep-link controls, and filters expired codes', async ({
    page,
  }) => {
    await openAdminTab(page, '通知系统');
    const createdAuthPayloads: Array<Record<string, unknown>> = [];
    // Supply a botUsername on channels so deep-link buttons render.
    await page.route('**/api/admin/channels?platform=telegram', (route) =>
      route.fulfill({
        json: {
          channels: [
            {
              id: 2,
              platform: 'telegram',
              label: '通知机器人',
              botToken: '87099389...qVz8',
              botUsername: 'weibo_alert_bot',
              pollerState: 'active',
              enabled: 1,
              defaultTarget: '',
              remarks: '',
              locale: 'zh-CN',
            },
          ],
        },
      }),
    );

    // Supply an active masked auth code (like real GET /api/admin/auth-codes) plus an expired one.
    const futureExpiry = Math.floor(Date.now() / 1000) + 3600;
    const authCodeRows: Array<Record<string, unknown>> = [
      {
        id: 40,
        code: 'AB****YZ',
        level: 'admin',
        note: '历史有效码',
        maxUses: 2,
        usedCount: 0,
        expiresAt: futureExpiry,
      },
      {
        id: 41,
        code: 'EX****99',
        level: 'admin',
        note: '已过期码',
        maxUses: 1,
        usedCount: 0,
        expiresAt: 1_700_100_000,
      },
    ];
    await page.route('**/api/admin/auth-codes', (route) => {
      if (route.request().method() === 'POST') {
        createdAuthPayloads.push(route.request().postDataJSON() as Record<string, unknown>);
        authCodeRows.unshift({
          id: 42,
          code: 'AU****ED',
          level: 'admin',
          note: '测试授权',
          maxUses: 1,
          usedCount: 0,
          expiresAt: futureExpiry,
        });
        return route.fulfill({ json: { ok: true, id: 42, code: 'AUTH-GENERATED' } });
      }
      return route.fulfill({ json: { codes: authCodeRows } });
    });

    await page.getByRole('button', { name: '刷新' }).click();
    await page.getByRole('tab', { name: '白名单' }).click();
    // Masked active code from server must NOT render broken copy or deep-link actions.
    const maskedRow: Locator = page.locator('.auth-code-row', { hasText: 'AB****YZ' });
    await expect(maskedRow).toContainText('有效');
    await expect(maskedRow.getByRole('button', { name: '复制授权码' })).toHaveCount(0);
    await expect(maskedRow.getByRole('button', { name: '复制 /bind 命令' })).toHaveCount(0);
    await expect(maskedRow.getByRole('link', { name: '打开 Telegram 绑定' })).toHaveCount(0);

    // Expired code is hidden by default until toggled.
    await expect(page.getByLabel(/显示已失效授权码/)).toBeVisible();
    await page.getByLabel(/显示已失效授权码/).check();
    await expect(page.locator('.auth-code-row', { hasText: 'EX****99' })).toContainText('已过期/已作废');

    await page.getByRole('button', { name: '生成授权码' }).click();
    const dialog: ReturnType<typeof page.getByRole> = page.getByRole('dialog', { name: '生成授权码' });
    await expect(dialog).toBeVisible();

    await dialog.getByPlaceholder('授权码备注').fill('测试授权');
    await dialog.getByRole('button', { name: '生成授权码' }).click();

    await expect.poll(() => createdAuthPayloads.length).toBe(1);
    expect(createdAuthPayloads[0].note).toBe('测试授权');
    await expect(dialog).toContainText('AUTH-GENERATED');
    await expect(dialog.getByRole('button', { name: '复制授权码' })).toBeVisible();
    await expect(dialog.getByRole('button', { name: '复制 /bind 命令' })).toBeVisible();
    await expect(dialog.getByRole('link', { name: '打开 Telegram 绑定' })).toHaveAttribute(
      'href',
      'https://t.me/weibo_alert_bot?start=AUTH-GENERATED',
    );
    await expect(dialog).toBeVisible();

    // Closing modal reveals the newly created session code row WITH working deep-link.
    await dialog.getByRole('button', { name: '关闭' }).last().click();
    const sessionRow: Locator = page.locator('.auth-code-row', { hasText: 'AU****ED' });
    await expect(sessionRow.getByRole('link', { name: '打开 Telegram 绑定' })).toHaveAttribute(
      'href',
      'https://t.me/weibo_alert_bot?start=AUTH-GENERATED',
    );
  });

  test('channel edit prefills the form, supports proxy settings, and keeps the token when left blank', async ({
    page,
  }) => {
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
    await page.getByRole('button', { name: /网络与代理设置/ }).click();
    await page.getByLabel('代理类型').selectOption('socks5');
    await page.getByPlaceholder('例如 127.0.0.1 或 proxy.internal').fill('127.0.0.1');
    await page.getByPlaceholder('例如 7890 或 1080').fill('1080');
    await page.getByRole('button', { name: '更新渠道' }).click();

    await expect.poll(() => api.requestsFor('PATCH', '/api/admin/channels/telegram/2').length).toBe(1);
    const payload: Record<string, unknown> = requestJson(
      api.requestsFor('PATCH', '/api/admin/channels/telegram/2')[0],
    );
    expect(payload.label).toBe('改名机器人');
    expect(payload.proxyType).toBe('socks5');
    expect(payload.proxyHost).toBe('127.0.0.1');
    expect(payload.proxyPort).toBe(1080);
    expect(payload).not.toHaveProperty('botToken');
    expect(payload).not.toHaveProperty('platform');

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

  test('stats tab supports time-range filter and push job retry diagnostics', async ({ page }) => {
    const api: Awaited<ReturnType<typeof openAdminTab>> = await openAdminTab(page, '通知系统');
    let pushJobGetCount = 0;
    await page.route('**/api/admin/push-jobs*', (route) => {
      if (route.request().method() === 'POST' && route.request().url().endsWith('/retry')) {
        return route.fulfill({ json: { ok: true } });
      }
      pushJobGetCount += 1;
      return route.fulfill({
        json: {
          jobs: [
            {
              id: 77,
              platform: 'telegram',
              channelConfigId: 2,
              ruleId: 31,
              targetChat: '8258536521',
              alertJson: JSON.stringify({ senderName: '张三', groupName: '产品群', content: '服务超时' }),
              status: 'failed',
              attempts: 3,
              lastError: 'Bad Request: chat not found',
              createdAt: 1_700_000_100,
              updatedAt: 1_700_000_200,
            },
          ],
        },
      });
    });

    await page.getByRole('tab', { name: '统计与日志' }).click();
    await expect(page.locator('.channel-summary')).toContainText('通知机器人');

    await page.getByRole('button', { name: '近 24 小时' }).click();
    await expect
      .poll(() =>
        api
          .requestsFor('GET', '/api/admin/stats/overview')
          .some((req) => new URL(req.url()).searchParams.has('from')),
      )
      .toBe(true);

    await page.getByRole('tab', { name: /推送任务队列/ }).click();
    const jobRow: Locator = page.locator('.push-job-row', { hasText: '#77' });
    await expect(jobRow).toContainText('Bad Request: chat not found');
    await expect(jobRow).toContainText('张三 · 产品群 · 服务超时');

    await jobRow.getByRole('button', { name: '重试' }).click();
    await expect.poll(() => api.requestsFor('POST', '/api/admin/push-jobs/77/retry').length).toBe(1);
  });

  test('empty platform shows setup guide and empty states instead of blank space', async ({ page }) => {
    await openAdminTab(page, '通知系统');
    await page.locator('.channel-toolbar select').first().selectOption('discord');
    await expect(page.locator('.setup-guide')).toBeVisible();
    await expect(page.locator('.empty')).toContainText('暂无渠道');
  });

  test('avoids redundant target, channel, rule, auth-code, and push-job fetches', async ({ page }) => {
    const api: Awaited<ReturnType<typeof openAdminTab>> = await openAdminTab(page, '通知系统');
    let pushJobGetCount = 0;
    await page.route('**/api/admin/push-jobs*', (route) => {
      if (route.request().method() === 'POST' && route.request().url().endsWith('/retry')) {
        return route.fulfill({ json: { ok: true } });
      }
      pushJobGetCount += 1;
      return route.fulfill({
        json: {
          jobs: [
            {
              id: 77,
              platform: 'telegram',
              channelConfigId: 2,
              ruleId: 31,
              targetChat: '8258536521',
              alertJson: JSON.stringify({ senderName: '张三', groupName: '产品群', content: '服务超时' }),
              status: 'failed',
              attempts: 3,
              lastError: 'Bad Request: chat not found',
              createdAt: 1_700_000_100,
              updatedAt: 1_700_000_200,
            },
          ],
        },
      });
    });

    // Whitelist tab must not fetch rules, and updating a grant level must only refresh grants.
    const rulesBeforeWhitelist = api.requestsFor('GET', '/api/admin/rules').length;
    await page.getByRole('tab', { name: '白名单' }).click();
    await expect(page.getByText('访问授权', { exact: true })).toBeVisible();
    expect(api.requestsFor('GET', '/api/admin/rules').length).toBe(rulesBeforeWhitelist);

    const targetsBeforeGrantPatch = api.requestsFor('GET', '/api/admin/targets').length;
    const codesBeforeGrantPatch = api.requestsFor('GET', '/api/admin/auth-codes').length;
    await page.locator('.allow-chip', { hasText: '测试目标' }).locator('select').selectOption('owner');
    await expect.poll(() => api.requestsFor('PATCH', '/api/admin/whitelist/21').length).toBe(1);
    expect(api.requestsFor('GET', '/api/admin/targets').length).toBe(targetsBeforeGrantPatch);
    expect(api.requestsFor('GET', '/api/admin/auth-codes').length).toBe(codesBeforeGrantPatch);

    // Rules tab must issue only 1 targets fetch (derived from allTargets), not 2.
    const targetsBeforeRules = api.requestsFor('GET', '/api/admin/targets').length;
    await page.getByRole('tab', { name: '监控规则' }).click();
    await expect(page.locator('.rule-card')).toHaveCount(1);
    expect(api.requestsFor('GET', '/api/admin/targets').length - targetsBeforeRules).toBe(1);

    // Platform switch must reuse already-loaded channels and global auth-codes.
    const channelsBeforeSwitch = api.requestsFor('GET', '/api/admin/channels').length;
    const codesBeforeSwitch = api.requestsFor('GET', '/api/admin/auth-codes').length;
    await page.getByLabel('平台').selectOption('discord');
    await expect(page.locator('.setup-guide')).toBeVisible();
    await page.getByLabel('平台').selectOption('telegram');
    await expect(page.locator('.rule-card')).toHaveCount(1);
    expect(api.requestsFor('GET', '/api/admin/channels').length).toBe(channelsBeforeSwitch);
    expect(api.requestsFor('GET', '/api/admin/auth-codes').length).toBe(codesBeforeSwitch);

    // Stats overview & time-range switches must not eagerly fetch push-jobs; jobs lazy-load on sub-tab click.
    await page.getByRole('tab', { name: '统计与日志' }).click();
    await expect(page.locator('.channel-summary')).toContainText('通知机器人');
    expect(pushJobGetCount).toBe(0);

    await page.getByRole('button', { name: '近 24 小时' }).click();
    await expect
      .poll(() =>
        api
          .requestsFor('GET', '/api/admin/stats/overview')
          .some((req) => new URL(req.url()).searchParams.has('from')),
      )
      .toBe(true);
    expect(pushJobGetCount).toBe(0);

    await page.getByRole('tab', { name: /推送任务队列/ }).click();
    await expect(page.locator('.push-job-row', { hasText: '#77' })).toBeVisible();
    expect(pushJobGetCount).toBe(1);

    // Retrying a push job refreshes push-jobs + overview only, not bucket/log endpoints.
    const byChatBeforeRetry = api.requestsFor('GET', '/api/admin/stats/by-chat').length;
    const byRuleBeforeRetry = api.requestsFor('GET', '/api/admin/stats/by-rule').length;
    const byKeywordBeforeRetry = api.requestsFor('GET', '/api/admin/stats/by-keyword').length;
    const logsBeforeRetry = api.requestsFor('GET', '/api/admin/activity-logs').length;
    await page.locator('.push-job-row', { hasText: '#77' }).getByRole('button', { name: '重试' }).click();
    await expect.poll(() => pushJobGetCount).toBe(2);
    expect(api.requestsFor('GET', '/api/admin/stats/by-chat').length).toBe(byChatBeforeRetry);
    expect(api.requestsFor('GET', '/api/admin/stats/by-rule').length).toBe(byRuleBeforeRetry);
    expect(api.requestsFor('GET', '/api/admin/stats/by-keyword').length).toBe(byKeywordBeforeRetry);
    expect(api.requestsFor('GET', '/api/admin/activity-logs').length).toBe(logsBeforeRetry);
  });
});
