import { expect, test, type Page } from 'playwright/test';
import {
  assertMountedWithoutErrors,
  groups,
  installMockApi,
  messages,
  type MockMessage,
} from './support/mock-api';
import type { GroupReadState } from '../src/api/wire';
import type { Locator } from 'playwright';

function pauseResponse() {
  let release!: () => void;
  const delayed = new Promise<void>((resolve) => (release = resolve));
  return { delayed, release };
}

async function installUnreadArchive(page: Page, latest = 160) {
  const api: Awaited<ReturnType<typeof installMockApi>> = await installMockApi(page);
  let read: number = 100;
  const saved: number[] = [];
  const row = (id: number): MockMessage => ({
    ...messages[0],
    messageId: String(id),
    messageTime: id,
    assets: [],
    content: '归档消息 ' + id,
    accountId: 'acc-1',
    groupId: 'group-1',
  });
  const state: () => GroupReadState = () => ({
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
    const q: URLSearchParams = new URL(route.request().url()).searchParams;
    const after: string | null = q.get('afterMessageId');
    const start: number = after ? Number(after) + 1 : latest - 7;
    const count: number = Math.min(Number(q.get('limit')), Math.max(0, latest - start + 1));
    return route.fulfill({
      json: {
        messages: q.has('beforeMessageId') ? [] : Array.from({ length: count }, (_, i) => row(start + i)),
      },
    });
  });
  await page.route('**/api/ui/messages/context?*', (route) => {
    const id: number = Number(new URL(route.request().url()).searchParams.get('messageId'));
    return route.fulfill({
      json: { messages: Array.from({ length: 41 }, (_, i) => row(id - 10 + i)), targetMessageId: String(id) },
    });
  });
  await page.route('**/groups/group-1/read-position', (route) => {
    const id: number = Number(route.request().postDataJSON().messageId);
    read = Math.max(read, id);
    saved.push(id);
    return route.fulfill({ json: state() });
  });
  return { api, saved, read: () => read, append: (count: number) => (latest += count) };
}

test('keeps the saved read position on return, shows sidebar counts and locates the first unread across windows', async ({
  page,
}) => {
  const { api, saved, read, append }: Awaited<ReturnType<typeof installUnreadArchive>> =
    await installUnreadArchive(page);
  await assertMountedWithoutErrors(page, '/');
  const badge: Locator = page.locator('.group-row').filter({ hasText: '产品群' }).locator('.unread-count');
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
  const firstOnReturn: number = read() + 1;
  const latest: number = append(3);
  await page.reload();
  await expect(badge).toHaveText(String(latest - read()));
  await page.getByRole('button', { name: '跳到第一条未读' }).click();
  await expect(page.locator('#message-' + firstOnReturn)).toBeInViewport();
});

test('reading a special follow removes exactly that message from both unread badges and survives reload', async ({
  page,
}) => {
  const { saved } = await installUnreadArchive(page, 400);
  const unread = [105, 111, 390].map((id) => ({
    messageId: String(id),
    messageTime: id,
    senderUid: '123',
    senderName: '特别关注成员',
    alias: '',
    contentPreview: `特别关注消息 ${id}`,
  }));
  await page.route('**/groups/group-1/special-follows/unread', (route) =>
    route.fulfill({ json: { messages: unread, count: unread.length, followUids: ['123'] } }),
  );
  await page.route('**/api/ui/special-follows/unread-summary?*', (route) =>
    route.fulfill({
      json: { followUids: ['123'], byGroup: { 'group-1': { accountId: 'acc-1', count: unread.length } } },
    }),
  );
  await page.route('**/groups/group-1/special-follows/read', (route) => {
    const { messageId } = route.request().postDataJSON();
    const index = unread.findIndex((message) => message.messageId === messageId);
    if (index >= 0) unread.splice(index, 1);
    return route.fulfill({ json: { ok: true } });
  });
  let missingTarget = false;
  await page.route('**/api/ui/messages/context?*messageId=390', (route) =>
    missingTarget ? route.fulfill({ json: { messages: [] } }) : route.fallback(),
  );

  await assertMountedWithoutErrors(page, '/');
  const badge = page.locator('.special-follow-btn');
  const sidebar = page.locator('.group-row').filter({ hasText: '产品群' }).locator('.special-follow-count');
  const menu = page.locator('.special-follow-toggle');
  await expect(badge).toContainText('(3)');
  await menu.click();
  await page.getByRole('button', { name: /特别关注消息 111/ }).click();
  await expect(page.locator('#message-111')).toBeInViewport();
  await expect(badge).toContainText('(2)');
  await expect(sidebar).toContainText('2');
  expect(unread.map((message) => message.messageId)).toEqual(['105', '390']);
  expect(saved).toEqual([]);

  await page.reload();
  await expect(badge).toContainText('(2)');
  await badge.click();
  await expect(page.locator('#message-105')).toBeInViewport();
  await expect(badge).toContainText('(1)');
  expect(unread.map((message) => message.messageId)).toEqual(['390']);

  missingTarget = true;
  await badge.click();
  await expect(page.locator('.history-hint')).toBeVisible();
  await expect(badge).toContainText('(1)');
  expect(unread.map((message) => message.messageId)).toEqual(['390']);
  missingTarget = false;
  await badge.click();
  await expect(page.locator('#message-390')).toBeInViewport();
  await expect(badge).toHaveCount(0);
  await expect(sidebar).toHaveCount(0);
  expect(saved).toEqual([]);
});

