import type { LlmConfig } from '../llm/config.js';
import { AI_WRITE_RESULT_UNCERTAIN, AI_WRITE_RESULT_UNCERTAIN_MESSAGE, type AiAnalysisJob } from '../db/repo/ai-analysis-jobs.js';
import {
  ConversationAiService,
  isConversationSenderQuestion,
  isConversationSummaryQuestion,
  type ConversationAiInput,
  type ConversationAiProgress,
  type ConversationAiResult,
  type ConversationAiTool,
} from '../llm/conversation.js';
import { LlmProviderError, LlmToolAbortError, OpenAiChatClient } from '../llm/chat-client.js';
import { resolveEffectiveLlmBudget, resolveLlmAnalysisOutputBudgets } from '../llm/config.js';
import { rootLogger } from '../logger.js';
import type { AiConversationBody, AiAnalysisJobKind } from '../viewer/contracts/ai.js';
import { createApiError } from '../viewer/contracts/common.js';
import type { WeiboClientContext } from '../viewer/services/weibo/client.js';
import {
  HISTORICAL_SUMMARY_MESSAGE_LIMIT,
  loadAiConversation,
  type AiConversationError,
  type LoadedAiConversation,
} from './ai-analysis-conversation.js';
import { promptOperationForSnapshot } from '../llm/prompts/metadata.js';
import type { AiAnalysisContext } from './ai-analysis-context.js';
import { aiAvailabilityError } from './ai-analysis-submission.js';
import { resolveQuestionHistoryRange } from './ai-question-range.js';
import {
  createConversationMessageCountTool,
  createConversationSearchTool,
  type ConversationSearchToolOptions,
} from '../viewer/services/ai-search-tool.js';
import { createConversationSendTool, type ConversationMessageSender } from '../viewer/services/ai-send-tool.js';
import { createMarketQuoteTool } from '../viewer/services/market-data-tool.js';

export interface ResolvedLlmConfig extends LlmConfig {
  configured: boolean;
}

type ConversationAnalysisResponse = ConversationAiResult & { sampledMessageCount: number };
type ConversationAnalysisOutcome =
  | { ok: true; response: ConversationAnalysisResponse }
  | { ok: false; error: AiConversationError };
type ConversationOperation = (
  service: ConversationAiService,
  input: ConversationAiInput,
  reportProgress?: (progress: ConversationAiProgress) => Promise<void>,
) => Promise<ConversationAiResult>;

const SEARCH_RESULT_BUDGET_PARTITIONS = 7;
const AI_JOB_STALE_AFTER_SECONDS = 300;
const RECOVERY_INTERVAL_MS = 2_000;
const HEARTBEAT_INTERVAL_MS = 30_000;
const RECOVERY_BATCH_SIZE = 50;

export function promptOperationForJob(
  job: Pick<AiAnalysisJob, 'promptTemplateId' | 'promptTemplateVersion' | 'question' | 'toDate'>,
  timezone: string,
): AiAnalysisJobKind {
  const snapshot = promptOperationForSnapshot(job.promptTemplateId, job.promptTemplateVersion);
  if (snapshot !== 'legacy-ask-routing') return snapshot;
  const question = job.question ?? '';
  const range = resolveQuestionHistoryRange(job.question ?? undefined, job.toDate, timezone);
  return range?.kind === 'approved' && isConversationSummaryQuestion(question) && !isConversationSenderQuestion(question)
    ? 'summary'
    : 'ask';
}

