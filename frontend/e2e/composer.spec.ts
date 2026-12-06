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

test('sends text before image when pressing Enter with both text and image, and skips image if text fails', async ({
  page,
  context,
}) => {
  const api: Awaited<ReturnType<typeof installMockApi>> = await installMockApi(page);
  await assertMountedWithoutErrors(page, '/');
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const composer: ReturnType<typeof page.locator> = page.locator('.composer textarea');
  const preview: ReturnType<typeof page.locator> = page.locator('.composer-image-preview img');
  const imagePath: string = messagesPath + '/image';

  const pastePng = () =>
    page.evaluate(async () => {
      const canvas: HTMLCanvasElement = document.createElement('canvas');
      canvas.width = canvas.height = 2;
      canvas.getContext('2d')!.fillRect(0, 0, 2, 2);
      const blob = await new Promise<Blob>((resolve) => canvas.toBlob((png) => resolve(png!), 'image/png'));
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
    });

  let releaseText!: () => void;
  const textDeferred = new Promise<void>((resolve) => {
    releaseText = resolve;
  });
  let failNextText: boolean = false;
  let textPostCount: number = 0;
  await page.route(`**${messagesPath}`, async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    textPostCount += 1;
    if (failNextText) {
      failNextText = false;
      return route.fulfill({ status: 500, json: { error: 'text failed' } });
    }
    await textDeferred;
    return route.fallback();
  });

  await composer.fill('文字消息优先');
  await composer.focus();
  await pastePng();
  await composer.press('ControlOrMeta+v');
  await expect(preview).toBeVisible();

  await composer.press('Enter');
  await expect.poll(() => textPostCount).toBe(1);
  // While text POST is still in flight, image POST must not have started.
  expect(api.requestsFor('POST', imagePath)).toHaveLength(0);

  releaseText();
  await expect.poll(() => api.requestsFor('POST', messagesPath).length).toBe(1);
  await expect.poll(() => api.requestsFor('POST', imagePath).length).toBe(1);
  await expect(composer).toHaveValue('');
  await expect(preview).toHaveCount(0);

  // If text POST fails, image POST must not fire and both draft & preview stay intact.
  failNextText = true;
  await composer.fill('失败文本');
  await composer.focus();
  await pastePng();
  await composer.press('ControlOrMeta+v');
  await expect(preview).toBeVisible();

  await composer.press('Enter');
  await expect.poll(() => textPostCount).toBe(2);
  await expect(composer).toHaveValue('失败文本');
  await expect(preview).toBeVisible();
  expect(api.requestsFor('POST', imagePath)).toHaveLength(1);
});

test('sends quick attitude reactions (add & shift-cancel) and direct messages from message context menu', async ({
  page,
}) => {
  const api: Awaited<ReturnType<typeof installMockApi>> = await installMockApi(page);
  await assertMountedWithoutErrors(page, '/');

  const attitudePath = '/api/ui/accounts/acc-1/groups/group-1/messages/1001/attitude' satisfies string;
  const dmPath = '/api/ui/accounts/acc-1/direct-messages' satisfies string;

  // 1. Add reaction via quick reaction bar.
  await page.locator('#message-1001').click({ button: 'right' });
  const likeBtn: ReturnType<typeof page.getByRole> = page.getByRole('button', { name: /赞/ });
  await expect(likeBtn).toBeVisible();
  await likeBtn.click();
  await expect.poll(() => api.requestsFor('POST', attitudePath).length).toBe(1);
  expect(api.requestsFor('POST', attitudePath)[0].postDataJSON()).toEqual({
    attitude: '赞',
    type: 1,
  });

  // 2. Shift-click removes reaction (type: 2).
  await page.locator('#message-1001').click({ button: 'right' });
  await page.getByRole('button', { name: /赞/ }).click({ modifiers: ['Shift'] });
  await expect.poll(() => api.requestsFor('POST', attitudePath).length).toBe(2);
  expect(api.requestsFor('POST', attitudePath)[1].postDataJSON()).toEqual({
    attitude: '赞',
    type: 2,
  });

  // 3. Send direct message via context menu dialog.
  await page.locator('#message-1001').click({ button: 'right' });
  await page.getByRole('menuitem', { name: '发送私信' }).click();
  const dialog: ReturnType<typeof page.getByRole> = page.getByRole('dialog', { name: /私信 张三/ });
  await expect(dialog).toBeVisible();
  await dialog.locator('textarea').fill('你好私信');
  await dialog.getByRole('button', { name: '发送私信' }).click();
  await expect.poll(() => api.requestsFor('POST', dmPath).length).toBe(1);
  expect(api.requestsFor('POST', dmPath)[0].postDataJSON()).toEqual({
    uid: '80001',
    content: '你好私信',
  });
  await expect(dialog).toBeHidden();

  // 4. Context menu opens sender's Weibo profile in a new tab.
  await page.evaluate(() => {
    const calls: unknown[][] = [];
    (window as unknown as { __openCalls?: unknown[][] }).__openCalls = calls;
    window.open = ((...args: unknown[]) => {
      calls.push(args);
      return null;
    }) as typeof window.open;
  });
  await page.locator('#message-1001').click({ button: 'right' });
  const profileItem = page.getByRole('menuitem', { name: '查看用户主页' });
  await expect(profileItem).toBeVisible();
  await profileItem.click();
  const opened = await page.evaluate(
    () => (window as unknown as { __openCalls?: unknown[][] }).__openCalls ?? [],
  );
  expect(opened).toEqual([['https://weibo.com/u/80001', '_blank', 'noopener,noreferrer']]);
});

