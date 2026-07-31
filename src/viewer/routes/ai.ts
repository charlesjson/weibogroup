import type { FastifyInstance } from 'fastify';
import type { ExportMessageRow } from '../../db/repo/messages.js';
import {
  type LlmConfig,
} from '../../config.js';
import {
  ConversationAiService,
  type ConversationAiTool,
  type ConversationAiInput,
  type ConversationAiResult,
  type ConversationAiProgress,
  type ConversationSampling,
} from '../../llm/conversation.js';
import { LlmProviderError, OpenAiChatClient } from '../../llm/chat-client.js';
import type { AiAnalysisJob } from '../../db/repo/ai-analysis-jobs.js';
import { parseDayRange } from '../services/common.js';
import {
  createConversationSearchTool,
  type ConversationSearchAllowedHistoryRange,
  type ConversationSearchScope,
  type ConversationSearchToolOptions,
} from '../services/ai-search-tool.js';
import type { ViewerContext } from '../context.js';
import { requirePrincipal } from '../user-auth.js';
import { registerContractRoute } from '../contracts/common.js';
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

interface LoadedConversation {
  input: ConversationAiInput;
  sampledMessageCount: number;
  truncated: boolean;
  searchScope: ConversationSearchScope;
}

interface ConversationError {
  statusCode: number;
  body: { code: string; error: string };
}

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

function explicitQuestionHistoryRange(
  question: string | undefined,
  timezone: string,
): ConversationSearchAllowedHistoryRange | undefined {
  if (!question) return undefined;
  const days: string[] = [];
  const dayPattern: RegExp = /(?:^|[^\d])(\d{4}-\d{2}-\d{2})(?!\d)/gu;
  for (const match of question.matchAll(dayPattern)) {
    const day: string | undefined = match[1];
    if (!day) continue;
    const parsed = parseDayRange(day, day, timezone);
    if (parsed.ok && parsed.fromTs !== undefined && parsed.toTs !== undefined) days.push(day);
  }
  if (days.length === 0) return undefined;
  days.sort();
  return { from: days[0]!, to: days.at(-1)! };
}

function errorResponse(code: string, error: string): { code: string; error: string } {
  return { code, error };
}

