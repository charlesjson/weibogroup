import { apiErrorSchema, defineRouteContract, type RouteContract } from './common.js';
import {
  REASONING_EFFORTS,
  REASONING_WIRE_MODES,
  type LlmJobParams,
  type LlmProviderId,
  type ReasoningEffort,
  type ReasoningWireMode,
} from '../../llm/config.js';
import { LLM_PROTOCOLS, type LlmTransportProtocol } from '../../llm/protocol.js';

export interface AiConversationBody {
  accountId: string;
  groupId: string;
  from: string;
  to: string;
  question?: string;
  profileId?: string;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  params?: LlmJobParams;
}

export interface AiSelectableModel {
  profileId: string;
  profileName: string;
  provider: string;
  templateId: string | null;
  modelId: string;
  modelName: string;
  protocol: LlmTransportProtocol;
  supportsReasoning: boolean;
  reasoningWireMode: ReasoningWireMode;
  reasoningEfforts: ReasoningEffort[];
  defaultReasoningEffort: ReasoningEffort | null;
  supportsVision: boolean;
  contextWindow: number | null;
  isDefault: boolean;
}

export interface AiContextResponse {
  enabled: boolean;
  provider: LlmProviderId;
  baseUrl: string;
  configured: boolean;
  model: string;
  activeProfileId: string | null;
  availableModels: AiSelectableModel[];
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
  throughMessageId?: string;
  citations?: Array<{ messageId: string; url: string }>;
  kind: AiAnalysisJobKind;
  status: AiAnalysisJobStatus;
  question: string | null;
  messageCount: number;
  sampledMessageCount: number;
  processedChunks: number;
  totalChunks: number;
  usedMessageCount: number;
  truncated: boolean;
  profileId: string | null;
  model: string | null;
  reasoningEffort: ReasoningEffort | null;
  reasoningContent: string | null;
  params: LlmJobParams | null;
  content: string | null;
  errorCode: string | null;
  error: string | null;
  promptTemplateId: string;
  promptTemplateVersion: number;
  promptProfileId: string | null;
  promptProfileVersion: number | null;
  promptProfileName: string | null;
  /** Milliseconds spent in the provider reasoning phase, when observed. */
  thinkingDurationMs?: number | null;
  startedAt?: number | null;
  finishedAt?: number | null;
}

export interface AiAnalysisJobParams {
  id: string;
}

export interface CreateAiSummaryScheduleBody {
  accountId: string;
  groupId: string;
  /** Daily local wall-clock time, defaulting to 00:10. */
  time?: string;
  /** IANA time zone, defaulting to the application time zone. */
  timezone?: string;
  /** Optional user instruction appended to this schedule's summary prompt. */
  prompt?: string;
  promptProfileId?: string | null;
}

export interface AiSummaryScheduleResponse {
  id: string;
  accountId: string;
  groupId: string;
  enabled: boolean;
  time: string;
  timezone: string;
  prompt: string | null;
  promptProfileId: string | null;
  nextRunDate: string;
  createdAt: number;
  updatedAt: number;
}

export interface AiSummaryScheduleQuery {
  accountId?: string;
  groupId?: string;
}

export interface UpdateAiSummaryScheduleBody {
  enabled?: boolean;
  time?: string;
  timezone?: string;
  /** null or whitespace clears a previously configured custom focus. */
  prompt?: string | null;
  promptProfileId?: string | null;
}

export interface AiSummaryScheduleParams {
  id: string;
}

export interface AiSummaryScheduleRunsQuery {
  limit?: number;
}

export interface AiPromptProfileResponse {
  id: string;
  name: string;
  promptOverlay: string;
  version: number;
  isDefault: boolean;
  createdAt: number;
  updatedAt: number;
}
export interface AiPromptProfileParams {
  id: string;
}
export interface CreateAiPromptProfileBody {
  name: string;
  promptOverlay: string;
  isDefault?: boolean;
}
export interface UpdateAiPromptProfileBody {
  name?: string;
  promptOverlay?: string;
  isDefault?: boolean;
}

export interface AiHistoryQuery {
  accountId?: string;
  groupId?: string;
  kind?: AiAnalysisJobKind;
  status?: AiAnalysisJobStatus;
  /** Case-insensitive substring match on question / summary prompt / content. */
  q?: string;
  limit?: number;
  offset?: number;
}

