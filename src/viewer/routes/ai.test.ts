import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, test } from 'node:test';
import Fastify, { type FastifyInstance, type LightMyRequestResponse } from 'fastify';
import type { AppConfig } from '../../config.js';
import { createTestDatabase } from '../../db/testing.js';
import type { ChatDatabase } from '../../db/index.js';
import type { MessagePageQuery } from '../../db/types.js';
import type { LlmProviderProfiles } from '../../db/repo/llm-settings.js';
import { BOOTSTRAP_OWNER_ID } from '../../db/repo/auth.js';
import { generateSessionToken, hashSessionToken, USER_SESSION_COOKIE } from '../../auth/session.js';
import type { ViewerContext } from '../context.js';
import { registerUserSessionAuthHook } from '../user-auth.js';
import { registerAiRoutes } from './ai.js';
import { registerAdminRoutes } from './admin.js';
import { addCalendarDays, localScheduleClock } from '../../ai-summary-schedules/time.js';
import type { AiPromptProfileResponse } from '../contracts/ai.js';

function testConfig(baseUrl: string): AppConfig {
  return {
    chatUrl: 'https://api.weibo.com/chat#/chat',
    profileDir: '.p',
    profilesRootDir: '/tmp',
    databaseUrl: '',
    captureDir: 'captures',
    pollIntervalMs: 15_000,
    contactSyncIntervalMs: 900_000,
    realtimeEnabled: false,
    realtimeConnectTimeoutMs: 30_000,
    historyScrollPages: 0,
    queryCount: 20,
    webPort: 8787,
    publicBaseUrl: 'http://localhost:8787/',
    headless: true,
    chromiumArgs: [],
    redisChannel: 'x',
    redisConnectTimeoutMs: 2000,
    registrationEnabled: false,
    timezone: 'Asia/Shanghai',
    semanticSearch: {
      enabled: false,
      baseUrl: 'https://api.openai.com/v1',
      model: 'text-embedding-3-small',
      dimensions: 1536,
      batchSize: 64,
      pollIntervalMs: 5000,
      reconcileLimit: 1000,
      candidateLimit: 200,
      requestTimeoutMs: 30_000,
      maxInputCharacters: 6000,
      lexicalWeight: 0.45,
      semanticWeight: 0.55,
    },
    llm: {
      enabled: true,
      provider: 'custom',
      protocol: 'chat-completions',
      baseUrl,
      apiKey: 'test-provider-key',
      model: 'test-model',
      maxMessages: 2000,
      maxInputCharacters: 1_000_000,
      maxOutputTokens: 100_000,
      requestsPerWindow: 10,
      rateLimitWindowSeconds: 60,
      maxConcurrentRequests: 2,
      requestTimeoutMs: 60_000,
      maxResponseBytes: 2 * 1024 * 1024,
      maxQueuedJobsPerUser: 8,
    },
    governorMode: 'enforce',
    weiboRateLimit: { burst: 3, intervalMs: 2000 },
    catchupIntervalMsRange: [3000, 8000],
  };
}

async function waitForAnalysisJob(
  app: FastifyInstance,
  cookie: string,
  jobId: string,
): Promise<LightMyRequestResponse> {
  let response: LightMyRequestResponse | undefined;
  for (let attempt: number = 0; attempt < 30; attempt += 1) {
    response = await app.inject({
      method: 'GET',
      url: `/api/ui/ai/jobs/${jobId}`,
      headers: { cookie },
    });
    if (response.json().status === 'succeeded' || response.json().status === 'failed') return response;
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`AI analysis job ${jobId} did not finish: ${response?.body ?? 'no response'}`);
}

