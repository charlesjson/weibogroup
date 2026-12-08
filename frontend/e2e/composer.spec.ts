import { expect, test } from 'playwright/test';
import { assertMountedWithoutErrors, installMockApi, messages, user } from './support/mock-api';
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

test('picks, drops, and pastes non-image files in group composer without leaking filename text', async ({
  page,
}) => {
  const api: Awaited<ReturnType<typeof installMockApi>> = await installMockApi(page);
  await assertMountedWithoutErrors(page, '/');
  const composer: ReturnType<typeof page.locator> = page.locator('.composer textarea');
  const filePath = `${messagesPath}/file` satisfies string;

  // 1. Pick a file via the generic file input and send it.
  await composer.fill('原有草稿');
  await page.locator('.composer input[type="file"]:not([accept])').setInputFiles({
    name: '会议纪要.pdf',
    mimeType: 'application/pdf',
    buffer: Buffer.from('%PDF-1.4 test'),
  });
  const filePreview = page.locator('.composer-file-preview');
  await expect(filePreview).toBeVisible();
  await expect(filePreview).toContainText('PDF');
  await expect(filePreview).toContainText('会议纪要.pdf');
  await expect(composer).toHaveValue('原有草稿');

  await filePreview.getByRole('button', { name: '发送文件' }).click();
  await expect.poll(() => api.requestsFor('POST', filePath).length).toBe(1);
  const firstBody = api.requestsFor('POST', filePath)[0]!.postDataBuffer()?.toString('utf8') ?? '';
  expect(firstBody).toContain('name="fileName"');
  expect(firstBody).toContain('会议纪要.pdf');
  expect(firstBody).toContain('%PDF-1.4 test');
  await expect(filePreview).toHaveCount(0);
  await expect(composer).toHaveValue('原有草稿');

  // 2. Paste a copied file that also carries text/plain filename in clipboardData.
  await composer.evaluate((el: HTMLTextAreaElement) => {
    const dt = new DataTransfer();
    dt.items.add('copied-notes.txt', 'text/plain');
    dt.items.add(new File(['hello copied file'], 'copied-notes.txt', { type: 'text/plain' }));
    const ev = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt });
    el.dispatchEvent(ev);
  });
  await expect(filePreview).toBeVisible();
  await expect(filePreview).toContainText('TXT');
  await expect(filePreview).toContainText('copied-notes.txt');
  await expect(composer).toHaveValue('原有草稿');

  // Pressing Enter sends text first, then the pasted file.
  await composer.press('Enter');
  await expect.poll(() => api.requestsFor('POST', messagesPath).length).toBe(1);
  await expect.poll(() => api.requestsFor('POST', filePath).length).toBe(2);
  await expect(filePreview).toHaveCount(0);
  await expect(composer).toHaveValue('');

  // 3. Pasting an empty (0-byte) file reports an error and does not attach or send.
  await composer.evaluate((el: HTMLTextAreaElement) => {
    const dt = new DataTransfer();
    dt.items.add(new File([], 'empty.bin', { type: 'application/octet-stream' }));
    const ev = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt });
    el.dispatchEvent(ev);
  });
  await expect(filePreview).toHaveCount(0);
  await expect(page.locator('.composer-status')).toContainText('不能发送空文件或文件夹');

  // 4. Drag-and-drop a generic file attaches preview.
  await page.locator('.composer').evaluate((el: HTMLElement) => {
    const dt = new DataTransfer();
    dt.items.add(new File(['zipdata'], 'archive.zip', { type: 'application/zip' }));
    const ev = new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt });
    el.dispatchEvent(ev);
  });
  await expect(filePreview).toBeVisible();
  await expect(filePreview).toContainText('ZIP');
  await expect(filePreview).toContainText('archive.zip');
  await filePreview.locator('.image-cancel').click();
  await expect(filePreview).toHaveCount(0);
});