interface AiHistoryBase {
  id: string;
  accountId: string;
  groupId: string;
  groupName: string | null;
  fromDate: string;
  toDate: string;
  kind: AiAnalysisJobKind;
  question: string | null;
  summaryPrompt: string | null;
  status: AiAnalysisJobStatus;
  messageCount: number;
  sampledMessageCount: number;
  usedMessageCount: number;
  truncated: boolean;
  profileId: string | null;
  model: string | null;
  reasoningEffort: ReasoningEffort | null;
  thinkingDurationMs: number | null;
  errorCode: string | null;
  error: string | null;
  /** True when the job summarized an unread snapshot (unread_snapshot IS NOT NULL). */
  isUnread: boolean;
  /** True when the job was created by a daily schedule (schedule_run_id IS NOT NULL). */
  isScheduled: boolean;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
}

export interface AiHistoryItem extends AiHistoryBase {
  hasReasoning: boolean;
  /** Character length of reasoning_content (0 when absent). */
  reasoningChars: number;
  /** Leading plain-text excerpt of content (empty string when absent). */
  contentPreview: string;
}

export interface AiHistoryListResponse {
  items: AiHistoryItem[];
  total: number;
}

export interface AiHistoryDetailResponse extends AiHistoryBase {
  reasoningContent: string | null;
  params: LlmJobParams | null;
  content: string | null;
}

export interface AiSummaryScheduleRunResponse {
  id: string;
  runDate: string;
  summaryDate: string;
  status: 'pending' | 'running' | 'submitted' | 'skipped' | 'cancelled';
  attempts: number;
  error: string | null;
  job: AiAnalysisJobResponse | null;
}

const dayPattern: string = '^\\d{4}-\\d{2}-\\d{2}$';
const reasoningEffortEnum: string[] = [...REASONING_EFFORTS];
const reasoningWireModeEnum: string[] = [...REASONING_WIRE_MODES];
const protocolEnum: string[] = [...LLM_PROTOCOLS];

const llmJobParamsSchema: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  properties: {
    temperature: { type: 'number', minimum: 0, maximum: 2 },
    maxTokens: { type: 'integer', minimum: 128, maximum: 384000 },
  },
};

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
    profileId: { type: 'string', minLength: 1, maxLength: 64 },
    model: { type: 'string', minLength: 1, maxLength: 200 },
    reasoningEffort: { type: 'string', enum: reasoningEffortEnum },
    params: llmJobParamsSchema,
  },
};

const aiSelectableModelSchema: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: [
    'profileId',
    'profileName',
    'provider',
    'templateId',
    'modelId',
    'modelName',
    'protocol',
    'supportsReasoning',
    'reasoningWireMode',
    'reasoningEfforts',
    'defaultReasoningEffort',
    'supportsVision',
    'contextWindow',
    'isDefault',
  ],
  properties: {
    profileId: { type: 'string' },
    profileName: { type: 'string' },
    provider: { type: 'string' },
    templateId: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    modelId: { type: 'string' },
    modelName: { type: 'string' },
    protocol: { type: 'string', enum: protocolEnum },
    supportsReasoning: { type: 'boolean' },
    reasoningWireMode: { type: 'string', enum: reasoningWireModeEnum },
    reasoningEfforts: { type: 'array', items: { type: 'string', enum: reasoningEffortEnum } },
    defaultReasoningEffort: { anyOf: [{ type: 'string', enum: reasoningEffortEnum }, { type: 'null' }] },
    supportsVision: { type: 'boolean' },
    contextWindow: { anyOf: [{ type: 'integer' }, { type: 'null' }] },
    isDefault: { type: 'boolean' },
  },
};

const aiContextResponseSchema: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: [
    'enabled',
    'provider',
    'baseUrl',
    'configured',
    'model',
    'activeProfileId',
    'availableModels',
    'groupName',
    'from',
    'to',
    'messageCount',
    'sampledMessageCount',
    'truncated',
    'openGapCount',
  ],
  properties: {
    enabled: { type: 'boolean' },
    provider: { type: 'string', minLength: 1, maxLength: 64 },
    baseUrl: { type: 'string' },
    configured: { type: 'boolean' },
    model: { type: 'string' },
    activeProfileId: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    availableModels: { type: 'array', items: aiSelectableModelSchema },
    groupName: { type: 'string' },
    from: { type: 'string' },
    to: { type: 'string' },
    messageCount: { type: 'integer' },
    sampledMessageCount: { type: 'integer' },
    truncated: { type: 'boolean' },
    openGapCount: { type: 'integer', minimum: 0 },
  },
};

