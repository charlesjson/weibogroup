import { expect, test, type Page } from 'playwright/test';
import { assertMountedWithoutErrors, groups, installMockApi, messages } from './support/mock-api';

function pauseResponse() {
  let release!: () => void;
  const delayed = new Promise<void>((resolve) => (release = resolve));
  return { delayed, release };
}

async function installUnreadArchive(page: Page, latest = 160) {
  const api = await installMockApi(page);
  let read = 100;
  const saved: number[] = [];
  const row = (id: number) => ({
    ...messages[0],
    messageId: String(id),
    messageTime: id,
    assets: [],
    content: '归档消息 ' + id,
    accountId: 'acc-1',
    groupId: 'group-1',
  });
  const state = () => ({
    readMessageId: String(read),
    readMessageTime: read,
    unreadCount: latest - read,
    firstUnreadMessageId: read < latest ? String(read + 1) : null,
  });
  await page.route('**/api/ui/groups?*', (route) =>
    route.fulfill({
      json: {
        groups: [
          { ...groups[0], accountId: 'acc-1', ...state() },
          { ...groups[1], accountId: 'acc-1', unreadCount: 2, firstUnreadMessageId: '42' },
        ],
        nextCursor: null,
      },
    }),
  );
  await page.route('**/api/ui/messages/window?*', (route) => {
    const q = new URL(route.request().url()).searchParams;
    const after = q.get('afterMessageId');
    const start = after ? Number(after) + 1 : latest - 7;
    const count = Math.min(Number(q.get('limit')), Math.max(0, latest - start + 1));
    return route.fulfill({
      json: {
        messages: q.has('beforeMessageId') ? [] : Array.from({ length: count }, (_, i) => row(start + i)),
      },
    });
  });
  await page.route('**/api/ui/messages/context?*', (route) => {
    const id = Number(new URL(route.request().url()).searchParams.get('messageId'));
    return route.fulfill({
      json: { messages: Array.from({ length: 41 }, (_, i) => row(id - 10 + i)), targetMessageId: String(id) },
    });
  });
  await page.route('**/groups/group-1/read-position', (route) => {
    const id = Number(route.request().postDataJSON().messageId);
    read = Math.max(read, id);
    saved.push(id);
    return route.fulfill({ json: state() });
  });
  return { api, saved, read: () => read, append: (count: number) => (latest += count) };
}

test('keeps the saved read position on return, shows sidebar counts and locates the first unread across windows', async ({
  page,
}) => {
  const { api, saved, read, append } = await installUnreadArchive(page);
  await assertMountedWithoutErrors(page, '/');
  const badge = page.locator('.group-row').filter({ hasText: '产品群' }).locator('.unread-count');
  await expect(badge).toHaveText('60');
  await expect(page.getByRole('button', { name: '跳到第一条未读' })).toBeVisible();
  expect(saved).toEqual([]);
  api.sendWebSocketEvent({
    type: 'group-updated',
    accountId: 'acc-1',
    groupId: 'group-2',
    messageCount: 12,
    unreadCount: 3,
    firstUnreadMessageId: '42',
  });
  await expect(page.locator('.group-row').filter({ hasText: '闲聊群' }).locator('.unread-count')).toHaveText(
    '3',
  );
  await page.getByRole('button', { name: '跳到第一条未读' }).click();
  await expect(page.locator('#message-101')).toBeInViewport();
  await expect.poll(() => saved.length).toBeGreaterThan(0);
  expect(read()).toBeGreaterThanOrEqual(101);
  expect(read()).toBeLessThan(160);
  const firstOnReturn = read() + 1;
  const latest = append(3);
  await page.reload();
  await expect(badge).toHaveText(String(latest - read()));
  await page.getByRole('button', { name: '跳到第一条未读' }).click();
  await expect(page.locator('#message-' + firstOnReturn)).toBeInViewport();
});