test('pastes and picks files in direct message composer', async ({ page }) => {
  const api: Awaited<ReturnType<typeof installMockApi>> = await installMockApi(page);
  await assertMountedWithoutErrors(page, '/');
  await page.getByRole('tab', { name: '私信' }).click();
  await page.locator('.dm-button').filter({ hasText: '张三' }).click();

  const dmTextarea = page.locator('.dm-composer textarea');
  const dmFilePreview = page.locator('.dm-file-preview');
  const dmFilePath = '/api/ui/accounts/acc-1/direct-messages/file' satisfies string;

  await dmTextarea.fill('私信草稿');
  await dmTextarea.evaluate((el: HTMLTextAreaElement) => {
    const dt = new DataTransfer();
    dt.items.add('dm-doc.docx', 'text/plain');
    dt.items.add(new File(['dm-file-content'], 'dm-doc.docx', { type: 'application/octet-stream' }));
    const ev = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt });
    el.dispatchEvent(ev);
  });
  await expect(dmFilePreview).toBeVisible();
  await expect(dmFilePreview).toContainText('DOCX');
  await expect(dmFilePreview).toContainText('dm-doc.docx');
  await expect(dmTextarea).toHaveValue('私信草稿');

  await page.locator('.dm-send-btn').click();
  const dmTextPath = '/api/ui/accounts/acc-1/direct-messages' satisfies string;
  await expect.poll(() => api.requestsFor('POST', dmTextPath).length).toBe(1);
  await expect.poll(() => api.requestsFor('POST', dmFilePath).length).toBe(1);
  const dmBody = api.requestsFor('POST', dmFilePath)[0]!.postDataBuffer()?.toString('utf8') ?? '';
  expect(dmBody).toContain('name="uid"');
  expect(dmBody).toContain('80001');
  expect(dmBody).toContain('name="fileName"');
  expect(dmBody).toContain('dm-doc.docx');
  expect(dmBody).toContain('dm-file-content');
  await expect(dmFilePreview).toHaveCount(0);
});

test('supports DM recall, live refetch, message deletion, and MP4 video sending', async ({ page }) => {
  await page.addInitScript(() => {
    const origCreateElement = document.createElement.bind(document);
    document.createElement = ((tagName: string, options?: ElementCreationOptions) => {
      const el = origCreateElement(tagName, options);
      if (tagName.toLowerCase() === 'video') {
        Object.defineProperty(el, 'videoWidth', { get: () => 640 });
        Object.defineProperty(el, 'videoHeight', { get: () => 360 });
        Object.defineProperty(el, 'duration', { get: () => 12.5 });
        const desc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'src');
        Object.defineProperty(el, 'src', {
          set(value: string) {
            desc?.set?.call(this, value);
            setTimeout(() => {
              (el as HTMLVideoElement).onloadedmetadata?.(new Event('loadedmetadata'));
            }, 0);
          },
          get() {
            return desc?.get?.call(this) ?? '';
          },
        });
      }
      return el;
    }) as typeof document.createElement;
  });

  const api: Awaited<ReturnType<typeof installMockApi>> = await installMockApi(page);
  await assertMountedWithoutErrors(page, '/');
  await page.getByRole('tab', { name: '私信' }).click();
  await page.locator('.dm-button').filter({ hasText: '张三' }).click();

  // 1. Recall outgoing DM via context menu.
  const outgoingRow = page.locator('#dm-message-7002');
  await expect(outgoingRow).toBeVisible();
  await outgoingRow.click({ button: 'right' });
  await page.getByRole('menuitem', { name: '撤回私信' }).click();
  const recallPath = '/api/ui/accounts/acc-1/direct-messages/7002/recall' satisfies string;
  await expect.poll(() => api.requestsFor('POST', recallPath).length).toBe(1);
  await expect(outgoingRow.locator('.dm-recalled-badge')).toContainText('已撤回');

  // 2. Live refetch incoming DM via context menu.
  const incomingRow = page.locator('#dm-message-7001');
  await incomingRow.click({ button: 'right' });
  await page.getByRole('menuitem', { name: '从微博重新拉取' }).click();
  const dmFetchLivePath = '/api/ui/accounts/acc-1/direct-messages/fetch-live' satisfies string;
  await expect.poll(() => api.requestsFor('POST', dmFetchLivePath).length).toBe(1);
  expect(api.requestsFor('POST', dmFetchLivePath)[0].postDataJSON()).toEqual({ messageIds: ['7001'] });
  await expect(incomingRow).toContainText('实时拉取的私信 #7001');

  // 3. Delete DM via context menu + confirm dialog.
  await incomingRow.click({ button: 'right' });
  await page.getByRole('menuitem', { name: '删除私信' }).click();
  const confirmModal = page.getByRole('alertdialog', { name: '删除私信' });
  await expect(confirmModal).toBeVisible();
  await confirmModal.getByRole('button', { name: '删除' }).click();
  const destroyPath = '/api/ui/accounts/acc-1/direct-messages/7001/destroy' satisfies string;
  await expect.poll(() => api.requestsFor('POST', destroyPath).length).toBe(1);
  await expect(incomingRow).toHaveCount(0);

  // 4. Pick and send an MP4 video in DM composer.
  await page.locator('.dm-composer input[type="file"][accept="video/mp4,.mp4"]').setInputFiles({
    name: 'clip.mp4',
    mimeType: 'video/mp4',
    buffer: Buffer.from('00000018667479706d703432', 'hex'),
  });
  const dmVideoPreview = page.locator('.dm-video-preview');
  await expect(dmVideoPreview).toBeVisible();
  await expect(dmVideoPreview).toContainText('clip.mp4');
  await page.locator('.dm-send-btn').click();
  const dmVideoPath = '/api/ui/accounts/acc-1/direct-messages/video' satisfies string;
  await expect.poll(() => api.requestsFor('POST', dmVideoPath).length).toBe(1);
  const videoBody = api.requestsFor('POST', dmVideoPath)[0]!.postDataBuffer()?.toString('utf8') ?? '';
  expect(videoBody).toContain('name="uid"');
  expect(videoBody).toContain('80001');
  expect(videoBody).toContain('clip.mp4');
  await expect(dmVideoPreview).toHaveCount(0);
});

