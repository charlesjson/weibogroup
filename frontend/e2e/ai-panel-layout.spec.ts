import { expect, test, type Page } from 'playwright/test';
import { assertMountedWithoutErrors, installMockApi, type MockApi } from './support/mock-api';

async function panelWidth(page: Page): Promise<number> {
  return page.locator('.ai-slot').evaluate((element) => element.getBoundingClientRect().width);
}

let mockApi: MockApi;

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 1000 });
  mockApi = await installMockApi(page);
  await page.route('**/api/ui/ai/context', (route) =>
    route.fulfill({
      json: {
        enabled: true,
        configured: true,
        provider: 'custom',
        baseUrl: 'https://provider.test/v1',
        model: 'test-model',
        groupName: '产品群',
        from: '2026-10-11',
        to: '2026-10-11',
        messageCount: 5,
        sampledMessageCount: 5,
        truncated: false,
        openGapCount: 0,
      },
    }),
  );
  await page.route('**/api/ui/ai/ask', (route) =>
    route.fulfill({
      status: 202,
      json: {
        id: 'ai-ask-cached-job',
        reused: false,
        kind: 'ask',
        status: 'succeeded',
        question: '刚才讨论了什么？',
        messageCount: 5,
        sampledMessageCount: 5,
        processedChunks: 1,
        totalChunks: 1,
        usedMessageCount: 5,
        truncated: false,
        model: 'test-model',
        content: '大家主要确认了服务运行正常。',
        error: null,
      },
    }),
  );
  await assertMountedWithoutErrors(page, '/');
});

test('opens as a centered popup modal, closes on Escape, and caches content before refresh', async ({
  page,
}) => {
  // Popup starts closed so the message column has full width by default.
  await expect(page.locator('.ai-panel')).not.toBeVisible();
  await expect(page.locator('.ai-toggle-btn')).toHaveAttribute('aria-expanded', 'false');

  // Open AI popup modal.
  await page.locator('.ai-toggle-btn').click();
  await expect(page.locator('.ai-slot.ai-open')).toBeVisible();
  await expect(page.locator('.ai-panel')).toBeVisible();

  // Ask a question and also type a draft.
  await page.locator('#ai-question').fill('刚才讨论了什么？');
  await page.getByRole('button', { name: '提问' }).click();
  await expect(page.getByText('大家主要确认了服务运行正常。')).toBeVisible();
  await page.locator('#ai-question').fill('保留这段提问草稿');

  // Pressing Escape inside the textarea closes the popup cleanly.
  await page.locator('#ai-question').press('Escape');
  await expect(page.locator('.ai-panel')).not.toBeVisible();

  // Reopening preserves both the answer and draft.
  await page.locator('.ai-toggle-btn').click();
  await expect(page.locator('.ai-panel')).toBeVisible();
  await expect(page.getByText('大家主要确认了服务运行正常。')).toBeVisible();
  await expect(page.locator('#ai-question')).toHaveValue('保留这段提问草稿');

  // Switching to another group and back before reload preserves cached AI content.
  await page.locator('.ai-sheet-close').click();
  await page.getByRole('button', { name: /闲聊群/ }).click();
  await page.getByRole('button', { name: /产品群/ }).click();
  await page.locator('.ai-toggle-btn').click();
  await expect(page.getByText('大家主要确认了服务运行正常。')).toBeVisible();
  await expect(page.locator('#ai-question')).toHaveValue('保留这段提问草稿');

  // Clicking the backdrop also closes the modal.
  await page.locator('.ai-modal-backdrop').click({ position: { x: 10, y: 10 } });
  await expect(page.locator('.ai-panel')).not.toBeVisible();

  // Reloading clears the in-memory session cache and starts closed.
  await page.reload();
  await expect(page.locator('.ai-panel')).not.toBeVisible();
  await page.locator('.ai-toggle-btn').click();
  await expect(page.locator('#ai-question')).toHaveValue('');
  await expect(page.getByText('大家主要确认了服务运行正常。')).toHaveCount(0);
});