test('keeps the last visible unread message in place when the next page arrives', async ({ page }) => {
  await installUnreadArchive(page, 400);
  let requests = 0;
  const { delayed, release } = pauseResponse();
  await page.route('**/messages/window?*afterMessageId=131&*', async (route) => {
    requests++;
    await delayed;
    await route.fallback();
  });
  await assertMountedWithoutErrors(page, '/');
  await page.getByRole('button', { name: '跳到第一条未读' }).click();
  await expect(page.locator('#message-101')).toBeInViewport();

  const scroller = page.locator('.messages');
  const remaining = () => scroller.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop);
  await scroller.hover();
  const halfScreen = await scroller.evaluate((el) => Math.floor(el.clientHeight / 2));
  await page.mouse.wheel(0, (await remaining()) - halfScreen);
  await expect.poll(() => requests).toBe(1);
  expect(await remaining()).toBeGreaterThan(80);
  await page.mouse.wheel(0, await remaining());
  await expect.poll(remaining).toBeLessThanOrEqual(1);
  const boundary = page.locator('#message-131');
  const top = () => boundary.evaluate((el) => el.getBoundingClientRect().top);
  const before = await top();
  release();
  await expect(page.locator('#message-211')).toBeAttached();
  expect(Math.abs((await top()) - before)).toBeLessThanOrEqual(1);
  expect(requests).toBe(1);
  await page.mouse.wheel(0, 100);
  await expect(page.locator('#message-132')).toBeInViewport();

  await page.mouse.wheel(0, await remaining());
  await expect(page.locator('#message-291')).toBeAttached();
  await expect(page.locator('#message-211')).toBeInViewport();
  await page.mouse.wheel(0, 100);
  await expect(page.locator('#message-212')).toBeInViewport();
  await page.getByRole('button', { name: '回到最新消息' }).click();
  await expect(page.locator('#message-400')).toBeInViewport();
});

test('keeps reading newer messages while an older page is in flight', async ({ page }) => {
  await installUnreadArchive(page, 400);
  const { delayed, release } = pauseResponse();
  let loadingOlder = false;
  await page.route('**/messages/window?*beforeMessageId=91&*', async (route) => {
    loadingOlder = true;
    await delayed;
    const previous = { ...messages[0], messageId: '90', messageTime: 90, assets: [] };
    await route.fulfill({ json: { messages: [previous] } });
  });
  await assertMountedWithoutErrors(page, '/');
  await page.getByRole('button', { name: '跳到第一条未读' }).click();
  await expect(page.locator('#message-101')).toBeInViewport();
  const scroller = page.locator('.messages');
  const height = await scroller.evaluate((el) => el.scrollHeight);
  await scroller.hover();
  await page.mouse.wheel(0, -height);
  await expect.poll(async () => {
    await page.mouse.wheel(0, -60);
    return loadingOlder;
  }).toBe(true);
  await page.mouse.wheel(0, height);
  await expect(page.locator('#message-211')).toBeAttached();
  try {
    await expect(page.locator('#message-131')).toBeInViewport();
    await page.mouse.wheel(0, 100);
    await expect(page.locator('#message-132')).toBeInViewport();
    const boundary = page.locator('#message-132');
    const top = () => boundary.evaluate((el) => el.getBoundingClientRect().top);
    const before = await top();
    release();
    await expect(page.locator('#message-90')).toBeAttached();
    expect(Math.abs((await top()) - before)).toBeLessThanOrEqual(1);
  } finally {
    release();
  }
});

