import type { MessageResourceKey } from '../../db/repo/messages.js';
import type { SupportedLocale } from '../../i18n/locale.js';
import type { ExportFormat } from '../../exports/message-format.js';
import {
  aiAnalysisJobResponseSchema,
  type AiAnalysisJobKind,
  type AiAnalysisJobResponse,
  type AiAnalysisJobStatus,
} from './ai.js';
import { apiErrorSchema, defineRouteContract, PG_INTEGER_MAX, type RouteContract } from './common.js';
import { messageResourceKeySchema, messageSchema } from './v1/resources.js';

export const TIME_SERIES_PERIODS = ['daily', 'weekly', 'monthly'] as const;
export type TimeSeriesPeriod = (typeof TIME_SERIES_PERIODS)[number];

export interface AdminStatsScopeQuery {
  accountId?: string;
  groupId?: string;
}
export interface AdminTimeSeriesQuery extends AdminStatsScopeQuery {
  period?: TimeSeriesPeriod;
}
export interface AdminKeywordStatsQuery extends AdminTimeSeriesQuery {
  keyword: string;
}
export interface AdminExportQuery {
  accountId: string;
  groupId: string;
  senderUid?: string;
  order?: 'asc' | 'desc';
  from?: string;
  to?: string;
  keyword?: string;
  format?: ExportFormat;
  limit?: number;
  locale?: SupportedLocale;
}
export interface AdminUserExportQuery {
  accountId: string;
  groupId: string;
  senderUid: string;
  from?: string;
  to?: string;
  format?: 'zip';
  locale?: SupportedLocale;
}
export interface AdminExportJobParams {
  id: string;
}
export interface AdminHistoryJobsQuery {
  accountId?: string;
  status?: string;
  limit?: number;
  offset?: number;
}
export interface AdminAiAnalysisJobsQuery {
  kind?: AiAnalysisJobKind;
  status?: AiAnalysisJobStatus;
  limit?: number;
  offset?: number;
}
export interface AdminAiAnalysisJobResponse extends AiAnalysisJobResponse {
  accountId: string;
  groupId: string;
  fromDate: string;
  toDate: string;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
}
export interface AdminTrashQuery {
  accountId?: string;
  groupId?: string;
  limit?: number;
  offset?: number;
}
export interface AdminTrashMutationBody {
  accountId?: string;
  groupId?: string;
  keys?: MessageResourceKey[];
}
export interface DeleteMessagesParams {
  accountId: string;
}
export interface DeleteMessagesQuery {
  groupId?: string;
}

const accountIdSchema = { type: 'string', minLength: 1 } as const;
const groupIdSchema = { type: 'string', minLength: 1 } as const;
const daySchema = { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' } as const;
const periodSchema = { type: 'string', enum: TIME_SERIES_PERIODS } as const;
const trashMessageSchema = {
  ...messageSchema,
  required: [...messageSchema.required, 'deletedAt'],
  properties: {
    ...messageSchema.properties,
    deletedAt: { anyOf: [{ type: 'integer' }, { type: 'null' }] },
  },
} as const;
const trashMutationBodySchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    accountId: accountIdSchema,
    groupId: groupIdSchema,
    keys: { type: 'array', minItems: 1, maxItems: 200, uniqueItems: true, items: messageResourceKeySchema },
  },
} as const;

export const getAdminStatsContract = defineRouteContract({
  method: 'GET',
  path: '/api/admin/stats',
  schema: { querystring: { type: 'object', additionalProperties: false } },
}) satisfies RouteContract;

export const getAdminUserStatsContract = defineRouteContract({
  method: 'GET',
  path: '/api/admin/stats/users',
  schema: {
    querystring: {
      type: 'object',
      additionalProperties: false,
      properties: {
        accountId: accountIdSchema,
        groupId: groupIdSchema,
        sort: {
          type: 'string',
          enum: ['count_desc', 'count_asc', 'recent_desc', 'recent_asc', 'name_asc'],
        },
      },
    },
  },
}) satisfies RouteContract;