test('localizes modal controls cleanly', async ({ page }) => {
  await page.locator('.ai-toggle-btn').click();
  await expect(page.locator('.ai-panel')).toBeVisible();
  await page.getByRole('combobox', { name: '语言' }).selectOption('en');
  await expect(page.locator('.ai-toggle-btn')).toHaveAttribute('aria-label', 'Collapse AI assistant');
  await page.getByRole('combobox', { name: 'Language' }).selectOption('zh-CN');
  await expect(page.locator('.ai-sheet-close')).toBeVisible();
});

test('renders as a full-width bottom sheet in narrow viewports and keeps state across resizes', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator('.ai-panel')).not.toBeVisible();
  await page.locator('.ai-toggle-btn').click();
  await expect(page.locator('.ai-panel')).toBeVisible();
  await expect(page.locator('.ai-sheet-close')).toBeVisible();
  expect(await panelWidth(page)).toBe(390);
  await page.locator('#ai-question').fill('手机端提问草稿');
  await page.locator('.ai-sheet-close').click();
  await expect(page.locator('.ai-panel')).not.toBeVisible();
  await page.locator('.ai-toggle-btn').click();
  await expect(page.locator('#ai-question')).toHaveValue('手机端提问草稿');
  await page.keyboard.press('Escape');
  await expect(page.locator('.ai-panel')).not.toBeVisible();
  await page.setViewportSize({ width: 1600, height: 1000 });
  await expect(page.locator('.ai-panel')).not.toBeVisible();
  await page.locator('.ai-toggle-btn').click();
  await expect(page.locator('#ai-question')).toHaveValue('手机端提问草稿');
});

