import type { FastifyInstance } from 'fastify';
import {
  type LlmConfig,
} from '../../config.js';
import {
  ConversationAiService,
  isConversationSenderQuestion,
  isConversationSummaryQuestion,
  type ConversationAiTool,
  type ConversationAiInput,
  type ConversationAiResult,
  type ConversationAiProgress,
} from '../../llm/conversation.js';
import { LlmProviderError, OpenAiChatClient } from '../../llm/chat-client.js';
import type { AiAnalysisJob } from '../../db/repo/ai-analysis-jobs.js';
import type { AiSummarySchedule } from '../../db/repo/ai-summary-schedules.js';
import { rootLogger } from '../../logger.js';
import {
  DEFAULT_DAILY_SUMMARY_TIME,
  initialNextRunDate,
  isDailyTime,
  isValidTimeZone,
} from '../../ai-summary-schedules/time.js';
import {
  aiAvailabilityError,
  submitAiAnalysisJob,
  type AiAnalysisSubmissionResult,
} from '../services/ai-analysis-submission.js';
import { AiSummaryScheduleScheduler } from '../services/ai-summary-scheduler.js';
import {
  HISTORICAL_SUMMARY_MESSAGE_LIMIT,
  loadAiConversation,
  type AiConversationError as ConversationError,
  type LoadedAiConversation as LoadedConversation,
} from '../services/ai-analysis-conversation.js';
import {
  createConversationMessageCountTool,
  createConversationSearchTool,
  type ConversationSearchToolOptions,
} from '../services/ai-search-tool.js';
import { createConversationSendTool } from '../services/ai-send-tool.js';
import { resolveQuestionHistoryRange } from '../services/ai-question-range.js';
import { createMarketQuoteTool } from '../services/market-data-tool.js';
import type { ViewerContext } from '../context.js';
import { requirePrincipal } from '../user-auth.js';
import { createApiError, registerContractRoute } from '../contracts/common.js';
import {
  aiAskContract,
  aiAnalysisJobContract,
  aiContextContract,
  aiSummaryContract,
  type AiAnalysisJobKind,
  type AiAnalysisJobParams,
  type AiAnalysisJobResponse,
  type AiConversationBody,
  type AiContextResponse,
  type AiSummaryScheduleResponse,
  type AiSummaryScheduleQuery,
  type AiSummaryScheduleParams,
  type AiSummaryScheduleRunResponse,
  type AiSummaryScheduleRunsQuery,
  type CreateAiSummaryScheduleBody,
  type UpdateAiSummaryScheduleBody,
  createAiSummaryScheduleContract,
  deleteAiSummaryScheduleContract,
  listAiSummaryScheduleRunsContract,
  listAiSummarySchedulesContract,
  triggerAiSummaryScheduleContract,
  updateAiSummaryScheduleContract,
} from '../contracts/ai.js';

type ConversationAnalysisResponse = ConversationAiResult & { sampledMessageCount: number };

type ConversationAnalysisOutcome =
  | { ok: true; response: ConversationAnalysisResponse }
  | { ok: false; error: ConversationError };

type ConversationOperation = (
  service: ConversationAiService,
  input: ConversationAiInput,
  reportProgress?: (progress: ConversationAiProgress) => Promise<void>,
) => Promise<ConversationAiResult>;

interface ResolvedLlmConfig extends LlmConfig {
  configured: boolean;
}

async function resolveLlmConfig(context: ViewerContext): Promise<ResolvedLlmConfig> {
  const stored = await context.db.llmSettings.ensure(context.config.llm);
  const activeSavedProfile = stored.activeProfileId
    ? await context.db.llmSettings.getSavedProfile(stored.activeProfileId)
    : undefined;
  const provider = activeSavedProfile?.provider ?? stored.provider;
  const profile = activeSavedProfile ?? stored.profiles[provider];
  return {
    ...context.config.llm,
    enabled: stored.enabled,
    provider,
    baseUrl: profile.baseUrl,
    model: profile.model,
    apiKey: profile.apiKey,
    configured: Boolean(profile.apiKey),
  };
}