export async function resolveLlmConfig(context: AiAnalysisContext): Promise<ResolvedLlmConfig> {
  const stored = await context.db.llmSettings.ensure(context.config.llm);
  const activeSavedProfile = stored.activeProfileId
    ? await context.db.llmSettings.getSavedProfile(stored.activeProfileId)
    : undefined;
  const provider = activeSavedProfile?.provider ?? stored.provider;
  const profile = activeSavedProfile ?? stored.profiles[provider];
  const effectiveBudget = resolveEffectiveLlmBudget(profile.model, context.config.llm);
  return {
    ...context.config.llm,
    enabled: stored.enabled,
    provider,
    baseUrl: profile.baseUrl,
    protocol: profile.protocol,
    model: profile.model,
    apiKey: profile.apiKey,
    maxInputCharacters: effectiveBudget.maxInputCharacters,
    maxOutputTokens: effectiveBudget.maxOutputTokens,
    configured: Boolean(profile.apiKey),
  };
}

function toolOutputCharacterBudget(config: ResolvedLlmConfig): number {
  return config.maxInputCharacters;
}

function searchResultCharacterBudget(config: ResolvedLlmConfig): number {
  return Math.max(5000, Math.floor(toolOutputCharacterBudget(config) / SEARCH_RESULT_BUDGET_PARTITIONS) - 100);
}

function createConversationAiService(
  config: ResolvedLlmConfig,
  tools: readonly ConversationAiTool[],
): ConversationAiService {
  const outputBudgets = resolveLlmAnalysisOutputBudgets(config.maxOutputTokens);
  const client = new OpenAiChatClient({
    provider: config.provider,
    protocol: config.protocol,
    baseUrl: config.baseUrl,
    apiKey: config.apiKey,
    model: config.model,
    effort: config.effort,
    maxOutputTokens: outputBudgets.requestTokens,
    waitForProviderResponse: true,
    maxRetries: 10,
    retryDelayMs: 1000,
    maxResponseBytes: config.maxResponseBytes,
    maxToolLoopDurationMs: config.requestTimeoutMs,
  });
  return new ConversationAiService(client, {
    model: config.model,
    maxInputCharacters: config.maxInputCharacters,
    maxToolOutputCharacters: toolOutputCharacterBudget(config),
    maxToolCalls: null,
    maxOutputTokens: outputBudgets.mapTokens,
    tools,
  });
}

function providerFailure(error: unknown): AiConversationError {
  const providerError = error instanceof LlmProviderError || error instanceof LlmToolAbortError ? error : undefined;
  const code = providerError?.code ?? 'LLM_PROVIDER_ERROR';
  const detail = providerError?.message ?? 'The LLM provider did not return a usable answer';
  return { statusCode: code === 'LLM_PROVIDER_TIMEOUT' ? 504 : 502, body: createApiError(code, detail) };
}

function isHistoricalSummaryRequest(
  kind: AiAnalysisJobKind,
  questionRange: ReturnType<typeof resolveQuestionHistoryRange> | undefined,
  question: string | undefined,
): boolean {
  return kind === 'summary'
    || (kind === 'ask' && questionRange?.kind === 'approved' && isConversationSummaryQuestion(question ?? ''));
}

