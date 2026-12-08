import { expect, test } from 'playwright/test';
import { assertMountedWithoutErrors, installMockApi } from './support/mock-api';
import { createOutbox } from '../src/composables/useOutbox';
import type { Message } from '../src/types';
import type { Locator } from 'playwright';

test('shows a send before the response, preserves a new draft and reconciles by ID', async ({ page }) => {
  const api: Awaited<ReturnType<typeof installMockApi>> = await installMockApi(page);
  await assertMountedWithoutErrors(page, '/');
  let accept!: () => void;
  const accepted = new Promise<void>((resolve) => {
    accept = resolve;
  });
  let stored: boolean = false;
  const record: Message = await page.evaluate(async () => {
    const data: { messages: Message[] } = await (
      await fetch('/api/ui/messages/window?accountId=acc-1&groupId=group-1')
    ).json();
    return { ...data.messages[0], messageId: '9999', content: '即时发送测试', quote: null };
  });
  await page.route('**/api/ui/accounts/acc-1/groups/group-1/messages', async (route) => {
    await accepted;
    await route.fulfill({ json: { ok: true, event: { newestMessageId: '9999' } } });
  });
  await page.route('**/api/ui/messages/batch', (route) =>
    route.fulfill({
      json: {
        messages: stored ? [record] : [],
        missing: stored ? [] : [{ accountId: 'acc-1', groupId: 'group-1', messageId: '9999' }],
      },
    }),
  );
  await page.route('**/api/ui/messages/window?*', async (route) => {
    if (stored) await route.fulfill({ json: { messages: [record] } });
    else await route.fallback();
  });
  const composer: ReturnType<typeof page.locator> = page.locator('.composer textarea');
  await composer.fill('即时发送测试');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  const local: Locator = page.locator('.message').filter({ hasText: '即时发送测试' });
  await expect(local).toHaveCount(1);
  await expect(local.locator('.delivery-status')).toHaveAttribute('data-state', 'sending');
  await composer.fill('下一条尚未发送的草稿');
  accept();
  await expect(local.locator('.delivery-status')).toHaveAttribute('data-state', 'sent');
  await expect(composer).toHaveValue('下一条尚未发送的草稿');
  stored = true;
  api.sendWebSocketEvent({ type: 'group-updated', accountId: 'acc-1', groupId: 'group-1' });
  await expect(page.locator('#message-9999')).toBeVisible();
  await expect(local).toHaveCount(1);
  await expect(local.locator('.delivery-status')).toHaveCount(0);
  const cursors: (string | null)[] = api
    .requestsFor('GET', '/api/ui/messages/window')
    .map((r) => new URL(r.url()).searchParams.get('afterMessageId'));
  expect(cursors.some((c) => c?.startsWith('local-'))).toBe(false);
});

test('keeps failed messages visible and retries only on explicit action', async ({ page }) => {
  await installMockApi(page);
  await assertMountedWithoutErrors(page, '/');
  let calls: number = 0;
  const requestKeys: string[] = [];
  await page.route('**/api/ui/accounts/acc-1/groups/group-1/messages', (route) => {
    calls++;
    requestKeys.push(route.request().headers()['idempotency-key']);
    return route.fulfill(
      calls === 1
        ? { status: 429, json: { error: 'limited' } }
        : { json: { ok: true, event: { newestMessageId: '9998' } } },
    );
  });
  await page.locator('.composer textarea').fill('失败后保留');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  const local: Locator = page.locator('.message').filter({ hasText: '失败后保留' });
  await expect(local.locator('.delivery-status')).toHaveAttribute('data-state', 'failed');
  expect(calls).toBe(1);
  await local.getByRole('button', { name: '重试', exact: true }).click();
  await expect(local.locator('.delivery-status')).toHaveAttribute('data-state', 'sent');
  expect(calls).toBe(2);
  expect(requestKeys[0]).toMatch(/^local-/);
  expect(requestKeys[1]).toBe(requestKeys[0]);
  await expect(local).toHaveCount(1);
});

test('uncertain delivery is retained and identical text is never used for deduplication', async () => {
  const outbox: ReturnType<typeof createOutbox> = createOutbox(() => undefined);
  const draft: { accountId: string; groupId: string; groupName: string; content: string } = {
    accountId: 'a',
    groupId: 'g',
    groupName: 'group',
    content: 'same text',
  };
  await expect(
    outbox.send(draft, async () => {
      throw new Error('network lost');
    }),
  ).rejects.toThrow();
  expect(outbox.entries[0]?.delivery?.state).toBe('unknown');
  await outbox.send(draft, async () => ({ event: { newestMessageId: '1' } }));
  await outbox.send(draft, async () => ({ event: { newestMessageId: '2' } }));
  outbox.reconcile([{ ...outbox.entries[1]!, messageId: '1', accountId: 'other' }]);
  expect(outbox.entries).toHaveLength(3);
  outbox.reconcile([{ ...outbox.entries[1]!, messageId: '1' }]);
  expect(outbox.entries).toHaveLength(2);
  expect(outbox.entries[1]?.confirmedMessageId).toBe('2');
  outbox.dispose();
  expect(outbox.entries).toHaveLength(0);
});