const REASONING_MODEL_PATTERN: RegExp = /gpt-5\.6-luna|deepseek-v4(?:[-_.]|$)|deepseek-reasoner|deepseek-r1|\bo1\b|\bo3\b|\bo4\b|reasoner|thinking|claude-3.*thinking|qwq/iu;
const SEARCH_RESULT_BUDGET_PARTITIONS: number = 7;

function isReasoningModel(model: string): boolean {
  return REASONING_MODEL_PATTERN.test(model);
}

function toolOutputCharacterBudget(llmConfig: ResolvedLlmConfig): number {
  return Math.max(40_000, llmConfig.maxInputCharacters);
}

function searchResultCharacterBudget(llmConfig: ResolvedLlmConfig): number {
  return Math.max(5000, Math.floor(toolOutputCharacterBudget(llmConfig) / SEARCH_RESULT_BUDGET_PARTITIONS) - 100);
}

function isHistoricalSummaryRequest(
  kind: AiAnalysisJobKind,
  questionRange: ReturnType<typeof resolveQuestionHistoryRange> | undefined,
  question: string | undefined,
): boolean {
  return kind === 'summary'
    || (kind === 'ask'
      && questionRange?.kind === 'approved'
      && isConversationSummaryQuestion(question ?? ''));
}

function createConversationAiService(
  llmConfig: ResolvedLlmConfig,
  tools: readonly ConversationAiTool[],
): ConversationAiService {
  const reasoning: boolean = isReasoningModel(llmConfig.model);
  const client: OpenAiChatClient = new OpenAiChatClient({
    provider: llmConfig.provider,
    baseUrl: llmConfig.baseUrl,
    apiKey: llmConfig.apiKey,
    model: llmConfig.model,
    effort: llmConfig.effort,
    maxOutputTokens: reasoning ? Math.max(llmConfig.maxOutputTokens, 6000) : llmConfig.maxOutputTokens,
    // Interactive analysis should tolerate a slow but healthy provider response,
    // but not hang forever on an unreachable endpoint. Each request gets a
    // generous 5-minute timeout (from the client default); transient errors
    // retry up to maxRetries times before surfacing as a provider failure.
    waitForProviderResponse: true,
    maxRetries: 10,
    retryDelayMs: 1000,
    maxResponseBytes: llmConfig.maxResponseBytes,
    maxToolLoopDurationMs: llmConfig.requestTimeoutMs,
  });
  return new ConversationAiService(client, {
    model: llmConfig.model,
    maxInputCharacters: llmConfig.maxInputCharacters,
    maxToolOutputCharacters: toolOutputCharacterBudget(llmConfig),
    maxToolCalls: null,
    maxMapOutputTokens: reasoning ? 4000 : 2000,
    maxSummaryOutputTokens: Math.max(llmConfig.maxOutputTokens, 16_000),
    tools,
  });
}

function providerFailure(error: unknown): ConversationError {
  const providerError: LlmProviderError | undefined = error instanceof LlmProviderError ? error : undefined;
  const code = providerError?.code ?? 'LLM_PROVIDER_ERROR';
  const detail: string = providerError?.message ?? 'The LLM provider did not return a usable answer';
  return { statusCode: code === 'LLM_PROVIDER_TIMEOUT' ? 504 : 502, body: createApiError(code, detail) };
}