export const getAdminTimeSeriesContract = defineRouteContract({
  method: 'GET',
  path: '/api/admin/stats/timeseries',
  schema: {
    querystring: {
      type: 'object',
      additionalProperties: false,
      properties: { period: periodSchema, accountId: accountIdSchema, groupId: groupIdSchema },
    },
  },
}) satisfies RouteContract;

export const getAdminKeywordStatsContract = defineRouteContract({
  method: 'GET',
  path: '/api/admin/stats/keyword',
  schema: {
    querystring: {
      type: 'object',
      additionalProperties: false,
      required: ['keyword'],
      properties: {
        keyword: { type: 'string', minLength: 1 },
        period: periodSchema,
        accountId: accountIdSchema,
        groupId: groupIdSchema,
      },
    },
  },
}) satisfies RouteContract;

export const exportMessagesContract = defineRouteContract({
  method: 'GET',
  path: '/api/admin/export',
  schema: {
    querystring: {
      type: 'object',
      additionalProperties: false,
      required: ['accountId', 'groupId'],
      properties: {
        accountId: accountIdSchema,
        groupId: groupIdSchema,
        senderUid: {
          type: 'string',
          minLength: 1,
          maxLength: 512,
          pattern: '^\\S+$',
          description: 'Optional sender UID obtained from a member/message response.',
        },
        order: {
          type: 'string',
          enum: ['asc', 'desc'],
          default: 'asc',
          description:
            'asc exports oldest-first; desc exports newest-first. Use desc with limit for the latest N matching messages.',
        },
        from: daySchema,
        to: daySchema,
        keyword: { type: 'string', minLength: 1, maxLength: 1000 },
        format: { type: 'string', enum: ['csv', 'xlsx', 'json'] },
        limit: { type: 'integer', minimum: 1, maximum: 100000 },
        locale: { type: 'string', enum: ['zh-CN', 'en'], default: 'zh-CN' },
      },
    },
  },
}) satisfies RouteContract;

export const exportUserMessagesContract = defineRouteContract({
  method: 'GET',
  path: '/api/admin/export/user',
  schema: {
    hide: true,
    querystring: {
      type: 'object',
      additionalProperties: false,
      required: ['accountId', 'groupId', 'senderUid'],
      properties: {
        accountId: accountIdSchema,
        groupId: groupIdSchema,
        senderUid: { type: 'string', minLength: 1 },
        from: daySchema,
        to: daySchema,
        format: { type: 'string', enum: ['zip'], default: 'zip' },
        locale: { type: 'string', enum: ['zh-CN', 'en'], default: 'zh-CN' },
      },
    },
    response: {
      400: apiErrorSchema,
      404: apiErrorSchema,
    },
  },
}) satisfies RouteContract;

export const createMessageExportJobContract = defineRouteContract({
  method: 'POST',
  path: '/api/admin/export/jobs/messages',
  schema: { hide: true, body: exportMessagesContract.schema.querystring },
}) satisfies RouteContract;

export const createUserExportJobContract = defineRouteContract({
  method: 'POST',
  path: '/api/admin/export/jobs/user',
  schema: { hide: true, body: exportUserMessagesContract.schema.querystring },
}) satisfies RouteContract;

export const listExportJobsContract = defineRouteContract({
  method: 'GET',
  path: '/api/admin/export/jobs',
  schema: { hide: true },
}) satisfies RouteContract;

export const downloadExportJobContract = defineRouteContract({
  method: 'GET',
  path: '/api/admin/export/jobs/:id/download',
  schema: {
    hide: true,
    params: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: { id: { type: 'string', format: 'uuid' } },
    },
  },
}) satisfies RouteContract;