test('supports hover FAB reaction, 1v1 DM bubbles + composer, theme toggle, and Ctrl+K command palette', async ({
  page,
}) => {
  const api: Awaited<ReturnType<typeof installMockApi>> = await installMockApi(page);
  await assertMountedWithoutErrors(page, '/');

  // 1. Hover Floating Action Bar quick reaction.
  const msg1001 = page.locator('#message-1001');
  await msg1001.hover();
  const fabBtn = msg1001.locator('.message-fab .fab-btn').first();
  await expect(fabBtn).toBeVisible();
  await fabBtn.click();
  const attitudePath = '/api/ui/accounts/acc-1/groups/group-1/messages/1001/attitude' satisfies string;
  await expect.poll(() => api.requestsFor('POST', attitudePath).length).toBe(1);
  expect(api.requestsFor('POST', attitudePath)[0].postDataJSON()).toEqual({ attitude: '赞', type: 1 });

  // 2. Toggle Light -> Dark theme.
  const themeBtn = page.locator('.topbar .theme-switcher');
  await themeBtn.click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await themeBtn.click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');

  // 3. Switch to DM tab, test unfollowed filter, and inspect left/right bubbles + send message from DM composer.
  await page.getByRole('tab', { name: '私信' }).click();
  await expect(page.locator('.dm-button').filter({ hasText: '陌生来信' })).toBeVisible();
  await page.locator('.dm-subfilter-btn').filter({ hasText: '未关注' }).click();
  await expect(page.locator('.dm-button').filter({ hasText: '张三' })).toHaveCount(0);
  await page.locator('.dm-button').filter({ hasText: '陌生来信' }).click();
  await expect(page.locator('.dm-unfollowed-pill')).toContainText('未关注人消息');
  await page.locator('.dm-subfilter-btn').filter({ hasText: '全部' }).click();
  await page.locator('.dm-button').filter({ hasText: '张三' }).click();
  await expect(page.locator('.dm-bubble.in')).toContainText('你好呀，这条是私信');
  await expect(page.locator('.dm-bubble.out')).toContainText('收到，右侧气泡回复');
  const dmTextarea = page.locator('.dm-composer textarea');
  await dmTextarea.fill('在DM对话区回复一条');
  await dmTextarea.press('Enter');
  const dmPath = '/api/ui/accounts/acc-1/direct-messages' satisfies string;
  await expect.poll(() => api.requestsFor('POST', dmPath).length).toBe(1);
  expect(api.requestsFor('POST', dmPath)[0].postDataJSON()).toEqual({
    uid: '80001',
    content: '在DM对话区回复一条',
  });

  // 4. Ctrl+K opens Command Palette and switches back to a group.
  await page.keyboard.press('ControlOrMeta+k');
  const cmdkDialog = page.getByRole('dialog', { name: '快速切换与命令面板' });
  await expect(cmdkDialog).toBeVisible();
  await cmdkDialog.locator('input').fill('闲聊群');
  await cmdkDialog.getByRole('button', { name: /闲聊群/ }).click();
  await expect(cmdkDialog).toBeHidden();
  await expect(page.getByRole('heading', { name: '闲聊群' })).toBeVisible();
});