async function executeConversationAnalysis(
  requestBody: AiConversationBody,
  context: ViewerContext,
  ownerUserId: string,
  llmConfig: ResolvedLlmConfig,
  kind: AiAnalysisJobKind,
  timeZone: string,
  operation: ConversationOperation,
  reportProgress?: (progress: ConversationAiProgress) => Promise<void>,
): Promise<ConversationAnalysisOutcome> {
  const availabilityError: ConversationError | undefined = aiAvailabilityError(llmConfig);
  if (availabilityError) return { ok: false, error: availabilityError };
  // Acquire before loading or sampling the full conversation. A queued worker
  // that cannot obtain a slot returns to the queue without paying the prompt
  // and database scan cost.
  if (!conversationRequestGate.tryAcquire(llmConfig.maxConcurrentRequests)) {
    return {
      ok: false,
      error: { statusCode: 429, body: createApiError('AI_CONCURRENCY_LIMITED', 'Too many AI analysis requests are running; try again later') },
    };
  }
  try {
    const questionRange = kind === 'ask'
      ? resolveQuestionHistoryRange(requestBody.question, requestBody.to, timeZone)
      : undefined;
    const effectiveRequestBody: AiConversationBody = questionRange?.kind === 'approved'
      ? { ...requestBody, from: questionRange.range.from, to: questionRange.range.to }
      : requestBody;
    const historicalSummaryRequest: boolean = isHistoricalSummaryRequest(kind, questionRange, requestBody.question);
    const loadsExpandedHistory: boolean = historicalSummaryRequest;
    const loaded: LoadedConversation | { error: ConversationError } = await loadAiConversation(
      effectiveRequestBody,
      context,
      ownerUserId,
      timeZone,
      loadsExpandedHistory ? { messageLimit: HISTORICAL_SUMMARY_MESSAGE_LIMIT } : {},
    );
    if ('error' in loaded) return { ok: false, error: loaded.error };
    if (loaded.input.totalMessageCount === 0 && kind === 'summary') {
      return { ok: false, error: { statusCode: 400, body: createApiError('NO_MESSAGES', 'The selected time range contains no messages') } };
    }
    const completeHistoricalSummary: boolean = historicalSummaryRequest
      && (kind === 'summary' || !isConversationSenderQuestion(requestBody.question ?? ''))
      && loaded.input.sampling === 'complete'
      && loaded.sampledMessageCount === loaded.input.totalMessageCount;
    const searchOptions: ConversationSearchToolOptions = kind === 'summary'
      || questionRange?.kind === 'unsupported'
      ? { rangeMode: 'selected-range' }
      : {
        rangeMode: 'group-history',
        ...(questionRange?.kind === 'approved'
          ? { allowedHistoryRange: questionRange.range }
          : {}),
      };
    const tools: ConversationAiTool[] = [];
    if (!completeHistoricalSummary) {
      tools.push(createConversationSearchTool(loaded.searchScope, context, searchOptions, {
        maximumResultCharacters: searchResultCharacterBudget(llmConfig),
      }));
    }
    // Keep the exact count tool available even when complete evidence makes
    // another chronological search unnecessary.
    tools.push(createConversationMessageCountTool(loaded.searchScope, context, searchOptions));
    if (context.marketData) tools.push(createMarketQuoteTool(context.marketData));
    // Send tool: the analyzed account/group are fixed by the server; the model
    // can only send to the group it is currently analyzing, as the owner.
    tools.push(createConversationSendTool(context, loaded.searchScope));
    const service: ConversationAiService = createConversationAiService(llmConfig, tools);
    const result: ConversationAiResult = await operation(service, loaded.input, reportProgress);
    return { ok: true, response: { ...result, sampledMessageCount: loaded.sampledMessageCount } };
  } catch (error: unknown) {
    return { ok: false, error: providerFailure(error) };
  } finally {
    conversationRequestGate.release();
  }
}

function publicAiAnalysisJob(job: AiAnalysisJob, reused?: boolean): AiAnalysisJobResponse {
  const response: AiAnalysisJobResponse = {
    id: job.id,
    kind: job.kind,
    status: job.status,
    question: job.question,
    messageCount: job.messageCount,
    sampledMessageCount: job.sampledMessageCount,
    processedChunks: job.processedChunks,
    totalChunks: job.totalChunks,
    usedMessageCount: job.usedMessageCount,
    truncated: job.truncated,
    model: job.model,
    content: job.content,
    errorCode: job.errorCode,
    error: job.error,
  };
  if (reused !== undefined) response.reused = reused;
  return response;
}

