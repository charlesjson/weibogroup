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
  type ConversationSampling,
} from '../../llm/conversation.js';
import { LlmProviderError, OpenAiChatClient } from '../../llm/chat-client.js';
import { parseDayRange } from '../services/common.js';
import { createConversationSearchTool, type ConversationSearchScope } from '../services/ai-search-tool.js';
import type { ViewerContext } from '../context.js';
import { requirePrincipal } from '../user-auth.js';
import { registerContractRoute } from '../contracts/common.js';
import {
  aiAskContract,
  aiContextContract,
  aiSummaryContract,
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
) => Promise<ConversationAiResult>;

interface ResolvedLlmConfig extends LlmConfig {
  configured: boolean;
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
  const messageCount: number = await context.db.messages.countMessages(query);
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
    timeoutMs: llmConfig.requestTimeoutMs,
    maxOutputTokens: llmConfig.maxOutputTokens,
  });
  return new ConversationAiService(client, {
    model: llmConfig.model,
    maxInputCharacters: llmConfig.maxInputCharacters,
    tools,
  });
}

function providerFailure(error: unknown): ConversationError {
  const detail: string = error instanceof LlmProviderError && error.statusCode === undefined
    ? error.message
    : 'The LLM provider did not return a usable answer';
  return { statusCode: 502, body: errorResponse('LLM_PROVIDER_ERROR', detail) };
}

async function executeConversationAnalysis(
  requestBody: AiConversationBody,
  context: ViewerContext,
  ownerUserId: string,
  llmConfig: ResolvedLlmConfig,
  operation: ConversationOperation,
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
  if (loaded.input.totalMessageCount === 0) {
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
    const tools: readonly ConversationAiTool[] = [createConversationSearchTool(loaded.searchScope, context)];
    const service: ConversationAiService = createConversationAiService(llmConfig, tools);
    const result: ConversationAiResult = await operation(service, loaded.input);
    return { ok: true, response: { ...result, sampledMessageCount: loaded.sampledMessageCount } };
  } catch (error: unknown) {
    return { ok: false, error: providerFailure(error) };
  } finally {
    conversationRequestGate.release();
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
    };
    return response;
  });

  registerContractRoute<{ Body: AiConversationBody }>(app, aiSummaryContract, {}, async (request, reply) => {
    const llmConfig: ResolvedLlmConfig = await resolveLlmConfig(context);
    const ownerUserId: string = requirePrincipal(request).userId;
    const outcome: ConversationAnalysisOutcome = await executeConversationAnalysis(
      request.body,
      context,
      ownerUserId,
      llmConfig,
      (service: ConversationAiService, input: ConversationAiInput): Promise<ConversationAiResult> => service.summarize(input),
    );
    if (!outcome.ok) return reply.code(outcome.error.statusCode).send(outcome.error.body);
    return outcome.response;
  });

  registerContractRoute<{ Body: AiConversationBody }>(app, aiAskContract, {}, async (request, reply) => {
    const llmConfig: ResolvedLlmConfig = await resolveLlmConfig(context);
    const question: string = request.body.question?.trim() ?? '';
    if (!question) return reply.code(400).send(errorResponse('QUESTION_REQUIRED', 'question is required'));
    const ownerUserId: string = requirePrincipal(request).userId;
    const outcome: ConversationAnalysisOutcome = await executeConversationAnalysis(
      request.body,
      context,
      ownerUserId,
      llmConfig,
      (service: ConversationAiService, input: ConversationAiInput): Promise<ConversationAiResult> => service.ask(input, question),
    );
    if (!outcome.ok) return reply.code(outcome.error.statusCode).send(outcome.error.body);
    return outcome.response;
  });
}