test('jumps to the next unread in the viewport while the read receipt is still in flight', async ({ page }) => {
  await installUnreadArchive(page, 400);
  const { delayed, release } = pauseResponse();
  const receipts: number[] = [];
  await page.route('**/groups/group-1/read-position', async (route) => {
    receipts.push(Number(route.request().postDataJSON().messageId));
    await delayed;
    await route.fallback();
  });
  await assertMountedWithoutErrors(page, '/');
  const jump = page.getByRole('button', { name: '跳到第一条未读' });
  await jump.click();
  await expect(page.locator('#message-101')).toBeInViewport();
  await expect.poll(() => receipts.length).toBeGreaterThan(0);
  const scroller = page.locator('.messages');
  await scroller.hover();
  await page.mouse.wheel(0, 300);
  await expect(page.locator('#message-101')).not.toBeInViewport();
  const next = await scroller.evaluate((el) => {
    const bottom = el.getBoundingClientRect().bottom;
    const rows = [...el.querySelectorAll<HTMLElement>('.message-row')];
    return rows.find((row) => row.getBoundingClientRect().bottom > bottom + 1)?.querySelector('[id]')?.id;
  });
  expect(next).toBeTruthy();
  try {
    await jump.click();
    await expect(page.locator('#' + next)).toHaveClass(/message-highlight/);
    await expect(page.locator('#' + next)).toBeInViewport();
  } finally {
    release();
  }
});

test('uses the saved successor when the next unread is outside the loaded window', async ({ page }) => {
  await installUnreadArchive(page, 400);
  const { delayed, release } = pauseResponse();
  await page.route('**/messages/window?*afterMessageId=131&*', async (route) => {
    await delayed;
    await route.fallback();
  });
  await assertMountedWithoutErrors(page, '/');
  const jump = page.getByRole('button', { name: '跳到第一条未读' });
  await jump.click();
  await expect(page.locator('#message-101')).toBeInViewport();
  const scroller = page.locator('.messages');
  await scroller.hover();
  await page.mouse.wheel(0, await scroller.evaluate((el) => el.scrollHeight));
  await expect
    .poll(() => scroller.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop))
    .toBeLessThanOrEqual(1);
  try {
    await jump.click();
    await expect(page.locator('#message-132')).toHaveClass(/message-highlight/);
    await expect(page.locator('#message-132')).toBeInViewport();
  } finally {
    release();
  }
});

test('merges a live batch by ID and catches up after reconnect', async ({ page }) => {
  const api = await installMockApi(page);
  const row = (id: string) => ({
    ...messages[0],
    messageId: id,
    messageTime: Number(id),
    content: '实时 ' + id,
    assets: [],
  });
  let tail = ['101', '102'];
  const queries: string[] = [];
  await page.route('**/api/ui/messages/window?*', (route) => {
    const q = new URL(route.request().url()).searchParams;
    const after = q.get('afterMessageId') ?? '';
    queries.push(after);
    return route.fulfill({
      json: {
        messages: (q.has('beforeMessageId') ? [] : tail.filter((id) => Number(id) > Number(after))).map(row),
      },
    });
  });
  await assertMountedWithoutErrors(page, '/');
  await expect(page.locator('#message-102')).toBeInViewport();
  api.sendWebSocketEvent({ type: 'ready', live: true });
  await expect.poll(() => queries.filter((q) => q === '102').length).toBeGreaterThan(0);
  const count = queries.length;
  const livePage = Array.from({ length: 21 }, (_, i) => String(102 + i));
  const delta = {
    type: 'group-updated',
    accountId: 'acc-1',
    groupId: 'group-1',
    messageCount: 3,
    window: { previousMessageId: '101', messages: livePage.map(row) },
  };
  api.sendWebSocketEvent(delta);
  api.sendWebSocketEvent(delta);
  await expect(page.locator('#message-103')).toHaveCount(1);
  await expect(page.locator('#message-122')).toBeInViewport();
  expect(queries).toHaveLength(count);
  tail = ['101', ...livePage, '123'];
  api.sendWebSocketEvent({ type: 'ready', live: true });
  await expect(page.locator('#message-123')).toBeInViewport();
  expect(queries).toContain('122');
});

