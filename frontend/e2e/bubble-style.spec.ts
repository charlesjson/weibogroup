import { expect, test } from 'playwright/test';
import {
  assertMountedWithoutErrors,
  installMockApi,
  messages as fixtureMessages,
  type MockMessage,
} from './support/mock-api';

const selfMessage: MockMessage = {
  messageId: '1006',
  accountId: 'acc-1',
  groupId: 'group-1',
  groupName: '产品群',
  messageTime: 1_700_000_600,
  senderUid: '10001',
  senderName: '测试账号',
  content: '这是我发出的测试消息',
};

test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'light' });
  await page.setViewportSize({ width: 1440, height: 960 });
  await installMockApi(page);

  const combinedMessages: MockMessage[] = [
    ...fixtureMessages.map(({ rawJson: _rawJson, ...rest }) => rest),
    selfMessage,
  ];
  await page.route(/\/api\/ui\/messages(?:\/window)?(?:\?.*)?$/, (route) => {
    const url = new URL(route.request().url());
    if (url.pathname !== '/api/ui/messages' && url.pathname !== '/api/ui/messages/window') {
      return route.fallback();
    }
    return route.fulfill({
      json: { messages: combinedMessages, nextCursor: null, hasOlder: false, hasNewer: false },
    });
  });

  await assertMountedWithoutErrors(page, '/');
  await expect(page.locator('#message-1001 .message-content')).toBeVisible();
  await expect(page.locator('#message-1006.is-self .message-content')).toBeVisible();
});

test('opens popover with live preview, switches presets, and closes on Escape', async ({ page }) => {
  const trigger = page.getByTestId('bubble-style-trigger');
  const popover = page.getByTestId('bubble-style-popover');
  const resetBtn = page.getByTestId('bubble-style-reset');

  await expect(trigger).toBeVisible();
  await expect(popover).not.toBeVisible();

  await trigger.click();
  await expect(popover).toBeVisible();
  await expect(page.getByTestId('bubble-style-preview')).toBeVisible();
  await expect(resetBtn).toBeDisabled();

  // Switch to WeChat preset.
  await page.getByTestId('bubble-preset-wechat').click();
  await expect(resetBtn).toBeEnabled();

  const wechatVars = await page.evaluate(() => {
    const root = document.documentElement;
    const cs = getComputedStyle(root);
    return {
      preset: root.dataset.bubblePreset,
      outBg: cs.getPropertyValue('--bubble-out-bg').trim(),
      inBg: cs.getPropertyValue('--bubble-in-bg').trim(),
    };
  });
  expect(wechatVars.preset).toBe('wechat');
  expect(wechatVars.outBg).toBe('#95ec69');
  expect(wechatVars.inBg).toBe('#ffffff');
  await expect(page.locator('#message-1006.is-self .message-content')).toHaveCSS(
    'background-color',
    'rgb(149, 236, 105)',
  );

  // Switch to Minimal preset (borderless, zero shadow).
  await page.getByTestId('bubble-preset-minimal').click();
  const minimalVars = await page.evaluate(() => {
    const root = document.documentElement;
    const cs = getComputedStyle(root);
    return {
      preset: root.dataset.bubblePreset,
      border: root.dataset.bubbleBorder,
      shadow: cs.getPropertyValue('--bubble-shadow').trim(),
    };
  });
  expect(minimalVars.preset).toBe('minimal');
  expect(minimalVars.border).toBe('none');
  expect(minimalVars.shadow).toBe('none');

  // Escape closes popover cleanly.
  await page.keyboard.press('Escape');
  await expect(popover).not.toBeVisible();
});