export const aiAnalysisJobResponseSchema: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: [
    'id',
    'kind',
    'status',
    'question',
    'messageCount',
    'sampledMessageCount',
    'processedChunks',
    'totalChunks',
    'usedMessageCount',
    'truncated',
    'profileId',
    'model',
    'reasoningEffort',
    'reasoningContent',
    'params',
    'content',
    'errorCode',
    'error',
    'promptTemplateId',
    'promptTemplateVersion',
    'promptProfileId',
    'promptProfileVersion',
    'promptProfileName',
  ],
  properties: {
    id: { type: 'string' },
    reused: { type: 'boolean' },
    citations: {
      type: 'array',
      description: 'Source links in a completed unread summary.',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['messageId', 'url'],
        properties: { messageId: { type: 'string' }, url: { type: 'string' } },
      },
    },
    throughMessageId: { type: 'string', description: 'Last message in the unread snapshot.' },
    kind: { type: 'string', enum: ['summary', 'ask'] },
    status: { type: 'string', enum: ['queued', 'running', 'succeeded', 'failed'] },
    question: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    messageCount: { type: 'integer' },
    sampledMessageCount: { type: 'integer' },
    processedChunks: { type: 'integer' },
    totalChunks: { type: 'integer' },
    usedMessageCount: { type: 'integer' },
    truncated: { type: 'boolean' },
    profileId: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    model: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    reasoningEffort: { anyOf: [{ type: 'string', enum: reasoningEffortEnum }, { type: 'null' }] },
    reasoningContent: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    params: { anyOf: [llmJobParamsSchema, { type: 'null' }] },
    content: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    errorCode: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    error: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    promptTemplateId: { type: 'string' },
    promptTemplateVersion: { type: 'integer', minimum: 1 },
    promptProfileId: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    promptProfileVersion: { anyOf: [{ type: 'integer', minimum: 1 }, { type: 'null' }] },
    promptProfileName: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    thinkingDurationMs: { anyOf: [{ type: 'integer', minimum: 0 }, { type: 'null' }] },
    startedAt: { anyOf: [{ type: 'integer' }, { type: 'null' }] },
    finishedAt: { anyOf: [{ type: 'integer' }, { type: 'null' }] },
  },
};

const aiJobIdParamsSchema: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['id'],
  properties: { id: { type: 'string', pattern: '^[0-9a-fA-F-]{36}$' } },
};

const aiSummaryScheduleResponseSchema: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: [
    'id',
    'accountId',
    'groupId',
    'enabled',
    'time',
    'timezone',
    'prompt',
    'promptProfileId',
    'nextRunDate',
    'createdAt',
    'updatedAt',
  ],
  properties: {
    id: { type: 'string', pattern: '^[0-9a-fA-F-]{36}$' },
    accountId: { type: 'string' },
    groupId: { type: 'string' },
    enabled: { type: 'boolean' },
    time: { type: 'string', pattern: '^([01][0-9]|2[0-3]):[0-5][0-9]$' },
    timezone: { type: 'string' },
    prompt: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    promptProfileId: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    nextRunDate: { type: 'string', pattern: dayPattern },
    createdAt: { type: 'integer' },
    updatedAt: { type: 'integer' },
  },
};

const createAiSummaryScheduleBodySchema: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['accountId', 'groupId'],
  properties: {
    accountId: { type: 'string', minLength: 1, maxLength: 512 },
    groupId: { type: 'string', minLength: 1, maxLength: 512 },
    time: { type: 'string', pattern: '^([01][0-9]|2[0-3]):[0-5][0-9]$' },
    timezone: { type: 'string', minLength: 1, maxLength: 100 },
    prompt: { type: 'string', maxLength: 2000 },
    promptProfileId: { anyOf: [{ type: 'string' }, { type: 'null' }] },
  },
};

const aiSummaryScheduleParamsSchema: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['id'],
  properties: { id: { type: 'string', pattern: '^[0-9a-fA-F-]{36}$' } },
};