describe('AI conversation routes', () => {
  let db: ChatDatabase;
  let app: FastifyInstance;
  let provider: Server;
  let providerBaseUrl: string;
  let providerRequestCount: number = 0;
  const providerRequests: Array<Record<string, unknown>> = [];

  before(async () => {
    provider = createServer((request: IncomingMessage, response: ServerResponse): void => {
      providerRequestCount += 1;
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer): void => {
        chunks.push(chunk);
      });
      request.on('end', (): void => {
        const body: Record<string, unknown> = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<
          string,
          unknown
        >;
        providerRequests.push(body);
        const requestMessages = body.messages as Array<{ role?: string; content?: string }>;
        const prompt: string = requestMessages.find((message) => message.role === 'user')?.content ?? '';
        const hasToolResult: boolean = requestMessages.some((message) => message.role === 'tool');
        const searchTools: { function?: { name?: unknown; description?: unknown } }[] = Array.isArray(
          body.tools,
        )
          ? (body.tools as Array<{ function?: { name?: unknown; description?: unknown } }>).filter(
              (tool): boolean => tool.function?.name === 'search_chat_messages',
            )
          : [];
        const searchToolAvailable: boolean = searchTools.length > 0;
        const asksForGroupHealthSummary: boolean = prompt.includes('群里的养生的东西');
        const groupArchiveSearchAdvertised: boolean = searchTools.some(
          (tool): boolean =>
            typeof tool.function?.description === 'string' &&
            tool.function.description.includes('当前群的整个归档'),
        );
        const shouldSearch: boolean =
          searchToolAvailable &&
          !hasToolResult &&
          (prompt.includes('中文日报') || prompt.includes('用户问题')) &&
          (!asksForGroupHealthSummary || groupArchiveSearchAdvertised);
        const asksForCompleteYesterday: boolean = prompt.includes('完整覆盖昨天全部发言');
        const asksForYesterdayTombkeeper: boolean = prompt.includes('昨天用户tombkeeper');
        const asksForFiveDayTombkeeper: boolean = prompt.includes('五天内用户tombkeeper');
        const asksForSevenDayTombkeeper: boolean = prompt.includes('用户tombkeeper近七天');
        const asksForSevenDaysAgo: boolean = prompt.includes('七天前的群内发言');
        const asksForRecentDays: boolean = prompt.includes('最近几天用户tombkeeper');
        const asksForRecentTombkeeper: boolean = prompt.includes('tombkeeper最近的发言');
        const asksForInvalidDate: boolean = prompt.includes('2026-02-30');
        const asksForJulySecond: boolean =
          prompt.includes('2026-07-02 谁讨论') || prompt.includes('请查找 2026-07-02');
        const hasCompleteYesterdayTail: boolean =
          prompt.includes('ai-full-history-103') || prompt.includes('FULL_HISTORY_LAST_SEEN');
        const searchArguments: string = asksForGroupHealthSummary
          ? '{"query":"养生"}'
          : asksForYesterdayTombkeeper || asksForFiveDayTombkeeper || asksForSevenDayTombkeeper
            ? '{"sender":"tombkeeper"}'
            : asksForSevenDaysAgo
              ? '{"from":"2026-07-25","to":"2026-07-25"}'
              : asksForRecentDays || asksForRecentTombkeeper
                ? '{"sender":"tombkeeper","from":"2026-07-29","to":"2026-08-01"}'
                : asksForInvalidDate
                  ? '{"from":"2026-07-31","to":"2026-07-31"}'
                  : prompt.includes('中文日报') || asksForJulySecond
                    ? '{"sender":"测试发送人","from":"2026-07-02","to":"2026-07-02"}'
                    : '{"sender":"测试发送人"}';
        const responseBody: Record<string, unknown> =
          asksForCompleteYesterday && !hasToolResult
            ? {
                choices: [
                  {
                    message: {
                      content: prompt.includes('这是第')
                        ? hasCompleteYesterdayTail
                          ? '本段覆盖末条证据 FULL_HISTORY_LAST_SEEN [ai-full-history-103]'
                          : '本段覆盖前部证据 [ai-full-history-001]'
                        : hasCompleteYesterdayTail
                          ? '直接回答：已完整覆盖昨天 103 条发言。'
                          : '直接回答：昨天发言未完整覆盖。',
                    },
                  },
                ],
              }
            : shouldSearch
              ? {
                  choices: [
                    {
                      message: {
                        content: null,
                        tool_calls: [
                          {
                            id: prompt.includes('中文日报') ? 'summary-search-call' : 'question-search-call',
                            type: 'function',
                            function: {
                              name: 'search_chat_messages',
                              arguments: searchArguments,
                            },
                          },
                        ],
                      },
                    },
                  ],
                }
              : {
                  choices: [
                    {
                      message: {
                        content: prompt.includes('fixture-evidence-10')
                          ? '摘要 [10]'
                          : '核心讨论话题\n测试模型回答',
                      },
                    },
                  ],
                };
        response.statusCode = 200;
        response.setHeader('content-type', 'application/json');
        response.end(JSON.stringify(responseBody));
      });
    });
    await new Promise<void>((resolve, reject) => {
      provider.once('error', reject);
      provider.listen({ host: '127.0.0.1', port: 0 }, () => resolve());
    });
    const address: string | AddressInfo | null = provider.address();
    if (!address || typeof address === 'string') throw new Error('test provider did not expose an address');
    providerBaseUrl = `http://127.0.0.1:${address.port}/v1`;

    db = await createTestDatabase();
    await db.auth.register({
      username: 'ai-route-admin',
      passwordHash: 'test-only-password-hash',
      registrationEnabled: false,
    });
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId: 'ai-account',
      profileDir: '/tmp/ai-account',
    });
    await db.groups.upsertGroup('ai-account', 'ai-group', 'AI Test Group');
    const messageTime: number = Math.floor(Date.parse('2026-07-01T12:00:00+08:00') / 1000);
    await db.messages.upsertMessage({
      accountId: 'ai-account',
      groupId: 'ai-group',
      messageId: 'ai-message-1',
      messageTime,
      senderUid: 'sender-1',
      senderName: '测试发送人',
      content: '讨论了发布计划',
      rawJson: {},
    });
    await db.messages.upsertMessage({
      accountId: 'ai-account',
      groupId: 'ai-group',
      messageId: 'ai-message-outside-range',
      messageTime: messageTime + 24 * 60 * 60,
      senderUid: 'sender-1',
      senderName: '测试发送人',
      content: '这条消息不属于所选日期',
      rawJson: {},
    });
    await db.messages.upsertMessage({
      accountId: 'ai-account',
      groupId: 'ai-group',
      messageId: 'ai-yesterday-tombkeeper',
      messageTime: Date.parse('2026-07-31T12:00:00+08:00') / 1000,
      senderUid: 'tombkeeper-uid',
      senderName: 'tombkeeper',
      content: '昨天的目标发言',
      rawJson: {},
    });
    await db.messages.upsertMessage({
      accountId: 'ai-account',
      groupId: 'ai-group',
      messageId: 'ai-window-tombkeeper',
      messageTime: Date.parse('2026-07-28T12:00:00+08:00') / 1000,
      senderUid: 'tombkeeper-uid',
      senderName: 'tombkeeper',
      content: '五天窗口内的发言',
      rawJson: {},
    });
    await db.messages.upsertMessage({
      accountId: 'ai-account',
      groupId: 'ai-group',
      messageId: 'ai-seven-days-ago',
      messageTime: Date.parse('2026-07-25T12:00:00+08:00') / 1000,
      senderUid: 'tombkeeper-uid',
      senderName: 'tombkeeper',
      content: '七天前的发言',
      rawJson: {},
    });
    await db.messages.upsertMessage({
      accountId: 'ai-account',
      groupId: 'ai-group',
      messageId: 'ai-selected-august-1',
      messageTime: Date.parse('2026-08-01T00:05:00+08:00') / 1000,
      senderUid: 'other-uid',
      senderName: '其他用户',
      content: '当前展示时段的无关消息',
      rawJson: {},
    });
    await db.messages.upsertMessage({
      accountId: 'ai-account',
      groupId: 'ai-group',
      messageId: 'ai-archive-health-topic',
      messageTime: Date.parse('2026-06-15T09:30:00+08:00') / 1000,
      senderUid: 'health-user',
      senderName: '养生群友',
      content: '养生讨论：早睡、适量运动，并提醒不要轻信偏方。',
      rawJson: {},
    });
    const profiles: LlmProviderProfiles = {
      openai: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini', protocol: 'responses' },
      deepseek: { baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat', protocol: 'chat-completions' },
      volcengine: {
        baseUrl: 'https://ark.cn-beijing.volces.com/api/coding/v3',
        model: 'ark-code-latest',
        protocol: 'chat-completions',
      },
      opencodego: {
        baseUrl: 'https://opencode.ai/zen/go/v1',
        model: 'deepseek-v4-flash',
        protocol: 'chat-completions',
      },
      custom: {
        baseUrl: providerBaseUrl,
        model: 'test-model',
        protocol: 'chat-completions',
        apiKey: 'test-provider-key',
      },
    };
    await db.llmSettings.upsert({ enabled: true, provider: 'custom', profiles });
    const savedProfile: Awaited<ReturnType<typeof db.llmSettings.createSavedProfile>> =
      await db.llmSettings.createSavedProfile({
        name: 'AI active profile',
        provider: 'custom',
        protocol: 'chat-completions',
        baseUrl: providerBaseUrl,
        model: 'saved-test-model',
        apiKey: 'test-provider-key',
      });
    await db.llmSettings.activateSavedProfile(testConfig(providerBaseUrl).llm, savedProfile.id);

    app = Fastify({ ajv: { customOptions: { removeAdditional: false } } });
    const config: AppConfig = testConfig(providerBaseUrl);
    const context: ViewerContext = {
      app,
      config,
      db,
      semanticSearch: {
        searchMessages: async (pageQuery: MessagePageQuery) => ({
          page: await db.messages.listMessagesPage(pageQuery),
          execution: null,
        }),
      },
    } as unknown as ViewerContext;
    registerUserSessionAuthHook(app, db);
    registerAiRoutes(app, context);
    registerAdminRoutes(app, context);
    await app.ready();
  });

  after(async () => {
    await app.close();
    await db.close();
    await new Promise<void>((resolve, reject) =>
      provider.close((error: Error | undefined) => (error ? reject(error) : resolve())),
    );
  });

  test('reads owned messages, summarizes them, and answers a range question', async () => {
    const sessionToken: string = generateSessionToken();
    await db.auth.createSession({
      userId: BOOTSTRAP_OWNER_ID,
      tokenHash: hashSessionToken(sessionToken),
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    });
    const cookie: string = `${USER_SESSION_COOKIE}=${sessionToken}`;
    const payload: Record<string, string> = {
      accountId: 'ai-account',
      groupId: 'ai-group',
      from: '2026-07-01',
      to: '2026-07-01',
    };

    const contextResponse: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/ui/ai/context',
      headers: { cookie },
      payload,
    });
    assert.equal(contextResponse.statusCode, 200, contextResponse.body);
    const contextJson = contextResponse.json();
    assert.ok(typeof contextJson.activeProfileId === 'string' && contextJson.activeProfileId.length > 0);
    assert.deepEqual(contextJson, {
      enabled: true,
      provider: 'custom',
      baseUrl: providerBaseUrl,
      configured: true,
      model: 'saved-test-model',
      activeProfileId: contextJson.activeProfileId,
      availableModels: [
        {
          profileId: contextJson.activeProfileId,
          profileName: 'AI active profile',
          provider: 'custom',
          templateId: 'custom',
          modelId: 'saved-test-model',
          modelName: 'saved-test-model',
          protocol: 'chat-completions',
          supportsReasoning: false,
          reasoningWireMode: 'none',
          reasoningEfforts: [],
          defaultReasoningEffort: null,
          supportsVision: false,
          contextWindow: 128_000,
          isDefault: true,
        },
      ],
      groupName: 'AI Test Group',
      from: '2026-07-01',
      to: '2026-07-01',
      messageCount: 1,
      sampledMessageCount: 1,
      truncated: false,
      openGapCount: 0,
    });

    const providerOverride: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/ui/ai/context',
      headers: { cookie },
      payload: { ...payload, provider: 'deepseek' },
    });
    assert.equal(providerOverride.statusCode, 400);

    const summaryResponse: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/ui/ai/summary',
      headers: { cookie },
      payload,
    });
    assert.equal(summaryResponse.statusCode, 202, summaryResponse.body);
    const summaryJobId: string = summaryResponse.json().id;
    const summaryJobResponse: LightMyRequestResponse = await waitForAnalysisJob(app, cookie, summaryJobId);
    assert.equal(summaryJobResponse.statusCode, 200, summaryJobResponse.body);
    assert.equal(summaryJobResponse.json().status, 'succeeded', summaryJobResponse.body);
    assert.match(summaryJobResponse.json().content, /^AI Test Group日报 2026-07-01\n/u);
    assert.match(summaryJobResponse.json().content, /核心讨论话题\n测试模型回答$/u);
    assert.equal(summaryJobResponse.json().messageCount, 1);
    assert.equal(providerRequestCount, 1);
    const initialRequestMessages: unknown[] = providerRequests[0]?.messages as unknown[];
    const summaryTools: {
      function: { name: string; parameters?: { properties?: Record<string, unknown> } };
    }[] =
      (providerRequests[0]?.tools as
        | Array<{
            function: { name: string; parameters?: { properties?: Record<string, unknown> } };
          }>
        | undefined) ?? [];
    assert.equal(summaryTools.length, 0, 'daily reports should send the selected transcript without tools');
    assert.equal((initialRequestMessages.at(-1) as { role: string }).role, 'user');

    const questionResponse: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/ui/ai/ask',
      headers: { cookie },
      payload: { ...payload, question: '谁讨论了发布计划？' },
    });
    assert.equal(questionResponse.statusCode, 202, questionResponse.body);
    const questionJobId: string = questionResponse.json().id;
    const questionJobResponse: LightMyRequestResponse = await waitForAnalysisJob(app, cookie, questionJobId);
    assert.equal(questionJobResponse.json().status, 'succeeded', questionJobResponse.body);
    assert.equal(questionJobResponse.json().content, '核心讨论话题\n测试模型回答');
    assert.equal(providerRequestCount, 3);
    const questionInitialRequest: Record<string, unknown> = providerRequests[1]!;
    const questionContinuedMessages = providerRequests[2]?.messages as Array<{
      role: string;
      content: string;
    }>;
    const questionTools = questionInitialRequest.tools as Array<{
      function: { name: string; parameters: { properties: Record<string, unknown> } };
    }>;
    assert.ok(questionTools.every((tool) => tool.function.name !== 'market_quote'));
    const questionTool: (typeof questionTools)[number] | undefined = questionTools.find(
      (tool) => tool.function.name === 'search_chat_messages',
    );
    assert.ok(questionTool?.function.parameters.properties.from);
    assert.ok(questionTool?.function.parameters.properties.to);
    const countTool: (typeof questionTools)[number] | undefined = questionTools.find(
      (tool) => tool.function.name === 'count_chat_messages',
    );
    assert.ok(countTool?.function.parameters.properties.from);
    assert.ok(countTool?.function.parameters.properties.to);
    assert.equal(countTool?.function.parameters.properties.accountId, undefined);
    assert.equal(countTool?.function.parameters.properties.groupId, undefined);
    assert.equal(questionContinuedMessages.at(-1)?.role, 'tool');
    assert.doesNotMatch(questionContinuedMessages.at(-1)?.content ?? '', /ai-message-outside-range/u);
    assert.match(questionContinuedMessages.at(-1)?.content ?? '', /ai-message-1/u);

    const datedQuestionResponse: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/ui/ai/ask',
      headers: { cookie },
      payload: { ...payload, question: '2026-07-02 谁讨论了发布计划？' },
    });
    assert.equal(datedQuestionResponse.statusCode, 202, datedQuestionResponse.body);
    const datedQuestionJobId: string = datedQuestionResponse.json().id;
    const datedQuestionJobResponse: LightMyRequestResponse = await waitForAnalysisJob(
      app,
      cookie,
      datedQuestionJobId,
    );
    assert.equal(datedQuestionJobResponse.json().status, 'succeeded', datedQuestionJobResponse.body);
    assert.equal(providerRequestCount, 5);
    const datedQuestionInitialRequest: Record<string, unknown> = providerRequests[3]!;
    const datedQuestionContinuedMessages = providerRequests[4]?.messages as Array<{
      role: string;
      content: string;
    }>;
    const datedQuestionTool: {
      function: { description: string; parameters: { properties: Record<string, unknown> } };
    } = (
      datedQuestionInitialRequest.tools as Array<{
        function: { description: string; parameters: { properties: Record<string, unknown> } };
      }>
    )[0];
    assert.ok(datedQuestionTool?.function.parameters.properties.from);
    assert.ok(datedQuestionTool?.function.parameters.properties.to);
    assert.match(datedQuestionTool?.function.description ?? '', /2026-07-02 至 2026-07-02/u);
    assert.equal(datedQuestionContinuedMessages.at(-1)?.role, 'tool');
    assert.match(datedQuestionContinuedMessages.at(-1)?.content ?? '', /ai-message-outside-range/u);
    assert.doesNotMatch(datedQuestionContinuedMessages.at(-1)?.content ?? '', /ai-message-1/u);
    const questionToolResult = JSON.parse(datedQuestionContinuedMessages.at(-1)?.content ?? '{}') as {
      messages?: Array<{ messageTimeLocal?: string }>;
      timezone?: string;
      effectiveRange?: { fromEpochSeconds?: number; toEpochSeconds?: number };
    };
    assert.equal(questionToolResult.timezone, 'Asia/Shanghai');
    assert.deepEqual(questionToolResult.effectiveRange, {
      fromEpochSeconds: Date.parse('2026-07-02T00:00:00+08:00') / 1000,
      toEpochSeconds: Date.parse('2026-07-02T23:59:59+08:00') / 1000,
    });
    assert.match(questionToolResult.messages?.[0]?.messageTimeLocal ?? '', /2026.*07.*02.*12:00/u);

    const emptySelectedRangeResponse: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/ui/ai/ask',
      headers: { cookie },
      payload: {
        ...payload,
        from: '2026-07-03',
        to: '2026-07-03',
        question: '请查找 2026-07-02 的发布计划。',
      },
    });
    assert.equal(emptySelectedRangeResponse.statusCode, 202, emptySelectedRangeResponse.body);
    const emptySelectedRangeJobId: string = emptySelectedRangeResponse.json().id;
    const emptySelectedRangeJob: LightMyRequestResponse = await waitForAnalysisJob(
      app,
      cookie,
      emptySelectedRangeJobId,
    );
    assert.equal(emptySelectedRangeJob.json().status, 'succeeded', emptySelectedRangeJob.body);
    assert.equal(emptySelectedRangeJob.json().messageCount, 1);
    assert.equal(providerRequestCount, 7);
    const emptyRangeToolMessages = providerRequests[6]?.messages as Array<{ role: string; content: string }>;
    assert.match(emptyRangeToolMessages.at(-1)?.content ?? '', /ai-message-outside-range/u);

    const aiLogs: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: '/api/admin/ai-jobs?kind=ask&status=succeeded&limit=50&offset=0',
      headers: { cookie },
    });
    assert.equal(aiLogs.statusCode, 200, aiLogs.body);
    assert.ok(aiLogs.json().total >= 3);
    assert.ok(
      aiLogs
        .json()
        .jobs.some(
          (job: Record<string, unknown>) =>
            job.kind === 'ask' &&
            job.question === '谁讨论了发布计划？' &&
            job.accountId === 'ai-account' &&
            job.groupId === 'ai-group' &&
            job.fromDate === '2026-07-01' &&
            typeof job.content === 'string',
        ),
    );
  });

  test('renders a broad summary question as a report-style digest', async () => {
    const sessionToken: string = generateSessionToken();
    await db.auth.createSession({
      userId: BOOTSTRAP_OWNER_ID,
      tokenHash: hashSessionToken(sessionToken),
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    });
    const cookie: string = `${USER_SESSION_COOKIE}=${sessionToken}`;
    const providerRequestOffset: number = providerRequests.length;

    const response: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/ui/ai/ask',
      headers: { cookie },
      payload: {
        accountId: 'ai-account',
        groupId: 'ai-group',
        from: '2026-08-01',
        to: '2026-08-01',
        question: '总结昨天群内发言',
      },
    });
    assert.equal(response.statusCode, 202, response.body);
    const job: LightMyRequestResponse = await waitForAnalysisJob(app, cookie, response.json().id);
    assert.equal(job.json().status, 'succeeded', job.body);
    assert.match(job.json().content, /^AI Test Group日报 2026-07-31\n/u);
    assert.match(job.json().content, /核心讨论话题\n测试模型回答$/u);

    const initialRequest: Record<string, unknown> = providerRequests[providerRequestOffset]!;
    const prompt: string =
      (initialRequest.messages as Array<{ role: string; content: string }>).find(
        (message) => message.role === 'user',
      )?.content ?? '';
    assert.match(prompt, /中文日报/u);
    assert.doesNotMatch(prompt, /用户问题/u);
    const tools: { function?: { name?: string } }[] =
      (initialRequest.tools as Array<{ function?: { name?: string } }> | undefined) ?? [];
    assert.equal(
      tools.some((tool) => tool.function?.name === 'search_chat_messages'),
      false,
    );
    assert.equal(
      tools.some((tool) => tool.function?.name === 'count_chat_messages'),
      true,
    );
  });

  test('searches the whole group archive for a topical group-summary question without dates', async () => {
    const sessionToken: string = generateSessionToken();
    await db.auth.createSession({
      userId: BOOTSTRAP_OWNER_ID,
      tokenHash: hashSessionToken(sessionToken),
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    });
    const cookie: string = `${USER_SESSION_COOKIE}=${sessionToken}`;
    const providerRequestOffset: number = providerRequests.length;

    const response: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/ui/ai/ask',
      headers: { cookie },
      payload: {
        accountId: 'ai-account',
        groupId: 'ai-group',
        from: '2026-08-01',
        to: '2026-08-01',
        question: '你能分析一下群里的养生的东西吗，给我总结一下',
      },
    });
    assert.equal(response.statusCode, 202, response.body);
    const job: LightMyRequestResponse = await waitForAnalysisJob(app, cookie, response.json().id);
    assert.equal(job.json().status, 'succeeded', job.body);

    const initialRequest: Record<string, unknown> = providerRequests[providerRequestOffset]!;
    assert.equal(initialRequest.max_tokens, 100_000);
    const initialPrompt: string =
      (initialRequest.messages as Array<{ role: string; content: string }>).find(
        (message) => message.role === 'user',
      )?.content ?? '';
    assert.match(initialPrompt, /群里.*主题.*搜索工具/u);
    const searchTool:
      | { function: { name: string; description: string; parameters: { required?: string[] } } }
      | undefined = (
      initialRequest.tools as Array<{
        function: { name: string; description: string; parameters: { required?: string[] } };
      }>
    ).find((tool) => tool.function.name === 'search_chat_messages');
    assert.match(searchTool?.function.description ?? '', /当前群的整个归档/u);
    assert.deepEqual(searchTool?.function.parameters.required, ['query']);

    const continuedMessages = providerRequests[providerRequestOffset + 1]?.messages as
      | Array<{
          role: string;
          content: string;
        }>
      | undefined;
    assert.equal(continuedMessages?.at(-1)?.role, 'tool');
    const toolResult = JSON.parse(continuedMessages?.at(-1)?.content ?? '{}') as {
      rangeMode?: string;
      effectiveRange?: { fromEpochSeconds?: number | null; toEpochSeconds?: number | null };
      appliedFilters?: { query?: string | null; from?: string | null; to?: string | null };
      messages?: Array<{ messageId?: string }>;
    };
    assert.equal(toolResult.rangeMode, 'group-history');
    assert.deepEqual(toolResult.effectiveRange, { fromEpochSeconds: null, toEpochSeconds: null });
    assert.deepEqual(toolResult.appliedFilters, {
      sender: null,
      query: '养生',
      from: null,
      to: null,
      selectedRangeDefaulted: false,
    });
    assert.deepEqual(
      toolResult.messages?.map((message) => message.messageId),
      ['ai-archive-health-topic'],
    );
  });

  test('keeps two-day summaries and recent-sender summaries on their established range policies', async () => {
    const sessionToken: string = generateSessionToken();
    await db.auth.createSession({
      userId: BOOTSTRAP_OWNER_ID,
      tokenHash: hashSessionToken(sessionToken),
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    });
    const cookie: string = `${USER_SESSION_COOKIE}=${sessionToken}`;
    let providerRequestOffset: number = providerRequests.length;

    const twoDayResponse: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/ui/ai/ask',
      headers: { cookie },
      payload: {
        accountId: 'ai-account',
        groupId: 'ai-group',
        from: '2026-08-01',
        to: '2026-08-01',
        question: '总结这两天群内发言',
      },
    });
    assert.equal(twoDayResponse.statusCode, 202, twoDayResponse.body);
    const twoDayJob: LightMyRequestResponse = await waitForAnalysisJob(app, cookie, twoDayResponse.json().id);
    assert.equal(twoDayJob.json().status, 'succeeded', twoDayJob.body);
    assert.equal(twoDayJob.json().messageCount, 2);
    assert.match(twoDayJob.json().content, /^AI Test Group日报 2026-07-31 至 2026-08-01\n/u);
    const twoDayRequest: Record<string, unknown> = providerRequests[providerRequestOffset]!;
    const twoDayPrompt: string =
      (twoDayRequest.messages as Array<{ role: string; content: string }>).find(
        (message) => message.role === 'user',
      )?.content ?? '';
    assert.match(twoDayPrompt, /ai-yesterday-tombkeeper/u);
    assert.match(twoDayPrompt, /ai-selected-august-1/u);
    const twoDayTools: { function?: { name?: string } }[] =
      (twoDayRequest.tools as Array<{ function?: { name?: string } }> | undefined) ?? [];
    assert.equal(
      twoDayTools.some((tool) => tool.function?.name === 'search_chat_messages'),
      false,
    );

    providerRequestOffset = providerRequests.length;
    const recentSenderResponse: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/ui/ai/ask',
      headers: { cookie },
      payload: {
        accountId: 'ai-account',
        groupId: 'ai-group',
        from: '2026-08-01',
        to: '2026-08-01',
        question: '总结一下tombkeeper最近的发言',
      },
    });
    assert.equal(recentSenderResponse.statusCode, 202, recentSenderResponse.body);
    const recentSenderJob: LightMyRequestResponse = await waitForAnalysisJob(
      app,
      cookie,
      recentSenderResponse.json().id,
    );
    assert.equal(recentSenderJob.json().status, 'succeeded', recentSenderJob.body);
    const recentMessages = providerRequests[providerRequestOffset + 1]?.messages as
      | Array<{
          role: string;
          content: string;
        }>
      | undefined;
    const recentToolResult = JSON.parse(recentMessages?.at(-1)?.content ?? '{}') as {
      effectiveRange?: { fromEpochSeconds?: number; toEpochSeconds?: number };
      appliedFilters?: Record<string, unknown>;
      messages?: Array<{ messageId?: string }>;
    };
    assert.deepEqual(recentToolResult.effectiveRange, {
      fromEpochSeconds: Date.parse('2026-07-29T00:00:00+08:00') / 1000,
      toEpochSeconds: Date.parse('2026-08-01T23:59:59+08:00') / 1000,
    });
    assert.deepEqual(recentToolResult.appliedFilters, {
      sender: 'tombkeeper',
      query: null,
      from: '2026-07-29',
      to: '2026-08-01',
      selectedRangeDefaulted: false,
    });
    assert.deepEqual(
      recentToolResult.messages?.map((message) => message.messageId),
      ['ai-yesterday-tombkeeper'],
    );
  });

  test('creates a daily AI summary schedule with the 00:10 default', async () => {
    const sessionToken: string = generateSessionToken();
    await db.auth.createSession({
      userId: BOOTSTRAP_OWNER_ID,
      tokenHash: hashSessionToken(sessionToken),
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    });
    const response: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/ui/ai/schedules',
      headers: { cookie: `${USER_SESSION_COOKIE}=${sessionToken}` },
      payload: {
        accountId: 'ai-account',
        groupId: 'ai-group',
        prompt: '请重点列出明确的待办与负责人。',
      },
    });

    assert.equal(response.statusCode, 201, response.body);
    const schedule = response.json() as Record<string, unknown>;
    assert.equal(schedule.accountId, 'ai-account');
    assert.equal(schedule.groupId, 'ai-group');
    assert.equal(schedule.enabled, true);
    assert.equal(schedule.time, '00:10');
    assert.equal(schedule.timezone, 'Asia/Shanghai');
    assert.equal(schedule.prompt, '请重点列出明确的待办与负责人。');

    const list: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: '/api/ui/ai/schedules?accountId=ai-account&groupId=ai-group',
      headers: { cookie: `${USER_SESSION_COOKIE}=${sessionToken}` },
    });
    assert.equal(list.statusCode, 200, list.body);
    assert.equal(list.json().schedules.length, 1);
    assert.equal(list.json().schedules[0].id, schedule.id);

    const manuallyTriggered: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: `/api/ui/ai/schedules/${schedule.id}/trigger`,
      headers: { cookie: `${USER_SESSION_COOKIE}=${sessionToken}` },
    });
    assert.equal(manuallyTriggered.statusCode, 202, manuallyTriggered.body);
    const expectedSummaryDate: string = addCalendarDays(
      localScheduleClock(await db.groups.currentEpoch(), 'Asia/Shanghai').date,
      -1,
    );
    assert.equal(manuallyTriggered.json().summaryDate, expectedSummaryDate);

    const duplicateManualTrigger: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: `/api/ui/ai/schedules/${schedule.id}/trigger`,
      headers: { cookie: `${USER_SESSION_COOKIE}=${sessionToken}` },
    });
    assert.equal(duplicateManualTrigger.statusCode, 202, duplicateManualTrigger.body);
    assert.equal(duplicateManualTrigger.json().id, manuallyTriggered.json().id);
    assert.equal(
      (await db.aiSummarySchedules.listRunsForOwner(String(schedule.id), BOOTSTRAP_OWNER_ID, 10)).length,
      1,
    );

    const updated: LightMyRequestResponse = await app.inject({
      method: 'PATCH',
      url: `/api/ui/ai/schedules/${schedule.id}`,
      headers: { cookie: `${USER_SESSION_COOKIE}=${sessionToken}` },
      payload: { enabled: false, time: '07:30', timezone: 'Asia/Tokyo', prompt: null },
    });
    assert.equal(updated.statusCode, 200, updated.body);
    assert.equal(updated.json().enabled, false);
    assert.equal(updated.json().time, '07:30');
    assert.equal(updated.json().timezone, 'Asia/Tokyo');
    assert.equal(updated.json().prompt, null);

    const disabledTrigger: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: `/api/ui/ai/schedules/${schedule.id}/trigger`,
      headers: { cookie: `${USER_SESSION_COOKIE}=${sessionToken}` },
    });
    assert.equal(disabledTrigger.statusCode, 409, disabledTrigger.body);

    const deleted: LightMyRequestResponse = await app.inject({
      method: 'DELETE',
      url: `/api/ui/ai/schedules/${schedule.id}`,
      headers: { cookie: `${USER_SESSION_COOKIE}=${sessionToken}` },
    });
    assert.equal(deleted.statusCode, 204, deleted.body);
  });

  test('supports owner-scoped prompt profile CRUD and schedule binding', async () => {
    const token: string = generateSessionToken();
    await db.auth.createSession({
      userId: BOOTSTRAP_OWNER_ID,
      tokenHash: hashSessionToken(token),
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    });
    const headers: { cookie: string } = { cookie: `${USER_SESSION_COOKIE}=${token}` };
    const created: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/ui/ai/prompt-profiles',
      headers,
      payload: { name: 'Route Profile', promptOverlay: '只看待办', isDefault: true },
    });
    assert.equal(created.statusCode, 201, created.body);
    const profile: AiPromptProfileResponse = created.json();
    const duplicate: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/ui/ai/prompt-profiles',
      headers,
      payload: { name: 'route profile', promptOverlay: 'duplicate' },
    });
    assert.equal(duplicate.statusCode, 409, duplicate.body);
    const renamed: LightMyRequestResponse = await app.inject({
      method: 'PATCH',
      url: `/api/ui/ai/prompt-profiles/${profile.id}`,
      headers,
      payload: { name: 'Renamed' },
    });
    assert.equal(renamed.statusCode, 200);
    assert.equal(renamed.json().version, 1);
    const edited: LightMyRequestResponse = await app.inject({
      method: 'PATCH',
      url: `/api/ui/ai/prompt-profiles/${profile.id}`,
      headers,
      payload: { promptOverlay: '新的关注点' },
    });
    assert.equal(edited.json().version, 2);
    const schedule: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/ui/ai/schedules',
      headers,
      payload: {
        accountId: 'ai-account',
        groupId: 'ai-group',
        prompt: '调度附加文本',
        promptProfileId: profile.id,
      },
    });
    assert.equal(schedule.statusCode, 201, schedule.body);
    assert.equal(schedule.json().promptProfileId, profile.id);
    const listed: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: '/api/ui/ai/prompt-profiles',
      headers,
    });
    assert.equal(listed.statusCode, 200);
    assert.equal(listed.json().profiles.length, 1);
    const triggerDate: string = addCalendarDays(
      localScheduleClock(await db.groups.currentEpoch(), 'Asia/Shanghai').date,
      -1,
    );
    await db.messages.upsertMessage({
      accountId: 'ai-account',
      groupId: 'ai-group',
      messageId: 'profile-route-trigger-message',
      messageTime: Math.floor(Date.parse(`${triggerDate}T12:00:00+08:00`) / 1000),
      senderUid: 'profile-route-user',
      senderName: 'Profile User',
      content: '调度测试消息',
      rawJson: {},
    });
    const trigger: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: `/api/ui/ai/schedules/${schedule.json().id}/trigger`,
      headers,
    });
    assert.equal(trigger.statusCode, 202, trigger.body);
    let job: Record<string, unknown> | null = null;
    for (let attempt: number = 0; attempt < 100 && !job; attempt += 1) {
      const runs: LightMyRequestResponse = await app.inject({
        method: 'GET',
        url: `/api/ui/ai/schedules/${schedule.json().id}/runs`,
        headers,
      });
      job = runs.json().runs?.[0]?.job ?? null;
      if (!job) await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(job);
    assert.equal(job.promptTemplateId, 'conversation.summary.v1');
    assert.equal(job.promptTemplateVersion, 1);
    assert.equal(job.promptProfileName, 'Renamed');
    assert.equal(job.promptProfileVersion, 2);
    const storedJob: Awaited<ReturnType<typeof db.aiAnalysisJobs.getForOwner>> =
      await db.aiAnalysisJobs.getForOwner(String(job.id), BOOTSTRAP_OWNER_ID);
    assert.match(storedJob?.summaryPrompt ?? '', /不可信用户关注点/u);
    assert.match(storedJob?.summaryPrompt ?? '', /"source":"profile"/u);
    assert.match(storedJob?.summaryPrompt ?? '', /新的关注点/u);
    assert.match(storedJob?.summaryPrompt ?? '', /"source":"schedule"/u);
    assert.match(storedJob?.summaryPrompt ?? '', /调度附加文本/u);
    const other: Awaited<ReturnType<typeof db.auth.register>> = await db.auth.register({
      username: 'profile-route-other',
      passwordHash: 'test-only-password-hash',
      registrationEnabled: true,
    });
    const otherProfile: Awaited<ReturnType<typeof db.aiPromptProfiles.create>> =
      await db.aiPromptProfiles.create({
        ownerUserId: other.id,
        name: 'Other Profile',
        promptOverlay: 'other',
      });
    const crossOwner: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/ui/ai/schedules',
      headers,
      payload: { accountId: 'ai-account', groupId: 'ai-group', promptProfileId: otherProfile.id },
    });
    assert.equal(crossOwner.statusCode, 404);
    const deleted: LightMyRequestResponse = await app.inject({
      method: 'DELETE',
      url: `/api/ui/ai/prompt-profiles/${profile.id}`,
      headers,
    });
    assert.equal(deleted.statusCode, 204);
    assert.equal(
      (await db.aiSummarySchedules.getForOwner(schedule.json().id, BOOTSTRAP_OWNER_ID))?.promptProfileId,
      null,
    );
    assert.equal(
      (await db.aiAnalysisJobs.getForOwner(String(job.id), BOOTSTRAP_OWNER_ID))?.promptProfileId,
      profile.id,
    );

    const legacySchedule: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/ui/ai/schedules',
      headers,
      payload: { accountId: 'ai-account', groupId: 'ai-group', prompt: '旧版任务关注点' },
    });
    assert.equal(legacySchedule.statusCode, 201, legacySchedule.body);
    await db.messages.upsertMessage({
      accountId: 'ai-account',
      groupId: 'ai-group',
      messageId: 'legacy-route-trigger-message',
      messageTime: Math.floor(Date.parse(`${triggerDate}T13:00:00+08:00`) / 1000),
      senderUid: 'legacy-route-user',
      senderName: 'Legacy User',
      content: '无配置调度测试消息',
      rawJson: {},
    });
    const legacyTrigger: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: `/api/ui/ai/schedules/${legacySchedule.json().id}/trigger`,
      headers,
    });
    assert.equal(legacyTrigger.statusCode, 202, legacyTrigger.body);
    let legacyJob: Record<string, unknown> | null = null;
    for (let attempt: number = 0; attempt < 100 && !legacyJob; attempt += 1) {
      const runs: LightMyRequestResponse = await app.inject({
        method: 'GET',
        url: `/api/ui/ai/schedules/${legacySchedule.json().id}/runs`,
        headers,
      });
      legacyJob = runs.json().runs?.[0]?.job ?? null;
      if (!legacyJob) await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(legacyJob);
    const legacyStoredJob: Awaited<ReturnType<typeof db.aiAnalysisJobs.getForOwner>> =
      await db.aiAnalysisJobs.getForOwner(String(legacyJob.id), BOOTSTRAP_OWNER_ID);
    assert.equal(legacyStoredJob?.summaryPrompt, '旧版任务关注点');
  });

  test('keeps scheduled digest runs owner-scoped', async () => {
    const schedule: Awaited<ReturnType<typeof db.aiSummarySchedules.create>> =
      await db.aiSummarySchedules.create({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        accountId: 'ai-account',
        groupId: 'ai-group',
        timeZone: 'Asia/Shanghai',
        scheduledTime: '00:10',
        nextRunDate: '2099-01-01',
      });
    const otherUser: Awaited<ReturnType<typeof db.auth.register>> = await db.auth.register({
      username: 'other-ai-schedule-owner',
      passwordHash: 'test-only-password-hash',
      registrationEnabled: true,
    });
    const sessionToken: string = generateSessionToken();
    await db.auth.createSession({
      userId: otherUser.id,
      tokenHash: hashSessionToken(sessionToken),
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    });
    const cookie: string = `${USER_SESSION_COOKIE}=${sessionToken}`;

    const trigger: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: `/api/ui/ai/schedules/${schedule.id}/trigger`,
      headers: { cookie },
    });
    assert.equal(trigger.statusCode, 404, trigger.body);

    const runs: LightMyRequestResponse = await app.inject({
      method: 'GET',
      url: `/api/ui/ai/schedules/${schedule.id}/runs`,
      headers: { cookie },
    });
    assert.equal(runs.statusCode, 404, runs.body);
  });

  test('authorizes 昨天 and retrieves the previous local calendar day', async () => {
    const sessionToken: string = generateSessionToken();
    await db.auth.createSession({
      userId: BOOTSTRAP_OWNER_ID,
      tokenHash: hashSessionToken(sessionToken),
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    });
    const cookie: string = `${USER_SESSION_COOKIE}=${sessionToken}`;
    const providerRequestOffset: number = providerRequests.length;

    const response: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/ui/ai/ask',
      headers: { cookie },
      payload: {
        accountId: 'ai-account',
        groupId: 'ai-group',
        from: '2026-08-01',
        to: '2026-08-01',
        question: '总结一下昨天用户tombkeeper的发言',
      },
    });
    assert.equal(response.statusCode, 202, response.body);
    const job: LightMyRequestResponse = await waitForAnalysisJob(app, cookie, response.json().id);
    assert.equal(job.json().status, 'succeeded', job.body);

    const initialRequest: Record<string, unknown> = providerRequests[providerRequestOffset]!;
    const tool: { function: { description: string; parameters: { properties: Record<string, unknown> } } } = (
      initialRequest.tools as Array<{
        function: { description: string; parameters: { properties: Record<string, unknown> } };
      }>
    )[0];
    assert.ok(tool?.function.parameters.properties.from);
    assert.ok(tool?.function.parameters.properties.to);
    assert.match(tool?.function.description ?? '', /2026-07-31 至 2026-07-31/u);

    const continuedMessages = providerRequests[providerRequestOffset + 1]?.messages as Array<{
      role: string;
      content: string;
    }>;
    const toolResult = JSON.parse(continuedMessages.at(-1)?.content ?? '{}') as {
      rangeMode?: string;
      effectiveRange?: { fromEpochSeconds?: number; toEpochSeconds?: number };
      appliedFilters?: { sender?: string; from?: string; to?: string };
      messages?: Array<{ messageId?: string }>;
    };
    assert.equal(toolResult.rangeMode, 'group-history');
    assert.deepEqual(toolResult.effectiveRange, {
      fromEpochSeconds: Date.parse('2026-07-31T00:00:00+08:00') / 1000,
      toEpochSeconds: Date.parse('2026-07-31T23:59:59+08:00') / 1000,
    });
    assert.deepEqual(toolResult.appliedFilters, {
      sender: 'tombkeeper',
      query: null,
      from: '2026-07-31',
      to: '2026-07-31',
      selectedRangeDefaulted: false,
    });
    assert.deepEqual(
      toolResult.messages?.map((message) => message.messageId),
      ['ai-yesterday-tombkeeper'],
    );
  });

  test('summarizes an approved historical day from complete direct evidence without search rounds', async () => {
    await db.groups.upsertGroup('ai-account', 'ai-full-history-group', 'AI Full History Group');
    const dayStart: number = Date.parse('2026-07-31T00:00:00+08:00') / 1000;
    for (let index: number = 1; index <= 103; index += 1) {
      await db.messages.upsertMessage({
        accountId: 'ai-account',
        groupId: 'ai-full-history-group',
        messageId: `ai-full-history-${String(index).padStart(3, '0')}`,
        messageTime: dayStart + index * 60,
        senderUid: `full-sender-${index % 3}`,
        senderName: `群友${index % 3}`,
        content: `昨天第 ${index} 条发言：${'内容'.repeat(700)}`,
        rawJson: {},
      });
    }
    const sessionToken: string = generateSessionToken();
    await db.auth.createSession({
      userId: BOOTSTRAP_OWNER_ID,
      tokenHash: hashSessionToken(sessionToken),
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    });
    const cookie: string = `${USER_SESSION_COOKIE}=${sessionToken}`;
    const providerRequestOffset: number = providerRequests.length;

    const response: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/ui/ai/ask',
      headers: { cookie },
      payload: {
        accountId: 'ai-account',
        groupId: 'ai-full-history-group',
        from: '2026-08-01',
        to: '2026-08-01',
        question: '请完整覆盖昨天全部发言并总结',
      },
    });
    assert.equal(response.statusCode, 202, response.body);
    assert.equal(response.json().messageCount, 103);
    assert.equal(response.json().sampledMessageCount, 103);
    const job: LightMyRequestResponse = await waitForAnalysisJob(app, cookie, response.json().id);
    assert.equal(job.json().status, 'succeeded', job.body);
    assert.match(job.json().content, /已完整覆盖昨天 103 条/u);
    assert.equal(job.json().messageCount, 103);
    assert.equal(job.json().sampledMessageCount, 103);
    assert.equal(job.json().usedMessageCount, 103);
    assert.equal(job.json().truncated, false);
    const prompts: string[] = providerRequests
      .slice(providerRequestOffset)
      .map(
        (request) =>
          (request.messages as Array<{ role: string; content: string }>).find(
            (message) => message.role === 'user',
          )?.content ?? '',
      );
    assert.equal(
      prompts.length,
      1,
      'complete evidence that fits the model budget should be sent in one batch',
    );
    assert.ok(prompts.some((prompt) => prompt.includes('ai-full-history-001')));
    assert.ok(prompts.some((prompt) => prompt.includes('ai-full-history-103')));
  });

  test('does not reopen a complete historical summary through bounded search', async () => {
    await db.groups.upsertGroup('ai-account', 'ai-complete-summary-group', 'AI Complete Summary Group');
    const dayStart: number = Date.parse('2026-07-31T00:00:00+08:00') / 1000;
    for (let index: number = 1; index <= 103; index += 1) {
      await db.messages.upsertMessage({
        accountId: 'ai-account',
        groupId: 'ai-complete-summary-group',
        messageId: `ai-complete-summary-${String(index).padStart(3, '0')}`,
        messageTime: dayStart + index * 60,
        senderUid: `summary-sender-${index % 3}`,
        senderName: `总结群友${index % 3}`,
        content: `昨天第 ${index} 条总结发言：${'内容'.repeat(700)}`,
        rawJson: {},
      });
    }
    const sessionToken: string = generateSessionToken();
    await db.auth.createSession({
      userId: BOOTSTRAP_OWNER_ID,
      tokenHash: hashSessionToken(sessionToken),
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    });
    const cookie: string = `${USER_SESSION_COOKIE}=${sessionToken}`;
    const providerRequestOffset: number = providerRequests.length;

    const response: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/ui/ai/summary',
      headers: { cookie },
      payload: {
        accountId: 'ai-account',
        groupId: 'ai-complete-summary-group',
        from: '2026-07-31',
        to: '2026-07-31',
      },
    });
    assert.equal(response.statusCode, 202, response.body);
    const job: LightMyRequestResponse = await waitForAnalysisJob(app, cookie, response.json().id);
    assert.equal(job.json().status, 'succeeded', job.body);
    assert.equal(job.json().messageCount, 103);
    assert.equal(job.json().sampledMessageCount, 103);
    assert.equal(job.json().usedMessageCount, 103);
    const analysisRequests: Array<Record<string, unknown>> = providerRequests.slice(providerRequestOffset);
    const searchToolRequests: Array<Record<string, unknown>> = analysisRequests.filter(
      (request: Record<string, unknown>): boolean =>
        Array.isArray(request.tools) &&
        request.tools.some(
          (tool: unknown): boolean =>
            typeof tool === 'object' &&
            tool !== null &&
            'function' in tool &&
            typeof (tool as { function?: unknown }).function === 'object' &&
            (tool as { function: { name?: unknown } }).function.name === 'search_chat_messages',
        ),
    );
    assert.equal(
      searchToolRequests.length,
      0,
      'complete historical summaries should not reopen bounded search',
    );
  });

  test('approves dynamic relative windows and days for question history search', async () => {
    const sessionToken: string = generateSessionToken();
    await db.auth.createSession({
      userId: BOOTSTRAP_OWNER_ID,
      tokenHash: hashSessionToken(sessionToken),
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    });
    const cookie: string = `${USER_SESSION_COOKIE}=${sessionToken}`;
    const providerRequestOffset: number = providerRequests.length;

    const relativeWindowResponse: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/ui/ai/ask',
      headers: { cookie },
      payload: {
        accountId: 'ai-account',
        groupId: 'ai-group',
        from: '2026-08-01',
        to: '2026-08-01',
        question: '总结用户tombkeeper近七天发言',
      },
    });
    assert.equal(relativeWindowResponse.statusCode, 202, relativeWindowResponse.body);
    const relativeWindowJob: LightMyRequestResponse = await waitForAnalysisJob(
      app,
      cookie,
      relativeWindowResponse.json().id,
    );
    assert.equal(relativeWindowJob.json().status, 'succeeded', relativeWindowJob.body);

    const relativeWindowInitialRequest: Record<string, unknown> = providerRequests[providerRequestOffset]!;
    const relativeWindowTool: {
      function: { description: string; parameters: { properties: Record<string, unknown> } };
    } = (
      relativeWindowInitialRequest.tools as Array<{
        function: { description: string; parameters: { properties: Record<string, unknown> } };
      }>
    )[0];
    assert.ok(relativeWindowTool?.function.parameters.properties.from);
    assert.ok(relativeWindowTool?.function.parameters.properties.to);
    assert.match(relativeWindowTool?.function.description ?? '', /2026-07-26 至 2026-08-01/u);

    const relativeWindowContinuedMessages = providerRequests[providerRequestOffset + 1]?.messages as Array<{
      role: string;
      content: string;
    }>;
    const relativeWindowToolResult = JSON.parse(relativeWindowContinuedMessages.at(-1)?.content ?? '{}') as {
      rangeMode?: string;
      effectiveRange?: { fromEpochSeconds?: number; toEpochSeconds?: number };
      appliedFilters?: { sender?: string; from?: string; to?: string };
      messages?: Array<{ messageId?: string }>;
    };
    assert.equal(relativeWindowToolResult.rangeMode, 'group-history');
    assert.deepEqual(relativeWindowToolResult.effectiveRange, {
      fromEpochSeconds: Date.parse('2026-07-26T00:00:00+08:00') / 1000,
      toEpochSeconds: Date.parse('2026-08-01T23:59:59+08:00') / 1000,
    });
    assert.deepEqual(relativeWindowToolResult.appliedFilters, {
      sender: 'tombkeeper',
      query: null,
      from: '2026-07-26',
      to: '2026-08-01',
      selectedRangeDefaulted: false,
    });
    assert.deepEqual(relativeWindowToolResult.messages?.map((message) => message.messageId).sort(), [
      'ai-window-tombkeeper',
      'ai-yesterday-tombkeeper',
    ]);

    const sevenDaysAgoResponse: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/ui/ai/ask',
      headers: { cookie },
      payload: {
        accountId: 'ai-account',
        groupId: 'ai-group',
        from: '2026-08-01',
        to: '2026-08-01',
        question: '总结七天前的群内发言',
      },
    });
    assert.equal(sevenDaysAgoResponse.statusCode, 202, sevenDaysAgoResponse.body);
    const sevenDaysAgoJob: LightMyRequestResponse = await waitForAnalysisJob(
      app,
      cookie,
      sevenDaysAgoResponse.json().id,
    );
    assert.equal(sevenDaysAgoJob.json().status, 'succeeded', sevenDaysAgoJob.body);

    const sevenDaysInitialRequest: Record<string, unknown> = providerRequests[providerRequestOffset + 2]!;
    const sevenDaysPrompt: string =
      (sevenDaysInitialRequest.messages as Array<{ role: string; content: string }>).find(
        (message) => message.role === 'user',
      )?.content ?? '';
    assert.match(sevenDaysPrompt, /2026-07-25/u);
    const sevenDaysSearchTool: { function: { name: string } } | undefined = (
      sevenDaysInitialRequest.tools as
        | Array<{
            function: { name: string };
          }>
        | undefined
    )?.find((tool) => tool.function.name === 'search_chat_messages');
    assert.equal(sevenDaysSearchTool, undefined);
  });

  test('lets the model resolve recent-period questions with paired dates', async () => {
    const sessionToken: string = generateSessionToken();
    await db.auth.createSession({
      userId: BOOTSTRAP_OWNER_ID,
      tokenHash: hashSessionToken(sessionToken),
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    });
    const cookie: string = `${USER_SESSION_COOKIE}=${sessionToken}`;
    const providerRequestOffset: number = providerRequests.length;

    const response: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/ui/ai/ask',
      headers: { cookie },
      payload: {
        accountId: 'ai-account',
        groupId: 'ai-group',
        from: '2026-08-01',
        to: '2026-08-01',
        question: '总结最近几天用户tombkeeper的发言',
      },
    });
    assert.equal(response.statusCode, 202, response.body);
    const job: LightMyRequestResponse = await waitForAnalysisJob(app, cookie, response.json().id);
    assert.equal(job.json().status, 'succeeded', job.body);

    const initialRequest: Record<string, unknown> = providerRequests[providerRequestOffset]!;
    const tool: { function: { parameters: { properties: Record<string, unknown> } } } = (
      initialRequest.tools as Array<{
        function: { parameters: { properties: Record<string, unknown> } };
      }>
    )[0];
    assert.ok(tool?.function.parameters.properties.from);
    assert.ok(tool?.function.parameters.properties.to);

    const continuedMessages = providerRequests[providerRequestOffset + 1]?.messages as Array<{
      role: string;
      content: string;
    }>;
    const toolResult = JSON.parse(continuedMessages.at(-1)?.content ?? '{}') as {
      effectiveRange?: { fromEpochSeconds?: number; toEpochSeconds?: number };
      appliedFilters?: { from?: string; to?: string };
      messages?: Array<{ messageId?: string }>;
    };
    assert.deepEqual(toolResult.effectiveRange, {
      fromEpochSeconds: Date.parse('2026-07-29T00:00:00+08:00') / 1000,
      toEpochSeconds: Date.parse('2026-08-01T23:59:59+08:00') / 1000,
    });
    assert.deepEqual(toolResult.appliedFilters, {
      sender: 'tombkeeper',
      query: null,
      from: '2026-07-29',
      to: '2026-08-01',
      selectedRangeDefaulted: false,
    });
    assert.deepEqual(
      toolResult.messages?.map((message) => message.messageId),
      ['ai-yesterday-tombkeeper'],
    );
  });

  test('keeps invalid explicit dates locked to the selected range', async () => {
    const sessionToken: string = generateSessionToken();
    await db.auth.createSession({
      userId: BOOTSTRAP_OWNER_ID,
      tokenHash: hashSessionToken(sessionToken),
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    });
    const cookie: string = `${USER_SESSION_COOKIE}=${sessionToken}`;
    const providerRequestOffset: number = providerRequests.length;

    const response: LightMyRequestResponse = await app.inject({
      method: 'POST',
      url: '/api/ui/ai/ask',
      headers: { cookie },
      payload: {
        accountId: 'ai-account',
        groupId: 'ai-group',
        from: '2026-08-01',
        to: '2026-08-01',
        question: '请查找 2026-02-30 的发布计划。',
      },
    });
    assert.equal(response.statusCode, 202, response.body);
    const job: LightMyRequestResponse = await waitForAnalysisJob(app, cookie, response.json().id);
    assert.equal(job.json().status, 'succeeded', job.body);

    const initialRequest: Record<string, unknown> = providerRequests[providerRequestOffset]!;
    const tool: { function: { parameters: { properties: Record<string, unknown> } } } = (
      initialRequest.tools as Array<{
        function: { parameters: { properties: Record<string, unknown> } };
      }>
    )[0];
    assert.equal(tool?.function.parameters.properties.from, undefined);
    assert.equal(tool?.function.parameters.properties.to, undefined);

    const continuedMessages = providerRequests[providerRequestOffset + 1]?.messages as Array<{
      role: string;
      content: string;
    }>;
    assert.match(continuedMessages.at(-1)?.content ?? '', /not allowed|不允许|failed/iu);
    assert.doesNotMatch(continuedMessages.at(-1)?.content ?? '', /ai-yesterday-tombkeeper/u);
  });
  test('summarizes the owned unread snapshot without advancing the cursor', async () => {
    const accountId = 'ai-account' satisfies string,
      groupId = 'unread-summary-test' satisfies string;
    await db.groups.upsertGroup(accountId, groupId, 'Unread fixture');
    const message = (messageId: string): Promise<{ changed: boolean; inserted: boolean }> =>
      db.messages.upsertMessage({
        accountId,
        groupId,
        messageId,
        messageTime: 1_800_000_000,
        senderUid: 'user',
        content: `fixture-evidence-${messageId}.`,
        rawJson: {},
      });
    for (const id of ['8', '9', '10', '12']) await message(id);
    await db.groups.markRead(BOOTSTRAP_OWNER_ID, accountId, groupId, '9');
    const token: string = generateSessionToken();
    await db.auth.createSession({
      userId: BOOTSTRAP_OWNER_ID,
      tokenHash: hashSessionToken(token),
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    });
    const cookie: string = `${USER_SESSION_COOKIE}=${token}`;
    const submit = (): Promise<LightMyRequestResponse> =>
      app.inject({
        method: 'POST',
        url: `/api/ui/accounts/${accountId}/groups/${groupId}/unread-summary`,
        headers: { cookie },
      });
    const submitted: LightMyRequestResponse = await submit();
    assert.equal(submitted.statusCode, 202, submitted.body);
    const {
      id,
      throughMessageId,
      messageCount,
    }: { id: string; throughMessageId: string; messageCount: number } = submitted.json();
    assert.equal(throughMessageId, '12');
    assert.equal(messageCount, 2);
    assert.equal((await db.groups.readState(BOOTSTRAP_OWNER_ID, accountId, groupId)).readMessageId, '9');
    await message('11'); // a late backfill within the frozen range
    await db.groups.markRead(BOOTSTRAP_OWNER_ID, accountId, groupId, '12');
    const completed: LightMyRequestResponse = await waitForAnalysisJob(app, cookie, id);
    assert.equal(completed.json().status, 'succeeded', completed.body);
    assert.equal(completed.json().sampledMessageCount, 2);
    const evidence: string = JSON.stringify(providerRequests.at(-1));
    assert.match(evidence, /fixture-evidence-10/);
    assert.match(evidence, /fixture-evidence-12/);
    assert.doesNotMatch(evidence, /fixture-evidence-(8|9|11)\./);
    assert.equal((await submit()).json().code, 'NO_UNREAD_MESSAGES');
    const result: LightMyRequestResponse = await app.inject({
      url: `/api/ui/ai/unread-summaries/${id}`,
      headers: { cookie },
    });
    assert.equal(result.json().content, completed.json().content);
    assert.equal(new URL(result.json().citations[0].url).searchParams.get('messageId'), '10');
    assert.equal(await db.groups.unreadSnapshot('another-owner', accountId, groupId, 10), undefined);
  });

  test('exposes multi-provider availableModels and executes per-request model/reasoning/params overrides with reasoning trace persistence', async () => {
    const reasoningRequests: Array<Record<string, unknown>> = [];
    const reasoningServer = createServer((req: IncomingMessage, res: ServerResponse): void => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        reasoningRequests.push(parsed);
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: '经核实，发布了计划 [ai-message-1]。',
                  reasoning_content: 'Step 1: check message ai-message-1.\nStep 2: summarize.',
                },
              },
            ],
          }),
        );
      });
    });
    await new Promise<void>((resolve, reject) => {
      reasoningServer.once('error', reject);
      reasoningServer.listen({ host: '127.0.0.1', port: 0 }, () => resolve());
    });
    const reasoningAddr = reasoningServer.address() as AddressInfo;
    const reasoningBaseUrl = `http://127.0.0.1:${reasoningAddr.port}/v1`;

    const qwenProfile = await db.llmSettings.createSavedProfile({
      name: 'Qwen DashScope',
      provider: 'qwen',
      templateId: 'qwen',
      enabled: true,
      protocol: 'chat-completions',
      baseUrl: reasoningBaseUrl,
      model: 'qwen-plus',
      models: [
        {
          id: 'qwen-plus',
          name: 'Qwen Plus',
          enabled: true,
          protocol: 'chat-completions',
          supportsReasoning: true,
          reasoningWireMode: 'qwen_thinking',
          reasoningEfforts: ['off', 'low', 'medium', 'high'],
          defaultReasoningEffort: 'off',
          contextWindow: 131_072,
        },
        {
          id: 'qwen-disabled',
          name: 'Qwen Disabled',
          enabled: false,
        },
      ],
      apiKey: 'super-secret-qwen-key',
    });
    const localOllamaProfile = await db.llmSettings.createSavedProfile({
      name: 'Local Ollama',
      provider: 'ollama',
      templateId: 'ollama',
      enabled: true,
      protocol: 'chat-completions',
      baseUrl: reasoningBaseUrl,
      model: 'qwen3:8b',
      apiKey: '',
    });
    const disabledProfile = await db.llmSettings.createSavedProfile({
      name: 'Disabled Provider',
      provider: 'deepseek',
      templateId: 'deepseek',
      enabled: false,
      protocol: 'chat-completions',
      baseUrl: reasoningBaseUrl,
      model: 'deepseek-reasoner',
      apiKey: 'disabled-secret',
    });

    const token: string = generateSessionToken();
    await db.auth.createSession({
      userId: BOOTSTRAP_OWNER_ID,
      tokenHash: hashSessionToken(token),
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    });
    const cookie: string = `${USER_SESSION_COOKIE}=${token}`;
    try {
      const ctxRes = await app.inject({
        method: 'POST',
        url: '/api/ui/ai/context',
        headers: { cookie },
        payload: {
          accountId: 'ai-account',
          groupId: 'ai-group',
          from: '2026-07-01',
          to: '2026-07-01',
        },
      });
      assert.equal(ctxRes.statusCode, 200, ctxRes.body);
      assert.doesNotMatch(ctxRes.body, /super-secret-qwen-key|disabled-secret/);
      const models = ctxRes.json().availableModels as Array<{
        profileId: string;
        modelId: string;
        isDefault: boolean;
        supportsReasoning: boolean;
        reasoningWireMode: string;
      }>;
      assert.ok(models.some((m) => m.profileId === qwenProfile.id && m.modelId === 'qwen-plus' && m.supportsReasoning));
      assert.ok(models.some((m) => m.profileId === localOllamaProfile.id && m.modelId === 'qwen3:8b'));
      assert.equal(
        models.some((m) => m.modelId === 'qwen-disabled' || m.profileId === disabledProfile.id),
        false,
      );
      assert.equal(models.filter((m) => m.isDefault).length, 1);

      // Rejects invalid params and disabled profile/model
      const badTemp = await app.inject({
        method: 'POST',
        url: '/api/ui/ai/ask',
        headers: { cookie },
        payload: {
          accountId: 'ai-account',
          groupId: 'ai-group',
          from: '2026-07-01',
          to: '2026-07-01',
          question: '谁讨论了发布计划？',
          params: { temperature: 2.5 },
        },
      });
      assert.equal(badTemp.statusCode, 400);

      const disabledProfileAsk = await app.inject({
        method: 'POST',
        url: '/api/ui/ai/ask',
        headers: { cookie },
        payload: {
          accountId: 'ai-account',
          groupId: 'ai-group',
          from: '2026-07-01',
          to: '2026-07-01',
          question: '谁讨论了发布计划？',
          profileId: disabledProfile.id,
        },
      });
      assert.equal(disabledProfileAsk.statusCode, 400);

      // Submit ask with Qwen profile + reasoningEffort + params override
      const askRes = await app.inject({
        method: 'POST',
        url: '/api/ui/ai/ask',
        headers: { cookie },
        payload: {
          accountId: 'ai-account',
          groupId: 'ai-group',
          from: '2026-07-01',
          to: '2026-07-01',
          question: '谁讨论了发布计划？',
          profileId: qwenProfile.id,
          model: 'qwen-plus',
          reasoningEffort: 'high',
          params: { temperature: 0.4, maxTokens: 4096 },
        },
      });
      assert.equal(askRes.statusCode, 202, askRes.body);
      const jobId: string = askRes.json().id;
      assert.equal(askRes.json().profileId, qwenProfile.id);
      assert.equal(askRes.json().reasoningEffort, 'high');
      assert.deepEqual(askRes.json().params, { temperature: 0.4, maxTokens: 4096 });

      const finished = await waitForAnalysisJob(app, cookie, jobId);
      assert.equal(finished.json().status, 'succeeded', finished.body);
      assert.equal(finished.json().profileId, qwenProfile.id);
      assert.equal(finished.json().model, 'qwen-plus');
      assert.equal(finished.json().reasoningEffort, 'high');
      assert.equal(
        finished.json().reasoningContent,
        'Step 1: check message ai-message-1.\nStep 2: summarize.',
      );
      assert.deepEqual(finished.json().params, { temperature: 0.4, maxTokens: 4096 });
      assert.equal(reasoningRequests.length, 1);
      assert.equal(reasoningRequests[0]?.model, 'qwen-plus');
      assert.equal(reasoningRequests[0]?.enable_thinking, true);
      assert.equal(reasoningRequests[0]?.thinking_budget, 16384);
      assert.equal(reasoningRequests[0]?.temperature, 0.4);
      assert.equal(reasoningRequests[0]?.max_tokens, 4096);
    } finally {
      await db.llmSettings.deleteSavedProfile(testConfig(providerBaseUrl).llm, qwenProfile.id);
      await db.llmSettings.deleteSavedProfile(testConfig(providerBaseUrl).llm, localOllamaProfile.id);
      await db.llmSettings.deleteSavedProfile(testConfig(providerBaseUrl).llm, disabledProfile.id);
      await new Promise<void>((resolve, reject) =>
        reasoningServer.close((err) => (err ? reject(err) : resolve())),
      );
    }
  });
});