export const estimateExportContract = defineRouteContract({
  method: 'POST',
  path: '/api/admin/export/estimate',
  schema: {
    hide: true,
    body: {
      type: 'object',
      additionalProperties: false,
      required: ['accountId', 'groupId'],
      properties: {
        kind: { type: 'string', enum: ['messages', 'user'], default: 'messages' },
        accountId: accountIdSchema,
        groupId: groupIdSchema,
        senderUid: {
          type: 'string',
          minLength: 1,
          maxLength: 512,
          pattern: '^\\S+$',
        },
        order: {
          type: 'string',
          enum: ['asc', 'desc'],
        },
        from: daySchema,
        to: daySchema,
        keyword: { type: 'string', minLength: 1, maxLength: 1000 },
        format: { type: 'string', enum: ['csv', 'xlsx', 'json', 'zip'] },
        limit: { type: 'integer', minimum: 1, maximum: 100000 },
        locale: { type: 'string', enum: ['zh-CN', 'en'] },
      },
    },
  },
}) satisfies RouteContract;

export const cancelExportJobContract = defineRouteContract({
  method: 'POST',
  path: '/api/admin/export/jobs/:id/cancel',
  schema: {
    hide: true,
    params: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: { id: { type: 'string', format: 'uuid' } },
    },
  },
}) satisfies RouteContract;

export const retryExportJobContract = defineRouteContract({
  method: 'POST',
  path: '/api/admin/export/jobs/:id/retry',
  schema: {
    hide: true,
    params: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: { id: { type: 'string', format: 'uuid' } },
    },
  },
}) satisfies RouteContract;

export const deleteExportJobContract = defineRouteContract({
  method: 'DELETE',
  path: '/api/admin/export/jobs/:id',
  schema: {
    hide: true,
    params: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: { id: { type: 'string', format: 'uuid' } },
    },
  },
}) satisfies RouteContract;

export const listAdminHistoryJobsContract = defineRouteContract({
  method: 'GET',
  path: '/api/admin/history-jobs',
  schema: {
    querystring: {
      type: 'object',
      additionalProperties: false,
      properties: {
        accountId: accountIdSchema,
        status: { type: 'string', minLength: 1 },
        limit: { type: 'integer', minimum: 1, maximum: 200, default: 50 },
        offset: { type: 'integer', minimum: 0, default: 0 },
      },
    },
  },
}) satisfies RouteContract;

const adminAiAnalysisJobResponseSchema: Record<string, unknown> = {
  ...aiAnalysisJobResponseSchema,
  required: [
    ...((aiAnalysisJobResponseSchema.required ?? []) as string[]),
    'accountId',
    'groupId',
    'fromDate',
    'toDate',
    'createdAt',
    'startedAt',
    'finishedAt',
  ],
  properties: {
    ...((aiAnalysisJobResponseSchema.properties ?? {}) as Record<string, unknown>),
    contentIsPreview: { type: 'boolean' },
    accountId: accountIdSchema,
    groupId: groupIdSchema,
    fromDate: daySchema,
    toDate: daySchema,
    createdAt: { type: 'integer' },
    startedAt: { anyOf: [{ type: 'integer' }, { type: 'null' }] },
    finishedAt: { anyOf: [{ type: 'integer' }, { type: 'null' }] },
  },
};

export const listAdminAiAnalysisJobsContract = defineRouteContract({
  method: 'GET',
  path: '/api/admin/ai-jobs',
  schema: {
    hide: true,
    querystring: {
      type: 'object',
      additionalProperties: false,
      properties: {
        kind: { type: 'string', enum: ['summary', 'ask'] },
        status: { type: 'string', enum: ['queued', 'running', 'succeeded', 'failed'] },
        limit: { type: 'integer', minimum: 1, maximum: 200, default: 50 },
        offset: { type: 'integer', minimum: 0, maximum: PG_INTEGER_MAX, default: 0 },
      },
    },
    response: {
      200: {
        type: 'object',
        additionalProperties: false,
        required: ['jobs', 'total'],
        properties: {
          jobs: { type: 'array', items: adminAiAnalysisJobResponseSchema },
          total: { type: 'integer' },
        },
      },
    },
  },
}) satisfies RouteContract;

