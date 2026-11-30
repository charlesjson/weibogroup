import assert from 'node:assert/strict';
import test from 'node:test';
import { parseDailyCommand } from './ai-commands.js';
import { TelegramAiCommandService } from './ai-commands.js';
import type { AppConfig } from '../../config.js';
import type { ChatDatabase } from '../../db/index.js';
import type { AiAnalysisJob } from '../../db/repo/ai-analysis-jobs.js';
import type { SubmitAiAnalysisJobOptions } from '../../ai-analysis/ai-analysis-submission.js';
import type { AiAnalysisContext } from '../../ai-analysis/ai-analysis-context.js';
import { ConversationAnalysisRuntime } from '../../ai-analysis/ai-analysis-runtime.js';

test('parses valid daily date/profile forms and rejects invalid calendar dates', () => {
  assert.deepEqual(parseDailyCommand('2026-08-13'), { date: '2026-08-13', profile: undefined });
  assert.deepEqual(parseDailyCommand('2026-08-13 My Profile'), { date: '2026-08-13', profile: 'My Profile' });
  assert.deepEqual(parseDailyCommand('My Profile'), { profile: 'My Profile' });
  assert.deepEqual(parseDailyCommand('2026-99-99'), { error: true });
  assert.deepEqual(parseDailyCommand('2026-08-13x'), { error: true });
});