const updateAiSummaryScheduleBodySchema: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  minProperties: 1,
  properties: {
    enabled: { type: 'boolean' },
    time: { type: 'string', pattern: '^([01][0-9]|2[0-3]):[0-5][0-9]$' },
    timezone: { type: 'string', minLength: 1, maxLength: 100 },
    prompt: { anyOf: [{ type: 'string', maxLength: 2000 }, { type: 'null' }] },
    promptProfileId: { anyOf: [{ type: 'string' }, { type: 'null' }] },
  },
};

const aiSummaryScheduleRunResponseSchema: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['id', 'runDate', 'summaryDate', 'status', 'attempts', 'error', 'job'],
  properties: {
    id: { type: 'string', pattern: '^[0-9a-fA-F-]{36}$' },
    runDate: { type: 'string', pattern: dayPattern },
    summaryDate: { type: 'string', pattern: dayPattern },
    status: { type: 'string', enum: ['pending', 'running', 'submitted', 'skipped', 'cancelled'] },
    attempts: { type: 'integer', minimum: 0 },
    error: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    job: { anyOf: [aiAnalysisJobResponseSchema, { type: 'null' }] },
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
}) satisfies RouteContract;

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
}) satisfies RouteContract;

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
}) satisfies RouteContract;

export const aiAnalysisJobContract = defineRouteContract({
  method: 'GET',
  path: '/api/ui/ai/jobs/:id',
  schema: {
    hide: true,
    params: aiJobIdParamsSchema,
    response: { 200: aiAnalysisJobResponseSchema, 404: apiErrorSchema },
  },
}) satisfies RouteContract;

const aiHistoryBaseRequired: string[] = [
  'id',
  'accountId',
  'groupId',
  'groupName',
  'fromDate',
  'toDate',
  'kind',
  'question',
  'summaryPrompt',
  'status',
  'messageCount',
  'sampledMessageCount',
  'usedMessageCount',
  'truncated',
  'profileId',
  'model',
  'reasoningEffort',
  'thinkingDurationMs',
  'errorCode',
  'error',
  'isUnread',
  'isScheduled',
  'createdAt',
  'startedAt',
  'finishedAt',
];

const nullableString: Record<string, unknown> = { anyOf: [{ type: 'string' }, { type: 'null' }] };
const nullableInteger: Record<string, unknown> = { anyOf: [{ type: 'integer' }, { type: 'null' }] };

const aiHistoryBaseProperties: Record<string, unknown> = {
  id: { type: 'string' },
  accountId: { type: 'string' },
  groupId: { type: 'string' },
  groupName: nullableString,
  fromDate: { type: 'string' },
  toDate: { type: 'string' },
  kind: { type: 'string', enum: ['summary', 'ask'] },
  question: nullableString,
  summaryPrompt: nullableString,
  status: { type: 'string', enum: ['queued', 'running', 'succeeded', 'failed'] },
  messageCount: { type: 'integer' },
  sampledMessageCount: { type: 'integer' },
  usedMessageCount: { type: 'integer' },
  truncated: { type: 'boolean' },
  profileId: nullableString,
  model: nullableString,
  reasoningEffort: { anyOf: [{ type: 'string', enum: reasoningEffortEnum }, { type: 'null' }] },
  thinkingDurationMs: { anyOf: [{ type: 'integer', minimum: 0 }, { type: 'null' }] },
  errorCode: nullableString,
  error: nullableString,
  isUnread: { type: 'boolean' },
  isScheduled: { type: 'boolean' },
  createdAt: { type: 'integer' },
  startedAt: nullableInteger,
  finishedAt: nullableInteger,
};

export const aiHistoryItemSchema: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: [...aiHistoryBaseRequired, 'hasReasoning', 'reasoningChars', 'contentPreview'],
  properties: {
    ...aiHistoryBaseProperties,
    hasReasoning: { type: 'boolean' },
    reasoningChars: { type: 'integer', minimum: 0 },
    contentPreview: { type: 'string' },
  },
};

export const aiHistoryDetailSchema: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: [...aiHistoryBaseRequired, 'reasoningContent', 'params', 'content'],
  properties: {
    ...aiHistoryBaseProperties,
    reasoningContent: nullableString,
    params: { anyOf: [llmJobParamsSchema, { type: 'null' }] },
    content: nullableString,
  },
};

