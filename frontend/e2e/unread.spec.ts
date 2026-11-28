import { expect, test } from 'playwright/test';
import { assertMountedWithoutErrors, groups, installMockApi, messages } from './support/mock-api';

test('keeps the saved read position on return, shows sidebar counts and locates the first unread across windows', async ({
  page,
}) => {
  const api = await installMockApi(page);
  let read = 100,
    latest = 160;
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
    return route.fulfill({
      json: {
        messages: q.has('beforeMessageId')
          ? []
          : Array.from({ length: Math.max(0, latest - start + 1) }, (_, i) => row(start + i)),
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
  expect(read).toBeGreaterThanOrEqual(101);
  expect(read).toBeLessThan(latest);
  const firstOnReturn = read + 1;
  latest += 3;
  await page.reload();
  await expect(badge).toHaveText(String(latest - read));
  await page.getByRole('button', { name: '跳到第一条未读' }).click();
  await expect(page.locator('#message-' + firstOnReturn)).toBeInViewport();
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
  api.sendWebSocketEvent({ type: 'ready', live: true });
  await expect.poll(() => queries.filter((q) => q === '102').length).toBeGreaterThan(0);
  const count = queries.length;
  const delta = {
    type: 'group-updated',
    accountId: 'acc-1',
    groupId: 'group-1',
    messageCount: 3,
    window: { previousMessageId: '101', messages: ['102', '103'].map(row) },
  };
  api.sendWebSocketEvent(delta);
  api.sendWebSocketEvent(delta);
  await expect(page.locator('#message-103')).toHaveCount(1);
  expect(queries).toHaveLength(count);
  tail = ['101', '102', '103', '104'];
  api.sendWebSocketEvent({ type: 'ready', live: true });
  await expect(page.locator('#message-104')).toBeVisible();
  expect(queries).toContain('103');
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