async function executeConversationAnalysis(options: {
  requestBody: AiConversationBody;
  context: AiAnalysisContext;
  sendToolContext?: WeiboClientContext;
  ownerUserId: string;
  llmConfig: ResolvedLlmConfig;
  kind: AiAnalysisJobKind;
  timeZone: string;
  allowSend: boolean;
  beforeSend: () => Promise<boolean>;
  sendMessage?: ConversationMessageSender;
  operation: ConversationOperation;
  reportProgress?: (progress: ConversationAiProgress) => Promise<void>;
}): Promise<ConversationAnalysisOutcome> {
  const { requestBody, context, llmConfig, kind, timeZone } = options;
  const availabilityError = aiAvailabilityError(llmConfig);
  if (availabilityError) return { ok: false, error: availabilityError };
  try {
    const questionRange = kind === 'ask'
      ? resolveQuestionHistoryRange(requestBody.question, requestBody.to, timeZone)
      : undefined;
    const effectiveRequestBody: AiConversationBody = questionRange?.kind === 'approved'
      ? { ...requestBody, from: questionRange.range.from, to: questionRange.range.to }
      : requestBody;
    const historicalSummaryRequest = isHistoricalSummaryRequest(kind, questionRange, requestBody.question);
    const loaded: LoadedAiConversation | { error: AiConversationError } = await loadAiConversation(
      effectiveRequestBody,
      context,
      options.ownerUserId,
      timeZone,
      historicalSummaryRequest ? { messageLimit: HISTORICAL_SUMMARY_MESSAGE_LIMIT } : {},
    );
    if ('error' in loaded) return { ok: false, error: loaded.error };
    if (loaded.input.totalMessageCount === 0 && kind === 'summary') {
      return { ok: false, error: { statusCode: 400, body: createApiError('NO_MESSAGES', 'The selected time range contains no messages') } };
    }
    const completeHistoricalSummary = historicalSummaryRequest
      && (kind === 'summary' || !isConversationSenderQuestion(requestBody.question ?? ''))
      && loaded.input.sampling === 'complete'
      && loaded.sampledMessageCount === loaded.input.totalMessageCount;
    const searchOptions: ConversationSearchToolOptions = kind === 'summary'
      || questionRange?.kind === 'unsupported'
      ? { rangeMode: 'selected-range' }
      : {
        rangeMode: 'group-history',
        ...(questionRange?.kind === 'approved' ? { allowedHistoryRange: questionRange.range } : {}),
        ...(questionRange?.kind === 'group-archive'
          ? { defaultRange: 'entire-group-history' as const }
          : {}),
      };
    const tools: ConversationAiTool[] = [];
    if (kind !== 'summary') {
      if (!completeHistoricalSummary) {
        tools.push(createConversationSearchTool(loaded.searchScope, context, searchOptions, {
          maximumResultCharacters: searchResultCharacterBudget(llmConfig),
        }));
      }
      tools.push(createConversationMessageCountTool(loaded.searchScope, context, searchOptions));
      if (context.marketData) tools.push(createMarketQuoteTool(context.marketData));
      if (options.allowSend && options.sendToolContext) {
        tools.push(createConversationSendTool(options.sendToolContext, loaded.searchScope, options.beforeSend, options.sendMessage));
      }
    }
    const result = await options.operation(
      createConversationAiService(llmConfig, tools),
      loaded.input,
      options.reportProgress,
    );
    return { ok: true, response: { ...result, sampledMessageCount: loaded.sampledMessageCount } };
  } catch (error: unknown) {
    return { ok: false, error: providerFailure(error) };
  }
}

export interface ConversationAnalysisRuntimeOptions {
  /** Present only in the Viewer process; background/Bot jobs remain read-only. */
  sendToolContext?: WeiboClientContext;
  /** Outbound Weibo transport boundary; production uses sendGroupTextMessage. */
  sendMessage?: ConversationMessageSender;
  onSucceeded?: (job: AiAnalysisJob) => Promise<void>;
}

/** Durable AI worker shared by HTTP, schedules and Telegram command adapters. */
export class ConversationAnalysisRuntime {
  private readonly activeJobIds = new Set<string>();
  private recoveryTimer?: ReturnType<typeof setInterval>;
  private recovering = false;
  private closed = false;

  constructor(
    private readonly context: AiAnalysisContext,
    private readonly options: ConversationAnalysisRuntimeOptions = {},
  ) {}