async function loadConversation(
  requestBody: AiConversationBody,
  context: ViewerContext,
  ownerUserId: string,
): Promise<LoadedConversation | { error: ConversationError }> {
  const range: ReturnType<typeof parseDayRange> = parseDayRange(
    requestBody.from,
    requestBody.to,
    context.config.timezone,
  );
  if (!range.ok) {
    return { error: { statusCode: 400, body: errorResponse(range.code, range.error) } };
  }

  const group: { accountId: string; groupId: string; name: string } | undefined = await context.db.groups.getGroup(
    requestBody.accountId,
    requestBody.groupId,
    ownerUserId,
  );
  if (!group) {
    return { error: { statusCode: 404, body: errorResponse('GROUP_NOT_FOUND', 'The requested group was not found') } };
  }

  const query: {
    ownerUserId: string;
    accountId: string;
    groupId: string;
    from?: number;
    to?: number;
  } = {
    ownerUserId,
    accountId: requestBody.accountId,
    groupId: requestBody.groupId,
    from: range.fromTs,
    to: range.toTs,
  };
  const [messageCount, gapCounts]: [number, Array<{ groupId: string; openGapCount: number }>] = await Promise.all([
    context.db.messages.countMessages(query),
    context.db.groups.getOpenGapCounts(requestBody.accountId, ownerUserId),
  ]);
  const openGapCount: number = gapCounts.find(
    (entry: { groupId: string }): boolean => entry.groupId === requestBody.groupId,
  )?.openGapCount ?? 0;
  const sampleLimit: number = context.config.llm.maxMessages;
  const messages: ExportMessageRow[] = await context.db.messages.sampleMessagesAcrossRange({
    ...query,
    limit: sampleLimit,
    order: 'asc',
  }, messageCount);
  const sampling: ConversationSampling = messageCount > messages.length ? 'head-tail' : 'complete';
  const input: ConversationAiInput = {
    groupName: group.name,
    fromDate: requestBody.from,
    toDate: requestBody.to,
    timezone: context.config.timezone,
    openGapCount,
    totalMessageCount: messageCount,
    messages,
    sampling,
  };
  return {
    input,
    sampledMessageCount: messages.length,
    truncated: messageCount > messages.length,
    searchScope: {
      ownerUserId,
      accountId: requestBody.accountId,
      groupId: requestBody.groupId,
      timezone: context.config.timezone,
      fromTs: range.fromTs,
      toTs: range.toTs,
    },
  };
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

function createConversationAiService(
  llmConfig: ResolvedLlmConfig,
  tools: readonly ConversationAiTool[],
): ConversationAiService {
  const client: OpenAiChatClient = new OpenAiChatClient({
    baseUrl: llmConfig.baseUrl,
    apiKey: llmConfig.apiKey,
    model: llmConfig.model,
    maxOutputTokens: llmConfig.maxOutputTokens,
    maxToolRounds: 2,
    maxToolCallsTotal: 2,
  });
  return new ConversationAiService(client, {
    model: llmConfig.model,
    maxInputCharacters: llmConfig.maxInputCharacters,
    maxToolCalls: 2,
    tools,
  });
}

function providerFailure(error: unknown): ConversationError {
  const detail: string = error instanceof LlmProviderError
    ? error.message
    : 'The LLM provider did not return a usable answer';
  return { statusCode: 502, body: errorResponse('LLM_PROVIDER_ERROR', detail) };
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
  if (!llmConfig.enabled) {
    return { ok: false, error: { statusCode: 503, body: errorResponse('LLM_DISABLED', 'LLM analysis is not enabled') } };
  }
  if (!llmConfig.configured) {
    return {
      ok: false,
      error: { statusCode: 503, body: errorResponse('LLM_PROVIDER_NOT_CONFIGURED', 'The selected LLM provider has no API key configured') },
    };
  }
  const loaded: LoadedConversation | { error: ConversationError } = await loadConversation(
    requestBody,
    context,
    ownerUserId,
  );
  if ('error' in loaded) return { ok: false, error: loaded.error };
  const allowedHistoryRange: ConversationSearchAllowedHistoryRange | undefined = kind === 'ask'
    ? explicitQuestionHistoryRange(requestBody.question, loaded.searchScope.timezone)
    : undefined;
  if (loaded.input.totalMessageCount === 0 && allowedHistoryRange === undefined) {
    return { ok: false, error: { statusCode: 400, body: errorResponse('NO_MESSAGES', 'The selected time range contains no messages') } };
  }
  const rateLimitResult = await context.authRateLimiter?.consume(
    `ai-analysis:${ownerUserId}`,
    llmConfig.requestsPerWindow,
    llmConfig.rateLimitWindowSeconds,
  );
  if (rateLimitResult && !rateLimitResult.allowed) {
    return {
      ok: false,
      error: { statusCode: 429, body: errorResponse('AI_RATE_LIMITED', 'Too many AI analysis requests; try again later') },
    };
  }
  if (!conversationRequestGate.tryAcquire(llmConfig.maxConcurrentRequests)) {
    return {
      ok: false,
      error: { statusCode: 429, body: errorResponse('AI_CONCURRENCY_LIMITED', 'Too many AI analysis requests are running; try again later') },
    };
  }
  try {
    const searchOptions: ConversationSearchToolOptions = allowedHistoryRange
      ? { rangeMode: 'group-history', allowedHistoryRange }
      : { rangeMode: 'selected-range' };
    const tools: readonly ConversationAiTool[] = [
      createConversationSearchTool(loaded.searchScope, context, searchOptions),
    ];
    const service: ConversationAiService = createConversationAiService(llmConfig, tools);
    const result: ConversationAiResult = await operation(service, loaded.input, reportProgress);
    return { ok: true, response: { ...result, sampledMessageCount: loaded.sampledMessageCount } };
  } catch (error: unknown) {
    return { ok: false, error: providerFailure(error) };
  } finally {
    conversationRequestGate.release();
  }
}

function publicAiAnalysisJob(job: AiAnalysisJob): AiAnalysisJobResponse {
  return {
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
    error: job.error,
  };
}

class ConversationAnalysisJobRunner {
  private readonly activeJobIds: Set<string> = new Set<string>();

  constructor(private readonly context: ViewerContext) {}

  isActive(id: string): boolean {
    return this.activeJobIds.has(id);
  }

  start(job: AiAnalysisJob): void {
    if (this.activeJobIds.has(job.id) || job.status !== 'queued') return;
    this.activeJobIds.add(job.id);
    void this.run(job)
      .catch(async (error: unknown): Promise<void> => {
        const message: string = error instanceof Error ? error.message : 'The analysis job failed unexpectedly';
        await this.context.db.aiAnalysisJobs.fail(job.id, message);
      })
      .finally((): void => { this.activeJobIds.delete(job.id); });
  }

  async resume(job: AiAnalysisJob): Promise<void> {
    if (job.status === 'running' && !this.isActive(job.id)) {
      const requeued: AiAnalysisJob | undefined = await this.context.db.aiAnalysisJobs.requeueInterrupted(job.id, job.ownerUserId);
      if (requeued) this.start(requeued);
      return;
    }
    this.start(job);
  }

  private async run(pending: AiAnalysisJob): Promise<void> {
    const job: AiAnalysisJob | undefined = await this.context.db.aiAnalysisJobs.claim(pending.id);
    if (!job) return;
    const requestBody: AiConversationBody = {
      accountId: job.accountId,
      groupId: job.groupId,
      from: job.fromDate,
      to: job.toDate,
      ...(job.question ? { question: job.question } : {}),
    };
    const llmConfig: ResolvedLlmConfig = await resolveLlmConfig(this.context);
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
        await this.context.db.aiAnalysisJobs.reportProgress(job.id, progress.completedChunks, progress.totalChunks);
      },
    );
    if (!outcome.ok) {
      if (outcome.error.body.code === 'AI_CONCURRENCY_LIMITED') {
        const requeued: AiAnalysisJob | undefined = await this.context.db.aiAnalysisJobs.requeueInterrupted(job.id, job.ownerUserId);
        if (requeued) setTimeout((): void => this.start(requeued), 500);
        return;
      }
      await this.context.db.aiAnalysisJobs.fail(job.id, outcome.error.body.error);
      return;
    }
    const current: AiAnalysisJob | undefined = await this.context.db.aiAnalysisJobs.getForOwner(job.id, job.ownerUserId);
    await this.context.db.aiAnalysisJobs.succeed(job.id, {
      content: outcome.response.content,
      model: outcome.response.model,
      usedMessageCount: outcome.response.usedMessageCount,
      truncated: outcome.response.truncated,
      totalChunks: current?.totalChunks ?? 1,
    });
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

export function registerAiRoutes(app: FastifyInstance, context: ViewerContext): void {
  const jobRunner: ConversationAnalysisJobRunner = new ConversationAnalysisJobRunner(context);
  registerContractRoute<{ Body: AiConversationBody }>(app, aiContextContract, {}, async (request, reply) => {
    const ownerUserId: string = requirePrincipal(request).userId;
    const loaded: LoadedConversation | { error: { statusCode: number; body: { code: string; error: string } } } =
      await loadConversation(request.body, context, ownerUserId);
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
    if (!llmConfig.enabled) return reply.code(503).send(errorResponse('LLM_DISABLED', 'LLM analysis is not enabled'));
    if (!llmConfig.configured) return reply.code(503).send(errorResponse('LLM_PROVIDER_NOT_CONFIGURED', 'The selected LLM provider has no API key configured'));
    const loaded = await loadConversation(request.body, context, ownerUserId);
    if ('error' in loaded) return reply.code(loaded.error.statusCode).send(loaded.error.body);
    if (loaded.input.totalMessageCount === 0) return reply.code(400).send(errorResponse('NO_MESSAGES', 'The selected time range contains no messages'));
    const job: AiAnalysisJob = await context.db.aiAnalysisJobs.create({
      ownerUserId, accountId: request.body.accountId, groupId: request.body.groupId,
      fromDate: request.body.from, toDate: request.body.to, kind: 'summary',
      messageCount: loaded.input.totalMessageCount, sampledMessageCount: loaded.sampledMessageCount, truncated: loaded.truncated,
    });
    jobRunner.start(job);
    return reply.code(202).send(publicAiAnalysisJob(job));
  });

  registerContractRoute<{ Body: AiConversationBody }>(app, aiAskContract, {}, async (request, reply) => {
    const llmConfig: ResolvedLlmConfig = await resolveLlmConfig(context);
    const question: string = request.body.question?.trim() ?? '';
    if (!question) return reply.code(400).send(errorResponse('QUESTION_REQUIRED', 'question is required'));
    const ownerUserId: string = requirePrincipal(request).userId;
    if (!llmConfig.enabled) return reply.code(503).send(errorResponse('LLM_DISABLED', 'LLM analysis is not enabled'));
    if (!llmConfig.configured) return reply.code(503).send(errorResponse('LLM_PROVIDER_NOT_CONFIGURED', 'The selected LLM provider has no API key configured'));
    const loaded = await loadConversation(request.body, context, ownerUserId);
    if ('error' in loaded) return reply.code(loaded.error.statusCode).send(loaded.error.body);
    if (loaded.input.totalMessageCount === 0
      && explicitQuestionHistoryRange(question, loaded.input.timezone) === undefined
    ) {
      return reply.code(400).send(errorResponse('NO_MESSAGES', 'The selected time range contains no messages'));
    }
    const job: AiAnalysisJob = await context.db.aiAnalysisJobs.create({
      ownerUserId, accountId: request.body.accountId, groupId: request.body.groupId,
      fromDate: request.body.from, toDate: request.body.to, kind: 'ask', question,
      messageCount: loaded.input.totalMessageCount, sampledMessageCount: loaded.sampledMessageCount, truncated: loaded.truncated,
    });
    jobRunner.start(job);
    return reply.code(202).send(publicAiAnalysisJob(job));
  });

  registerContractRoute<{ Params: AiAnalysisJobParams }>(app, aiAnalysisJobContract, {}, async (request, reply) => {
    const ownerUserId: string = requirePrincipal(request).userId;
    const job: AiAnalysisJob | undefined = await context.db.aiAnalysisJobs.getForOwner(request.params.id, ownerUserId);
    if (!job) return reply.code(404).send(errorResponse('AI_ANALYSIS_JOB_NOT_FOUND', 'The analysis job was not found'));
    await jobRunner.resume(job);
    const updated: AiAnalysisJob | undefined = await context.db.aiAnalysisJobs.getForOwner(request.params.id, ownerUserId);
    return publicAiAnalysisJob(updated ?? job);
  });
}
