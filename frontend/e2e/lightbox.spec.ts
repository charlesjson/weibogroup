import { expect, test, type Page } from 'playwright/test';
import { assertMountedWithoutErrors, installMockApi } from './support/mock-api';

async function mountImage(page: Page, width: number, height: number): Promise<void> {
  await installMockApi(page);
  await page.route('**/api/ui/assets/proxy?**', (route) =>
    route.fulfill({
      contentType: 'image/svg+xml',
      body: `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="#f5f5f5"/><text x="20" y="50" font-size="32">Image start</text><text x="20" y="${height - 40}" font-size="32">Image end</text></svg>`,
    }),
  );
  await assertMountedWithoutErrors(page, '/');
  await page.getByRole('button', { name: '测试图片', exact: true }).click();
  await expect(page.locator('.lightbox-img')).toBeVisible();
  await expect
    .poll(() => page.locator('.lightbox-img').evaluate((image: HTMLImageElement) => image.naturalHeight))
    .toBe(height);
}

async function expectCompleteImage(page: Page): Promise<void> {
  await expect(page.getByRole('button', { name: '适应窗口', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect
    .poll(() =>
      page.locator('.lightbox-img').evaluate((image: HTMLImageElement) => {
        const rect: DOMRect = image.getBoundingClientRect();
        const viewport: Element = image.closest('.lightbox-viewport')!;
        const bounds: DOMRect = viewport.getBoundingClientRect();
        return (
          rect.width > 0 &&
          rect.height > 0 &&
          rect.left >= bounds.left &&
          rect.right <= bounds.right &&
          rect.top >= bounds.top &&
          rect.bottom <= bounds.bottom &&
          viewport.scrollWidth <= viewport.clientWidth + 1 &&
          viewport.scrollHeight <= viewport.clientHeight + 1
        );
      }),
    )
    .toBe(true);
}

for (const viewport of [
  { width: 1280, height: 800 },
  { width: 390, height: 844 },
]) {
  test(`long images open completely and can switch to readable width at ${viewport.width}px`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize(viewport);
    await mountImage(page, 1200, 8000);
    const image: ReturnType<typeof page.locator> = page.locator('.lightbox-img');
    await expect(page.locator('#message-1001 .long-image-label')).toHaveText('长图');
    await expectCompleteImage(page);
    await page.getByRole('button', { name: '适应宽度', exact: true }).click();
    await expect
      .poll(() => image.evaluate((element) => element.getBoundingClientRect().width))
      .toBeGreaterThan(viewport.width * 0.75);
    const scroller: ReturnType<typeof page.locator> = page.locator('.lightbox-viewport');
    await expect
      .poll(() => scroller.evaluate((element) => element.scrollHeight > element.clientHeight * 2))
      .toBe(true);
    await scroller.evaluate((element) => {
      element.scrollTop = element.scrollHeight;
    });
    const bottomIsVisible: boolean = await image.evaluate((element) => {
      const imageBottom: number = element.getBoundingClientRect().bottom;
      const viewportBottom: number = element.closest('.lightbox-viewport')!.getBoundingClientRect().bottom;
      return imageBottom <= viewportBottom && imageBottom >= viewportBottom - 50;
    });
    expect(bottomIsVisible).toBe(true);
    await page.getByRole('button', { name: '适应窗口', exact: true }).click();
    await expectCompleteImage(page);
    await page.setViewportSize({ width: viewport.width, height: 500 });
    await expectCompleteImage(page);
    await page.setViewportSize(viewport);
    await page.getByRole('button', { name: '适应宽度', exact: true }).click();
    await expect
      .poll(() => image.evaluate((element) => element.getBoundingClientRect().width))
      .toBeGreaterThan(viewport.width * 0.75);
    await page.screenshot({ path: testInfo.outputPath(`long-image-${viewport.width}.png`) });
  });
}

test('wide images open completely and can use their height to scroll horizontally', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await mountImage(page, 8000, 1200);
  const image: ReturnType<typeof page.locator> = page.locator('.lightbox-img');
  await expect(page.locator('#message-1001 .long-image-label')).toHaveText('横向长图');
  await expectCompleteImage(page);
  await page.getByRole('button', { name: '适应高度', exact: true }).click();
  await expect
    .poll(() => image.evaluate((element) => element.getBoundingClientRect().height))
    .toBeGreaterThan(600);
  const scroller: ReturnType<typeof page.locator> = page.locator('.lightbox-viewport');
  await expect
    .poll(() => scroller.evaluate((element) => element.scrollWidth > element.clientWidth * 2))
    .toBe(true);
  await scroller.evaluate((element) => {
    element.scrollLeft = element.scrollWidth;
  });
  expect(
    await image.evaluate((element) => {
      const imageRight: number = element.getBoundingClientRect().right;
      const viewportRight: number = element.closest('.lightbox-viewport')!.getBoundingClientRect().right;
      return imageRight <= viewportRight && imageRight >= viewportRight - 50;
    }),
  ).toBe(true);
});

test('ordinary images support zoom, actual size and keyboard close without changing their proportions', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await mountImage(page, 1600, 900);
  const image: ReturnType<typeof page.locator> = page.locator('.lightbox-img');
  const initialWidth: number = await image.evaluate((element) => element.getBoundingClientRect().width);
  await page.getByRole('button', { name: '放大图片', exact: true }).click();
  await expect
    .poll(() => image.evaluate((element) => element.getBoundingClientRect().width))
    .toBeGreaterThan(initialWidth * 1.2);
  await page.getByRole('button', { name: '缩小图片', exact: true }).click();
  await expect
    .poll(() => image.evaluate((element) => element.getBoundingClientRect().width))
    .toBeCloseTo(initialWidth, 0);
  await page.getByRole('button', { name: '原始尺寸', exact: true }).click();
  await expect.poll(() => image.evaluate((element) => element.getBoundingClientRect().width)).toBe(1600);
  expect(
    await image.evaluate((element) => {
      const rect: DOMRect = element.getBoundingClientRect();
      return rect.width / rect.height;
    }),
  ).toBeCloseTo(1600 / 900, 2);
  await page.getByRole('button', { name: '适应窗口', exact: true }).click();
  await expect
    .poll(() => image.evaluate((element) => element.getBoundingClientRect().width))
    .toBeCloseTo(initialWidth, 0);
  await page.keyboard.press('+');
  await expect
    .poll(() => image.evaluate((element) => element.getBoundingClientRect().width))
    .toBeGreaterThan(initialWidth * 1.2);
  await page.keyboard.press('Escape');
  await expect(page.locator('.lightbox-overlay')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '测试图片', exact: true })).toBeFocused();
});

test('small images keep their natural size and reopening resets the previous zoom', async ({ page }) => {
  await mountImage(page, 200, 100);
  const image: ReturnType<typeof page.locator> = page.locator('.lightbox-img');
  await expect.poll(() => image.evaluate((element) => element.getBoundingClientRect().width)).toBe(200);
  await page.getByRole('button', { name: '放大图片', exact: true }).click();
  await expect.poll(() => image.evaluate((element) => element.getBoundingClientRect().width)).toBe(250);
  await page.getByRole('button', { name: '关闭', exact: true }).click();
  await page.getByRole('button', { name: '回复目标图片', exact: true }).click();
  await expect.poll(() => image.evaluate((element) => element.getBoundingClientRect().width)).toBe(200);
  await expect(page.locator('#message-1001 .long-image-label')).toHaveCount(0);
});
