import { expect, test, type Page } from 'playwright/test';
import { assertMountedWithoutErrors, installMockApi } from './support/mock-api';

async function panelWidth(page: Page): Promise<number> {
  return page.locator('.ai-slot').evaluate((element) => element.getBoundingClientRect().width);
}

async function dragDivider(page: Page, distance: number): Promise<void> {
  const divider: { x: number; y: number; width: number; height: number } | null = await page
    .getByRole('separator', { name: '调整 AI 助手宽度' })
    .boundingBox();
  expect(divider).not.toBeNull();
  const x: number = divider!.x + divider!.width / 2;
  const y: number = divider!.y + divider!.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x - distance, y, { steps: 8 });
  await page.mouse.up();
}

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 1000 });
  await installMockApi(page);
  await page.route('**/api/ui/ai/context', (route) =>
    route.fulfill({
      json: {
        enabled: true,
        configured: true,
        provider: 'custom',
        baseUrl: 'https://provider.test/v1',
        model: 'test-model',
        groupName: '产品群',
        from: '2026-10-11',
        to: '2026-10-11',
        messageCount: 5,
        sampledMessageCount: 5,
        truncated: false,
        openGapCount: 0,
      },
    }),
  );
  await assertMountedWithoutErrors(page, '/');
});

test('collapses the desktop assistant and expands it without losing the question draft', async ({ page }) => {
  await page.locator('#ai-question').fill('保留这段提问草稿');
  const originalChatWidth: number = await page
    .locator('.message-column')
    .evaluate((element) => element.clientWidth);
  await page.locator('.ai-panel-collapse').click();
  await expect(page.locator('.ai-panel')).not.toBeVisible();
  await expect(page.locator('.ai-toggle-btn')).toHaveAttribute('aria-expanded', 'false');
  expect(await page.locator('.message-column').evaluate((element) => element.clientWidth)).toBeGreaterThan(
    originalChatWidth + 300,
  );
  await page.getByRole('button', { name: '展开 AI 助手' }).click();
  await expect(page.locator('.ai-panel')).toBeVisible();
  await expect(page.locator('#ai-question')).toHaveValue('保留这段提问草稿');
  await page.locator('.ai-toggle-btn').click();
  await page.reload();
  await expect(page.locator('.ai-panel')).not.toBeVisible();
  await page.getByRole('button', { name: '展开 AI 助手' }).click();
  await expect(page.locator('.ai-panel')).toBeVisible();
});

test('resizes by dragging, remembers the width and resets with a double-click', async ({ page }) => {
  await expect.poll(() => panelWidth(page)).toBe(360);
  await dragDivider(page, 140);
  await expect.poll(() => panelWidth(page)).toBe(500);
  await expect(page.locator('.main-grid')).not.toHaveClass(/ai-resizing/);
  await page.reload();
  await expect.poll(() => panelWidth(page)).toBe(500);
  await page.getByRole('separator', { name: '调整 AI 助手宽度' }).dblclick();
  await expect.poll(() => panelWidth(page)).toBe(360);
});

test('bounds resizing and adapts to a smaller window without losing the preferred width', async ({
  page,
}) => {
  await dragDivider(page, 700);
  await expect.poll(() => panelWidth(page)).toBe(640);
  await page.setViewportSize({ width: 1024, height: 1000 });
  await expect.poll(() => panelWidth(page)).toBeLessThanOrEqual(290);
  expect(
    await page.locator('.message-column').evaluate((element) => element.clientWidth),
  ).toBeGreaterThanOrEqual(280);
  await page.setViewportSize({ width: 1600, height: 1000 });
  await expect.poll(() => panelWidth(page)).toBe(640);
  await dragDivider(page, -800);
  await expect.poll(() => panelWidth(page)).toBe(260);
});

test('supports keyboard resizing and localizes the controls', async ({ page }) => {
  const divider: ReturnType<typeof page.getByRole> = page.getByRole('separator', {
    name: '调整 AI 助手宽度',
  });
  await divider.focus();
  await divider.press('ArrowLeft');
  await expect.poll(() => panelWidth(page)).toBe(376);
  await divider.press('ArrowRight');
  await expect.poll(() => panelWidth(page)).toBe(360);
  await divider.press('Home');
  await expect(divider).toHaveAttribute('aria-valuenow', '260');
  await divider.press('End');
  await expect(divider).toHaveAttribute('aria-valuenow', '640');
  await divider.press('Enter');
  await expect.poll(() => panelWidth(page)).toBe(360);
  await page.getByRole('combobox', { name: '语言' }).selectOption('en');
  await expect(page.getByRole('separator', { name: 'Resize AI assistant' })).toBeVisible();
  await expect(page.locator('.ai-panel-collapse')).toHaveAttribute('aria-label', 'Collapse AI assistant');
});

test('keeps the mobile sheet independent of the desktop collapsed state', async ({ page }) => {
  await page.locator('.ai-panel-collapse').click();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator('.ai-panel')).not.toBeVisible();
  await page.locator('.ai-toggle-btn').click();
  await expect(page.locator('.ai-panel')).toBeVisible();
  await expect(page.getByRole('separator')).toHaveCount(0);
  await expect(page.locator('.ai-sheet-close')).toBeVisible();
  expect(await panelWidth(page)).toBe(390);
  await page.locator('#ai-question').fill('手机端提问草稿');
  await page.locator('.ai-sheet-close').click();
  await expect(page.locator('.ai-panel')).not.toBeVisible();
  await page.locator('.ai-toggle-btn').click();
  await expect(page.locator('#ai-question')).toHaveValue('手机端提问草稿');
  await page.keyboard.press('Escape');
  await expect(page.locator('.ai-panel')).not.toBeVisible();
  await page.setViewportSize({ width: 1600, height: 1000 });
  await expect(page.locator('.ai-panel')).not.toBeVisible();
  await page.locator('.ai-toggle-btn').click();
  await expect(page.locator('#ai-question')).toHaveValue('手机端提问草稿');
});