export const listAiHistoryContract = defineRouteContract({
  method: 'GET',
  path: '/api/ui/ai/history',
  schema: {
    hide: true,
    querystring: {
      type: 'object',
      additionalProperties: false,
      properties: {
        accountId: { type: 'string', minLength: 1, maxLength: 512 },
        groupId: { type: 'string', minLength: 1, maxLength: 512 },
        kind: { type: 'string', enum: ['summary', 'ask'] },
        status: { type: 'string', enum: ['queued', 'running', 'succeeded', 'failed'] },
        q: { type: 'string', minLength: 1, maxLength: 200 },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
        offset: { type: 'integer', minimum: 0, maximum: 100000 },
      },
    },
    response: {
      200: {
        type: 'object',
        additionalProperties: false,
        required: ['items', 'total'],
        properties: {
          items: { type: 'array', items: aiHistoryItemSchema },
          total: { type: 'integer', minimum: 0 },
        },
      },
      400: apiErrorSchema,
    },
  },
}) satisfies RouteContract;

export const getAiHistoryContract = defineRouteContract({
  method: 'GET',
  path: '/api/ui/ai/history/:id',
  schema: {
    hide: true,
    params: aiJobIdParamsSchema,
    response: { 200: aiHistoryDetailSchema, 404: apiErrorSchema },
  },
}) satisfies RouteContract;

export const deleteAiHistoryContract = defineRouteContract({
  method: 'DELETE',
  path: '/api/ui/ai/history/:id',
  schema: {
    hide: true,
    params: aiJobIdParamsSchema,
    response: { 204: { type: 'null' }, 404: apiErrorSchema, 409: apiErrorSchema },
  },
}) satisfies RouteContract;

const promptProfileResponseSchema: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['id', 'name', 'promptOverlay', 'version', 'isDefault', 'createdAt', 'updatedAt'],
  properties: {
    id: { type: 'string' },
    name: { type: 'string' },
    promptOverlay: { type: 'string' },
    version: { type: 'integer', minimum: 1 },
    isDefault: { type: 'boolean' },
    createdAt: { type: 'integer' },
    updatedAt: { type: 'integer' },
  },
};
export const listAiPromptProfilesContract = defineRouteContract({
  method: 'GET',
  path: '/api/ui/ai/prompt-profiles',
  schema: {
    hide: true,
    response: {
      200: {
        type: 'object',
        additionalProperties: false,
        required: ['profiles'],
        properties: { profiles: { type: 'array', items: promptProfileResponseSchema } },
      },
    },
  },
}) satisfies RouteContract;
export const createAiPromptProfileContract = defineRouteContract({
  method: 'POST',
  path: '/api/ui/ai/prompt-profiles',
  schema: {
    hide: true,
    body: {
      type: 'object',
      additionalProperties: false,
      required: ['name', 'promptOverlay'],
      properties: {
        name: { type: 'string', minLength: 1, maxLength: 80 },
        promptOverlay: { type: 'string', maxLength: 2000 },
        isDefault: { type: 'boolean' },
      },
    },
    response: { 201: promptProfileResponseSchema, 400: apiErrorSchema, 409: apiErrorSchema },
  },
}) satisfies RouteContract;
export const updateAiPromptProfileContract = defineRouteContract({
  method: 'PATCH',
  path: '/api/ui/ai/prompt-profiles/:id',
  schema: {
    hide: true,
    params: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: { id: { type: 'string' } },
    },
    body: {
      type: 'object',
      additionalProperties: false,
      minProperties: 1,
      properties: {
        name: { type: 'string', minLength: 1, maxLength: 80 },
        promptOverlay: { type: 'string', maxLength: 2000 },
        isDefault: { type: 'boolean' },
      },
    },
    response: {
      200: promptProfileResponseSchema,
      400: apiErrorSchema,
      404: apiErrorSchema,
      409: apiErrorSchema,
    },
  },
}) satisfies RouteContract;
export const deleteAiPromptProfileContract = defineRouteContract({
  method: 'DELETE',
  path: '/api/ui/ai/prompt-profiles/:id',
  schema: {
    hide: true,
    params: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: { id: { type: 'string' } },
    },
    response: { 204: { type: 'null' }, 404: apiErrorSchema },
  },
}) satisfies RouteContract;

export const createAiSummaryScheduleContract = defineRouteContract({
  method: 'POST',
  path: '/api/ui/ai/schedules',
  schema: {
    hide: true,
    body: createAiSummaryScheduleBodySchema,
    response: {
      201: aiSummaryScheduleResponseSchema,
      400: apiErrorSchema,
      404: apiErrorSchema,
    },
  },
}) satisfies RouteContract;