function publicAiSummarySchedule(schedule: AiSummarySchedule): AiSummaryScheduleResponse {
  return {
    id: schedule.id,
    accountId: schedule.accountId,
    groupId: schedule.groupId,
    enabled: schedule.enabled,
    time: schedule.scheduledTime,
    timezone: schedule.timeZone,
    prompt: schedule.prompt,
    nextRunDate: schedule.nextRunDate,
    createdAt: schedule.createdAt,
    updatedAt: schedule.updatedAt,
  };
}

async function publicAiSummaryScheduleRun(
  context: ViewerContext,
  ownerUserId: string,
  run: {
    id: string;
    runDate: string;
    summaryDate: string;
    status: 'pending' | 'running' | 'submitted' | 'skipped' | 'cancelled';
    attempts: number;
    error: string | null;
    jobId: string | null;
  },
): Promise<AiSummaryScheduleRunResponse> {
  const job: AiAnalysisJob | undefined = run.jobId
    ? await context.db.aiAnalysisJobs.getForOwner(run.jobId, ownerUserId)
    : undefined;
  return {
    id: run.id,
    runDate: run.runDate,
    summaryDate: run.summaryDate,
    status: run.status,
    attempts: run.attempts,
    error: run.error,
    job: job ? publicAiAnalysisJob(job) : null,
  };
}

class ConversationAnalysisJobRunner {
  private readonly activeJobIds: Set<string> = new Set<string>();
  private readonly retriedJobIds: Set<string> = new Set<string>();

  constructor(private readonly context: ViewerContext) {}

  isActive(id: string): boolean {
    return this.activeJobIds.has(id);
  }

  private shouldSoftRetry(errorCode: string): boolean {
    return errorCode === 'LLM_PROVIDER_ERROR'
      || errorCode === 'LLM_PROVIDER_TIMEOUT'
      || errorCode === 'LLM_PROVIDER_REQUEST_FAILED'
      || errorCode === 'LLM_PROVIDER_RESPONSE_READ_FAILED';
  }

  start(job: AiAnalysisJob): void {
    if (this.activeJobIds.has(job.id) || job.status !== 'queued') return;
    this.activeJobIds.add(job.id);
    void this.run(job)
      .catch(async (error: unknown): Promise<void> => {
        const message: string = error instanceof Error ? error.message : 'The analysis job failed unexpectedly';
        await this.context.db.aiAnalysisJobs.fail(job.id, 'LLM_PROVIDER_ERROR', message);
        this.retriedJobIds.delete(job.id);
      })
      .finally((): void => { this.activeJobIds.delete(job.id); });
  }

  async resume(job: AiAnalysisJob, nowEpochSeconds?: number): Promise<void> {
    if (job.status === 'running' && !this.isActive(job.id)) {
      const staleBefore: number = (nowEpochSeconds ?? Math.floor(Date.now() / 1000)) - AI_JOB_STALE_AFTER_SECONDS;
      const requeued: AiAnalysisJob | undefined = await this.context.db.aiAnalysisJobs.requeueStale(
        job.id,
        job.ownerUserId,
        staleBefore,
      );
      if (requeued) this.start(requeued);
      return;
    }
    this.start(job);
  }

