import { expect, test } from 'playwright/test';
import { installMockApi, messages } from './support/mock-api';

const pixel: Buffer<ArrayBuffer> = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64');

test('retries a failed image, shows loading, and restores its preview without opening the lightbox', async ({
  page,
}) => {
  await installMockApi(page);
  await page.route(
    (url) => ['/api/ui/messages', '/api/ui/messages/window'].includes(url.pathname),
    (route) =>
      route.fulfill({
        json: {
          messages: [
            {
              ...messages[0],
              senderName: 'BottledVortex',
              content: '分享图片',
              assets: [{ assetType: 'fid', assetKey: 'image-fid', title: '分享图片.jpg' }],
            },
          ],
          nextCursor: null,
        },
      }),
  );
  let release: (() => void) | undefined;
  let requests: number = 0;
  const retryPending = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/api/ui/assets/proxy?*', async (route) => {
    if (new URL(route.request().url()).searchParams.get('avatar') === '1') {
      return route.fulfill({ contentType: 'image/gif', body: pixel });
    }
    requests++;
    if (requests === 1) return route.fulfill({ status: 404, body: 'unavailable' });
    expect(new URL(route.request().url()).searchParams.has('refresh')).toBe(true);
    await retryPending;
    return route.fulfill({ contentType: 'image/gif', body: pixel });
  });
  await page.goto('/');
  const message: ReturnType<typeof page.locator> = page.locator('#message-1001');
  await expect(message.locator('.asset-missing')).toContainText('图片已过期或不可用');
  const retry: ReturnType<typeof message.getByRole> = message.getByRole('button', {
    name: '重新加载',
    exact: true,
  });
  await retry.click();
  await expect(retry).toBeDisabled();
  await expect(message.locator('.asset-missing')).toContainText('正在加载图片');
  await expect(page.locator('.lightbox-overlay')).toHaveCount(0);
  expect(requests).toBe(2);
  release!();
  await expect(message.locator('.asset-missing')).toHaveCount(0);
  await expect(message.locator('.asset-image')).toBeVisible();
  await message.getByRole('button', { name: '分享图片.jpg', exact: true }).click();
  await expect(page.locator('.lightbox-overlay')).toBeVisible();
});

test('keeps retry available after another failure and changes the request URL for each attempt', async ({
  page,
}) => {
  await installMockApi(page);
  const requestUrls: string[] = [];
  await page.route('**/api/ui/assets/proxy?*', (route) => {
    if (new URL(route.request().url()).searchParams.get('avatar') === '1') {
      return route.fulfill({ contentType: 'image/gif', body: pixel });
    }
    requestUrls.push(route.request().url());
    return route.fulfill({ status: 404, body: 'unavailable' });
  });
  await page.goto('/');
  const message: ReturnType<typeof page.locator> = page.locator('#message-1001');
  const retry: ReturnType<typeof message.getByRole> = message.getByRole('button', {
    name: '重新加载',
    exact: true,
  });
  for (let attempt: number = 0; attempt < 2; attempt++) {
    await expect(retry).toBeEnabled();
    const count: number = requestUrls.length;
    await retry.press('Enter');
    await expect.poll(() => requestUrls.length).toBeGreaterThan(count);
    await expect(retry).toBeEnabled();
    await expect(message.locator('.asset-missing')).toContainText('图片已过期或不可用');
    await expect(page.locator('.lightbox-overlay')).toHaveCount(0);
  }
  const retries: string[] = requestUrls.filter((url) => new URL(url).searchParams.has('refresh'));
  expect(retries).toHaveLength(2);
  expect(new Set(retries).size).toBe(2);
});
