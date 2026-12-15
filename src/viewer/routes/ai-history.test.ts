import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import Fastify, { type FastifyInstance } from 'fastify';
import type { AppConfig } from '../../config.js';
import type { ChatDatabase } from '../../db/index.js';
import type { AiAnalysisJob, CreateAiAnalysisJobInput } from '../../db/repo/ai-analysis-jobs.js';
import { hashSessionToken, USER_SESSION_COOKIE } from '../../auth/session.js';
import type { ViewerContext } from '../context.js';
import { registerUserSessionAuthHook } from '../user-auth.js';
import { registerAiRoutes } from './ai.js';
import type { TaskUpdateEvent } from '../../types.js';
import type {
  AiHistoryDetailResponse,
  AiHistoryItem,
  AiHistoryListResponse,
  AiHistoryQuery,
} from '../contracts/ai.js';
import { ConversationAnalysisRuntime } from '../../ai-analysis/ai-analysis-runtime.js';

const OWNER_ID = 'owner-user-1';
const OTHER_OWNER_ID = 'owner-user-2';
const JOB_UUID_1 = '11111111-1111-4111-8111-111111111111';
const JOB_UUID_2 = '22222222-2222-4222-8222-222222222222';
const JOB_UUID_3 = '33333333-3333-4333-8333-333333333333';
const JOB_UUID_OTHER = '44444444-4444-4444-8444-444444444444';
const JOB_UUID_MISSING = '99999999-9999-4999-8999-999999999999';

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
      apiKey: 'test-key',
      model: 'stream-model',
      maxMessages: 2000,
      maxInputCharacters: 1_000_000,
      maxOutputTokens: 100_000,
      requestsPerWindow: 20,
      rateLimitWindowSeconds: 60,
      maxConcurrentRequests: 2,
      requestTimeoutMs: 60_000,
      maxResponseBytes: 2 * 1024 * 1024,
      maxQueuedJobsPerUser: 16,
    },
    governorMode: 'enforce',
    weiboRateLimit: { burst: 3, intervalMs: 2000 },
    catchupIntervalMsRange: [3000, 8000],
  };
}

function makeJob(overrides: Partial<AiAnalysisJob> & { id: string }): AiAnalysisJob {
  return {
    ownerUserId: OWNER_ID,
    accountId: 'acc-1',
    groupId: 'grp-alpha',
    fromDate: '2025-08-01',
    toDate: '2025-08-01',
    kind: 'ask',
    question: 'What tea was discussed?',
    summaryPrompt: null,
    unreadSnapshot: null,
    promptTemplateId: 'conversation.ask.v1',
    promptTemplateVersion: 1,
    promptProfileId: null,
    promptProfileVersion: null,
    promptProfileName: null,
    timeZone: 'Asia/Shanghai',
    allowSend: false,
    status: 'succeeded',
    claimToken: null,
    runAttempts: 1,
    writeStartedAt: null,
    scheduleRunId: null,
    messageCount: 10,
    sampledMessageCount: 10,
    processedChunks: 1,
    totalChunks: 1,
    usedMessageCount: 10,
    truncated: false,
    profileId: 'prof-1',
    model: 'stream-model',
    reasoningEffort: 'medium',
    reasoningContent: 'Initial reasoning',
    paramsJson: { temperature: 0.3, maxTokens: 2048 },
    thinkingDurationMs: 1234,
    content: 'Final answer content',
    errorCode: null,
    error: null,
    createdAt: 1_754_000_100,
    startedAt: 1_754_000_101,
    finishedAt: 1_754_000_105,
    updatedAt: 1_754_000_105,
    ...overrides,
  };
}

