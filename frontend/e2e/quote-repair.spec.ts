import { expect, test } from 'playwright/test';
import { assertMountedWithoutErrors, installMockApi, messages, type MockMessage } from './support/mock-api';

test('background quote repairs update already visible replies without a new message', async ({ page }) => {
  const api: Awaited<ReturnType<typeof installMockApi>> = await installMockApi(page);
  const rows: MockMessage[] = [
    messages[0],
    {
      ...messages[1],
      isRecalled: 0,
      content: '「source」\n- - - - - - - - - - - - - - -\nreply',
      quote: {
        text: 'reply',
        quotedContent: 'source',
        sender: '张三',
        nested: { text: 'source', sender: null, nested: null },
      },
    },
  ];
  await page.route('**/api/ui/messages/window?*', (route) => {
    const newer: boolean = new URL(route.request().url()).searchParams.has('afterMessageId');
    return route.fulfill({ json: { messages: newer ? [] : rows } });
  });
  let batchReads: number = 0;
  await page.route('**/api/ui/messages/batch', (route) => {
    batchReads++;
    expect(route.request().postDataJSON()).toEqual({
      keys: [{ accountId: 'acc-1', groupId: 'group-1', messageId: '1002' }],
      raw: false,
    });
    return route.fulfill({
      json: { messages: [{ ...rows[1], quote: { ...rows[1].quote, messageId: '1001' } }], missing: [] },
    });
  });
  await assertMountedWithoutErrors(page, '/');
  await expect(page.locator('#message-1002 .quote-block')).toHaveCount(1);
  await expect(page.locator('#message-1002 .quote-source')).toHaveCount(0);
  await page.locator('.composer textarea').fill('尚未发送');
  api.sendWebSocketEvent({
    type: 'group-updated',
    accountId: 'acc-1',
    groupId: 'group-1',
    source: 'quote-repair',
  });
  await expect(page.locator('#message-1002 .quote-source')).toHaveCount(1);
  expect(batchReads).toBe(1);
  await expect(page.locator('#message-1001')).toBeVisible();
  await expect(page.locator('.composer textarea')).toHaveValue('尚未发送');
});