  private async run(pending: AiAnalysisJob): Promise<void> {
    const job: AiAnalysisJob | undefined = await this.context.db.aiAnalysisJobs.claim(pending.id);
    if (!job) {
      this.retriedJobIds.delete(pending.id);
      return;
    }
    const aiLog = rootLogger.child({ jobId: job.id, kind: job.kind, groupId: job.groupId });
    const requestBody: AiConversationBody = {
      accountId: job.accountId,
      groupId: job.groupId,
      from: job.fromDate,
      to: job.toDate,
      ...(job.question ? { question: job.question } : {}),
    };
    const llmConfig: ResolvedLlmConfig = await resolveLlmConfig(this.context);
    aiLog.info(
      { provider: llmConfig.provider, model: llmConfig.model, from: job.fromDate, to: job.toDate, question: job.question ?? undefined },
      'ai analysis started',
    );
    const analysisTimeZone: string = job.timeZone ?? this.context.config.timezone;
    const questionRange = job.kind === 'ask'
      ? resolveQuestionHistoryRange(job.question ?? undefined, job.toDate, analysisTimeZone)
      : undefined;
    const reportStyleSummary: boolean = job.kind === 'summary'
      || (job.kind === 'ask'
        && questionRange?.kind === 'approved'
        && isConversationSummaryQuestion(job.question ?? '')
        && !isConversationSenderQuestion(job.question ?? ''));
    const operation: ConversationOperation = reportStyleSummary
      ? (service: ConversationAiService, input: ConversationAiInput, reportProgress) => (
        service.summarize(
          input,
          reportProgress,
          job.kind === 'summary' ? job.summaryPrompt ?? undefined : job.question ?? undefined,
        )
      )
      : (service: ConversationAiService, input: ConversationAiInput, reportProgress) => service.ask(input, job.question ?? '', reportProgress);
    const outcome: ConversationAnalysisOutcome = await executeConversationAnalysis(
      requestBody,
      this.context,
      job.ownerUserId,
      llmConfig,
      job.kind,
      job.timeZone ?? this.context.config.timezone,
      operation,
      async (progress: ConversationAiProgress): Promise<void> => {
        aiLog.debug({ completedChunks: progress.completedChunks, totalChunks: progress.totalChunks, stage: progress.stage }, 'ai progress');
        await this.context.db.aiAnalysisJobs.reportProgress(job.id, progress.completedChunks, progress.totalChunks);
      },
    );
    if (!outcome.ok) {
      if (outcome.error.body.code === 'AI_CONCURRENCY_LIMITED') {
        aiLog.warn('ai analysis deferred: concurrency limited');
        const requeued: AiAnalysisJob | undefined = await this.context.db.aiAnalysisJobs.requeueInterrupted(job.id, job.ownerUserId);
        if (requeued) setTimeout((): void => this.start(requeued), 500);
        return;
      }
      if (this.shouldSoftRetry(outcome.error.body.code) && !this.retriedJobIds.has(job.id)) {
        aiLog.warn({ code: outcome.error.body.code, error: outcome.error.body.error }, 'ai analysis retrying after transient error');
        this.retriedJobIds.add(job.id);
        const requeued: AiAnalysisJob | undefined = await this.context.db.aiAnalysisJobs.requeueInterrupted(job.id, job.ownerUserId);
        if (requeued) setTimeout((): void => this.start(requeued), 1000);
        return;
      }
      aiLog.error({ code: outcome.error.body.code, error: outcome.error.body.error }, 'ai analysis failed');
      await this.context.db.aiAnalysisJobs.fail(job.id, outcome.error.body.code, outcome.error.body.error);
      this.retriedJobIds.delete(job.id);
      return;
    }
    aiLog.info(
      { contentLength: outcome.response.content.length, usedMessageCount: outcome.response.usedMessageCount, truncated: outcome.response.truncated },
      'ai analysis succeeded',
    );
    const current: AiAnalysisJob | undefined = await this.context.db.aiAnalysisJobs.getForOwner(job.id, job.ownerUserId);
    await this.context.db.aiAnalysisJobs.succeed(job.id, {
      content: outcome.response.content,
      model: outcome.response.model,
      messageCount: outcome.response.messageCount,
      sampledMessageCount: outcome.response.sampledMessageCount,
      usedMessageCount: outcome.response.usedMessageCount,
      truncated: outcome.response.truncated,
      totalChunks: current?.totalChunks ?? 1,
    });
    this.retriedJobIds.delete(job.id);
  }
}

class ConversationRequestGate {
  private activeRequests: number = 0;

  tryAcquire(limit: number): boolean {
    if (this.activeRequests >= limit) return false;
    this.activeRequests += 1;
    return true;
  }

  release(): void {
    this.activeRequests = Math.max(0, this.activeRequests - 1);
  }
}

const conversationRequestGate: ConversationRequestGate = new ConversationRequestGate();
const AI_JOB_STALE_AFTER_SECONDS: number = 300;