test('supports model switching, dynamic thinking effort, params popover, and collapsible thinking trace', async ({
  page,
}) => {
  const askPayloads: Array<Record<string, unknown>> = [];

  await page.unroute('**/api/ui/ai/context');
  await page.route('**/api/ui/ai/context', (route) =>
    route.fulfill({
      json: {
        enabled: true,
        configured: true,
        provider: 'deepseek',
        baseUrl: 'https://api.deepseek.com',
        model: 'deepseek-reasoner',
        activeProfileId: 'prof-ds',
        groupName: '产品群',
        from: '2026-10-11',
        to: '2026-10-11',
        messageCount: 12,
        sampledMessageCount: 12,
        truncated: false,
        openGapCount: 0,
        availableModels: [
          {
            profileId: 'prof-ds',
            profileName: 'DeepSeek 官方',
            provider: 'deepseek',
            templateId: 'deepseek',
            modelId: 'deepseek-reasoner',
            modelName: 'DeepSeek R1',
            protocol: 'chat-completions',
            supportsReasoning: true,
            reasoningWireMode: 'deepseek_thinking',
            reasoningEfforts: ['off', 'low', 'medium', 'high', 'max'],
            defaultReasoningEffort: 'high',
            supportsVision: false,
            contextWindow: 128000,
            isDefault: true,
          },
          {
            profileId: 'prof-qwen',
            profileName: '通义千问',
            provider: 'qwen',
            templateId: 'qwen',
            modelId: 'qwen3-235b',
            modelName: 'Qwen3 235B',
            protocol: 'chat-completions',
            supportsReasoning: true,
            reasoningWireMode: 'qwen_thinking',
            reasoningEfforts: ['off', 'high'],
            defaultReasoningEffort: 'off',
            supportsVision: true,
            contextWindow: 131072,
            isDefault: false,
          },
          {
            profileId: 'prof-openai',
            profileName: 'OpenAI',
            provider: 'openai',
            templateId: 'openai',
            modelId: 'gpt-4o-mini',
            modelName: 'GPT-4o mini',
            protocol: 'responses',
            supportsReasoning: false,
            reasoningWireMode: 'none',
            reasoningEfforts: [],
            defaultReasoningEffort: null,
            supportsVision: true,
            contextWindow: 128000,
            isDefault: false,
          },
        ],
      },
    }),
  );

  await page.unroute('**/api/ui/ai/ask');
  await page.route('**/api/ui/ai/ask', (route) => {
    const body = route.request().postDataJSON() as Record<string, unknown>;
    askPayloads.push(body);
    return route.fulfill({
      status: 202,
      json: {
        id: `ai-ask-thinking-${askPayloads.length}`,
        reused: false,
        kind: 'ask',
        status: 'succeeded',
        question: body.question,
        messageCount: 12,
        sampledMessageCount: 12,
        processedChunks: 1,
        totalChunks: 1,
        usedMessageCount: 12,
        truncated: false,
        profileId: body.profileId ?? null,
        model: (body.model as string) ?? 'deepseek-reasoner',
        reasoningEffort: body.reasoningEffort ?? null,
        reasoningContent:
          body.reasoningEffort && body.reasoningEffort !== 'off'
            ? '第一步：检视群聊记录中的时间线。\n第二步：确认上线窗口和负责人。'
            : null,
        params: body.params ?? null,
        content: '结论：**今晚 20:00 正常发版**，请参考 [1001]。',
        error: null,
      },
    });
  });

  await page.reload();
  await page.locator('.ai-toggle-btn').click();
  await expect(page.locator('.ai-panel')).toBeVisible();

  // Default model is DeepSeek R1 with multi-level effort segmented control defaulting to 高.
  await expect(page.locator('.ai-model-trigger')).toContainText('DeepSeek R1');
  const effortGroup = page.getByRole('radiogroup', { name: '思考强度' });
  await expect(effortGroup).toBeVisible();
  await expect(effortGroup.getByRole('radio', { name: '高' })).toHaveAttribute('aria-checked', 'true');
  // Must NOT show unsupported tier '极低' since DeepSeek R1 only declares off/low/medium/high/max.
  await expect(effortGroup.getByRole('radio', { name: '极低' })).toHaveCount(0);

  // Type a draft before switching models — draft must be preserved!
  await page.locator('#ai-question').fill('今晚发版安排是什么？');

  // Check params popover: temperature is locked on deepseek_thinking when effort != off.
  await page.getByRole('button', { name: '模型参数设置' }).click();
  await expect(page.locator('.ai-params-popover')).toBeVisible();
  await expect(page.getByText('深度思考模式下温度参数由模型自动控制')).toBeVisible();
  await expect(page.locator('#ai-temp-slider')).toBeDisabled();
  await page.locator('.ai-params-popover').getByRole('button', { name: '4K' }).click();

  // Pressing Escape closes ONLY the popover and keeps the AI panel open.
  await page.keyboard.press('Escape');
  await expect(page.locator('.ai-params-popover')).not.toBeVisible();
  await expect(page.locator('.ai-panel')).toBeVisible();

  // Change effort to 极致 and submit question.
  await effortGroup.getByRole('radio', { name: '极致' }).click();
  await expect(page.locator('#ai-question')).toHaveValue('今晚发版安排是什么？');
  await page.getByRole('button', { name: '提问' }).click();

  // Verify exact request payload includes profileId, model, reasoningEffort, and params (no locked temperature).
  await expect.poll(() => askPayloads.length).toBe(1);
  expect(askPayloads[0]).toMatchObject({
    profileId: 'prof-ds',
    model: 'deepseek-reasoner',
    reasoningEffort: 'max',
    params: { maxTokens: 4096 },
  });
  expect((askPayloads[0]?.params as Record<string, unknown>)?.temperature).toBeUndefined();

  // Verify answer + citation link + collapsed-by-default ThinkingTraceCard.
  await expect(page.getByText('今晚 20:00 正常发版')).toBeVisible();
  await expect(page.locator('.ai-message-link', { hasText: '[1001]' })).toBeVisible();
  const traceToggle = page.locator('.thinking-trace-toggle');
  await expect(traceToggle).toBeVisible();
  await expect(traceToggle).toHaveAttribute('aria-expanded', 'false');
  await expect(page.locator('.thinking-trace-content')).toHaveCount(0);

  // Expand ThinkingTraceCard and inspect reasoning content.
  await traceToggle.click();
  await expect(traceToggle).toHaveAttribute('aria-expanded', 'true');
  await expect(page.locator('.thinking-trace-content')).toContainText('第一步：检视群聊记录中的时间线。');

  // Switch to binary reasoning model (Qwen3 235B) via searchable popover.
  await page.locator('#ai-question').fill('保留草稿验证');
  await page.locator('.ai-model-trigger').click();
  await expect(page.locator('.ai-model-popover')).toBeVisible();
  await page.locator('.ai-search-input').fill('qwen');
  await page.getByRole('option', { name: /Qwen3 235B/ }).click();
  await expect(page.locator('.ai-model-trigger')).toContainText('Qwen3 235B');
  await expect(page.locator('#ai-question')).toHaveValue('保留草稿验证');

  // Binary model renders a crisp Deep Thinking switch pill.
  const binarySwitch = page.getByRole('switch', { name: /深度思考/ });
  await expect(binarySwitch).toBeVisible();
  await expect(binarySwitch).toHaveAttribute('aria-checked', 'false');
  await binarySwitch.click();
  await expect(binarySwitch).toHaveAttribute('aria-checked', 'true');

  // Switch to non-reasoning model (GPT-4o mini): shows muted unsupported pill & unlocks temperature.
  await page.locator('.ai-model-trigger').click();
  await page.getByRole('tab', { name: 'OpenAI' }).click();
  await page.getByRole('option', { name: /GPT-4o mini/ }).click();
  await expect(page.locator('.ai-effort-unsupported')).toContainText('无思考调节');
  await expect(page.locator('#ai-question')).toHaveValue('保留草稿验证');

  await page.getByRole('button', { name: '模型参数设置' }).click();
  await expect(page.locator('#ai-temp-slider')).toBeEnabled();
  await page.locator('.ai-params-popover').getByRole('button', { name: '精准 0.2' }).click();
  await page.keyboard.press('Escape');

  await page.getByRole('button', { name: '提问' }).click();
  await expect.poll(() => askPayloads.length).toBe(2);
  expect(askPayloads[1]).toMatchObject({
    profileId: 'prof-openai',
    model: 'gpt-4o-mini',
    params: { temperature: 0.2, maxTokens: 4096 },
  });
  expect(askPayloads[1]?.reasoningEffort).toBeUndefined();
});

