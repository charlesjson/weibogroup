import { expect, test, type Page } from 'playwright/test';
import { assertMountedWithoutErrors, installMockApi } from './support/mock-api';

async function panelWidth(page: Page): Promise<number> {
  return page.locator('.ai-slot').evaluate((element) => element.getBoundingClientRect().width);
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
  await page.route('**/api/ui/ai/ask', (route) =>
    route.fulfill({
      status: 202,
      json: {
        id: 'ai-ask-cached-job',
        reused: false,
        kind: 'ask',
        status: 'succeeded',
        question: '刚才讨论了什么？',
        messageCount: 5,
        sampledMessageCount: 5,
        processedChunks: 1,
        totalChunks: 1,
        usedMessageCount: 5,
        truncated: false,
        model: 'test-model',
        content: '大家主要确认了服务运行正常。',
        error: null,
      },
    }),
  );
  await assertMountedWithoutErrors(page, '/');
});

test('opens as a centered popup modal, closes on Escape, and caches content before refresh', async ({
  page,
}) => {
  // Popup starts closed so the message column has full width by default.
  await expect(page.locator('.ai-panel')).not.toBeVisible();
  await expect(page.locator('.ai-toggle-btn')).toHaveAttribute('aria-expanded', 'false');

  // Open AI popup modal.
  await page.locator('.ai-toggle-btn').click();
  await expect(page.locator('.ai-slot.ai-open')).toBeVisible();
  await expect(page.locator('.ai-panel')).toBeVisible();

  // Ask a question and also type a draft.
  await page.locator('#ai-question').fill('刚才讨论了什么？');
  await page.getByRole('button', { name: '提问' }).click();
  await expect(page.getByText('大家主要确认了服务运行正常。')).toBeVisible();
  await page.locator('#ai-question').fill('保留这段提问草稿');

  // Pressing Escape inside the textarea closes the popup cleanly.
  await page.locator('#ai-question').press('Escape');
  await expect(page.locator('.ai-panel')).not.toBeVisible();

  // Reopening preserves both the answer and draft.
  await page.locator('.ai-toggle-btn').click();
  await expect(page.locator('.ai-panel')).toBeVisible();
  await expect(page.getByText('大家主要确认了服务运行正常。')).toBeVisible();
  await expect(page.locator('#ai-question')).toHaveValue('保留这段提问草稿');

  // Switching to another group and back before reload preserves cached AI content.
  await page.locator('.ai-sheet-close').click();
  await page.getByRole('button', { name: /闲聊群/ }).click();
  await page.getByRole('button', { name: /产品群/ }).click();
  await page.locator('.ai-toggle-btn').click();
  await expect(page.getByText('大家主要确认了服务运行正常。')).toBeVisible();
  await expect(page.locator('#ai-question')).toHaveValue('保留这段提问草稿');

  // Clicking the backdrop also closes the modal.
  await page.locator('.ai-modal-backdrop').click({ position: { x: 10, y: 10 } });
  await expect(page.locator('.ai-panel')).not.toBeVisible();

  // Reloading clears the in-memory session cache and starts closed.
  await page.reload();
  await expect(page.locator('.ai-panel')).not.toBeVisible();
  await page.locator('.ai-toggle-btn').click();
  await expect(page.locator('#ai-question')).toHaveValue('');
  await expect(page.getByText('大家主要确认了服务运行正常。')).toHaveCount(0);
});

test('localizes modal controls cleanly', async ({ page }) => {
  await page.locator('.ai-toggle-btn').click();
  await expect(page.locator('.ai-panel')).toBeVisible();
  await page.getByRole('combobox', { name: '语言' }).selectOption('en');
  await expect(page.locator('.ai-toggle-btn')).toHaveAttribute('aria-label', 'Collapse AI assistant');
  await page.getByRole('combobox', { name: 'Language' }).selectOption('zh-CN');
  await expect(page.locator('.ai-sheet-close')).toBeVisible();
});

test('renders as a full-width bottom sheet in narrow viewports and keeps state across resizes', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator('.ai-panel')).not.toBeVisible();
  await page.locator('.ai-toggle-btn').click();
  await expect(page.locator('.ai-panel')).toBeVisible();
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
