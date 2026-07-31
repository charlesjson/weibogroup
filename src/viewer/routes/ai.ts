import type { FastifyInstance } from 'fastify';
import type { ExportMessageRow } from '../../db/repo/messages.js';
import {
  LLM_PROVIDER_PRESETS,
  resolveLlmProviderApiKey,
  type LlmConfig,
  type LlmProvider,
  type LlmProviderPreset,
} from '../../config.js';
import { ConversationAiService, type ConversationAiInput, type ConversationAiResult } from '../../llm/conversation.js';
import { LlmProviderError, OpenAiChatClient } from '../../llm/chat-client.js';
import { parseDayRange } from '../services/common.js';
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
}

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
): Promise<LoadedConversation | { error: { statusCode: number; body: { code: string; error: string } } }> {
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
  const messageCountPromise: Promise<number> = context.db.messages.countMessages(query);
  const messagesPromise: Promise<ExportMessageRow[]> = context.db.messages.sampleMessages({
    ...query,
    limit: context.config.llm.maxMessages,
    order: 'asc',
  });
  const [messageCount, messages]: [number, ExportMessageRow[]] = await Promise.all([
    messageCountPromise,
    messagesPromise,
  ]);
  const input: ConversationAiInput = {
    groupName: group.name,
    fromDate: requestBody.from,
    toDate: requestBody.to,
    timezone: context.config.timezone,
    totalMessageCount: messageCount,
    messages,
  };
  return {
    input,
    sampledMessageCount: messages.length,
    truncated: messageCount > messages.length,
  };
}

function resolveLlmConfig(context: ViewerContext, requestedProvider?: LlmProvider): ResolvedLlmConfig {
  const configured: LlmConfig = context.config.llm;
  const provider: LlmProvider = requestedProvider ?? configured.provider;
  const preset: LlmProviderPreset = LLM_PROVIDER_PRESETS[provider];
  if (provider === configured.provider) {
    return { ...configured, configured: provider === 'custom' || Boolean(configured.apiKey) };
  }
  const customProvider: boolean = provider === 'custom';
  const apiKey: string | undefined = customProvider ? configured.apiKey : resolveLlmProviderApiKey(preset);
  return {
    ...configured,
    provider,
    baseUrl: customProvider ? configured.baseUrl : preset.baseUrl,
    model: customProvider ? configured.model : preset.model,
    apiKey,
    configured: customProvider || Boolean(apiKey),
  };
}

function createConversationAiService(llmConfig: ResolvedLlmConfig): ConversationAiService {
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
  });
}

function providerFailure(reply: { code(statusCode: number): { send(body: unknown): unknown } }, error: unknown): unknown {
  const detail: string = error instanceof LlmProviderError && error.statusCode === undefined
    ? error.message
    : 'The LLM provider did not return a usable answer';
  return reply.code(502).send(errorResponse('LLM_PROVIDER_ERROR', detail));
}

export function registerAiRoutes(app: FastifyInstance, context: ViewerContext): void {
  registerContractRoute<{ Body: AiConversationBody }>(app, aiContextContract, {}, async (request, reply) => {
    const ownerUserId: string = requirePrincipal(request).userId;
    const loaded: LoadedConversation | { error: { statusCode: number; body: { code: string; error: string } } } =
      await loadConversation(request.body, context, ownerUserId);
    if ('error' in loaded) return reply.code(loaded.error.statusCode).send(loaded.error.body);
    const llmConfig: ResolvedLlmConfig = resolveLlmConfig(context, request.body.provider);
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
    const llmConfig: ResolvedLlmConfig = resolveLlmConfig(context, request.body.provider);
    if (!llmConfig.enabled) {
      return reply.code(503).send(errorResponse('LLM_DISABLED', 'LLM analysis is not enabled'));
    }
    if (!llmConfig.configured) {
      return reply.code(503).send(errorResponse('LLM_PROVIDER_NOT_CONFIGURED', 'The selected LLM provider has no API key configured'));
    }
    const ownerUserId: string = requirePrincipal(request).userId;
    const loaded: LoadedConversation | { error: { statusCode: number; body: { code: string; error: string } } } =
      await loadConversation(request.body, context, ownerUserId);
    if ('error' in loaded) return reply.code(loaded.error.statusCode).send(loaded.error.body);
    if (loaded.input.totalMessageCount === 0) {
      return reply.code(400).send(errorResponse('NO_MESSAGES', 'The selected time range contains no messages'));
    }
    try {
      const service: ConversationAiService = createConversationAiService(llmConfig);
      const result: ConversationAiResult = await service.summarize(loaded.input);
      return { ...result, sampledMessageCount: loaded.sampledMessageCount };
    } catch (error: unknown) {
      return providerFailure(reply, error);
    }
  });

  registerContractRoute<{ Body: AiConversationBody }>(app, aiAskContract, {}, async (request, reply) => {
    const llmConfig: ResolvedLlmConfig = resolveLlmConfig(context, request.body.provider);
    if (!llmConfig.enabled) {
      return reply.code(503).send(errorResponse('LLM_DISABLED', 'LLM analysis is not enabled'));
    }
    if (!llmConfig.configured) {
      return reply.code(503).send(errorResponse('LLM_PROVIDER_NOT_CONFIGURED', 'The selected LLM provider has no API key configured'));
    }
    const question: string = request.body.question?.trim() ?? '';
    if (!question) return reply.code(400).send(errorResponse('QUESTION_REQUIRED', 'question is required'));
    const ownerUserId: string = requirePrincipal(request).userId;
    const loaded: LoadedConversation | { error: { statusCode: number; body: { code: string; error: string } } } =
      await loadConversation(request.body, context, ownerUserId);
    if ('error' in loaded) return reply.code(loaded.error.statusCode).send(loaded.error.body);
    if (loaded.input.totalMessageCount === 0) {
      return reply.code(400).send(errorResponse('NO_MESSAGES', 'The selected time range contains no messages'));
    }
    try {
      const service: ConversationAiService = createConversationAiService(llmConfig);
      const result: ConversationAiResult = await service.ask(loaded.input, question);
      return { ...result, sampledMessageCount: loaded.sampledMessageCount };
    } catch (error: unknown) {
      return providerFailure(reply, error);
    }
  });
}