test('shows admin LLM settings link when no models are configured', async ({ page }) => {
  await page.unroute('**/api/ui/ai/context');
  await page.route('**/api/ui/ai/context', (route) =>
    route.fulfill({
      json: {
        enabled: true,
        configured: false,
        provider: 'custom',
        baseUrl: '',
        model: '',
        activeProfileId: null,
        availableModels: [],
        groupName: '产品群',
        from: '2026-10-11',
        to: '2026-10-11',
        messageCount: 5,
        sampledMessageCount: 5,
        truncated: false,
        openGapCount: 0,
      },
    }),
  );

  await page.reload();
  await page.locator('.ai-toggle-btn').click();
  await expect(page.locator('.ai-panel')).toBeVisible();
  await page.locator('.ai-model-trigger').click();
  await expect(page.locator('.ai-model-popover')).toBeVisible();
  await expect(page.locator('.ai-model-popover a[href="/admin/llm-settings"]')).toBeVisible();
});

test('streams live thinking trace with auto-expand, auto-collapse, manual toggle override, and copy thinking', async ({
  page,
  context,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);

  await page.unroute('**/api/ui/ai/context');
  await page.route('**/api/ui/ai/context', (route) =>
    route.fulfill({
      json: {
        enabled: true,
        configured: true,
        provider: 'deepseek',
        baseUrl: 'https://api.deepseek.com',
        model: 'deepseek-reasoner',
        activeProfileId: 'prof-ds',
        groupName: '产品群',
        from: '2026-10-11',
        to: '2026-10-11',
        messageCount: 12,
        sampledMessageCount: 12,
        truncated: false,
        openGapCount: 0,
        availableModels: [
          {
            profileId: 'prof-ds',
            profileName: 'DeepSeek 官方',
            provider: 'deepseek',
            templateId: 'deepseek',
            modelId: 'deepseek-reasoner',
            modelName: 'DeepSeek R1',
            protocol: 'chat-completions',
            supportsReasoning: true,
            reasoningWireMode: 'deepseek_thinking',
            reasoningEfforts: ['off', 'low', 'medium', 'high', 'max'],
            defaultReasoningEffort: 'high',
            supportsVision: false,
            contextWindow: 128000,
            isDefault: true,
          },
        ],
      },
    }),
  );

  const jobId = '11111111-1111-4111-8111-111111111111';
  const liveJob: {
    id: string;
    reused: boolean;
    kind: 'ask';
    status: 'running' | 'succeeded';
    question: string;
    messageCount: number;
    sampledMessageCount: number;
    processedChunks: number;
    totalChunks: number;
    usedMessageCount: number;
    truncated: boolean;
    profileId: string;
    model: string;
    reasoningEffort: 'high';
    reasoningContent: string | null;
    thinkingDurationMs: number | null;
    params: null;
    content: string | null;
    errorCode: null;
    error: null;
    promptTemplateId: string;
    promptTemplateVersion: number;
    promptProfileId: null;
    promptProfileVersion: null;
    promptProfileName: null;
    startedAt: number;
    finishedAt: number | null;
  } = {
    id: jobId,
    reused: false,
    kind: 'ask',
    status: 'running',
    question: '今晚发版安排是什么？',
    messageCount: 12,
    sampledMessageCount: 12,
    processedChunks: 1,
    totalChunks: 2,
    usedMessageCount: 12,
    truncated: false,
    profileId: 'prof-ds',
    model: 'deepseek-reasoner',
    reasoningEffort: 'high',
    reasoningContent: null,
    thinkingDurationMs: null,
    params: null,
    content: null,
    errorCode: null,
    error: null,
    promptTemplateId: 'ask',
    promptTemplateVersion: 1,
    promptProfileId: null,
    promptProfileVersion: null,
    promptProfileName: null,
    startedAt: 1_700_000_100,
    finishedAt: null,
  };

  await page.unroute('**/api/ui/ai/ask');
  await page.route('**/api/ui/ai/ask', (route) =>
    route.fulfill({
      status: 202,
      json: { ...liveJob },
    }),
  );
  await page.route(`**/api/ui/ai/jobs/${jobId}`, (route) =>
    route.fulfill({
      json: { ...liveJob },
    }),
  );

  await page.reload();
  await page.locator('.ai-toggle-btn').click();
  await expect(page.locator('.ai-panel')).toBeVisible();

  await page.locator('#ai-question').fill('今晚发版安排是什么？');
  await page.getByRole('button', { name: '提问' }).click();

  // Live thinking card starts auto-expanded while thinking.
  const liveStack = page.locator('.ai-live-stream-stack');
  const liveToggle = liveStack.locator('.thinking-trace-toggle');
  await expect(liveToggle).toBeVisible();
  await expect(liveToggle).toHaveAttribute('aria-expanded', 'true');

  // Stream thinking chunks via WebSocket task-updated event (also sync job poll state).
  const streamedThinking =
    '### 检索核验 · 上线窗口\n- 找到关键消息 `1001`\n- 核对 **今晚 20:00** 发版安排，同时核对回归测试结果、灰度发布比例、告警值班人员和回滚预案以确保长思考预览可以正确省略截断而不会撑宽卡片布局。';
  liveJob.reasoningContent = streamedThinking;
  liveJob.thinkingDurationMs = 2400;
  mockApi.sendWebSocketEvent({
    type: 'task-updated',
    task: 'ai',
    id: jobId,
    accountId: 'acc-1',
    groupId: 'group-1',
    status: 'running',
    stage: 'thinking',
    processedChunks: 1,
    totalChunks: 2,
    reasoningContent: streamedThinking,
    thinkingDurationMs: 2400,
  });

  await expect(liveStack.locator('.thinking-step-pill')).toContainText('检索核验 · 上线窗口');
  await expect(liveStack.locator('.thinking-trace-content')).toContainText('找到关键消息 1001');
  await expect(liveStack.locator('.thinking-trace-content strong')).toContainText('今晚 20:00');

  // Copy thinking button works without toggling collapse state.
  const copyBtn = liveStack.getByTestId('thinking-copy-btn');
  await expect(copyBtn).toBeVisible();
  await copyBtn.click();
  await expect(copyBtn).toContainText('已复制');
  await expect(liveToggle).toHaveAttribute('aria-expanded', 'true');

  // When answer content begins streaming, thinking card smoothly auto-collapses and live answer preview renders.
  liveJob.content = '初步结论：今晚 20:00 正常发版 [1001]。';
  liveJob.thinkingDurationMs = 4800;
  mockApi.sendWebSocketEvent({
    type: 'task-updated',
    task: 'ai',
    id: jobId,
    accountId: 'acc-1',
    groupId: 'group-1',
    status: 'running',
    stage: 'answering',
    processedChunks: 2,
    totalChunks: 2,
    reasoningContent: streamedThinking,
    content: liveJob.content,
    thinkingDurationMs: 4800,
  });

  await expect(liveToggle).toHaveAttribute('aria-expanded', 'false');
  await expect(liveStack.locator('.thinking-trace-preview')).toContainText('检索核验 · 上线窗口');
  await expect(page.getByTestId('ai-streaming-answer')).toContainText('初步结论：今晚 20:00 正常发版');

  // Manual user toggle overrides subsequent streaming state transitions.
  await liveToggle.click();
  await expect(liveToggle).toHaveAttribute('aria-expanded', 'true');
  liveJob.content = '初步结论：今晚 20:00 正常发版 [1001]，全员值守。';
  mockApi.sendWebSocketEvent({
    type: 'task-updated',
    task: 'ai',
    id: jobId,
    accountId: 'acc-1',
    groupId: 'group-1',
    status: 'running',
    stage: 'answering',
    content: liveJob.content,
    thinkingDurationMs: 4800,
  });
  await expect(page.getByTestId('ai-streaming-answer')).toContainText('全员值守');
  await expect(liveToggle).toHaveAttribute('aria-expanded', 'true');

  // Complete job and verify final card shows frozen thinking duration.
  liveJob.status = 'succeeded';
  liveJob.finishedAt = 1_700_000_108;
  mockApi.sendWebSocketEvent({
    type: 'task-updated',
    task: 'ai',
    id: jobId,
    accountId: 'acc-1',
    groupId: 'group-1',
    status: 'succeeded',
  });

  await expect(page.locator('.ai-results .thinking-trace-title')).toContainText('4.8s');
  await expect(page.locator('.ai-results .ai-message-link', { hasText: '[1001]' })).toBeVisible();

  // Verify collapsed ThinkingTraceCard with a long preview stays cleanly within .ai-panel without horizontal overflow.
  const panelBox = await page.locator('.ai-panel').boundingBox();
  const resultBox = await page.locator('.ai-results .ai-result').first().boundingBox();
  const traceBox = await page.locator('.ai-results .thinking-trace-card').first().boundingBox();
  const bodyOverflow = await page.locator('.ai-panel-body').evaluate((el) => ({
    scrollWidth: el.scrollWidth,
    clientWidth: el.clientWidth,
  }));
  expect(panelBox).not.toBeNull();
  expect(resultBox).not.toBeNull();
  expect(traceBox).not.toBeNull();
  expect(resultBox!.x + resultBox!.width).toBeLessThanOrEqual(panelBox!.x + panelBox!.width + 1);
  expect(traceBox!.x + traceBox!.width).toBeLessThanOrEqual(panelBox!.x + panelBox!.width + 1);
  expect(bodyOverflow.scrollWidth).toBeLessThanOrEqual(bodyOverflow.clientWidth + 1);
});

