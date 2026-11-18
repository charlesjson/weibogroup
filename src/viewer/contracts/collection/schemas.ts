import {
  PG_INTEGER_MAX,
  nullableIntegerSchema as nullableInt,
  nullableStringSchema as nullableText,
} from '../common.js';
export const identifier = {
  type: 'string',
  minLength: 1,
  maxLength: 512,
  pattern: '\\S',
  description: 'Non-blank resource ID returned by archive discovery.',
} as const;
export const groupProperties = {
  accountId: { ...identifier, description: 'Owned accountId returned by listGroups/listAccounts.' },
  groupId: {
    ...identifier,
    description: 'groupId returned by listGroups; pair it with the corresponding accountId.',
  },
} as const;
export const groupParams = {
  type: 'object',
  additionalProperties: false,
  required: ['accountId', 'groupId'],
  properties: groupProperties,
} as const;
export const id = { type: 'integer', minimum: 1, maximum: PG_INTEGER_MAX } as const;
export const idParams = {
  type: 'object',
  additionalProperties: false,
  required: ['id'],
  properties: {
    id: {
      type: 'string',
      pattern: '^[1-9][0-9]{0,9}$',
      description: 'Task ID returned by a history task creation or list operation.',
    },
  },
} as const;
export const pageProperties = {
  limit: {
    type: 'integer',
    minimum: 1,
    maximum: 100,
    default: 20,
    description: 'Maximum records returned on this page.',
  },
  offset: {
    type: 'integer',
    minimum: 0,
    maximum: 10000,
    default: 0,
    description: 'Continue with pagination.nextOffset and identical filters; narrow filters at the cap.',
  },
} as const;
export const pagination = {
  type: 'object',
  additionalProperties: false,
  required: ['nextOffset', 'truncated'],
  properties: { nextOffset: nullableInt, truncated: { type: 'boolean' } },
} as const;
export function pageSchema(key: string, items: Record<string, unknown>) {
  return {
    type: 'object',
    additionalProperties: false,
    required: [key, 'pagination'],
    properties: { [key]: { type: 'array', items }, pagination },
  };
}
export const status = {
  type: 'string',
  enum: ['queued', 'running', 'paused', 'succeeded', 'failed', 'canceling', 'canceled'],
  description: 'Filter the persisted lifecycle status reported by getHistoryJob.',
} as const;
export const jobKind = {
  type: 'string',
  enum: ['manual', 'backfill', 'initial-backfill', 'catchup', 'profile-sync'],
  description:
    'Filter task kind; manual is a bounded page crawl, backfill walks older history, catchup repairs gaps, profile-sync refreshes members.',
} as const;
const integer = { type: 'integer' } as const;
export const historyJobSchema = {
  type: 'object',
  additionalProperties: false,
  required: [
    'id',
    'accountId',
    'groupId',
    'status',
    'jobKind',
    'requestCount',
    'requestedPages',
    'intervalSeconds',
    'durationSeconds',
    'fetchedCount',
    'savedCount',
    'exhausted',
    'cursorMid',
    'targetMid',
    'nextRunAt',
    'attempts',
    'pagesDone',
    'completionReason',
    'pausedAt',
    'retryOfJobId',
    'createdAt',
    'startedAt',
    'finishedAt',
    'updatedAt',
    'errorCode',
  ],
  properties: {
    id,
    ...groupProperties,
    status,
    jobKind: { type: 'string' },
    requestCount: integer,
    requestedPages: integer,
    intervalSeconds: integer,
    durationSeconds: integer,
    fetchedCount: integer,
    savedCount: integer,
    exhausted: { type: 'boolean' },
    cursorMid: nullableText,
    targetMid: nullableText,
    nextRunAt: integer,
    attempts: integer,
    pagesDone: integer,
    completionReason: nullableText,
    pausedAt: nullableInt,
    retryOfJobId: nullableInt,
    createdAt: integer,
    startedAt: nullableInt,
    finishedAt: nullableInt,
    updatedAt: integer,
    errorCode: nullableText,
  },
} as const;
export const jobEnvelope = {
  type: 'object',
  additionalProperties: false,
  required: ['job'],
  properties: { job: historyJobSchema },
} as const;
export const crawlerAccountSchema = {
  type: 'object',
  additionalProperties: false,
  required: [
    'accountId',
    'label',
    'screenName',
    'enabled',
    'sessionStatus',
    'sessionCheckedAt',
    'breakerState',
    'online',
    'workerLeaseActive',
    'lastBeatAt',
    'lastRealtimeAt',
    'lastPollOkAt',
    'requestsLastMin',
    'queueDepth',
    'oldestDueAt',
    'failedJobs24h',
    'pendingCommands',
  ],
  properties: {
    accountId: identifier,
    label: { type: 'string' },
    screenName: nullableText,
    enabled: { type: 'boolean' },
    sessionStatus: { type: 'string' },
    sessionCheckedAt: nullableInt,
    breakerState: { type: 'string' },
    online: { type: 'boolean' },
    workerLeaseActive: {
      type: 'boolean',
      description: 'True only when the account lease expires after the response now timestamp.',
    },
    lastBeatAt: nullableInt,
    lastRealtimeAt: nullableInt,
    lastPollOkAt: nullableInt,
    requestsLastMin: integer,
    queueDepth: integer,
    oldestDueAt: nullableInt,
    failedJobs24h: integer,
    pendingCommands: integer,
  },
} as const;
export const groupCollectionSchema = {
  type: 'object',
  additionalProperties: false,
  required: [
    'accountId',
    'groupId',
    'tracked',
    'newestMid',
    'oldestMid',
    'lastPollAt',
    'lastHistoryAt',
    'openGapCount',
    'hasOpenGap',
    'gaps',
    'gapsTruncated',
    'activeJob',
  ],
  properties: {
    ...groupProperties,
    tracked: { type: 'boolean' },
    newestMid: nullableText,
    oldestMid: nullableText,
    lastPollAt: nullableInt,
    lastHistoryAt: nullableInt,
    openGapCount: integer,
    hasOpenGap: { type: 'boolean' },
    gaps: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['sessionId', 'cursorMid', 'targetMid'],
        properties: { sessionId: id, cursorMid: identifier, targetMid: identifier },
      },
    },
    gapsTruncated: { type: 'boolean' },
    activeJob: { anyOf: [historyJobSchema, { type: 'null' }] },
  },
} as const;