export const listAiSummarySchedulesContract = defineRouteContract({
  method: 'GET',
  path: '/api/ui/ai/schedules',
  schema: {
    hide: true,
    querystring: {
      type: 'object',
      additionalProperties: false,
      properties: {
        accountId: { type: 'string', minLength: 1, maxLength: 512 },
        groupId: { type: 'string', minLength: 1, maxLength: 512 },
      },
    },
    response: {
      200: {
        type: 'object',
        additionalProperties: false,
        required: ['schedules'],
        properties: { schedules: { type: 'array', items: aiSummaryScheduleResponseSchema } },
      },
    },
  },
}) satisfies RouteContract;

export const updateAiSummaryScheduleContract = defineRouteContract({
  method: 'PATCH',
  path: '/api/ui/ai/schedules/:id',
  schema: {
    hide: true,
    params: aiSummaryScheduleParamsSchema,
    body: updateAiSummaryScheduleBodySchema,
    response: { 200: aiSummaryScheduleResponseSchema, 400: apiErrorSchema, 404: apiErrorSchema },
  },
}) satisfies RouteContract;

export const triggerAiSummaryScheduleContract = defineRouteContract({
  method: 'POST',
  path: '/api/ui/ai/schedules/:id/trigger',
  schema: {
    hide: true,
    params: aiSummaryScheduleParamsSchema,
    response: {
      202: aiSummaryScheduleRunResponseSchema,
      404: apiErrorSchema,
      409: apiErrorSchema,
    },
  },
}) satisfies RouteContract;

export const deleteAiSummaryScheduleContract = defineRouteContract({
  method: 'DELETE',
  path: '/api/ui/ai/schedules/:id',
  schema: {
    hide: true,
    params: aiSummaryScheduleParamsSchema,
    response: { 204: { type: 'null' }, 404: apiErrorSchema },
  },
}) satisfies RouteContract;

export const listAiSummaryScheduleRunsContract = defineRouteContract({
  method: 'GET',
  path: '/api/ui/ai/schedules/:id/runs',
  schema: {
    hide: true,
    params: aiSummaryScheduleParamsSchema,
    querystring: {
      type: 'object',
      additionalProperties: false,
      properties: { limit: { type: 'integer', minimum: 1, maximum: 20 } },
    },
    response: {
      200: {
        type: 'object',
        additionalProperties: false,
        required: ['runs'],
        properties: { runs: { type: 'array', items: aiSummaryScheduleRunResponseSchema } },
      },
      404: apiErrorSchema,
    },
  },
}) satisfies RouteContract;

export const summarizeUnreadContract = defineRouteContract({
  method: 'POST',
  path: '/api/ui/accounts/:accountId/groups/:groupId/unread-summary',
  schema: {
    hide: true,
    params: {
      type: 'object',
      additionalProperties: false,
      required: ['accountId', 'groupId'],
      properties: {
        accountId: { type: 'string', minLength: 1, maxLength: 512 },
        groupId: { type: 'string', minLength: 1, maxLength: 512 },
      },
    },
    response: {
      202: aiAnalysisJobResponseSchema,
      404: apiErrorSchema,
      409: apiErrorSchema,
      429: apiErrorSchema,
      503: apiErrorSchema,
    },
  },
}) satisfies RouteContract;
export const getUnreadSummaryContract = defineRouteContract({
  method: 'GET',
  path: '/api/ui/ai/unread-summaries/:id',
  schema: {
    hide: true,
    params: aiJobIdParamsSchema,
    response: { 200: aiAnalysisJobResponseSchema, 404: apiErrorSchema },
  },
}) satisfies RouteContract;

export const aiContracts = [
  summarizeUnreadContract,
  getUnreadSummaryContract,
  aiContextContract,
  aiSummaryContract,
  aiAskContract,
  aiAnalysisJobContract,
  listAiHistoryContract,
  getAiHistoryContract,
  deleteAiHistoryContract,
  createAiSummaryScheduleContract,
  listAiSummarySchedulesContract,
  updateAiSummaryScheduleContract,
  triggerAiSummaryScheduleContract,
  deleteAiSummaryScheduleContract,
  listAiSummaryScheduleRunsContract,
  listAiPromptProfilesContract,
  createAiPromptProfileContract,
  updateAiPromptProfileContract,
  deleteAiPromptProfileContract,
] as const;