test('starts new DMs via bilateral friends & UID lookup, pins/mutes conversations, and runs unfollowed anti-spam cleanup', async ({
  page,
}) => {
  const api: Awaited<ReturnType<typeof installMockApi>> = await installMockApi(page);
  await assertMountedWithoutErrors(page, '/');

  // 1. New DM modal: bilateral friends + UID lookup.
  await page.getByRole('button', { name: '发起新私信' }).click();
  const newDmDialog = page.getByRole('dialog', { name: '发起新私信' });
  await expect(newDmDialog).toBeVisible();
  await expect(newDmDialog.getByRole('button', { name: /互关好友甲/ })).toBeVisible();
  await newDmDialog.locator('input').fill('999001');
  await newDmDialog.getByRole('button', { name: '查找微博用户' }).click();
  const lookupPath = '/api/ui/accounts/acc-1/weibo-users/lookup' satisfies string;
  await expect.poll(() => api.requestsFor('GET', lookupPath).length).toBe(1);
  const lookupCard = newDmDialog.locator('.new-dm-lookup-card');
  await expect(lookupCard).toContainText('微博用户_999001');
  await lookupCard.getByRole('button', { name: '打开私信会话' }).click();
  await expect(newDmDialog).toBeHidden();
  await expect(page.getByRole('heading', { name: '微博用户_999001' })).toBeVisible();

  // 2. Pin & mute a group via context menu.
  const chatGroupRow = page.locator('.group-row').filter({ hasText: '闲聊群' });
  await chatGroupRow.click({ button: 'right' });
  await page.getByRole('menuitem', { name: '置顶会话' }).click();
  const pinPath = '/api/ui/accounts/acc-1/conversations/pin' satisfies string;
  await expect.poll(() => api.requestsFor('POST', pinPath).length).toBe(1);
  expect(api.requestsFor('POST', pinPath)[0].postDataJSON()).toEqual({
    targetType: 'group',
    targetId: 'group-2',
    pinned: true,
  });
  await expect(chatGroupRow.locator('.pinned-badge')).toBeVisible();

  await chatGroupRow.click({ button: 'right' });
  await page.getByRole('menuitem', { name: '开启免打扰' }).click();
  const mutePath = '/api/ui/accounts/acc-1/groups/group-2/notification-setting' satisfies string;
  await expect.poll(() => api.requestsFor('POST', mutePath).length).toBe(1);
  expect(api.requestsFor('POST', mutePath)[0].postDataJSON()).toEqual({ muted: true });
  await expect(chatGroupRow.locator('.muted-badge')).toBeVisible();

  // 3. Per-DM block/unblock + unfollowed bulk block-all and destroy-all with confirmation.
  await page.getByRole('tab', { name: '私信' }).click();
  await page.locator('.dm-button').filter({ hasText: '张三' }).click();
  await page.locator('.dm-block-btn').click();
  const dmBlockPath = '/api/ui/accounts/acc-1/direct-messages/block' satisfies string;
  await expect.poll(() => api.requestsFor('POST', dmBlockPath).length).toBe(1);
  expect(api.requestsFor('POST', dmBlockPath)[0].postDataJSON()).toEqual({
    uids: ['80001'],
    blocked: true,
  });
  await expect(page.locator('.dm-blocked-pill')).toContainText('已屏蔽');
  await page.locator('.dm-block-btn').click();
  await expect.poll(() => api.requestsFor('POST', dmBlockPath).length).toBe(2);
  expect(api.requestsFor('POST', dmBlockPath)[1].postDataJSON()).toEqual({
    uids: ['80001'],
    blocked: false,
  });

  await page.locator('.dm-subfilter-btn').filter({ hasText: '未关注' }).click();
  await expect(page.locator('.dm-button').filter({ hasText: '陌生来信' })).toBeVisible();

  await page.locator('.dm-bulk-block').click();
  const blockConfirm = page.getByRole('alertdialog', { name: '屏蔽全部未关注人' });
  await expect(blockConfirm).toBeVisible();
  await blockConfirm.getByRole('button', { name: '确认' }).click();
  const blockAllPath = '/api/ui/accounts/acc-1/direct-messages/public/block-all' satisfies string;
  await expect.poll(() => api.requestsFor('POST', blockAllPath).length).toBe(1);
  expect(api.requestsFor('POST', blockAllPath)[0].postDataJSON()).toEqual({ blocked: true });
  await expect(page.locator('.dm-bulk-block')).toContainText('取消屏蔽未关注人');

  await page.locator('.dm-bulk-destroy').click();
  const destroyConfirm = page.getByRole('alertdialog', { name: '清空未关注人消息' });
  await expect(destroyConfirm).toBeVisible();
  await destroyConfirm.getByRole('button', { name: '删除' }).click();
  const destroyAllPath = '/api/ui/accounts/acc-1/direct-messages/public/destroy-all' satisfies string;
  await expect.poll(() => api.requestsFor('POST', destroyAllPath).length).toBe(1);
  await expect(page.locator('.dm-button').filter({ hasText: '陌生来信' })).toHaveCount(0);
});