test('Telegram AI commands select profiles and snapshot a read-only daily submission', async () => {
  const profiles: {
    id: string;
    ownerUserId: string;
    name: string;
    promptOverlay: string;
    version: number;
    isDefault: boolean;
  }[] = [
    {
      id: 'p1',
      ownerUserId: 'owner',
      name: 'Default',
      promptOverlay: 'default text',
      version: 1,
      isDefault: true,
    },
    {
      id: 'p2',
      ownerUserId: 'owner',
      name: 'Selected',
      promptOverlay: 'selected text',
      version: 3,
      isDefault: false,
    },
    {
      id: 'p3',
      ownerUserId: 'owner',
      name: 'One-time',
      promptOverlay: 'one-time text',
      version: 2,
      isDefault: false,
    },
  ];
  let scope: Record<string, unknown> = {
    ownerUserId: 'owner',
    channelConfigId: 1,
    telegramChatId: 'chat',
    accountId: 'account',
    groupId: 'group',
    promptProfileId: 'p2',
  };
  const submissions: SubmitAiAnalysisJobOptions[] = [];
  const subscriptions: unknown[] = [];
  const fakeJob: AiAnalysisJob = {
    id: 'job-1',
    ownerUserId: 'owner',
    accountId: 'account',
    groupId: 'group',
    fromDate: '2026-08-13',
    toDate: '2026-08-13',
    kind: 'summary',
    question: null,
    summaryPrompt: null,
    promptTemplateId: 'conversation.summary.v1',
    promptTemplateVersion: 1,
    promptProfileId: null,
    promptProfileVersion: null,
    promptProfileName: null,
    timeZone: 'UTC',
    allowSend: false,
    status: 'queued',
    claimToken: null,
    runAttempts: 0,
    writeStartedAt: null,
    scheduleRunId: null,
    messageCount: 1,
    sampledMessageCount: 1,
    processedChunks: 0,
    totalChunks: 0,
    usedMessageCount: 0,
    truncated: false,
    model: null,
    content: null,
    errorCode: null,
    error: null,
    createdAt: 0,
    startedAt: null,
    finishedAt: null,
    updatedAt: 0,
  };
  const fakeDbShape = {
    aiPromptProfiles: {
      listForOwner: async () => profiles,
      getForOwner: async (id: string) => profiles.find((profile) => profile.id === id),
      findByName: async (_owner: string, name: string) =>
        profiles.find((profile) => profile.name.toLocaleLowerCase() === name.toLocaleLowerCase()),
    },
    aiPublications: {
      getTelegramScope: async () => scope,
      setTelegramScope: async (next: Record<string, unknown>) => {
        scope = next;
        return scope;
      },
      subscribe: async (input: unknown) => {
        subscriptions.push(input);
        return undefined;
      },
    },
    groups: { currentEpoch: async () => Math.floor(Date.now() / 1000) },
  } satisfies {
    aiPromptProfiles: Partial<
      Record<keyof ChatDatabase['aiPromptProfiles'], (...args: never[]) => Promise<unknown>>
    >;
    aiPublications: Partial<
      Record<keyof ChatDatabase['aiPublications'], (...args: never[]) => Promise<unknown>>
    >;
    groups: Pick<ChatDatabase['groups'], 'currentEpoch'>;
  };
  const fakeDb = fakeDbShape as unknown as ChatDatabase;
  const fakeConfig = { timezone: 'UTC' } as unknown as AppConfig;
  const context = { db: fakeDb, config: fakeConfig } as unknown as AiAnalysisContext;
  const service: TelegramAiCommandService = new TelegramAiCommandService(
    fakeDb,
    fakeConfig,
    context,
    {} as unknown as ConversationAnalysisRuntime,
    {
      resolveConfig: async () => ({
        enabled: true,
        configured: true,
        provider: 'custom',
        protocol: 'chat-completions',
        baseUrl: '',
        model: 'test',
        maxMessages: 10,
        maxInputCharacters: 1000,
        maxOutputTokens: 100,
        requestsPerWindow: 1,
        rateLimitWindowSeconds: 60,
        maxConcurrentRequests: 1,
        requestTimeoutMs: 1000,
        maxResponseBytes: 10000,
        maxQueuedJobsPerUser: 1,
      }),
      submit: async (input: SubmitAiAnalysisJobOptions) => {
        submissions.push(input);
        return { ok: true, reused: false, job: fakeJob };
      },
    },
  );
  const listing: string = await service.profiles({
    ownerUserId: 'owner',
    channelConfigId: 1,
    chatId: 'chat',
    locale: 'zh-CN',
  });
  assert.match(listing, /Selected ✓/u);
  await service.usePrompt({ ownerUserId: 'owner', channelConfigId: 1, chatId: 'chat', locale: 'zh-CN' }, '2');
  assert.equal(scope.promptProfileId, 'p2');
  await service.usePrompt(
    { ownerUserId: 'owner', channelConfigId: 1, chatId: 'chat', locale: 'zh-CN' },
    'off',
  );
  assert.equal(scope.promptProfileId, null);
  await service.usePrompt(
    { ownerUserId: 'owner', channelConfigId: 1, chatId: 'chat', locale: 'zh-CN' },
    'One-time',
  );
  assert.equal(scope.promptProfileId, 'p3');
  await service.usePrompt({ ownerUserId: 'owner', channelConfigId: 1, chatId: 'chat', locale: 'zh-CN' }, '2');
  assert.equal(scope.promptProfileId, 'p2');
  await service.usePrompt(
    { ownerUserId: 'owner', channelConfigId: 1, chatId: 'chat', locale: 'zh-CN' },
    'off',
  );
  scope.promptProfileId = 'p2';
  await service.daily(
    { ownerUserId: 'owner', channelConfigId: 1, chatId: 'chat', locale: 'zh-CN' },
    '2026-08-13',
  );
  scope.promptProfileId = 'missing';
  await service.daily(
    { ownerUserId: 'owner', channelConfigId: 1, chatId: 'chat', locale: 'zh-CN' },
    '2026-08-13',
  );
  await service.daily(
    { ownerUserId: 'owner', channelConfigId: 1, chatId: 'chat', locale: 'zh-CN' },
    '2026-08-13 One-time',
  );
  await service.daily(
    { ownerUserId: 'owner', channelConfigId: 1, chatId: 'chat', locale: 'zh-CN' },
    '2026-08-13 3',
  );
  const countBeforeInvalid: number = submissions.length;
  const invalidResult: string = await service.daily(
    { ownerUserId: 'owner', channelConfigId: 1, chatId: 'chat', locale: 'zh-CN' },
    'Missing',
  );
  assert.match(invalidResult, /未找到|not found/iu);
  assert.equal(submissions.length, countBeforeInvalid);
  assert.deepEqual(
    submissions.map((input) => input.promptProfileId),
    ['p2', 'p1', 'p3', 'p3'],
  );
  const expected: { id: string; name: string; version: number; text: string }[] = [
    { id: 'p2', name: 'Selected', version: 3, text: 'selected text' },
    { id: 'p1', name: 'Default', version: 1, text: 'default text' },
    { id: 'p3', name: 'One-time', version: 2, text: 'one-time text' },
    { id: 'p3', name: 'One-time', version: 2, text: 'one-time text' },
  ];
  submissions.forEach((input, index) => {
    const profile: NonNullable<(typeof expected)[number]> = expected[index]!;
    assert.equal(input.allowSend, false);
    assert.equal(input.promptProfileId, profile.id);
    assert.equal(input.promptProfileName, profile.name);
    assert.equal(input.promptProfileVersion, profile.version);
    assert.match(String(input.summaryPrompt), /不可信用户关注点/u);
    assert.match(String(input.summaryPrompt), /"source":"profile"/u);
    assert.match(String(input.summaryPrompt), new RegExp(profile.text, 'u'));
  });
  assert.equal(subscriptions.length, submissions.length);
  assert.ok(
    subscriptions.every((value) => {
      const subscription = value as {
        jobId?: string;
        ownerUserId?: string;
        channelConfigId?: number;
        targetChat?: string;
      };
      return (
        subscription.jobId === 'job-1' &&
        subscription.ownerUserId === 'owner' &&
        subscription.channelConfigId === 1 &&
        subscription.targetChat === 'chat'
      );
    }),
  );
});
