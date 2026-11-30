import { defineAiRouteContract, apiErrorSchema, emptyObjectSchema, type RouteContract } from './common.js';
import {
  historyRequestCountSchema,
  historyPagesSchema,
  historyIntervalSchema,
  historyDurationSchema,
} from './history.js';
import {
  exampleJob,
  parameters,
  page,
  groupErrors,
  jobErrors,
  accountErrors,
} from './collection/examples.js';
import {
  groupParams,
  groupProperties,
  idParams,
  pageProperties,
  pageSchema,
  status,
  jobKind,
  historyJobSchema,
  jobEnvelope,
  crawlerAccountSchema,
  groupCollectionSchema,
} from './collection/schemas.js';
export type {
  OperationPageQuery,
  CrawlerStatusQuery,
  HistoryJobsQuery,
  HistoryJobBody,
  BackfillJobBody,
  AccountGroupParams,
  HistoryJobIdParams,
} from './collection/types.js';
const errors: Record<400 | 404 | 409, typeof apiErrorSchema> = {
  400: apiErrorSchema,
  404: apiErrorSchema,
  409: apiErrorSchema,
};
const jobResponses: typeof errors & { 200: typeof jobEnvelope } = { 200: jobEnvelope, ...errors };
const write = { 'x-weibogroup-capability': 'collection' } as const;
const emptyQuery = { querystring: emptyObjectSchema } as const;