  start(): void {
    if (this.recoveryTimer || this.closed) return;
    this.recoveryTimer = setInterval(() => void this.recover(), RECOVERY_INTERVAL_MS);
    this.recoveryTimer.unref?.();
    void this.recover();
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.recoveryTimer) clearInterval(this.recoveryTimer);
    this.recoveryTimer = undefined;
  }

  isActive(id: string): boolean {
    return this.activeJobIds.has(id);
  }

  startJob(job: AiAnalysisJob): void {
    if (this.closed || this.activeJobIds.has(job.id) || job.status !== 'queued') return;
    this.trackJob(job, () => this.run(job));
  }

  private trackJob(job: AiAnalysisJob, run: () => Promise<void>): void {
    this.activeJobIds.add(job.id);
    void run()
      .catch((error: unknown): void => {
        rootLogger.error({
          err: error instanceof Error ? error.message : String(error),
          jobId: job.id,
        }, 'AI runtime failed outside a claimed job');
      })
      .finally(() => { this.activeJobIds.delete(job.id); });
  }

  async resumeJob(job: AiAnalysisJob, nowEpochSeconds?: number): Promise<void> {
    if (job.status === 'running' && !this.isActive(job.id)) {
      const staleBefore = (nowEpochSeconds ?? Math.floor(Date.now() / 1000)) - AI_JOB_STALE_AFTER_SECONDS;
      const requeued = await this.context.db.aiAnalysisJobs.requeueStale(job.id, job.ownerUserId, staleBefore);
      if (requeued) this.startJob(requeued);
      return;
    }
    this.startJob(job);
  }

  private async recover(): Promise<void> {
    if (this.closed || this.recovering) return;
    this.recovering = true;
    try {
      const now = Math.floor(Date.now() / 1000);
      await this.context.db.aiAnalysisJobs.requeueStaleJobs(now - AI_JOB_STALE_AFTER_SECONDS, RECOVERY_BATCH_SIZE);
      const queued = await this.context.db.aiAnalysisJobs.listQueued(
        RECOVERY_BATCH_SIZE,
        Boolean(this.options.sendToolContext),
      );
      if (queued.length === 0) return;
      const config = await resolveLlmConfig(this.context);
      for (const pending of queued) {
        if (this.closed) break;
        if (this.activeJobIds.has(pending.id)) continue;
        const claimed = await this.context.db.aiAnalysisJobs.claimWithinGlobalLimit(
          pending.id, config.maxConcurrentRequests, Boolean(this.options.sendToolContext),
        );
        // Either capacity is full or another worker won this row. Both are
        // reasons to yield this pass instead of contending for every queued row.
        if (!claimed) break;
        this.trackJob(claimed, () => this.runClaimed(claimed, config));
      }
    } catch (error: unknown) {
      rootLogger.warn({ err: error instanceof Error ? error.message : String(error) }, 'AI runtime recovery failed');
    } finally {
      this.recovering = false;
    }
  }

  private shouldSoftRetry(errorCode: string): boolean {
    return errorCode === 'LLM_PROVIDER_TIMEOUT'
      || errorCode === 'LLM_PROVIDER_REQUEST_FAILED'
      || errorCode === 'LLM_PROVIDER_RESPONSE_READ_FAILED';
  }

  private async run(pending: AiAnalysisJob): Promise<void> {
    const llmConfig = await resolveLlmConfig(this.context);
    const job = await this.context.db.aiAnalysisJobs.claimWithinGlobalLimit(
      pending.id,
      llmConfig.maxConcurrentRequests,
      Boolean(this.options.sendToolContext),
    );
    if (!job) {
      // Another process currently owns the cluster budget. The recovery loop
      // will retry queued work without building an unbounded timer backlog.
      return;
    }
    await this.runClaimed(job, llmConfig);
  }

  private async runClaimed(job: AiAnalysisJob, llmConfig: ResolvedLlmConfig): Promise<void> {
    const claimToken = job.claimToken;
    if (!claimToken) throw new Error(`AI job ${job.id} was claimed without a lease token`);
    const heartbeat = setInterval(() => {
      void this.context.db.aiAnalysisJobs.touch(job.id, claimToken).catch(() => undefined);
    }, HEARTBEAT_INTERVAL_MS);
    heartbeat.unref?.();
    try {
      await this.executeClaimed(job, llmConfig);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'The analysis job failed unexpectedly';
      const current = await this.context.db.aiAnalysisJobs.getForOwner(job.id, job.ownerUserId);
      await this.context.db.aiAnalysisJobs.fail(job.id, claimToken,
        current?.writeStartedAt != null ? AI_WRITE_RESULT_UNCERTAIN : 'LLM_PROVIDER_ERROR',
        current?.writeStartedAt != null ? AI_WRITE_RESULT_UNCERTAIN_MESSAGE : message);
    } finally {
      clearInterval(heartbeat);
    }
  }

  private async executeClaimed(job: AiAnalysisJob, llmConfig: ResolvedLlmConfig): Promise<void> {
    const claimToken = job.claimToken;
    if (!claimToken) throw new Error(`AI job ${job.id} has no lease token`);
    const aiLog = rootLogger.child({ jobId: job.id, kind: job.kind, groupId: job.groupId });
    const requestBody: AiConversationBody = {
      accountId: job.accountId,
      groupId: job.groupId,
      from: job.fromDate,
      to: job.toDate,
      ...(job.question ? { question: job.question } : {}),
    };
    aiLog.info({ provider: llmConfig.provider, model: llmConfig.model }, 'ai analysis started');
    const analysisTimeZone = job.timeZone ?? this.context.config.timezone;
    const promptOperation = promptOperationForJob(job, analysisTimeZone);
    const reportStyleSummary = promptOperation === 'summary';
    const operation: ConversationOperation = reportStyleSummary
      ? (service, input, reportProgress) => service.summarize(
        input,
        reportProgress,
        job.kind === 'summary' ? job.summaryPrompt ?? undefined : job.question ?? undefined,
        job.kind !== 'summary',
      )
      : (service, input, reportProgress) => service.ask(input, job.question ?? '', reportProgress);
    const outcome = await executeConversationAnalysis({
      requestBody,
      context: this.context,
      sendToolContext: this.options.sendToolContext,
      ownerUserId: job.ownerUserId,
      llmConfig,
      kind: job.kind,
      timeZone: analysisTimeZone,
      allowSend: job.allowSend,
      beforeSend: () => this.context.db.aiAnalysisJobs.markWriteStarted(job.id, claimToken),
      sendMessage: this.options.sendMessage,
      operation,
      reportProgress: async (progress): Promise<void> => {
        await this.context.db.aiAnalysisJobs.reportProgress(
          job.id,
          claimToken,
          progress.completedChunks,
          progress.totalChunks,
        );
      },
    });
    if (!outcome.ok) {
      const current = await this.context.db.aiAnalysisJobs.getForOwner(job.id, job.ownerUserId);
      if (current?.writeStartedAt != null) {
        await this.context.db.aiAnalysisJobs.fail(job.id, claimToken, AI_WRITE_RESULT_UNCERTAIN, AI_WRITE_RESULT_UNCERTAIN_MESSAGE);
        return;
      }
      if (this.shouldSoftRetry(outcome.error.body.code) && job.runAttempts < 2) {
        const requeued = await this.context.db.aiAnalysisJobs.requeueInterrupted(
          job.id,
          job.ownerUserId,
          claimToken,
        );
        if (requeued) this.startJob(requeued);
        return;
      }
      await this.context.db.aiAnalysisJobs.fail(
        job.id,
        claimToken,
        outcome.error.body.code,
        outcome.error.body.error,
      );
      return;
    }
    const current = await this.context.db.aiAnalysisJobs.getForOwner(job.id, job.ownerUserId);
    const applied = await this.context.db.aiAnalysisJobs.succeed(job.id, claimToken, {
      content: outcome.response.content,
      model: outcome.response.model,
      messageCount: outcome.response.messageCount,
      sampledMessageCount: outcome.response.sampledMessageCount,
      usedMessageCount: outcome.response.usedMessageCount,
      truncated: outcome.response.truncated,
      totalChunks: current?.totalChunks ?? 1,
    });
    if (!applied) return;
    const succeeded = await this.context.db.aiAnalysisJobs.getForOwner(job.id, job.ownerUserId);
    if (succeeded) await this.options.onSucceeded?.(succeeded);
  }
}
