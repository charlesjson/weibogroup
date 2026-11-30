import { expect, test, type Page } from 'playwright/test';
import { installMockApi, assertMountedWithoutErrors } from './support/mock-api';
import { TAB_PATHS } from '../src/admin/navigation';

const widths: number[] = [1982, 1440, 1280, 1180, 1024, 961, 960, 768, 390, 1440];

async function overflow(page: Page): Promise<string[]> {
  return page.evaluate(() =>
    Array.from(document.querySelectorAll<HTMLElement>('body *'))
      .filter((el) => {
        const rect: DOMRect = el.getBoundingClientRect();
        if (!rect.width || !rect.height || getComputedStyle(el).visibility === 'hidden') return false;
        if (el.closest('.drawer-slot:not(.drawer-open)') && innerWidth <= 960) return false;
        if (el.closest('.admin-sidebar:not(.sidebar-open)') && innerWidth <= 960) return false;
        if (rect.right <= innerWidth + 1 && rect.left >= -1) return false;
        // Tables and other intentionally scrollable regions may be wider internally.
        for (let parent: HTMLElement | null = el.parentElement; parent; parent = parent.parentElement) {
          const css: CSSStyleDeclaration = getComputedStyle(parent);
          if (
            parent !== document.body &&
            parent !== document.documentElement &&
            ['auto', 'scroll'].includes(css.overflowX) &&
            parent.clientWidth < parent.scrollWidth
          )
            return false;
        }
        return true;
      })
      .map((el) => `${el.tagName}.${el.className}`)
      .slice(0, 12),
  );
}

for (const [tab, path] of Object.entries(TAB_PATHS)) {
  test(`admin ${tab} fits after resizing`, async ({ page }) => {
    await installMockApi(page);
    await page.route('**/api/admin/llm-settings', (route) =>
      route.fulfill({
        json: {
          enabled: true,
          provider: 'custom',
          protocol: 'chat-completions',
          baseUrl: 'https://provider.test/v1',
          model: 'test-model',
          profiles: {
            custom: {
              baseUrl: 'https://provider.test/v1',
              model: 'test-model',
              protocol: 'chat-completions',
              apiKeyConfigured: true,
              apiKeyHint: 'test',
            },
          },
          savedProfiles: [
            {
              id: 'profile-1',
              name: '测试配置',
              provider: 'custom',
              protocol: 'chat-completions',
              baseUrl: 'https://provider.test/v1',
              model: 'test-model',
              apiKeyConfigured: true,
              apiKeyHint: 'test',
              isActive: true,
            },
          ],
        },
      }),
    );
    await assertMountedWithoutErrors(page, '/admin.html');
    await page.locator(`[role="tab"][href="${path}"]`).click();
    await page.waitForLoadState('networkidle');
    if (tab === 'llmSettings') await page.locator('.profile-edit').click();
    for (const width of widths) {
      await page.setViewportSize({ width, height: 1000 });
      await expect.poll(() => overflow(page), { message: `${tab} at ${width}px` }).toEqual([]);
    }
  });
}

test('viewer toolbar fits after resizing', async ({ page }) => {
  await installMockApi(page);
  await assertMountedWithoutErrors(page, '/');
  for (const width of widths) {
    await page.setViewportSize({ width, height: 1000 });
    await expect.poll(() => overflow(page), { message: `viewer at ${width}px` }).toEqual([]);
  }
});

test('account and member dialogs fit after resizing', async ({ page }) => {
  await installMockApi(page);
  await assertMountedWithoutErrors(page, '/admin.html');
  await page.getByRole('button', { name: '查看成员' }).click();
  await page.locator('.member-row').first().click();
  for (const width of [1440, 768, 390, 1440]) {
    await page.setViewportSize({ width, height: 1000 });
    await expect.poll(() => overflow(page)).toEqual([]);
  }
  await page.getByRole('button', { name: '关闭', exact: true }).click();
  await page.locator('.add-account-btn').click();
  for (const width of [1440, 768, 390, 1440]) {
    await page.setViewportSize({ width, height: 1000 });
    await expect.poll(() => overflow(page)).toEqual([]);
  }
});

test('viewer drawers and AI sheet fit in narrow windows', async ({ page }) => {
  await installMockApi(page);
  await assertMountedWithoutErrors(page, '/');
  for (const width of [960, 768, 390]) {
    await page.setViewportSize({ width, height: 1000 });
    for (const button of await page.locator('.mobile-nav-btn').all()) {
      await button.click();
      await expect(page.locator('.drawer-open')).toBeVisible();
      await expect.poll(() => overflow(page)).toEqual([]);
      await page.locator('.drawer-backdrop').click({ position: { x: width - 5, y: 200 } });
    }
    await page.locator('.ai-toggle-btn').click();
    await expect(page.locator('.ai-slot.ai-open')).toBeVisible();
    await expect.poll(() => overflow(page)).toEqual([]);
    await page.locator('.ai-sheet-close').click();
  }
});