export const listHistoryJobsContract = defineAiRouteContract('listHistoryJobs', {
  method: 'GET',
  path: '/history-jobs',
  schema: {
    tags: ['collection'],
    summary: 'List owned crawl tasks',
    description:
      'Existing collector queue, ordered newest first by creation time and task ID. Reads one bounded page plus a lookahead row without an exact total count. Query by account and group together for one group; status and jobKind are optional. Page is a live view. No payloads, leases or raw errors are returned.',
    querystring: {
      type: 'object',
      additionalProperties: false,
      properties: { ...pageProperties, ...groupProperties, status, jobKind },
    },
    response: { 200: pageSchema('jobs', historyJobSchema), ...errors },
  },
  examples: { errors: groupErrors, parameters, success: { jobs: [exampleJob], pagination: page } },
}) satisfies RouteContract;
export const getHistoryJobContract = defineAiRouteContract('getHistoryJob', {
  method: 'GET',
  path: '/history-jobs/:id',
  schema: {
    tags: ['collection'],
    summary: 'Read owned crawl progress and completion reason',
    description:
      'savedCount counts inserts/updates, not necessarily unique new archive messages. exhausted/target-reached/page-limit/duration/source-exhausted are different completion reasons; source-exhausted can leave a gap open. Timestamps are epoch seconds.',
    params: idParams,
    ...emptyQuery,
    response: jobResponses,
  },
  examples: { errors: jobErrors, parameters, success: { job: exampleJob } },
}) satisfies RouteContract;
export const getActiveHistoryJobContract = defineAiRouteContract('getActiveHistoryJob', {
  method: 'GET',
  path: '/history-jobs/active',
  schema: {
    tags: ['collection'],
    summary: 'Find an owned group’s active crawl task',
    description:
      'Returns the existing primary active task or null, as in the UI. Use listHistoryJobs for all kinds and paused tasks; no active job is not proof that collection is healthy.',
    querystring: groupParams,
    response: {
      200: { ...jobEnvelope, properties: { job: { anyOf: [historyJobSchema, { type: 'null' }] } } },
      ...errors,
    },
  },
  examples: { errors: groupErrors, parameters, success: { job: exampleJob } },
}) satisfies RouteContract;
export const createHistoryJobContract = defineAiRouteContract('createHistoryJob', {
  method: 'POST',
  path: '/history-jobs',
  schema: {
    tags: ['collection'],
    summary: 'Queue a bounded crawl of older messages',
    ...write,
    description:
      'Requires api:write. Reuses the existing collector queue and rate governor. Discover accountId/groupId first. count is per upstream page, pages is 1–5; this does not support exact from/to date stops. An existing active task can be returned unchanged. Poll the returned ID; do not repeatedly create tasks.',
    body: {
      ...groupParams,
      properties: {
        ...groupProperties,
        count: historyRequestCountSchema,
        pages: historyPagesSchema,
      },
    },
    ...emptyQuery,
    response: jobResponses,
  },
  examples: { errors: groupErrors, success: { job: exampleJob } },
}) satisfies RouteContract;
export const createHistoryBackfillContract = defineAiRouteContract('createHistoryBackfill', {
  method: 'POST',
  path: '/history-jobs/backfill',
  schema: {
    tags: ['collection'],
    summary: 'Queue an owned group’s longer history backfill',
    ...write,
    description:
      'Requires api:write. Continues backwards using the existing collector and saved cursor, reusing durable progress between page quanta. Default duration is 30 minutes; explicit durationMinutes=0 walks until exhausted or canceled. It does not accept exact date boundaries. Reuses an existing active backfill when present; inspect returned parameters. Starting this does not replay keyword notifications from old archive rows.',
    body: {
      ...groupParams,
      properties: {
        ...groupProperties,
        count: historyRequestCountSchema,
        intervalSeconds: historyIntervalSchema,
        durationMinutes: { ...historyDurationSchema, default: 30 },
      },
    },
    ...emptyQuery,
    response: jobResponses,
  },
  examples: {
    errors: groupErrors,
    success: { job: { ...exampleJob, jobKind: 'backfill', durationSeconds: 1800, intervalSeconds: 6 } },
  },
}) satisfies RouteContract;
function control<const N extends string>(name: N, action: string, summary: string, description: string) {
  return defineAiRouteContract(name, {
    method: 'POST',
    path: `/history-jobs/:id/${action}`,
    schema: {
      tags: ['collection'],
      summary,
      description: description + ' Requires api:write. Never deletes archived messages.',
      ...write,
      params: idParams,
      ...emptyQuery,
      response: jobResponses,
    },
    examples: { errors: jobErrors, parameters, success: { job: exampleJob } },
  });
}
export const pauseHistoryJobContract = control(
  'pauseHistoryJob',
  'pause',
  'Pause an owned queued or running crawl task',
  'Pause preserves the task/cursor; a current page may finish. Refresh after a 409 state conflict.',
) satisfies RouteContract;
export const resumeHistoryJobContract = control(
  'resumeHistoryJob',
  'resume',
  'Resume an owned paused crawl task',
  'Only paused tasks can resume. The existing collector continues from the saved cursor.',
) satisfies RouteContract;
export const cancelHistoryJobContract = control(
  'cancelHistoryJob',
  'cancel',
  'Cancel an owned crawl task',
  'Cancellation is asynchronous for running tasks; poll until canceled. A current page can finish. Prefer pause if the same task should continue later.',
) satisfies RouteContract;
export const retryHistoryJobContract = control(
  'retryHistoryJob',
  'retry',
  'Retry an owned failed crawl task',
  'Only failed tasks can retry. The backend creates a replacement task with a new ID and retryOfJobId; follow the returned ID. An already active replacement produces a conflict.',
) satisfies RouteContract;
export const requestGroupProfileSyncContract = defineAiRouteContract('requestGroupProfileSync', {
  method: 'POST',
  path: '/accounts/:accountId/groups/:groupId/profile-sync',
  schema: {
    tags: ['collection'],
    summary: 'Queue owned group member profile refresh',
    ...write,
    description:
      'Requires api:write. Uses the same profile-sync queue as the UI; returns an existing active task or queues a refresh. This updates member profiles and does not post Weibo messages.',
    params: groupParams,
    ...emptyQuery,
    response: jobResponses,
  },
  examples: { errors: groupErrors, parameters, success: { job: { ...exampleJob, jobKind: 'profile-sync' } } },
}) satisfies RouteContract;
export const getCrawlerStatusContract = defineAiRouteContract('getCrawlerStatus', {
  method: 'GET',
  path: '/collection/status',
  schema: {
    tags: ['collection'],
    summary: 'Inspect owned collector health, queues and recent activity',
    description:
      'Owner-scoped heartbeat, session, active lease, queue and last successful poll/realtime timestamps. Accounts are ordered by accountId and paged in the database before health enrichment; workerLeaseActive is true only while the lease expiry is later than returned now. online only means a fresh worker heartbeat; inspect session, breaker and last-success fields together. No worker identities, cookies or raw errors. Returned now and all timestamps use epoch seconds.',
    querystring: {
      type: 'object',
      additionalProperties: false,
      properties: { accountId: groupProperties.accountId, ...pageProperties },
    },
    response: {
      200: {
        ...pageSchema('accounts', crawlerAccountSchema),
        required: ['now', 'staleAfterSeconds', 'accounts', 'pagination'],
        properties: {
          ...pageSchema('accounts', crawlerAccountSchema).properties,
          now: { type: 'integer' },
          staleAfterSeconds: { type: 'integer' },
        },
      },
      ...errors,
    },
  },
  examples: {
    errors: accountErrors,
    parameters,
    success: { now: 1794355200, staleAfterSeconds: 90, accounts: [], pagination: page },
  },
}) satisfies RouteContract;
export const getGroupCollectionStatusContract = defineAiRouteContract('getGroupCollectionStatus', {
  method: 'GET',
  path: '/accounts/:accountId/groups/:groupId/collection-status',
  schema: {
    tags: ['collection'],
    summary: 'Inspect owned group crawl cursors and known gaps',
    description:
      'Known crawl gaps, last poll/history timestamps and active task. No known gap is not proof that the archive includes all history. Shows at most 100 gap records with an explicit total/truncation flag. Query messages separately to verify requested dates.',
    params: groupParams,
    ...emptyQuery,
    response: { 200: groupCollectionSchema, ...errors },
  },
  examples: {
    errors: groupErrors,
    parameters,
    success: {
      accountId: 'account-id',
      groupId: 'group-id',
      tracked: true,
      newestMid: null,
      oldestMid: null,
      lastPollAt: null,
      lastHistoryAt: null,
      openGapCount: 0,
      hasOpenGap: false,
      gaps: [],
      gapsTruncated: false,
      activeJob: null,
    },
  },
}) satisfies RouteContract;
export const collectionAiContracts = [
  listHistoryJobsContract,
  getHistoryJobContract,
  getActiveHistoryJobContract,
  createHistoryJobContract,
  createHistoryBackfillContract,
  pauseHistoryJobContract,
  resumeHistoryJobContract,
  cancelHistoryJobContract,
  retryHistoryJobContract,
  requestGroupProfileSyncContract,
  getCrawlerStatusContract,
  getGroupCollectionStatusContract,
] as const;