export function registerAiRoutes(app: FastifyInstance, context: ViewerContext): void {
  const jobRunner: ConversationAnalysisJobRunner = new ConversationAnalysisJobRunner(context);
  const scheduleScheduler = new AiSummaryScheduleScheduler({
    db: context.db,
    submit: async (schedule: AiSummarySchedule, summaryDate: string) => {
      const llmConfig: ResolvedLlmConfig = await resolveLlmConfig(context);
      const submission: AiAnalysisSubmissionResult = await submitAiAnalysisJob({
        body: {
          accountId: schedule.accountId,
          groupId: schedule.groupId,
          from: summaryDate,
          to: summaryDate,
        },
        ownerUserId: schedule.ownerUserId,
        kind: 'summary',
        summaryPrompt: schedule.prompt,
        timeZone: schedule.timeZone,
        context,
        llmConfig,
        startJob: (job: AiAnalysisJob): void => jobRunner.start(job),
      });
      if (submission.ok) return { kind: 'submitted' as const, jobId: submission.job.id };
      if (submission.error.body.code === 'NO_MESSAGES') {
        return { kind: 'skipped' as const, error: submission.error.body.error };
      }
      return {
        kind: 'deferred' as const,
        error: submission.error.body.error,
        delaySeconds: submission.error.body.code === 'AI_RATE_LIMITED' || submission.error.body.code === 'AI_QUEUE_LIMITED'
          ? 60
          : 300,
      };
    },
    resumeSubmittedJob: async (jobId: string, ownerUserId: string, now: number): Promise<void> => {
      const job: AiAnalysisJob | undefined = await context.db.aiAnalysisJobs.getForOwner(jobId, ownerUserId);
      if (job) await jobRunner.resume(job, now);
    },
  });
  scheduleScheduler.start();
  app.addHook('onClose', async (): Promise<void> => { scheduleScheduler.stop(); });
  registerContractRoute<{ Body: AiConversationBody }>(app, aiContextContract, {}, async (request, reply) => {
    const ownerUserId: string = requirePrincipal(request).userId;
    const loaded: LoadedConversation | { error: { statusCode: number; body: { code: string; error: string } } } =
      await loadAiConversation(request.body, context, ownerUserId);
    if ('error' in loaded) return reply.code(loaded.error.statusCode).send(loaded.error.body);
    const llmConfig: ResolvedLlmConfig = await resolveLlmConfig(context);
    const response: AiContextResponse = {
      enabled: llmConfig.enabled,
      provider: llmConfig.provider,
      baseUrl: llmConfig.baseUrl,
      configured: llmConfig.configured,
      model: llmConfig.model,
      groupName: loaded.input.groupName,
      from: loaded.input.fromDate,
      to: loaded.input.toDate,
      messageCount: loaded.input.totalMessageCount,
      sampledMessageCount: loaded.sampledMessageCount,
      truncated: loaded.truncated,
      openGapCount: loaded.input.openGapCount,
    };
    return response;
  });

  registerContractRoute<{ Body: AiConversationBody }>(app, aiSummaryContract, {}, async (request, reply) => {
    const llmConfig: ResolvedLlmConfig = await resolveLlmConfig(context);
    const ownerUserId: string = requirePrincipal(request).userId;
    const submission = await submitAiAnalysisJob({
      body: request.body,
      ownerUserId,
      kind: 'summary',
      context,
      llmConfig,
      startJob: (job: AiAnalysisJob): void => jobRunner.start(job),
    });
    if (!submission.ok) return reply.code(submission.error.statusCode).send(submission.error.body);
    return reply.code(202).send(publicAiAnalysisJob(submission.job, submission.reused));
  });

  registerContractRoute<{ Body: AiConversationBody }>(app, aiAskContract, {}, async (request, reply) => {
    const llmConfig: ResolvedLlmConfig = await resolveLlmConfig(context);
    const question: string = request.body.question?.trim() ?? '';
    if (!question) return reply.code(400).send(createApiError('QUESTION_REQUIRED', 'question is required'));
    const ownerUserId: string = requirePrincipal(request).userId;
    const submission = await submitAiAnalysisJob({
      body: request.body,
      ownerUserId,
      kind: 'ask',
      question,
      context,
      llmConfig,
      startJob: (job: AiAnalysisJob): void => jobRunner.start(job),
    });
    if (!submission.ok) return reply.code(submission.error.statusCode).send(submission.error.body);
    return reply.code(202).send(publicAiAnalysisJob(submission.job, submission.reused));
  });

  registerContractRoute<{ Params: AiAnalysisJobParams }>(app, aiAnalysisJobContract, {}, async (request, reply) => {
    const ownerUserId: string = requirePrincipal(request).userId;
    const job: AiAnalysisJob | undefined = await context.db.aiAnalysisJobs.getForOwner(request.params.id, ownerUserId);
    if (!job) return reply.code(404).send(createApiError('AI_ANALYSIS_JOB_NOT_FOUND', 'The analysis job was not found'));
    await jobRunner.resume(job);
    const updated: AiAnalysisJob | undefined = await context.db.aiAnalysisJobs.getForOwner(request.params.id, ownerUserId);
    return publicAiAnalysisJob(updated ?? job);
  });

  registerContractRoute<{ Body: CreateAiSummaryScheduleBody }>(app, createAiSummaryScheduleContract, {}, async (request, reply) => {
    const ownerUserId: string = requirePrincipal(request).userId;
    const group = await context.db.groups.getGroup(request.body.accountId, request.body.groupId, ownerUserId);
    if (!group) return reply.code(404).send(createApiError('GROUP_NOT_FOUND', 'The group was not found'));
    const timezone: string = (request.body.timezone ?? context.config.timezone).trim();
    if (!isValidTimeZone(timezone)) {
      return reply.code(400).send(createApiError('INVALID_TIMEZONE', 'timezone must be a valid IANA time zone'));
    }
    const time: string = request.body.time ?? DEFAULT_DAILY_SUMMARY_TIME;
    if (!isDailyTime(time)) {
      return reply.code(400).send(createApiError('INVALID_SCHEDULE_TIME', 'time must be a daily HH:mm value'));
    }
    const prompt: string | null = request.body.prompt?.trim() || null;
    const now: number = await context.db.groups.currentEpoch();
    const schedule = await context.db.aiSummarySchedules.create({
      ownerUserId,
      accountId: group.accountId,
      groupId: group.groupId,
      timeZone: timezone,
      scheduledTime: time,
      prompt,
      nextRunDate: initialNextRunDate(now, timezone, time),
    });
    return reply.code(201).send(publicAiSummarySchedule(schedule));
  });

  registerContractRoute<{ Querystring: AiSummaryScheduleQuery }>(app, listAiSummarySchedulesContract, {}, async (request) => {
    const ownerUserId: string = requirePrincipal(request).userId;
    const schedules = await context.db.aiSummarySchedules.listForOwnerScope({
      ownerUserId,
      accountId: request.query.accountId,
      groupId: request.query.groupId,
    });
    return { schedules: schedules.map(publicAiSummarySchedule) };
  });

  registerContractRoute<{ Params: AiSummaryScheduleParams; Body: UpdateAiSummaryScheduleBody }>(
    app,
    updateAiSummaryScheduleContract,
    {},
    async (request, reply) => {
      const ownerUserId: string = requirePrincipal(request).userId;
      const existing: AiSummarySchedule | undefined = await context.db.aiSummarySchedules.getForOwner(request.params.id, ownerUserId);
      if (!existing) return reply.code(404).send(createApiError('AI_SUMMARY_SCHEDULE_NOT_FOUND', 'The summary schedule was not found'));
      const timezone: string = (request.body.timezone ?? existing.timeZone).trim();
      if (!isValidTimeZone(timezone)) {
        return reply.code(400).send(createApiError('INVALID_TIMEZONE', 'timezone must be a valid IANA time zone'));
      }
      const time: string = request.body.time ?? existing.scheduledTime;
      if (!isDailyTime(time)) {
        return reply.code(400).send(createApiError('INVALID_SCHEDULE_TIME', 'time must be a daily HH:mm value'));
      }
      const timingChanged: boolean = timezone !== existing.timeZone || time !== existing.scheduledTime;
      const reenabled: boolean = request.body.enabled === true && !existing.enabled;
      const shouldResetNextRun: boolean = timingChanged || reenabled;
      const now: number = await context.db.groups.currentEpoch();
      const prompt: string | null | undefined = Object.hasOwn(request.body, 'prompt')
        ? request.body.prompt?.trim() || null
        : undefined;
      const updated: AiSummarySchedule | undefined = await context.db.aiSummarySchedules.updateForOwner(
        existing.id,
        ownerUserId,
        {
          enabled: request.body.enabled,
          timeZone: timezone,
          scheduledTime: time,
          prompt,
          ...(shouldResetNextRun ? { nextRunDate: initialNextRunDate(now, timezone, time) } : {}),
        },
      );
      if (!updated) return reply.code(404).send(createApiError('AI_SUMMARY_SCHEDULE_NOT_FOUND', 'The summary schedule was not found'));
      if (timingChanged || request.body.enabled === false) await context.db.aiSummarySchedules.cancelPendingRuns(existing.id, now);
      return publicAiSummarySchedule(updated);
    },
  );

  registerContractRoute<{ Params: AiSummaryScheduleParams }>(app, triggerAiSummaryScheduleContract, {}, async (request, reply) => {
    const ownerUserId: string = requirePrincipal(request).userId;
    const schedule: AiSummarySchedule | undefined = await context.db.aiSummarySchedules.getForOwner(request.params.id, ownerUserId);
    if (!schedule) return reply.code(404).send(createApiError('AI_SUMMARY_SCHEDULE_NOT_FOUND', 'The summary schedule was not found'));
    if (!schedule.enabled) {
      return reply.code(409).send(createApiError('AI_SUMMARY_SCHEDULE_DISABLED', 'Enable the summary schedule before triggering it manually'));
    }
    const now: number = await context.db.groups.currentEpoch();
    const run = await context.db.aiSummarySchedules.triggerForOwner(schedule.id, ownerUserId, now);
    if (!run) {
      return reply.code(409).send(createApiError('AI_SUMMARY_SCHEDULE_DISABLED', 'Enable the summary schedule before triggering it manually'));
    }
    await scheduleScheduler.tick(now);
    const current = await context.db.aiSummarySchedules.getRunForOwner(run.id, ownerUserId);
    return reply.code(202).send(await publicAiSummaryScheduleRun(context, ownerUserId, current ?? run));
  });

  registerContractRoute<{ Params: AiSummaryScheduleParams }>(app, deleteAiSummaryScheduleContract, {}, async (request, reply) => {
    const ownerUserId: string = requirePrincipal(request).userId;
    const deleted: boolean = await context.db.aiSummarySchedules.deleteForOwner(request.params.id, ownerUserId);
    if (!deleted) return reply.code(404).send(createApiError('AI_SUMMARY_SCHEDULE_NOT_FOUND', 'The summary schedule was not found'));
    return reply.code(204).send();
  });

  registerContractRoute<{ Params: AiSummaryScheduleParams; Querystring: AiSummaryScheduleRunsQuery }>(
    app,
    listAiSummaryScheduleRunsContract,
    {},
    async (request, reply) => {
      const ownerUserId: string = requirePrincipal(request).userId;
      const schedule: AiSummarySchedule | undefined = await context.db.aiSummarySchedules.getForOwner(request.params.id, ownerUserId);
      if (!schedule) return reply.code(404).send(createApiError('AI_SUMMARY_SCHEDULE_NOT_FOUND', 'The summary schedule was not found'));
      const runs = await context.db.aiSummarySchedules.listRunsForOwner(request.params.id, ownerUserId, request.query.limit ?? 10);
      return { runs: await Promise.all(runs.map((run) => publicAiSummaryScheduleRun(context, ownerUserId, run))) };
    },
  );
}