test('resolves t.cn short URLs, live-refetches group messages & quotes, and syncs official emojis', async ({
  page,
}) => {
  const api: Awaited<ReturnType<typeof installMockApi>> = await installMockApi(page);
  await page.route('**/api/ui/messages/window?*', async (route) => {
    const updated = messages.map(({ rawJson: _rawJson, ...m }) =>
      m.messageId === '1001' ? { ...m, content: '查看短链 https://t.cn/A6Test01' } : m,
    );
    await route.fulfill({ json: { messages: updated } });
  });

  await assertMountedWithoutErrors(page, '/');

  // 1. Official emoji manifest is fetched on startup.
  await expect.poll(() => api.requestsFor('GET', '/api/ui/emojis/manifest').length).toBeGreaterThanOrEqual(1);

  // 2. Resolve t.cn short URL inline.
  const msg1001 = page.locator('#message-1001');
  const resolveBtn = msg1001.locator('.short-url-resolve-btn');
  await expect(resolveBtn).toBeVisible();
  await resolveBtn.click();
  const shortUrlPath = '/api/ui/accounts/acc-1/short-url/info' satisfies string;
  await expect.poll(() => api.requestsFor('GET', shortUrlPath).length).toBe(1);
  await expect(msg1001.locator('.short-url-resolved')).toContainText('微博官方长文标题');

  // 3. Live-refetch quoted original message & single/batch group messages.
  const fetchLivePath = '/api/ui/accounts/acc-1/groups/group-1/messages/fetch-live' satisfies string;
  const quoteRefetchBtn = page.locator('#message-1005 .quote-refetch').first();
  await expect(quoteRefetchBtn).toBeVisible();
  await quoteRefetchBtn.click();
  await expect.poll(() => api.requestsFor('POST', fetchLivePath).length).toBe(1);
  expect(api.requestsFor('POST', fetchLivePath)[0].postDataJSON()).toEqual({ messageIds: ['1001'] });
  await expect(page.locator('#message-1005 .quote-block').first()).toContainText('实时拉取的群消息 #1001');

  await msg1001.click({ button: 'right' });
  await page.getByRole('menuitem', { name: '从微博重新拉取' }).click();
  await expect.poll(() => api.requestsFor('POST', fetchLivePath).length).toBe(2);
  await expect(msg1001).toContainText('实时拉取的群消息 #1001');

  await msg1001.click({ button: 'right' });
  await page.getByRole('menuitem', { name: '多选消息' }).click();
  await page.getByRole('button', { name: '批量重新拉取' }).click();
  await expect.poll(() => api.requestsFor('POST', fetchLivePath).length).toBe(3);

  // 4. Sync official emojis from Composer emoji picker and insert the newly synced emoji.
  await page.locator('.composer .emoji-pick').click();
  const syncBtn = page.locator('.emoji-sync-btn');
  await expect(syncBtn).toBeVisible();
  await syncBtn.click();
  const emojiSyncPath = '/api/ui/accounts/acc-1/emojis/sync' satisfies string;
  await expect.poll(() => api.requestsFor('POST', emojiSyncPath).length).toBe(1);
  const newEmojiBtn = page.locator('.emoji-item[title="[测试新表情]"]');
  await expect(newEmojiBtn).toBeVisible();
  await newEmojiBtn.click();
  await expect(page.locator('.composer textarea')).toHaveValue('[测试新表情]');
});