test('shows pushed AI progress and fetches the result on completion', async ({ page }) => {
  await installMockApi(page);
  // Keep the directory request in flight when the socket handshake completes.
  await page.route('**/api/ui/groups?*', async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 100));
    await route.fallback();
  });
  let push: ((event: object) => void) | undefined;
  await page.routeWebSocket(/\/ws(?:\?|$)/u, (socket) => {
    socket.send(JSON.stringify({ type: 'ready', live: true }));
    if (new URL(socket.url()).searchParams.has('jobs')) push = (event) => socket.send(JSON.stringify(event));
  });
  const job = {
    id: 'live-ai',
    accountId: 'acc-1',
    groupId: 'group-1',
    kind: 'summary',
    status: 'queued',
    processedChunks: 0,
    totalChunks: 4,
    messageCount: 8,
    sampledMessageCount: 8,
    usedMessageCount: 0,
    truncated: false,
    model: null,
    content: null,
  };
  let done = false,
    reads = 0;
  await page.route('**/api/ui/ai/context', (route) =>
    route.fulfill({
      json: {
        enabled: true,
        configured: true,
        groupName: '产品群',
        provider: 'custom',
        messageCount: 8,
        model: 'test',
      },
    }),
  );
  await page.route('**/api/ui/ai/summary', (route) => route.fulfill({ status: 202, json: job }));
  await page.route('**/api/ui/ai/jobs/live-ai', (route) => {
    reads++;
    return route.fulfill({
      json: done
        ? { ...job, status: 'succeeded', model: 'test', content: '实时总结结果' }
        : { ...job, status: 'running' },
    });
  });
  await assertMountedWithoutErrors(page, '/');
  await page.getByRole('button', { name: '生成时段总结' }).click();
  await expect.poll(() => Boolean(push)).toBe(true);
  await expect(page.getByText(/0 \/ 4/)).toBeVisible();
  const progress = {
    type: 'task-updated',
    task: 'ai',
    id: job.id,
    accountId: job.accountId,
    groupId: job.groupId,
    processedChunks: 2,
    totalChunks: 4,
  };
  push!({ ...progress, status: 'running' });
  await expect(page.getByText(/2 \/ 4/)).toBeVisible();
  const before = reads;
  done = true;
  push!({ ...progress, status: 'succeeded', processedChunks: 4 });
  await expect(page.getByText('实时总结结果')).toBeVisible();
  expect(reads).toBe(before + 1);
});

test('summarizes unread messages and marks only the frozen batch on request', async ({ page }) => {
  await installMockApi(page);
  const saved: string[] = [];
  const state = { readMessageId: null, readMessageTime: null, unreadCount: 3, firstUnreadMessageId: '901' };
  await page.route('**/api/ui/groups?*', (route) =>
    route.fulfill({
      json: {
        groups: [{ ...groups[0], accountId: 'acc-1', ...state }],
        nextCursor: null,
      },
    }),
  );
  const job = {
    id: 'unread-test',
    kind: 'summary',
    status: 'queued',
    messageCount: 3,
    sampledMessageCount: 3,
    usedMessageCount: 3,
    processedChunks: 1,
    totalChunks: 1,
    throughMessageId: '1002',
    truncated: false,
  };
  await page.route('**/groups/group-1/unread-summary', (route) => route.fulfill({ status: 202, json: job }));
  await page.route('**/api/ui/ai/unread-summaries/unread-test', (route) =>
    route.fulfill({
      json: { ...job, status: 'succeeded', model: 'test', content: '请核对上线时间 [1002]' },
    }),
  );
  await page.route('**/groups/group-1/read-position', (route) => {
    saved.push(route.request().postDataJSON().messageId);
    return route.fulfill({
      json: {
        ...state,
        readMessageId: '1002',
        readMessageTime: 2,
        unreadCount: 1,
        firstUnreadMessageId: '1003',
      },
    });
  });
  await assertMountedWithoutErrors(page, '/');
  await expect(page.locator('.group-row button')).toHaveCount(1);
  await page.getByRole('button', { name: '总结未读' }).click();
  await expect(page.locator('.ai-summary-result')).toContainText('未读总结');
  await expect(page.locator('.ai-summary-result a')).toHaveAttribute('href', /messageId=1002/);
  expect(saved).toEqual([]);
  await page.getByRole('button', { name: '将这批消息标为已读' }).click();
  await expect(page.locator('.unread-count')).toHaveText('1');
  expect(saved).toEqual(['1002']);
});