export const listTrashMessagesContract = defineRouteContract({
  method: 'GET',
  path: '/api/admin/messages/trash',
  schema: {
    hide: true,
    querystring: {
      type: 'object',
      additionalProperties: false,
      properties: {
        accountId: accountIdSchema,
        groupId: groupIdSchema,
        limit: { type: 'integer', minimum: 1, maximum: 200, default: 50 },
        offset: { type: 'integer', minimum: 0, maximum: PG_INTEGER_MAX, default: 0 },
      },
    },
    response: {
      200: {
        type: 'object',
        additionalProperties: false,
        required: ['messages', 'total'],
        properties: { messages: { type: 'array', items: trashMessageSchema }, total: { type: 'integer' } },
      },
      400: apiErrorSchema,
    },
  },
}) satisfies RouteContract;

export const restoreTrashMessagesContract = defineRouteContract({
  method: 'POST',
  path: '/api/admin/messages/trash/restore',
  schema: {
    hide: true,
    body: trashMutationBodySchema,
    response: {
      200: {
        type: 'object',
        additionalProperties: false,
        required: ['ok', 'restored'],
        properties: { ok: { type: 'boolean' }, restored: { type: 'integer' } },
      },
      400: apiErrorSchema,
    },
  },
}) satisfies RouteContract;

export const purgeTrashMessagesContract = defineRouteContract({
  method: 'POST',
  path: '/api/admin/messages/trash/purge',
  schema: {
    hide: true,
    body: trashMutationBodySchema,
    response: {
      200: {
        type: 'object',
        additionalProperties: false,
        required: ['ok', 'deleted'],
        properties: {
          ok: { type: 'boolean' },
          deleted: {
            type: 'object',
            additionalProperties: false,
            required: ['messages', 'assets'],
            properties: { messages: { type: 'integer' }, assets: { type: 'integer' } },
          },
        },
      },
      400: apiErrorSchema,
    },
  },
}) satisfies RouteContract;

export const deleteMessagesContract = defineRouteContract({
  method: 'DELETE',
  path: '/api/admin/accounts/:accountId/messages',
  schema: {
    params: {
      type: 'object',
      additionalProperties: false,
      required: ['accountId'],
      properties: { accountId: accountIdSchema },
    },
    querystring: {
      type: 'object',
      additionalProperties: false,
      properties: { groupId: groupIdSchema },
    },
  },
}) satisfies RouteContract;

export const refetchFidMetadataContract = defineRouteContract({
  method: 'POST',
  path: '/api/admin/refetch-fid-meta',
  schema: {},
}) satisfies RouteContract;

export const MESSAGE_FILTER_MATCH_TYPES = ['keyword', 'regex', 'sender_uid', 'sender_name'] as const;
export type MessageFilterMatchType = (typeof MESSAGE_FILTER_MATCH_TYPES)[number];

export interface MessageFilterRulePayload {
  id?: string;
  enabled?: boolean;
  matchType: MessageFilterMatchType;
  pattern: string;
  systemOnly?: boolean;
  note?: string;
}

export interface UpdateMessageFilterSettingsBody {
  hideAllSystem?: boolean;
  hideFansGroup?: boolean;
  rules?: MessageFilterRulePayload[];
}

const messageFilterRuleSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['matchType', 'pattern'],
  properties: {
    id: { type: 'string', maxLength: 64 },
    enabled: { type: 'boolean' },
    matchType: { type: 'string', enum: MESSAGE_FILTER_MATCH_TYPES },
    pattern: { type: 'string', maxLength: 200 },
    systemOnly: { type: 'boolean' },
    note: { type: 'string', maxLength: 120 },
  },
} as const;

export const getMessageFilterSettingsContract = defineRouteContract({
  method: 'GET',
  path: '/api/admin/message-filters',
  schema: { querystring: { type: 'object', additionalProperties: false } },
}) satisfies RouteContract;

export const updateMessageFilterSettingsContract = defineRouteContract({
  method: 'PATCH',
  path: '/api/admin/message-filters',
  schema: {
    body: {
      type: 'object',
      additionalProperties: false,
      minProperties: 1,
      properties: {
        hideAllSystem: { type: 'boolean' },
        hideFansGroup: { type: 'boolean' },
        rules: { type: 'array', maxItems: 100, items: messageFilterRuleSchema },
      },
    },
  },
}) satisfies RouteContract;