test('a synchronization event before the send receipt still reconciles exactly once', async () => {
  const outbox: ReturnType<typeof createOutbox> = createOutbox(() => undefined);
  let accept!: (value: { event: { newestMessageId: string } }) => void;
  const pending: Promise<void> = outbox.send(
    { accountId: 'a', groupId: 'g', groupName: 'g', content: 'hello' },
    () =>
      new Promise((resolve) => {
        accept = resolve;
      }),
  );
  const record: Message = { ...outbox.entries[0]!, messageId: '3' };
  outbox.reconcile([record]);
  expect(outbox.entries).toHaveLength(1);
  accept({ event: { newestMessageId: '3' } });
  await pending;
  outbox.reconcile([record]);
  expect(outbox.entries).toHaveLength(0);
});

test('media previews appear during upload and are released on reconciliation', async () => {
  for (const kind of ['image', 'video', 'file'] as const) {
    const outbox: ReturnType<typeof createOutbox> = createOutbox(() => undefined);
    let accept!: (receipt: { event: { newestMessageId: string } }) => void;
    const pending: Promise<void> = outbox.send(
      {
        accountId: 'a',
        groupId: 'g',
        groupName: 'g',
        content: '',
        kind,
        file: new Blob(['preview'], {
          type: kind === 'image' ? 'image/png' : kind === 'video' ? 'video/mp4' : 'application/pdf',
        }),
        fileName: kind === 'file' ? 'preview.pdf' : 'preview',
      },
      () =>
        new Promise((resolve) => {
          accept = resolve;
        }),
    );
    const entry: NonNullable<(typeof outbox.entries)[number]> = outbox.entries[0]!;
    expect(entry.localPreview?.url).toMatch(/^blob:/);
    expect(entry.delivery?.state).toBe('sending');
    accept({ event: { newestMessageId: '10' } });
    await pending;
    const record: Message = { ...entry, messageId: '10', content: 'server text' };
    outbox.hydrate([record]);
    expect(entry.messageId).toMatch(/^local-/);
    expect(entry.content).toBe('server text');
    expect(entry.localPreview).toBeUndefined();
    outbox.reconcile([record]);
    expect(outbox.entries).toHaveLength(0);
  }
});

test('a send completed after switching groups stays in the original group', async ({ page }) => {
  await installMockApi(page);
  await assertMountedWithoutErrors(page, '/');
  let accept!: () => void;
  const gate = new Promise<void>((resolve) => {
    accept = resolve;
  });
  await page.route('**/api/ui/accounts/acc-1/groups/group-1/messages', async (route) => {
    await gate;
    await route.fulfill({ json: { ok: true, event: { newestMessageId: '9988' } } });
  });
  await page.locator('.composer textarea').fill('原群消息');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.locator('.delivery-status')).toHaveAttribute('data-state', 'sending');
  await page.locator('.group-column .group-button').nth(1).click();
  await page.locator('.composer textarea').fill('另一个群的新草稿');
  accept();
  await expect(page.locator('.delivery-status')).toHaveCount(0);
  await expect(page.locator('.composer textarea')).toHaveValue('另一个群的新草稿');
  await page.locator('.group-column .group-button').first().click();
  await expect(page.locator('.delivery-status')).toHaveAttribute('data-state', 'sent');
});

test('rejection of a retry does not decide the original unknown delivery', async () => {
  const { HttpError } = await import('../src/utils/api');
  for (const error of [
    new HttpError(503, 'LEGACY_KEYED_SEND_UNAVAILABLE', 'legacy unavailable'),
    new HttpError(401, 'AUTHENTICATION_REQUIRED', 'changed credentials'),
    new HttpError(409, 'SEND_REQUEST_CONFLICT', 'payload changed'),
  ]) {
    const outbox = createOutbox(() => undefined);
    let calls = 0;
    const keys: string[] = [];
    await expect(
      outbox.send({ accountId: 'a', groupId: 'g', groupName: 'g', content: 'unknown' }, async (key) => {
        keys.push(key);
        if (calls++ === 0) throw new Error('lost response');
        throw error;
      }),
    ).rejects.toThrow();
    outbox.entries[0]!.delivery!.retry();
    await expect.poll(() => calls).toBe(2);
    expect(outbox.entries[0]!.delivery!.state).toBe('unknown');
    expect(keys[1]).toBe(keys[0]);
    outbox.dispose();
  }
});