test('keeps the last visible unread message in place when the next page arrives', async ({ page }) => {
  await installUnreadArchive(page, 400);
  let requests: number = 0;
  const { delayed, release }: ReturnType<typeof pauseResponse> = pauseResponse();
  await page.route('**/messages/window?*afterMessageId=131&*', async (route) => {
    requests++;
    await delayed;
    await route.fallback();
  });
  await assertMountedWithoutErrors(page, '/');
  await page.getByRole('button', { name: '跳到第一条未读' }).click();
  await expect(page.locator('#message-101')).toBeInViewport();

  const scroller: ReturnType<typeof page.locator> = page.locator('.messages');
  const remaining = (): Promise<number> =>
    scroller.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop);
  await scroller.hover();
  const halfScreen: number = await scroller.evaluate((el) => Math.floor(el.clientHeight / 2));
  await page.mouse.wheel(0, (await remaining()) - halfScreen);
  await expect.poll(() => requests).toBe(1);
  expect(await remaining()).toBeGreaterThan(80);
  await page.mouse.wheel(0, await remaining());
  await expect.poll(remaining).toBeLessThanOrEqual(1);
  const boundary: ReturnType<typeof page.locator> = page.locator('#message-131');
  const top = (): Promise<number> => boundary.evaluate((el) => el.getBoundingClientRect().top);
  const before: number = await top();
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
  const { delayed, release }: ReturnType<typeof pauseResponse> = pauseResponse();
  let loadingOlder: boolean = false;
  await page.route('**/messages/window?*beforeMessageId=91&*', async (route) => {
    loadingOlder = true;
    await delayed;
    const previous: MockMessage = { ...messages[0], messageId: '90', messageTime: 90, assets: [] };
    await route.fulfill({ json: { messages: [previous] } });
  });
  await assertMountedWithoutErrors(page, '/');
  await page.getByRole('button', { name: '跳到第一条未读' }).click();
  await expect(page.locator('#message-101')).toBeInViewport();
  const scroller: ReturnType<typeof page.locator> = page.locator('.messages');
  const height: number = await scroller.evaluate((el) => el.scrollHeight);
  await scroller.hover();
  await page.mouse.wheel(0, -height);
  await expect
    .poll(async () => {
      await page.mouse.wheel(0, -60);
      return loadingOlder;
    })
    .toBe(true);
  await page.mouse.wheel(0, height);
  await expect(page.locator('#message-211')).toBeAttached();
  try {
    await expect(page.locator('#message-131')).toBeInViewport();
    await page.mouse.wheel(0, 100);
    await expect(page.locator('#message-132')).toBeInViewport();
    const boundary: ReturnType<typeof page.locator> = page.locator('#message-132');
    const top = (): Promise<number> => boundary.evaluate((el) => el.getBoundingClientRect().top);
    const before: number = await top();
    release();
    await expect(page.locator('#message-90')).toBeAttached();
    expect(Math.abs((await top()) - before)).toBeLessThanOrEqual(1);
  } finally {
    release();
  }
});