test('lazily loads Q&A history, supports filters/search, detail view with thinking trace, re-ask, Escape, and delete', async ({
  page,
}) => {
  const historyListQueries: string[] = [];
  const historyDetailIds: string[] = [];
  const historyDeletedIds: string[] = [];

  type MockHistoryRecord = {
    id: string;
    accountId: string;
    groupId: string;
    groupName: string;
    fromDate: string;
    toDate: string;
    kind: 'summary' | 'ask';
    question: string | null;
    summaryPrompt: string | null;
    status: 'succeeded' | 'failed' | 'running';
    messageCount: number;
    sampledMessageCount: number;
    usedMessageCount: number;
    truncated: boolean;
    profileId: string | null;
    model: string | null;
    reasoningEffort: 'high' | null;
    thinkingDurationMs: number | null;
    errorCode: string | null;
    error: string | null;
    isUnread: boolean;
    isScheduled: boolean;
    createdAt: number;
    startedAt: number | null;
    finishedAt: number | null;
    reasoningContent: string | null;
    params: null;
    content: string | null;
  };

  let records: MockHistoryRecord[] = [
    {
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
      accountId: 'acc-1',
      groupId: 'group-1',
      groupName: '产品群',
      fromDate: '2026-10-11',
      toDate: '2026-10-11',
      kind: 'ask',
      question: '今晚的上线计划和值班人是谁？',
      summaryPrompt: null,
      status: 'succeeded',
      messageCount: 25,
      sampledMessageCount: 25,
      usedMessageCount: 18,
      truncated: false,
      profileId: 'prof-ds',
      model: 'deepseek-reasoner',
      reasoningEffort: 'high',
      thinkingDurationMs: 6200,
      errorCode: null,
      error: null,
      isUnread: false,
      isScheduled: false,
      createdAt: Math.floor(Date.now() / 1000) - 180,
      startedAt: 1_700_000_000,
      finishedAt: 1_700_000_008,
      reasoningContent: '### 综合推理\n- 确认消息 [1001] 提到服务正常\n- 值班人员为 **张三**',
      params: null,
      content: '今晚 20:00 按计划上线，由 **张三** 值班 [1001]。',
    },
    {
      id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2',
      accountId: 'acc-1',
      groupId: 'group-1',
      groupName: '产品群',
      fromDate: '2026-10-10',
      toDate: '2026-10-10',
      kind: 'summary',
      question: null,
      summaryPrompt: null,
      status: 'succeeded',
      messageCount: 40,
      sampledMessageCount: 40,
      usedMessageCount: 40,
      truncated: false,
      profileId: 'prof-openai',
      model: 'gpt-4o-mini',
      reasoningEffort: null,
      thinkingDurationMs: null,
      errorCode: null,
      error: null,
      isUnread: false,
      isScheduled: true,
      createdAt: Math.floor(Date.now() / 1000) - 3600,
      startedAt: 1_700_000_000,
      finishedAt: 1_700_000_004,
      reasoningContent: null,
      params: null,
      content: '昨日群内重点讨论了版本回归测试进展。',
    },
    {
      id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc3',
      accountId: 'acc-1',
      groupId: 'group-2',
      groupName: '闲聊群',
      fromDate: '2026-10-09',
      toDate: '2026-10-09',
      kind: 'ask',
      question: '周末聚餐地点定在哪？',
      summaryPrompt: null,
      status: 'succeeded',
      messageCount: 12,
      sampledMessageCount: 12,
      usedMessageCount: 12,
      truncated: false,
      profileId: 'prof-openai',
      model: 'gpt-4o-mini',
      reasoningEffort: null,
      thinkingDurationMs: null,
      errorCode: null,
      error: null,
      isUnread: false,
      isScheduled: false,
      createdAt: Math.floor(Date.now() / 1000) - 7200,
      startedAt: 1_700_000_000,
      finishedAt: 1_700_000_003,
      reasoningContent: null,
      params: null,
      content: '大家投票选了朝阳大悦城。',
    },
  ];

  await page.route(/\/api\/ui\/ai\/history(?:\/([^/?]+))?(?:\?.*)?$/, (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const detailMatch = /^\/api\/ui\/ai\/history\/([^/]+)$/.exec(url.pathname);

    if (detailMatch) {
      const id = decodeURIComponent(detailMatch[1]!);
      if (req.method() === 'DELETE') {
        historyDeletedIds.push(id);
        records = records.filter((r) => r.id !== id);
        return route.fulfill({ status: 204, body: '' });
      }
      historyDetailIds.push(id);
      const found = records.find((r) => r.id === id);
      if (!found) return route.fulfill({ status: 404, json: { code: 'NOT_FOUND', error: 'Not found' } });
      return route.fulfill({ json: found });
    }

    historyListQueries.push(url.search);
    const accountId = url.searchParams.get('accountId');
    const groupId = url.searchParams.get('groupId');
    const kind = url.searchParams.get('kind');
    const q = (url.searchParams.get('q') ?? '').trim().toLowerCase();

    const filtered = records.filter((r) => {
      if (accountId && r.accountId !== accountId) return false;
      if (groupId && r.groupId !== groupId) return false;
      if (kind && r.kind !== kind) return false;
      if (q) {
        const hay = `${r.question ?? ''} ${r.content ?? ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    return route.fulfill({
      json: {
        total: filtered.length,
        items: filtered.map(({ reasoningContent, params: _params, content, ...base }) => ({
          ...base,
          hasReasoning: Boolean(reasoningContent),
          reasoningChars: reasoningContent?.length ?? 0,
          contentPreview: content ?? '',
        })),
      },
    });
  });

  // Opening AI panel in normal chat mode must NOT eagerly fetch history.
  await page.locator('.ai-toggle-btn').click();
  await expect(page.locator('.ai-panel')).toBeVisible();
  expect(historyListQueries.length).toBe(0);

  // Clicking 历史对话 lazily loads current-group history and hides composer.
  await page.getByTestId('ai-history-toggle').click();
  await expect(page.getByTestId('ai-history-view')).toBeVisible();
  await expect(page.locator('.ai-composer')).not.toBeVisible();
  await expect.poll(() => historyListQueries.length).toBe(1);
  expect(historyListQueries[0]).toContain('accountId=acc-1');
  expect(historyListQueries[0]).toContain('groupId=group-1');
  await expect(page.getByTestId('ai-history-item-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1')).toContainText(
    '深度思考 · 6.2s',
  );
  await expect(page.getByTestId('ai-history-item-cccccccc-cccc-4ccc-8ccc-ccccccccccc3')).toHaveCount(0);

  // Switch to 全部群 scope to see records across all groups.
  await page.getByTestId('ai-history-scope-all').click();
  await expect(page.getByTestId('ai-history-item-cccccccc-cccc-4ccc-8ccc-ccccccccccc3')).toBeVisible();
  await expect(page.getByTestId('ai-history-item-cccccccc-cccc-4ccc-8ccc-ccccccccccc3')).toContainText('闲聊群');

  // Filter by kind = summary.
  await page.getByTestId('ai-history-kind-summary').click();
  await expect(page.getByTestId('ai-history-item-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2')).toBeVisible();
  await expect(page.getByTestId('ai-history-item-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1')).toHaveCount(0);

  // Reset kind to all and test debounced keyword search.
  await page.getByTestId('ai-history-kind-all').click();
  await page.getByTestId('ai-history-search').fill('上线');
  await expect(page.getByTestId('ai-history-item-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1')).toBeVisible();
  await expect(page.getByTestId('ai-history-item-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2')).toHaveCount(0);

  // Click item to open detail view showing ThinkingTraceCard + Markdown AiAnswer with clickable citation.
  await page.getByTestId('ai-history-item-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1').click();
  await expect(page.getByTestId('ai-history-detail')).toBeVisible();
  expect(historyDetailIds).toContain('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1');
  await expect(page.getByTestId('ai-history-detail').locator('.ai-message-link', { hasText: '[1001]' })).toBeVisible();
  const detailTraceToggle = page.getByTestId('ai-history-detail').locator('.thinking-trace-toggle');
  await expect(detailTraceToggle).toContainText('6.2s');
  await detailTraceToggle.click();
  await expect(page.getByTestId('ai-history-detail').locator('.thinking-trace-content')).toContainText(
    '值班人员为 张三',
  );

  // Escape steps back cleanly: detail -> list -> chat, keeping the AI panel open.
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('ai-history-list')).toBeVisible();
  await expect(page.locator('.ai-panel')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('ai-history-view')).toHaveCount(0);
  await expect(page.locator('.ai-composer')).toBeVisible();
  await expect(page.locator('.ai-panel')).toBeVisible();

  // Re-open history -> open ask record -> click 再次提问 to pre-fill composer in chat mode.
  await page.getByTestId('ai-history-toggle').click();
  await page.getByTestId('ai-history-item-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1').click();
  await expect(page.getByTestId('ai-history-detail')).toBeVisible();
  await page.getByTestId('ai-history-reask').click();
  await expect(page.locator('.ai-composer')).toBeVisible();
  await expect(page.locator('#ai-question')).toHaveValue('今晚的上线计划和值班人是谁？');

  // Re-open history -> delete a record with inline confirmation.
  await page.getByTestId('ai-history-toggle').click();
  await page.getByTestId('ai-history-item-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2').click();
  await expect(page.getByTestId('ai-history-detail')).toBeVisible();
  await page.getByTestId('ai-history-delete').click();
  await page.getByTestId('ai-history-delete-confirm').click();
  await expect.poll(() => historyDeletedIds).toEqual(['bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2']);
  await expect(page.getByTestId('ai-history-list')).toBeVisible();
  await expect(page.getByTestId('ai-history-item-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2')).toHaveCount(0);
});
