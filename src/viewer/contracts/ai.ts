import { apiErrorSchema, defineRouteContract } from './common.js';
import type { LlmProvider } from '../../config.js';

export interface AiConversationBody {
  accountId: string;
  groupId: string;
  from: string;
  to: string;
  provider?: LlmProvider;
  question?: string;
}

export interface AiContextResponse {
  enabled: boolean;
  provider: LlmProvider;
  baseUrl: string;
  configured: boolean;
  model: string;
  groupName: string;
  from: string;
  to: string;
  messageCount: number;
  sampledMessageCount: number;
  truncated: boolean;
}

const dayPattern: string = '^\\d{4}-\\d{2}-\\d{2}$';

const aiConversationBodySchema: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['accountId', 'groupId', 'from', 'to'],
  properties: {
    accountId: { type: 'string', minLength: 1, maxLength: 512 },
    groupId: { type: 'string', minLength: 1, maxLength: 512 },
    from: { type: 'string', pattern: dayPattern },
    to: { type: 'string', pattern: dayPattern },
    provider: { type: 'string', enum: ['openai', 'deepseek', 'volcengine', 'custom'] },
    question: { type: 'string', minLength: 1, maxLength: 2000 },
  },
};

const aiContextResponseSchema: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['enabled', 'provider', 'baseUrl', 'configured', 'model', 'groupName', 'from', 'to', 'messageCount', 'sampledMessageCount', 'truncated'],
  properties: {
    enabled: { type: 'boolean' },
    provider: { type: 'string', enum: ['openai', 'deepseek', 'volcengine', 'custom'] },
    baseUrl: { type: 'string' },
    configured: { type: 'boolean' },
    model: { type: 'string' },
    groupName: { type: 'string' },
    from: { type: 'string' },
    to: { type: 'string' },
    messageCount: { type: 'integer' },
    sampledMessageCount: { type: 'integer' },
    truncated: { type: 'boolean' },
  },
};

const aiCompletionResponseSchema: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['content', 'messageCount', 'sampledMessageCount', 'usedMessageCount', 'truncated', 'model'],
  properties: {
    content: { type: 'string' },
    messageCount: { type: 'integer' },
    sampledMessageCount: { type: 'integer' },
    usedMessageCount: { type: 'integer' },
    truncated: { type: 'boolean' },
    model: { type: 'string' },
  },
};

export const aiContextContract = defineRouteContract({
  method: 'POST',
  path: '/api/ui/ai/context',
  schema: {
    hide: true,
    body: aiConversationBodySchema,
    response: {
      200: aiContextResponseSchema,
      400: apiErrorSchema,
      404: apiErrorSchema,
    },
  },
});

export const aiSummaryContract = defineRouteContract({
  method: 'POST',
  path: '/api/ui/ai/summary',
  schema: {
    hide: true,
    body: aiConversationBodySchema,
    response: {
      200: aiCompletionResponseSchema,
      400: apiErrorSchema,
      404: apiErrorSchema,
      502: apiErrorSchema,
      503: apiErrorSchema,
      429: apiErrorSchema,
    },
  },
});

export const aiAskContract = defineRouteContract({
  method: 'POST',
  path: '/api/ui/ai/ask',
  schema: {
    hide: true,
    body: aiConversationBodySchema,
    response: {
      200: aiCompletionResponseSchema,
      400: apiErrorSchema,
      404: apiErrorSchema,
      502: apiErrorSchema,
      503: apiErrorSchema,
      429: apiErrorSchema,
    },
  },
});

export const aiContracts = [aiContextContract, aiSummaryContract, aiAskContract] as const;
