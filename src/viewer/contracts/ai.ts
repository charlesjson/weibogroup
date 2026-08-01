import { apiErrorSchema, defineRouteContract } from './common.js';
import type { LlmProvider } from '../../config.js';

export interface AiConversationBody {
  accountId: string;
  groupId: string;
  from: string;
  to: string;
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
  openGapCount: number;
}

export type AiAnalysisJobKind = 'summary' | 'ask';
export type AiAnalysisJobStatus = 'queued' | 'running' | 'succeeded' | 'failed';

export interface AiAnalysisJobResponse {
  id: string;
  /** Present on POST submission responses; GET exposes the durable job state only. */
  reused?: boolean;
  kind: AiAnalysisJobKind;
  status: AiAnalysisJobStatus;
  question: string | null;
  messageCount: number;
  sampledMessageCount: number;
  processedChunks: number;
  totalChunks: number;
  usedMessageCount: number;
  truncated: boolean;
  model: string | null;
  content: string | null;
  errorCode: string | null;
  error: string | null;
}

export interface AiAnalysisJobParams {
  id: string;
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
    question: { type: 'string', minLength: 1, maxLength: 2000 },
  },
};

const aiContextResponseSchema: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['enabled', 'provider', 'baseUrl', 'configured', 'model', 'groupName', 'from', 'to', 'messageCount', 'sampledMessageCount', 'truncated', 'openGapCount'],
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
    openGapCount: { type: 'integer', minimum: 0 },
  },
};

const aiAnalysisJobResponseSchema: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['id', 'kind', 'status', 'question', 'messageCount', 'sampledMessageCount', 'processedChunks', 'totalChunks', 'usedMessageCount', 'truncated', 'model', 'content', 'errorCode', 'error'],
  properties: {
    id: { type: 'string' },
    reused: { type: 'boolean' },
    kind: { type: 'string', enum: ['summary', 'ask'] },
    status: { type: 'string', enum: ['queued', 'running', 'succeeded', 'failed'] },
    question: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    messageCount: { type: 'integer' },
    sampledMessageCount: { type: 'integer' },
    processedChunks: { type: 'integer' },
    totalChunks: { type: 'integer' },
    usedMessageCount: { type: 'integer' },
    truncated: { type: 'boolean' },
    model: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    content: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    errorCode: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    error: { anyOf: [{ type: 'string' }, { type: 'null' }] },
  },
};

const aiJobIdParamsSchema: Record<string, unknown> = {
  type: 'object', additionalProperties: false, required: ['id'],
  properties: { id: { type: 'string', pattern: '^[0-9a-fA-F-]{36}$' } },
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
      202: aiAnalysisJobResponseSchema,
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
      202: aiAnalysisJobResponseSchema,
      400: apiErrorSchema,
      404: apiErrorSchema,
      502: apiErrorSchema,
      503: apiErrorSchema,
      429: apiErrorSchema,
    },
  },
});

export const aiAnalysisJobContract = defineRouteContract({
  method: 'GET',
  path: '/api/ui/ai/jobs/:id',
  schema: {
    hide: true,
    params: aiJobIdParamsSchema,
    response: { 200: aiAnalysisJobResponseSchema, 404: apiErrorSchema },
  },
});

export const aiContracts = [aiContextContract, aiSummaryContract, aiAskContract, aiAnalysisJobContract] as const;