describe('AI History routes contract & SSE streaming runtime integration', () => {
  let app: FastifyInstance;
  const providerBaseUrl = 'https://mock-llm.local/v1';
  const originalFetch: typeof fetch = globalThis.fetch;
  let sseMode: 'success' | 'truncated' = 'success';
  const jobs = new Map<string, AiAnalysisJob>();
  const streamFlushes: Array<{
    id: string;
    reasoningContent?: string | null;
    content?: string | null;
    thinkingDurationMs?: number | null;
  }> = [];
  const taskEvents: Array<{ owner: string; event: TaskUpdateEvent }> = [];
  const listHistoryCalls: Array<{ owner: string; query: AiHistoryQuery }> = [];

  const groupsByKey = new Map<string, string>([
    ['acc-1:grp-alpha', 'Alpha Tea Club'],
    ['acc-1:grp-beta', 'Beta 100% Dev_Ops'],
    ['acc-other:grp-other', 'Other Private Group'],
  ]);
  const accountOwners = new Map<string, string>([
    ['acc-1', OWNER_ID],
    ['acc-other', OTHER_OWNER_ID],
  ]);

  function toHistoryItem(job: AiAnalysisJob): AiHistoryItem {
    const trimmedReasoning = job.reasoningContent?.trim() ?? '';
    const trimmedContent = job.content?.trim() ?? '';
    return {
      id: job.id,
      accountId: job.accountId,
      groupId: job.groupId,
      groupName: groupsByKey.get(`${job.accountId}:${job.groupId}`) ?? null,
      fromDate: job.fromDate,
      toDate: job.toDate,
      kind: job.kind,
      question: job.question,
      summaryPrompt: job.summaryPrompt,
      status: job.status,
      messageCount: job.messageCount,
      sampledMessageCount: job.sampledMessageCount,
      usedMessageCount: job.usedMessageCount,
      truncated: job.truncated,
      profileId: job.profileId,
      model: job.model,
      reasoningEffort: job.reasoningEffort,
      thinkingDurationMs: job.thinkingDurationMs,
      errorCode: job.errorCode,
      error: job.error,
      isUnread: job.unreadSnapshot != null,
      isScheduled: job.scheduleRunId != null,
      createdAt: job.createdAt,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      hasReasoning: trimmedReasoning.length > 0,
      reasoningChars: Array.from(trimmedReasoning).length,
      contentPreview: Array.from(trimmedContent).slice(0, 240).join(''),
    };
  }

  function toHistoryDetail(job: AiAnalysisJob): AiHistoryDetailResponse {
    const item = toHistoryItem(job);
    const { hasReasoning: _hr, reasoningChars: _rc, contentPreview: _cp, ...base } = item;
    return {
      ...base,
      reasoningContent: job.reasoningContent,
      params: job.paramsJson,
      content: job.content,
    };
  }

  function createMockDb(): ChatDatabase {
    const sessionUsers = new Map<string, { id: string; username: string; role: 'admin' | 'user' }>([
      [hashSessionToken('owner-session-token'), { id: OWNER_ID, username: 'owner', role: 'admin' }],
      [hashSessionToken('other-session-token'), { id: OTHER_OWNER_ID, username: 'other', role: 'user' }],
    ]);
    return {
      auth: {
        resolveSession: async (tokenHash: string) => {
          const user = sessionUsers.get(tokenHash);
          if (!user) return undefined;
          return {
            id: user.id,
            username: user.username,
            role: user.role,
            status: 'active' as const,
            createdAt: 1_754_000_000,
            updatedAt: 1_754_000_000,
            lastLoginAt: 1_754_000_000,
          };
        },
      },
      llmSettings: {
        ensure: async () => ({
          enabled: true,
          provider: 'custom',
          activeProfileId: null,
          profiles: {
            custom: {
              baseUrl: providerBaseUrl,
              model: 'stream-model',
              protocol: 'chat-completions',
              apiKey: 'test-key',
            },
          },
          updatedAt: 1_754_000_000,
        }),
        listSavedProfiles: async () => [],
        getSavedProfile: async () => undefined,
      },
      groups: {
        getGroup: async (accountId: string, groupId: string, ownerUserId: string) => {
          if (accountOwners.get(accountId) !== ownerUserId) return undefined;
          const name = groupsByKey.get(`${accountId}:${groupId}`);
          if (!name) return undefined;
          return { accountId, groupId, name, openGapCount: 0 };
        },
        getOpenGapCounts: async () => [],
        currentEpoch: async () => Math.floor(Date.now() / 1000),
      },
      messages: {
        countMessages: async () => 1,
        sampleMessagesAcrossRange: async () => [
          {
            messageId: 'm-1',
            messageTime: 1_754_000_000,
            messageKind: 'text',
            senderUid: 'u1',
            senderName: 'Alice',
            content: 'We discussed oolong tea brewing.',
          },
        ],
      },
      aiSummarySchedules: {
        requeueStaleRuns: async () => 0,
        listDueSchedules: async () => [],
        listPendingRuns: async () => [],
      },
      aiAnalysisJobs: {
        create: async (input: CreateAiAnalysisJobInput) => {
          const job = makeJob({
            id: JOB_UUID_1,
            ownerUserId: input.ownerUserId,
            accountId: input.accountId,
            groupId: input.groupId,
            kind: input.kind,
            question: input.question ?? null,
            status: 'queued',
            content: null,
            reasoningContent: null,
            thinkingDurationMs: null,
          });
          jobs.set(job.id, job);
          return job;
        },
        getForOwner: async (id: string, ownerUserId: string) => {
          const j = jobs.get(id);
          return j && j.ownerUserId === ownerUserId ? { ...j } : undefined;
        },
        claimWithinGlobalLimit: async (id: string) => {
          const j = jobs.get(id);
          if (!j || j.status !== 'queued') return undefined;
          j.status = 'running';
          j.claimToken = 'lease-1';
          j.runAttempts += 1;
          j.startedAt = Math.floor(Date.now() / 1000);
          return { ...j };
        },
        requeueStaleJobs: async () => 0,
        requeueStale: async () => undefined,
        requeueInterrupted: async () => undefined,
        listQueued: async () => [],
        touch: async () => undefined,
        reportProgress: async (id: string, _token: string, processed: number, total: number) => {
          const j = jobs.get(id);
          if (j) {
            j.processedChunks = processed;
            j.totalChunks = total;
          }
        },
        reportStreamProgress: async (
          id: string,
          _token: string,
          progress: {
            reasoningContent?: string | null;
            content?: string | null;
            thinkingDurationMs?: number | null;
          },
        ) => {
          streamFlushes.push({ id, ...progress });
          const j = jobs.get(id);
          if (j && j.status === 'running') {
            if (progress.reasoningContent !== undefined) j.reasoningContent = progress.reasoningContent;
            if (progress.content !== undefined) j.content = progress.content;
            if (progress.thinkingDurationMs !== undefined) j.thinkingDurationMs = progress.thinkingDurationMs;
          }
        },
        succeed: async (
          id: string,
          _token: string,
          output: {
            content: string;
            model: string;
            reasoningContent?: string | null;
            thinkingDurationMs?: number | null;
            messageCount: number;
            sampledMessageCount: number;
            usedMessageCount: number;
            truncated: boolean;
            totalChunks: number;
          },
        ) => {
          const j = jobs.get(id);
          if (!j || j.status !== 'running') return false;
          j.status = 'succeeded';
          j.claimToken = null;
          j.content = output.content;
          j.model = output.model;
          j.reasoningContent = output.reasoningContent ?? null;
          j.thinkingDurationMs = output.thinkingDurationMs ?? null;
          j.finishedAt = Math.floor(Date.now() / 1000);
          return true;
        },
        fail: async (
          id: string,
          _token: string,
          errorCode: string,
          error: string,
          partial?: { reasoningContent?: string | null; thinkingDurationMs?: number | null },
        ) => {
          const j = jobs.get(id);
          if (!j || j.status !== 'running') return false;
          j.status = 'failed';
          j.claimToken = null;
          j.errorCode = errorCode;
          j.error = error;
          if (partial?.reasoningContent?.trim()) j.reasoningContent = partial.reasoningContent.trim();
          if (typeof partial?.thinkingDurationMs === 'number') {
            j.thinkingDurationMs = Math.max(0, Math.round(partial.thinkingDurationMs));
          }
          j.finishedAt = Math.floor(Date.now() / 1000);
          return true;
        },
        listHistoryForOwner: async (
          ownerUserId: string,
          query: AiHistoryQuery = {},
        ): Promise<AiHistoryListResponse> => {
          listHistoryCalls.push({ owner: ownerUserId, query });
          const q = query.q?.trim().toLowerCase() ?? '';
          const filtered = [...jobs.values()]
            .filter((j) => j.ownerUserId === ownerUserId && accountOwners.get(j.accountId) === ownerUserId)
            .filter((j) => (!query.accountId || j.accountId === query.accountId))
            .filter((j) => (!query.groupId || j.groupId === query.groupId))
            .filter((j) => (!query.kind || j.kind === query.kind))
            .filter((j) => (!query.status || j.status === query.status))
            .filter((j) => {
              if (!q) return true;
              const groupName = groupsByKey.get(`${j.accountId}:${j.groupId}`) ?? '';
              return (
                (j.question ?? '').toLowerCase().includes(q) ||
                (j.summaryPrompt ?? '').toLowerCase().includes(q) ||
                (j.content ?? '').toLowerCase().includes(q) ||
                groupName.toLowerCase().includes(q)
              );
            })
            .sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id));
          const limit = query.limit ?? 20;
          const offset = query.offset ?? 0;
          return {
            items: filtered.slice(offset, offset + limit).map(toHistoryItem),
            total: filtered.length,
          };
        },
        getHistoryDetailForOwner: async (id: string, ownerUserId: string) => {
          const j = jobs.get(id);
          if (!j || j.ownerUserId !== ownerUserId || accountOwners.get(j.accountId) !== ownerUserId) {
            return undefined;
          }
          return toHistoryDetail(j);
        },
        deleteHistoryForOwner: async (id: string, ownerUserId: string) => {
          const j = jobs.get(id);
          if (!j || j.ownerUserId !== ownerUserId || accountOwners.get(j.accountId) !== ownerUserId) {
            return 'not_found' as const;
          }
          if (j.status === 'queued' || j.status === 'running') return 'active' as const;
          jobs.delete(id);
          return 'deleted' as const;
        },
      },
    } as unknown as ChatDatabase;
  }

  let mockContext: ViewerContext;

  before(async () => {
    const makeSseStream = (frames: string[]): Response => {
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const frame of frames) controller.enqueue(encoder.encode(frame));
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'text/event-stream; charset=utf-8' },
      });
    };
    globalThis.fetch = (async () => {
      if (sseMode === 'truncated') {
        return makeSseStream([
          `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: 'Partial reasoning before cutoff' } }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'length' }] })}\n\n`,
          'data: [DONE]\n\n',
        ]);
      }
      return makeSseStream([
        `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: 'Thinking step 1' } }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ delta: { content: 'Streamed ' } }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ delta: { content: 'answer!' }, finish_reason: 'stop' }] })}\n\n`,
        'data: [DONE]\n\n',
      ]);
    }) as typeof fetch;

    const mockDb = createMockDb();
    app = Fastify();
    mockContext = {
      app,
      config: testConfig(providerBaseUrl),
      db: mockDb,
      assetCache: {} as ViewerContext['assetCache'],
      semanticSearch: {} as ViewerContext['semanticSearch'],
      publicDir: '/tmp',
      websocketClients: new Set(),
      notifyTask: async (owner, event) => {
        taskEvents.push({ owner, event });
      },
    };
    registerUserSessionAuthHook(app, mockDb);
    registerAiRoutes(app, mockContext);
    await app.ready();
  });

  after(async () => {
    globalThis.fetch = originalFetch;
    if (app) await app.close();
  });

  test('GET /api/ui/ai/jobs/:id returns thinkingDurationMs, startedAt, finishedAt and validates schema', async () => {
    jobs.clear();
    jobs.set(
      JOB_UUID_1,
      makeJob({
        id: JOB_UUID_1,
        thinkingDurationMs: 2450,
        startedAt: 1_754_000_010,
        finishedAt: 1_754_000_020,
      }),
    );

    const res = await app.inject({
      method: 'GET',
      url: `/api/ui/ai/jobs/${JOB_UUID_1}`,
      headers: { cookie: `${USER_SESSION_COOKIE}=owner-session-token` },
    });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.thinkingDurationMs, 2450);
    assert.equal(body.startedAt, 1_754_000_010);
    assert.equal(body.finishedAt, 1_754_000_020);
  });

  test('GET/DELETE /api/ui/ai/history enforces contract schemas, defaults, tenant scoping, 409 active guard, and omits /api/ui/ai/models', async () => {
    jobs.clear();
    listHistoryCalls.length = 0;

    const longAnswer = `  ${'X'.repeat(300)}  `;
    jobs.set(
      JOB_UUID_1,
      makeJob({
        id: JOB_UUID_1,
        groupId: 'grp-beta',
        kind: 'summary',
        question: null,
        unreadSnapshot: { ids: ['m-1'], total: 1 },
        content: longAnswer,
        reasoningContent: 'Trace text',
        thinkingDurationMs: 888,
        createdAt: 1_754_000_200,
      }),
    );
    jobs.set(
      JOB_UUID_2,
      makeJob({
        id: JOB_UUID_2,
        status: 'running',
        content: null,
        reasoningContent: null,
        thinkingDurationMs: null,
        createdAt: 1_754_000_300,
      }),
    );
    jobs.set(
      JOB_UUID_3,
      makeJob({
        id: JOB_UUID_3,
        status: 'queued',
        content: null,
        reasoningContent: null,
        thinkingDurationMs: null,
        createdAt: 1_754_000_400,
      }),
    );
    jobs.set(
      JOB_UUID_OTHER,
      makeJob({
        id: JOB_UUID_OTHER,
        ownerUserId: OTHER_OWNER_ID,
        accountId: 'acc-other',
        groupId: 'grp-other',
        createdAt: 1_754_000_500,
      }),
    );

    // Default limit=20, offset=0, owner-scoped
    const listRes = await app.inject({
      method: 'GET',
      url: '/api/ui/ai/history',
      headers: { cookie: `${USER_SESSION_COOKIE}=owner-session-token` },
    });
    assert.equal(listRes.statusCode, 200);
    assert.equal(listHistoryCalls.at(-1)?.query.limit, 20);
    assert.equal(listHistoryCalls.at(-1)?.query.offset, 0);
    const listBody = listRes.json() as AiHistoryListResponse;
    assert.equal(listBody.total, 3);
    assert.deepEqual(
      listBody.items.map((i) => i.id),
      [JOB_UUID_3, JOB_UUID_2, JOB_UUID_1],
    );
    const summaryItem = listBody.items.find((i) => i.id === JOB_UUID_1)!;
    assert.equal(summaryItem.groupName, 'Beta 100% Dev_Ops');
    assert.equal(summaryItem.isUnread, true);
    assert.equal(summaryItem.isScheduled, false);
    assert.equal(summaryItem.hasReasoning, true);
    assert.equal(summaryItem.reasoningChars, 10);
    assert.equal(summaryItem.contentPreview, 'X'.repeat(240));
    assert.equal(summaryItem.thinkingDurationMs, 888);

    // Filter + search
    const searchRes = await app.inject({
      method: 'GET',
      url: `/api/ui/ai/history?kind=summary&q=${encodeURIComponent('Beta 100%')}`,
      headers: { cookie: `${USER_SESSION_COOKIE}=owner-session-token` },
    });
    assert.equal(searchRes.statusCode, 200);
    assert.equal((searchRes.json() as AiHistoryListResponse).total, 1);

    // Invalid query limit -> 400
    const badQuery = await app.inject({
      method: 'GET',
      url: '/api/ui/ai/history?limit=999',
      headers: { cookie: `${USER_SESSION_COOKIE}=owner-session-token` },
    });
    assert.equal(badQuery.statusCode, 400);

    // GET detail
    const detailRes = await app.inject({
      method: 'GET',
      url: `/api/ui/ai/history/${JOB_UUID_1}`,
      headers: { cookie: `${USER_SESSION_COOKIE}=owner-session-token` },
    });
    assert.equal(detailRes.statusCode, 200);
    const detail = detailRes.json() as AiHistoryDetailResponse;
    assert.equal(detail.content, longAnswer);
    assert.equal(detail.reasoningContent, 'Trace text');
    assert.deepEqual(detail.params, { temperature: 0.3, maxTokens: 2048 });

    // Cross-tenant detail -> 404
    const crossDetail = await app.inject({
      method: 'GET',
      url: `/api/ui/ai/history/${JOB_UUID_1}`,
      headers: { cookie: `${USER_SESSION_COOKIE}=other-session-token` },
    });
    assert.equal(crossDetail.statusCode, 404);

    // DELETE running / queued -> 409 AI_JOB_ACTIVE
    for (const activeId of [JOB_UUID_2, JOB_UUID_3]) {
      const delActive = await app.inject({
        method: 'DELETE',
        url: `/api/ui/ai/history/${activeId}`,
        headers: { cookie: `${USER_SESSION_COOKIE}=owner-session-token` },
      });
      assert.equal(delActive.statusCode, 409);
      assert.equal(delActive.json().code, 'AI_JOB_ACTIVE');
    }

    // DELETE missing -> 404
    const delMissing = await app.inject({
      method: 'DELETE',
      url: `/api/ui/ai/history/${JOB_UUID_MISSING}`,
      headers: { cookie: `${USER_SESSION_COOKIE}=owner-session-token` },
    });
    assert.equal(delMissing.statusCode, 404);

    // DELETE succeeded -> 204
    const delOk = await app.inject({
      method: 'DELETE',
      url: `/api/ui/ai/history/${JOB_UUID_1}`,
      headers: { cookie: `${USER_SESSION_COOKIE}=owner-session-token` },
    });
    assert.equal(delOk.statusCode, 204);
    assert.equal(jobs.has(JOB_UUID_1), false);

    // /api/ui/ai/models must NOT be registered
    const modelsRes = await app.inject({
      method: 'GET',
      url: '/api/ui/ai/models',
      headers: { cookie: `${USER_SESSION_COOKIE}=owner-session-token` },
    });
    assert.equal(modelsRes.statusCode, 404);
  });

  test('ConversationAnalysisRuntime streams progress to DB + notifyTask and preserves partial reasoning on failure', async () => {
    const runtime = new ConversationAnalysisRuntime(mockContext);
    try {
      // 1. Successful SSE run
      sseMode = 'success';
      jobs.clear();
      streamFlushes.length = 0;
      taskEvents.length = 0;

      const okJob = makeJob({
        id: JOB_UUID_1,
        profileId: null,
        status: 'queued',
        content: null,
        reasoningContent: null,
        thinkingDurationMs: null,
      });
      jobs.set(okJob.id, okJob);
      runtime.startJob(okJob);

      for (let i = 0; i < 60 && jobs.get(okJob.id)?.status !== 'succeeded'; i += 1) {
        await new Promise((r) => setTimeout(r, 20));
      }
      const succeeded = jobs.get(okJob.id)!;
      assert.equal(succeeded.status, 'succeeded');
      assert.equal(succeeded.content, 'Streamed answer!');
      assert.equal(succeeded.reasoningContent, 'Thinking step 1');
      assert.equal(typeof succeeded.thinkingDurationMs, 'number');
      assert.ok(streamFlushes.length > 0);
      assert.ok(taskEvents.some((e) => e.event.id === okJob.id && e.event.status === 'running'));
      assert.ok(taskEvents.some((e) => e.event.id === okJob.id && e.event.status === 'succeeded'));

      // 2. Truncated SSE run -> fails with LLM_PROVIDER_OUTPUT_TRUNCATED while preserving partial reasoning
      sseMode = 'truncated';
      streamFlushes.length = 0;
      taskEvents.length = 0;
      const failJob = makeJob({
        id: JOB_UUID_2,
        profileId: null,
        status: 'queued',
        content: null,
        reasoningContent: null,
        thinkingDurationMs: null,
      });
      jobs.set(failJob.id, failJob);
      runtime.startJob(failJob);

      for (let i = 0; i < 60 && jobs.get(failJob.id)?.status !== 'failed'; i += 1) {
        await new Promise((r) => setTimeout(r, 20));
      }
      const failed = jobs.get(failJob.id)!;
      assert.equal(failed.status, 'failed');
      assert.equal(failed.errorCode, 'LLM_PROVIDER_OUTPUT_TRUNCATED');
      assert.equal(failed.reasoningContent, 'Partial reasoning before cutoff');
      assert.equal(typeof failed.thinkingDurationMs, 'number');
      assert.ok(
        taskEvents.some(
          (e) =>
            e.event.id === failJob.id &&
            e.event.status === 'failed' &&
            e.event.reasoningContent === 'Partial reasoning before cutoff',
        ),
      );
    } finally {
      await runtime.close();
    }
  });
});