test('switches alignment to all-left and aligns self bubbles with incoming bubbles', async ({ page }) => {
  const incomingBubble = page.locator('#message-1001 .message-content');
  const selfBubble = page.locator('#message-1006.is-self .message-content');

  // Default split mode: self bubble sits on the right side.
  const splitIncomingBox = await incomingBubble.boundingBox();
  const splitSelfBox = await selfBubble.boundingBox();
  expect(splitIncomingBox).not.toBeNull();
  expect(splitSelfBox).not.toBeNull();
  expect(splitSelfBox!.x).toBeGreaterThan(splitIncomingBox!.x + 100);

  // Switch to all-left mode.
  await page.getByTestId('bubble-style-trigger').click();
  await page.getByTestId('bubble-align-left').click();

  const alignAttr = await page.evaluate(() => document.documentElement.dataset.bubbleAlign);
  expect(alignAttr).toBe('left');

  const leftIncomingBox = await incomingBubble.boundingBox();
  const leftSelfBox = await selfBubble.boundingBox();
  expect(leftIncomingBox).not.toBeNull();
  expect(leftSelfBox).not.toBeNull();
  expect(Math.abs(leftSelfBox!.x - leftIncomingBox!.x)).toBeLessThanOrEqual(2);
});

test('persists custom colors with auto-contrast text across reload and resets cleanly', async ({ page }) => {
  await page.getByTestId('bubble-style-trigger').click();

  await page.getByTestId('bubble-custom-in-color').fill('#1e293b');
  await page.getByTestId('bubble-custom-out-color').fill('#fde68a');

  const customVars = await page.evaluate(() => {
    const cs = getComputedStyle(document.documentElement);
    return {
      inBg: cs.getPropertyValue('--bubble-in-bg').trim(),
      inText: cs.getPropertyValue('--bubble-in-text').trim(),
      outBg: cs.getPropertyValue('--bubble-out-bg').trim(),
      outText: cs.getPropertyValue('--bubble-out-text').trim(),
    };
  });
  expect(customVars.inBg).toBe('#1e293b');
  expect(customVars.inText).toBe('#f8fafc');
  expect(customVars.outBg).toBe('#fde68a');
  expect(customVars.outText).toBe('#111827');

  // Reload and confirm custom colors persist via localStorage at boot.
  await page.reload();
  await expect(page.locator('#message-1006.is-self .message-content')).toBeVisible();

  const persistedVars = await page.evaluate(() => {
    const cs = getComputedStyle(document.documentElement);
    return {
      inBg: cs.getPropertyValue('--bubble-in-bg').trim(),
      outBg: cs.getPropertyValue('--bubble-out-bg').trim(),
    };
  });
  expect(persistedVars.inBg).toBe('#1e293b');
  expect(persistedVars.outBg).toBe('#fde68a');

  // Reset restores defaults cleanly.
  await page.getByTestId('bubble-style-trigger').click();
  await page.getByTestId('bubble-style-reset').click();
  await expect(page.getByTestId('bubble-style-reset')).toBeDisabled();

  const resetVars = await page.evaluate(() => {
    const root = document.documentElement;
    const cs = getComputedStyle(root);
    return {
      preset: root.dataset.bubblePreset,
      align: root.dataset.bubbleAlign,
      inBg: cs.getPropertyValue('--bubble-in-bg').trim(),
      outBg: cs.getPropertyValue('--bubble-out-bg').trim(),
    };
  });
  expect(resetVars.preset).toBe('default');
  expect(resetVars.align).toBe('split');
  expect(resetVars.inBg).toBe('#f3f5f9');
  expect(resetVars.outBg).toBe('#eef2ff');
});

test('re-applies active preset palette immediately when switching between Light and Dark themes', async ({
  page,
}) => {
  await page.getByTestId('bubble-style-trigger').click();
  await page.getByTestId('bubble-preset-wechat').click();
  await expect(page.getByTestId('bubble-style-theme-pill')).toHaveText('浅色模式');
  await page.keyboard.press('Escape');

  // Cycle TopBar theme switcher until dark mode is active.
  const themeBtn = page.locator('header.topbar .theme-switcher');
  for (let i = 0; i < 3; i++) {
    const current = await page.evaluate(() => document.documentElement.dataset.theme ?? '');
    if (current === 'dark') break;
    await themeBtn.click();
  }
  await expect
    .poll(() => page.evaluate(() => document.documentElement.dataset.theme))
    .toBe('dark');

  const darkWechatOut = await page.evaluate(() =>
    getComputedStyle(document.documentElement).getPropertyValue('--bubble-out-bg').trim(),
  );
  expect(darkWechatOut).toBe('#2b7a3d');

  await page.getByTestId('bubble-style-trigger').click();
  await expect(page.getByTestId('bubble-style-theme-pill')).toHaveText('深色模式');
});
