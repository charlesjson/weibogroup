import { expect, test } from 'playwright/test';
import { assertMountedWithoutErrors, installMockApi, user } from './support/mock-api';
import type { Request as PlaywrightRequest } from 'playwright';

const messagesPath = '/api/ui/accounts/acc-1/groups/group-1/messages' satisfies string;

test('inserts mentions by UID and from a message menu without losing surrounding text', async ({ page }) => {
  const api: Awaited<ReturnType<typeof installMockApi>> = await installMockApi(page);
  await assertMountedWithoutErrors(page, '/');
  const composer: ReturnType<typeof page.locator> = page.locator('.composer textarea');
  const list: ReturnType<typeof page.getByRole> = page.getByRole('listbox', { name: '选择要提及的群成员' });

  await composer.fill('发到 mail@example.com');
  await expect(list).toBeHidden();
  await composer.fill('请看 后文');
  await composer.press('Home');
  await composer.press('ArrowRight');
  await composer.press('ArrowRight');
  await composer.press('ArrowRight');
  await page.keyboard.insertText('@800');
  await expect(list.getByRole('option')).toContainText('张三');
  const lookup: PlaywrightRequest = api
    .requestsFor('GET', '/api/ui/accounts/acc-1/groups/group-1/members')
    .at(-1)!;
  expect(new URL(lookup.url()).searchParams.get('q')).toBe('800');

  // Enter used to confirm an IME candidate must leave the mention and draft alone.
  await composer.dispatchEvent('keydown', { key: 'Enter', isComposing: true });
  await expect(composer).toHaveValue('请看 @800后文');
  await composer.press('Enter');
  await expect(composer).toHaveValue('请看 @张三 后文');
  expect(api.requestsFor('POST', messagesPath)).toHaveLength(0);
  await page.locator('#message-1001').click({ button: 'right' });
  await page.getByRole('menuitem', { name: '提及 @张三' }).click();
  await expect(composer).toBeFocused();
  await expect(composer).toHaveValue('请看 @张三 @张三 后文');
  await composer.press('Enter');
  await expect.poll(() => api.requestsFor('POST', messagesPath).length).toBe(1);
  expect(api.requestsFor('POST', messagesPath)[0].postDataJSON()).toEqual({
    content: '请看 @张三 @张三 后文',
  });
});

test('discards a delayed member lookup after switching groups', async ({ page }) => {
  await installMockApi(page);
  const oldLookup = '**/group-1/members?*' satisfies string;
  let release!: () => void;
  const delayed = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(oldLookup, async (route) => {
    await delayed;
    await route.fulfill({ json: { members: [user], total: 1 } });
  });
  await page.route('**/group-2/members?*', (route) =>
    route.fulfill({ json: { members: [{ ...user, screenName: '本群成员' }], total: 1 } }),
  );
  await assertMountedWithoutErrors(page, '/');
  const composer: ReturnType<typeof page.locator> = page.locator('.composer textarea');
  const started: ReturnType<typeof page.waitForRequest> = page.waitForRequest(oldLookup);
  await composer.fill('你好@张');
  await started;
  await page.locator('.group-row').filter({ hasText: '闲聊群' }).click();
  release();
  await composer.fill('@');
  const option: ReturnType<typeof page.getByRole> = page.getByRole('option', { name: /本群成员/ });
  await expect(option).toBeVisible();
  await expect(page.getByRole('option', { name: /张三/ })).toHaveCount(0);
  await option.click();
  await expect(composer).toHaveValue('@本群成员 ');
});

test('pastes an image from the clipboard, preserves the draft, and sends the preview', async ({
  page,
  context,
}) => {
  const api: Awaited<ReturnType<typeof installMockApi>> = await installMockApi(page);
  await assertMountedWithoutErrors(page, '/');
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const composer: ReturnType<typeof page.locator> = page.locator('.composer textarea');
  await composer.focus();
  await page.evaluate(() => navigator.clipboard.writeText('保留草稿'));
  await composer.press('ControlOrMeta+v');
  await expect(composer).toHaveValue('保留草稿');

  // Generate a real PNG and exercise the browser's own image paste event.
  await page.evaluate(async () => {
    const canvas: HTMLCanvasElement = document.createElement('canvas');
    canvas.width = canvas.height = 2;
    canvas.getContext('2d')!.fillRect(0, 0, 2, 2);
    const blob = await new Promise<Blob>((resolve) => canvas.toBlob((png) => resolve(png!), 'image/png'));
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
  });
  await composer.press('ControlOrMeta+v');
  const preview: ReturnType<typeof page.locator> = page.locator('.composer-image-preview img');
  await expect(preview).toBeVisible();
  await expect.poll(() => preview.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(2);
  await expect(composer).toHaveValue('保留草稿');
  const expectedBase64: string = await preview.evaluate(async (img: HTMLImageElement) => {
    const bytes: Uint8Array<ArrayBuffer> = new Uint8Array(await (await fetch(img.src)).arrayBuffer());
    return btoa(String.fromCharCode(...bytes));
  });
  const path: string = messagesPath + '/image';
  expect(api.requestsFor('POST', path)).toHaveLength(0);
  await page.getByRole('button', { name: '发送图片' }).click();
  await expect.poll(() => api.requestsFor('POST', path).length).toBe(1);
  expect(api.requestsFor('POST', path)[0].postDataJSON()).toEqual({
    fileName: expect.stringMatching(/\.png$/i),
    image: expectedBase64,
  });
  await expect(preview).toHaveCount(0);
  await expect(composer).toHaveValue('保留草稿');
  expect(api.requestsFor('POST', messagesPath)).toHaveLength(0);

  await composer.fill('');
  await composer.press('ControlOrMeta+v');
  await expect(preview).toBeVisible();
  await composer.press('Enter');
  await expect.poll(() => api.requestsFor('POST', path).length).toBe(2);
  await expect(preview).toHaveCount(0);
});
