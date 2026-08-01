import type { FastifyInstance } from 'fastify';
import {
  type LlmConfig,
} from '../../config.js';
import {
  ConversationAiService,
  type ConversationAiTool,
  type ConversationAiInput,
  type ConversationAiResult,
  type ConversationAiProgress,
} from '../../llm/conversation.js';
import { LlmProviderError, OpenAiChatClient } from '../../llm/chat-client.js';
import type { AiAnalysisJob } from '../../db/repo/ai-analysis-jobs.js';
import { rootLogger } from '../../logger.js';
import { aiAvailabilityError, submitAiAnalysisJob } from '../services/ai-analysis-submission.js';
import {
  loadAiConversation,
  type AiConversationError as ConversationError,
  type LoadedAiConversation as LoadedConversation,
} from '../services/ai-analysis-conversation.js';
import {
  createConversationSearchTool,
  type ConversationSearchToolOptions,
} from '../services/ai-search-tool.js';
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

const REASONING_MODEL_PATTERN: RegExp = /deepseek-v4(?:[-_.]|$)|deepseek-reasoner|deepseek-r1|\bo1\b|\bo3\b|\bo4\b|reasoner|thinking|claude-3.*thinking|qwq/iu;

function isReasoningModel(model: string): boolean {
  return REASONING_MODEL_PATTERN.test(model);
}

function createConversationAiService(
  llmConfig: ResolvedLlmConfig,
  tools: readonly ConversationAiTool[],
): ConversationAiService {
  const reasoning: boolean = isReasoningModel(llmConfig.model);
  const client: OpenAiChatClient = new OpenAiChatClient({
    baseUrl: llmConfig.baseUrl,
    apiKey: llmConfig.apiKey,
    model: llmConfig.model,
    maxOutputTokens: reasoning ? Math.max(llmConfig.maxOutputTokens, 6000) : llmConfig.maxOutputTokens,
    requestTimeoutMs: llmConfig.requestTimeoutMs,
    maxResponseBytes: llmConfig.maxResponseBytes,
    maxToolRounds: 6,
    maxToolCallsTotal: 10,
  });
  return new ConversationAiService(client, {
    model: llmConfig.model,
    maxInputCharacters: llmConfig.maxInputCharacters,
    maxToolCalls: 10,
    maxMapOutputTokens: reasoning ? 4000 : 2000,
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
    const loaded: LoadedConversation | { error: ConversationError } = await loadAiConversation(
      requestBody,
      context,
      ownerUserId,
    );
    if ('error' in loaded) return { ok: false, error: loaded.error };
    const questionRange = kind === 'ask'
      ? resolveQuestionHistoryRange(requestBody.question, requestBody.to, loaded.searchScope.timezone)
      : undefined;
    if (loaded.input.totalMessageCount === 0 && kind === 'summary') {
      return { ok: false, error: { statusCode: 400, body: createApiError('NO_MESSAGES', 'The selected time range contains no messages') } };
    }
    const searchOptions: ConversationSearchToolOptions = kind === 'summary'
      || questionRange?.kind === 'unsupported'
      ? { rangeMode: 'selected-range' }
      : {
        rangeMode: 'group-history',
        ...(questionRange?.kind === 'approved'
          ? { allowedHistoryRange: questionRange.range }
          : {}),
      };
    const tools: ConversationAiTool[] = [
      createConversationSearchTool(loaded.searchScope, context, searchOptions),
    ];
    if (context.marketData) tools.push(createMarketQuoteTool(context.marketData));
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

  async resume(job: AiAnalysisJob): Promise<void> {
    if (job.status === 'running' && !this.isActive(job.id)) {
      const staleBefore: number = Math.floor(Date.now() / 1000) - AI_JOB_STALE_AFTER_SECONDS;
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
    const operation: ConversationOperation = job.kind === 'summary'
      ? (service: ConversationAiService, input: ConversationAiInput, reportProgress) => service.summarize(input, reportProgress)
      : (service: ConversationAiService, input: ConversationAiInput, reportProgress) => service.ask(input, job.question ?? '', reportProgress);
    const outcome: ConversationAnalysisOutcome = await executeConversationAnalysis(
      requestBody,
      this.context,
      job.ownerUserId,
      llmConfig,
      job.kind,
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
}
