import { QUERY_MESSAGES_MAX_COUNT } from '../../weibo/urls.js';
import { apiErrorSchema, defineRouteContract, openObjectSchema, type RouteContract } from './common.js';

export interface HistoryJobBody {
  accountId: string;
  groupId: string;
  count?: number;
  pages?: number;
}

export interface BackfillJobBody {
  accountId: string;
  groupId: string;
  count?: number;
  intervalSeconds?: number;
  durationMinutes?: number;
}

export interface AccountGroupParams {
  accountId: string;
  groupId: string;
}

export interface HistoryJobIdParams {
  id: string;
}

export interface ActiveHistoryJobQuery extends AccountGroupParams {}

export const historyRequestCountSchema = {
  type: 'integer',
  minimum: 1,
  maximum: QUERY_MESSAGES_MAX_COUNT,
  default: 20,
  description:
    'Messages requested per upstream page, not a total result limit. The collector applies its account request budget.',
} as const;
export const historyPagesSchema = { type: 'integer', minimum: 1, maximum: 5, default: 1 } as const;
export const historyIntervalSchema = {
  type: 'integer',
  minimum: 1,
  maximum: 3600,
  default: 6,
  description:
    'Minimum scheduled delay in seconds between page quanta; shared governor and queue contention can increase it.',
} as const;
export const historyDurationSchema = {
  type: 'integer',
  minimum: 0,
  maximum: 10080,
  default: 0,
  description:
    'Wall-clock duration in minutes from the first task start, including subsequent pauses and queue waits. Zero removes the duration limit; completion can also mean source exhaustion or cancellation, not full coverage.',
} as const;

const accountIdSchema = { type: 'string', minLength: 1 } as const;
const groupIdSchema = { type: 'string', minLength: 1 } as const;
const jobIdSchema = { type: 'string', pattern: '^\\d+$' } as const;
const jobIdParamsSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['id'],
  properties: { id: jobIdSchema },
} as const;
const accountGroupParamsSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['accountId', 'groupId'],
  properties: { accountId: accountIdSchema, groupId: groupIdSchema },
} as const;
const jobMutationResponseSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['ok', 'job'],
  properties: { ok: { type: 'boolean' }, job: openObjectSchema },
} as const;

export const getActiveHistoryJobContract = defineRouteContract({
  method: 'GET',
  path: '/api/ui/history/jobs/active',
  schema: { querystring: accountGroupParamsSchema },
}) satisfies RouteContract;

export const getHistoryJobContract = defineRouteContract({
  method: 'GET',
  path: '/api/ui/history/jobs/:id',
  schema: { params: jobIdParamsSchema },
}) satisfies RouteContract;

export const createHistoryJobContract = defineRouteContract({
  method: 'POST',
  path: '/api/ui/history/jobs',
  schema: {
    body: {
      type: 'object',
      additionalProperties: false,
      required: ['accountId', 'groupId'],
      properties: {
        accountId: accountIdSchema,
        groupId: groupIdSchema,
        count: historyRequestCountSchema,
        pages: historyPagesSchema,
      },
    },
  },
}) satisfies RouteContract;

export const createHistoryBackfillContract = defineRouteContract({
  method: 'POST',
  path: '/api/admin/history/jobs/backfill',
  schema: {
    body: {
      type: 'object',
      additionalProperties: false,
      required: ['accountId', 'groupId'],
      properties: {
        accountId: accountIdSchema,
        groupId: groupIdSchema,
        count: historyRequestCountSchema,
        intervalSeconds: historyIntervalSchema,
        durationMinutes: historyDurationSchema,
      },
    },
  },
}) satisfies RouteContract;

export const cancelHistoryJobContract = defineRouteContract({
  method: 'POST',
  path: '/api/admin/history/jobs/:id/cancel',
  schema: { params: jobIdParamsSchema },
}) satisfies RouteContract;

function historyJobStateContract(path: string): RouteContract {
  return defineRouteContract({
    method: 'POST',
    path,
    schema: {
      hide: true,
      params: jobIdParamsSchema,
      response: { 200: jobMutationResponseSchema, 404: apiErrorSchema, 409: apiErrorSchema },
    },
  });
}

export const pauseHistoryJobContract: RouteContract = historyJobStateContract(
  '/api/admin/history/jobs/:id/pause',
);
export const resumeHistoryJobContract: RouteContract = historyJobStateContract(
  '/api/admin/history/jobs/:id/resume',
);
export const retryHistoryJobContract: RouteContract = historyJobStateContract(
  '/api/admin/history/jobs/:id/retry',
);

export const requestProfileSyncContract = defineRouteContract({
  method: 'POST',
  path: '/api/admin/accounts/:accountId/groups/:groupId/profile-sync',
  schema: {
    hide: true,
    params: accountGroupParamsSchema,
    response: { 200: jobMutationResponseSchema, 404: apiErrorSchema },
  },
}) satisfies RouteContract;

export const historyContracts = [
  getActiveHistoryJobContract,
  getHistoryJobContract,
  createHistoryJobContract,
  createHistoryBackfillContract,
  cancelHistoryJobContract,
  pauseHistoryJobContract,
  resumeHistoryJobContract,
  retryHistoryJobContract,
  requestProfileSyncContract,
] as const;
