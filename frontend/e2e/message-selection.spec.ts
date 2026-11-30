import { readFile } from 'node:fs/promises';
import { expect, test, type Download, type Page } from 'playwright/test';
import { assertMountedWithoutErrors, installMockApi, messages } from './support/mock-api';

async function startSelection(page: Page, id = '1004'): Promise<void> {
  await page.locator(`#message-${id}`).click({ button: 'right' });
  await page.getByRole('menuitem', { name: '多选消息', exact: true }).click();
}

async function downloadText(download: Download): Promise<string> {
  const path: string = await download.path();
  expect(path).not.toBeNull();
  return readFile(path!, 'utf8');
}

test.beforeEach(async ({ page }) => {
  await installMockApi(page);
  await assertMountedWithoutErrors(page, '/');
});

test('exports only selected messages in displayed order with media and system notices', async ({ page }) => {
  await startSelection(page);
  await expect(page.getByRole('checkbox', { name: '选择消息 1004', exact: true })).toBeChecked();
  await page.getByRole('checkbox', { name: '选择消息 1003', exact: true }).check();
  // Clicking content in selection mode selects the message instead of opening its media.
  await page.locator('#message-1001 .message-content').click();
  await page.getByRole('checkbox', { name: '选择消息 1005', exact: true }).check();
  await expect(page.getByText('已选 4 条消息', { exact: true })).toBeVisible();
  await page.getByRole('combobox', { name: '导出格式' }).selectOption('json');
  const downloadEvent: Promise<Download> = page.waitForEvent('download');
  await page.getByRole('button', { name: '导出选中消息', exact: true }).click();
  const download: Download = await downloadEvent;
  expect(download.suggestedFilename()).toBe('messages_group-1_selected_4.json');
  const rows: {
    messageId: string;
    content: string;
    quote: { messageId: string } | null;
    assets: { assetKey: string }[];
  }[] = JSON.parse(await downloadText(download));
  expect(rows.map((row: { messageId: string }) => row.messageId)).toEqual(['1001', '1003', '1004', '1005']);
  expect(rows[0].assets[0].assetKey).toBe('image-1');
  expect(rows[1].content).toBe('张三加入群聊');
  expect(rows[3].quote!.messageId).toBe('1001');
});

test('toggles selection from the context menu and exports the chosen CSV', async ({ page }) => {
  await startSelection(page, '1001');
  await page.locator('#message-1001').click({ button: 'right' });
  await page.getByRole('menuitem', { name: '取消选中该消息', exact: true }).click();
  await expect(page.getByRole('button', { name: '导出选中消息', exact: true })).toBeDisabled();
  await page.locator('#message-1002').click({ button: 'right' });
  await page.getByRole('menuitem', { name: '选中该消息', exact: true }).click();
  await page.locator('#message-1002').click({ button: 'right' });
  const downloadEvent: Promise<Download> = page.waitForEvent('download');
  await page.getByRole('menuitem', { name: '导出选中消息为 CSV' }).click();
  const csv: string = await downloadText(await downloadEvent);
  expect(csv).toContain('消息 ID,时间,发送者 ID,发送者,消息类型,内容');
  expect(csv).toContain('1002,');
  expect(csv).toContain('这条消息已撤回');
  expect(csv).not.toContain('1001,');
});

test('selects loaded messages, cancels and clears selection when navigating', async ({ page }) => {
  await startSelection(page);
  await page.getByRole('button', { name: '全选已加载消息' }).click();
  await expect(page.getByText('已选 5 条消息', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '取消多选' }).click();
  await expect(page.locator('.message-select-checkbox')).toHaveCount(0);
  await startSelection(page);
  await page.locator('#message-1004').click({ button: 'right' });
  await page.keyboard.press('Escape');
  await expect(page.locator('.selection-toolbar')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('.selection-toolbar')).toHaveCount(0);
  await startSelection(page);
  await page.getByPlaceholder(/搜索消息/).fill('运行');
  await page.getByPlaceholder(/搜索消息/).press('Enter');
  await expect(page.locator('.selection-toolbar')).toHaveCount(0);
  await startSelection(page);
  await page.locator('.group-row').filter({ hasText: '闲聊群' }).click();
  await expect(page.locator('.selection-toolbar')).toHaveCount(0);
});

test('preserves selected messages when more history loads', async ({ page }) => {
  await startSelection(page);
  await page.route('**/api/ui/messages/window?*', async (route) => {
    const url: URL = new URL(route.request().url());
    if (!url.searchParams.has('beforeMessageId')) return route.fallback();
    return route.fulfill({
      json: {
        messages: [{ ...messages[0], messageId: '999', messageTime: 1_700_000_000, content: '更早的消息' }],
      },
    });
  });
  await page.locator('.messages').evaluate((element) => {
    element.scrollTop = 0;
  });
  await page.locator('.messages').hover();
  await page.mouse.wheel(0, -400);
  await expect(page.locator('#message-999')).toBeVisible();
  await expect(page.getByText('已选 1 条消息', { exact: true })).toBeVisible();
  await expect(page.getByRole('checkbox', { name: '选择消息 1004', exact: true })).toBeChecked();
  await expect(page.getByRole('checkbox', { name: '选择消息 999', exact: true })).not.toBeChecked();
});

test('keeps selection controls within a mobile column and localizes them', async ({ page }) => {
  await startSelection(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByRole('button', { name: '导出选中消息', exact: true })).toBeVisible();
  expect(
    await page.locator('.selection-toolbar').evaluate((element) => {
      const rect: DOMRect = element.getBoundingClientRect();
      return rect.left >= 0 && rect.right <= window.innerWidth && element.scrollWidth <= element.clientWidth;
    }),
  ).toBe(true);
  await page.getByRole('combobox', { name: '语言' }).selectOption('en');
  await expect(page.getByRole('button', { name: 'Export selected messages', exact: true })).toBeVisible();
  await expect(page.getByRole('checkbox', { name: 'Select message 1004', exact: true })).toBeChecked();
});

test('keeps floating scroll buttons clear of the selection toolbar', async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 500 });
  await startSelection(page);
  await page.locator('.messages').evaluate((element) => {
    element.scrollTop = 200;
  });
  await expect(page.locator('.scroll-to-top')).toBeVisible();
  const button: { x: number; y: number; width: number; height: number } | null = await page
    .locator('.scroll-to-top')
    .boundingBox();
  const toolbar: { x: number; y: number; width: number; height: number } | null = await page
    .locator('.selection-toolbar')
    .boundingBox();
  expect(button!.y).toBeGreaterThanOrEqual(toolbar!.y + toolbar!.height);
  await page.getByRole('button', { name: '取消多选', exact: true }).click();
  await expect(page.locator('.selection-toolbar')).toHaveCount(0);
});