test('jumps to the next unread in the viewport while the read receipt is still in flight', async ({
  page,
}) => {
  await installUnreadArchive(page, 400);
  const { delayed, release }: ReturnType<typeof pauseResponse> = pauseResponse();
  const receipts: number[] = [];
  await page.route('**/groups/group-1/read-position', async (route) => {
    receipts.push(Number(route.request().postDataJSON().messageId));
    await delayed;
    await route.fallback();
  });
  await assertMountedWithoutErrors(page, '/');
  const jump: ReturnType<typeof page.getByRole> = page.getByRole('button', { name: '跳到第一条未读' });
  await jump.click();
  await expect(page.locator('#message-101')).toBeInViewport();
  await expect.poll(() => receipts.length).toBeGreaterThan(0);
  const scroller: ReturnType<typeof page.locator> = page.locator('.messages');
  await scroller.hover();
  await page.mouse.wheel(0, 300);
  await expect(page.locator('#message-101')).not.toBeInViewport();
  const next: string | undefined = await scroller.evaluate((el) => {
    const bottom: number = el.getBoundingClientRect().bottom;
    const rows: HTMLElement[] = [...el.querySelectorAll<HTMLElement>('.message-row')];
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
  const { delayed, release }: ReturnType<typeof pauseResponse> = pauseResponse();
  await page.route('**/messages/window?*afterMessageId=131&*', async (route) => {
    await delayed;
    await route.fallback();
  });
  await assertMountedWithoutErrors(page, '/');
  const jump: ReturnType<typeof page.getByRole> = page.getByRole('button', { name: '跳到第一条未读' });
  await jump.click();
  await expect(page.locator('#message-101')).toBeInViewport();
  const scroller: ReturnType<typeof page.locator> = page.locator('.messages');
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
  const api: Awaited<ReturnType<typeof installMockApi>> = await installMockApi(page);
  const row = (id: string): MockMessage => ({
    ...messages[0],
    messageId: id,
    messageTime: Number(id),
    content: '实时 ' + id,
    assets: [],
  });
  let tail: string[] = ['101', '102'];
  const queries: string[] = [];
  await page.route('**/api/ui/messages/window?*', (route) => {
    const q: URLSearchParams = new URL(route.request().url()).searchParams;
    const after: string = q.get('afterMessageId') ?? '';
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
  const count: number = queries.length;
  const livePage: string[] = Array.from({ length: 21 }, (_, i) => String(102 + i));
  const delta = {
    type: 'group-updated',
    accountId: 'acc-1',
    groupId: 'group-1',
    messageCount: 3,
    window: { previousMessageId: '101', messages: livePage.map(row) },
  } satisfies {
    type: string;
    accountId: string;
    groupId: string;
    messageCount: number;
    window: { previousMessageId: string; messages: typeof messages };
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
  const job: {
    id: string;
    accountId: string;
    groupId: string;
    kind: string;
    status: string;
    processedChunks: number;
    totalChunks: number;
    messageCount: number;
    sampledMessageCount: number;
    usedMessageCount: number;
    truncated: boolean;
    model: null;
    content: null;
  } = {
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
  let done: boolean = false,
    reads: number = 0;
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
  await page.locator('.ai-toggle-btn').click();
  await page.getByRole('button', { name: '生成时段总结' }).click();
  await expect.poll(() => Boolean(push)).toBe(true);
  await expect(page.getByText(/0 \/ 4/)).toBeVisible();
  const progress: {
    type: string;
    task: string;
    id: string;
    accountId: string;
    groupId: string;
    processedChunks: number;
    totalChunks: number;
  } = {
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
  const before: number = reads;
  done = true;
  push!({ ...progress, status: 'succeeded', processedChunks: 4 });
  await expect(page.getByText('实时总结结果')).toBeVisible();
  expect(reads).toBe(before + 1);
});

test('summarizes unread messages and marks only the frozen batch on request', async ({ page }) => {
  await installMockApi(page);
  const saved: string[] = [];
  const state: {
    readMessageId: null;
    readMessageTime: null;
    unreadCount: number;
    firstUnreadMessageId: string;
  } = { readMessageId: null, readMessageTime: null, unreadCount: 3, firstUnreadMessageId: '901' };
  await page.route('**/api/ui/groups?*', (route) =>
    route.fulfill({
      json: {
        groups: [{ ...groups[0], accountId: 'acc-1', ...state }],
        nextCursor: null,
      },
    }),
  );
  const job: {
    id: string;
    kind: string;
    status: string;
    messageCount: number;
    sampledMessageCount: number;
    usedMessageCount: number;
    processedChunks: number;
    totalChunks: number;
    throughMessageId: string;
    truncated: boolean;
  } = {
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
  await expect(page.locator('.group-row .group-button')).toHaveCount(1);
  await page.getByRole('button', { name: '总结未读' }).click();
  await expect(page.locator('.ai-summary-result')).toContainText('未读总结');
  await expect(page.locator('.ai-summary-result a')).toHaveAttribute('href', /messageId=1002/);
  expect(saved).toEqual([]);
  await page.getByRole('button', { name: '将这批消息标为已读' }).click();
  await expect(page.locator('.group-row .unread-count')).toHaveText('1');
  expect(saved).toEqual(['1002']);
});

test('marks active and background groups as read in one click', async ({ page }) => {
  await installUnreadArchive(page);
  const readAllRequests: string[] = [];
  await page.route('**/groups/*/read-all', (route) => {
    const match = /\/groups\/([^/]+)\/read-all/.exec(route.request().url());
    if (match) readAllRequests.push(match[1]);
    return route.fulfill({
      json: {
        readMessageId: '160',
        readMessageTime: 160,
        unreadCount: 0,
        firstUnreadMessageId: null,
      },
    });
  });

  await assertMountedWithoutErrors(page, '/');
  const activeRow: Locator = page.locator('.group-row').filter({ hasText: '产品群' });
  const otherRow: Locator = page.locator('.group-row').filter({ hasText: '闲聊群' });
  await expect(activeRow.locator('.unread-count')).toHaveText('60');
  await expect(otherRow.locator('.unread-count')).toHaveText('2');

  const topMarkReadBtn = page.locator('.topbar .mark-read-btn');
  await expect(topMarkReadBtn).toBeVisible();
  await topMarkReadBtn.click();

  await expect.poll(() => readAllRequests).toEqual(['group-1']);
  await expect(activeRow.locator('.unread-count')).toHaveCount(0);
  await expect(topMarkReadBtn).toHaveCount(0);
  await expect(page.getByRole('button', { name: '跳到第一条未读' })).toHaveCount(0);

  await otherRow.click({ button: 'right' });
  await page.getByRole('menuitem', { name: '一键已读' }).click();
  await expect.poll(() => readAllRequests).toEqual(['group-1', 'group-2']);
  await expect(otherRow.locator('.unread-count')).toHaveCount(0);
});