const specialFollowUidSchema = { type: 'string', maxLength: 64 } as const;
const specialFollowAliasSchema = { type: 'string', maxLength: 60 } as const;

export const listSpecialFollowsContract = defineRouteContract({
  method: 'GET',
  path: '/api/admin/special-follows',
  schema: { querystring: { type: 'object', additionalProperties: false } },
}) satisfies RouteContract;

export const createSpecialFollowContract = defineRouteContract({
  method: 'POST',
  path: '/api/admin/special-follows',
  schema: {
    body: {
      type: 'object',
      additionalProperties: false,
      required: ['uid'],
      properties: {
        uid: specialFollowUidSchema,
        alias: specialFollowAliasSchema,
        enabled: { type: 'boolean' },
      },
    },
  },
}) satisfies RouteContract;

export const updateSpecialFollowContract = defineRouteContract({
  method: 'PATCH',
  path: '/api/admin/special-follows/:uid',
  schema: {
    params: {
      type: 'object',
      additionalProperties: false,
      required: ['uid'],
      properties: { uid: specialFollowUidSchema },
    },
    body: {
      type: 'object',
      additionalProperties: false,
      minProperties: 1,
      properties: {
        alias: specialFollowAliasSchema,
        enabled: { type: 'boolean' },
      },
    },
  },
}) satisfies RouteContract;

export const deleteSpecialFollowContract = defineRouteContract({
  method: 'DELETE',
  path: '/api/admin/special-follows/:uid',
  schema: {
    params: {
      type: 'object',
      additionalProperties: false,
      required: ['uid'],
      properties: { uid: specialFollowUidSchema },
    },
  },
}) satisfies RouteContract;

export const listGroupUnreadSpecialFollowsContract = defineRouteContract({
  method: 'GET',
  path: '/api/v1/accounts/:accountId/groups/:groupId/special-follows/unread',
  schema: {
    params: {
      type: 'object',
      additionalProperties: false,
      required: ['accountId', 'groupId'],
      properties: { accountId: accountIdSchema, groupId: groupIdSchema },
    },
    querystring: { type: 'object', additionalProperties: false },
  },
}) satisfies RouteContract;

export const markSpecialFollowReadContract = defineRouteContract({
  method: 'POST',
  path: '/api/v1/accounts/:accountId/groups/:groupId/special-follows/read',
  schema: {
    params: listGroupUnreadSpecialFollowsContract.schema.params,
    body: {
      type: 'object',
      additionalProperties: false,
      required: ['messageId'],
      properties: { messageId: { type: 'string', minLength: 1, maxLength: 512 } },
    },
  },
}) satisfies RouteContract;

export const listSpecialFollowUnreadSummaryContract = defineRouteContract({
  method: 'GET',
  path: '/api/v1/special-follows/unread-summary',
  schema: {
    querystring: {
      type: 'object',
      additionalProperties: false,
      properties: { accountId: accountIdSchema },
    },
  },
}) satisfies RouteContract;

export const adminContracts = [
  getAdminStatsContract,
  getAdminUserStatsContract,
  getAdminTimeSeriesContract,
  getAdminKeywordStatsContract,
  exportMessagesContract,
  exportUserMessagesContract,
  createMessageExportJobContract,
  createUserExportJobContract,
  listExportJobsContract,
  downloadExportJobContract,
  listAdminHistoryJobsContract,
  listAdminAiAnalysisJobsContract,
  listTrashMessagesContract,
  restoreTrashMessagesContract,
  purgeTrashMessagesContract,
  deleteMessagesContract,
  refetchFidMetadataContract,
  getMessageFilterSettingsContract,
  updateMessageFilterSettingsContract,
  listSpecialFollowsContract,
  createSpecialFollowContract,
  updateSpecialFollowContract,
  deleteSpecialFollowContract,
  listGroupUnreadSpecialFollowsContract,
  markSpecialFollowReadContract,
  listSpecialFollowUnreadSummaryContract,
] as const;
