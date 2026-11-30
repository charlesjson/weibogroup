import {
  defineAiRouteContract,
  apiErrorSchema,
  nullableIntegerSchema as nullableInt,
  nullableStringSchema as nullableText,
  PG_INTEGER_MAX,
  type RouteContract,
} from './common.js';
import { id, pageProperties, pageSchema } from './collection/schemas.js';
export interface NotificationQuery {
  platform?: 'telegram' | 'discord';
  channelId?: number;
  from?: number;
  to?: number;
  status?: 'queued' | 'sending' | 'delivering' | 'sent' | 'failed' | 'dead' | 'cancelled';
  limit?: number;
  offset?: number;
}
const platform = {
  type: 'string',
  enum: ['telegram', 'discord'],
  description: 'Notification platform discovered from listNotificationChannels or listNotificationTargets.',
} as const;
const state = {
  type: 'string',
  enum: ['queued', 'sending', 'delivering', 'sent', 'failed', 'dead', 'cancelled'],
  description: 'Filter the notification delivery status; failed/dead identify unsuccessful jobs.',
} as const;
const filters = {
  platform,
  channelId: {
    ...id,
    description: 'Owned channel ID from listNotificationChannels; platform must also be supplied.',
  },
  from: {
    type: 'integer',
    minimum: 0,
    maximum: PG_INTEGER_MAX,
    description: 'Inclusive epoch seconds; defaults to 24 hours before to. Maximum range: 31 days.',
  },
  to: {
    type: 'integer',
    minimum: 0,
    maximum: PG_INTEGER_MAX,
    description: 'Inclusive epoch seconds; defaults to current server time.',
  },
} as const;
const errors: Record<400 | 404, typeof apiErrorSchema> = { 400: apiErrorSchema, 404: apiErrorSchema };
const integer = { type: 'integer', minimum: 0 } as const;
const channel = {
  type: 'object',
  additionalProperties: false,
  required: [
    'id',
    'platform',
    'label',
    'enabled',
    'credentialConfigured',
    'proxyConfigured',
    'pollerState',
    'lastBeatAt',
    'lastPollOkAt',
    'consecutiveFailures',
    'nextRetryAt',
  ],
  properties: {
    id,
    platform,
    label: { type: 'string' },
    enabled: { type: 'boolean' },
    credentialConfigured: { type: 'boolean' },
    proxyConfigured: { type: 'boolean' },
    pollerState: { type: 'string', enum: ['disabled', 'unknown', 'offline', 'active', 'degraded'] },
    lastBeatAt: nullableInt,
    lastPollOkAt: nullableInt,
    consecutiveFailures: integer,
    nextRetryAt: nullableInt,
  },
} as const;
const job = {
  type: 'object',
  additionalProperties: false,
  required: [
    'id',
    'ruleId',
    'destinationId',
    'platform',
    'channelConfigId',
    'targetChat',
    'status',
    'attempts',
    'createdAt',
    'updatedAt',
    'sentAt',
    'failureCategory',
  ],
  properties: {
    id,
    ruleId: nullableInt,
    destinationId: nullableInt,
    platform,
    channelConfigId: id,
    targetChat: { type: 'string' },
    status: state,
    attempts: integer,
    createdAt: integer,
    updatedAt: integer,
    sentAt: nullableInt,
    failureCategory: {
      anyOf: [
        { type: 'null' },
        {
          type: 'string',
          enum: [
            'rate_limited',
            'authentication',
            'permission',
            'target_unavailable',
            'network',
            'delivery_uncertain',
            'provider_error',
          ],
        },
      ],
    },
  },
} as const;
const countProperties = {
  platform: { type: 'string' },
  channelConfigId: integer,
  hitCount: integer,
  pushCount: integer,
  sentCount: integer,
  failedCount: integer,
  deadCount: integer,
  successRate: { anyOf: [{ type: 'number', minimum: 0, maximum: 1 }, { type: 'null' }] },
} as const;
const totalsProperties = {
  ...countProperties,
  channelCount: integer,
  chatCount: integer,
  ruleCount: integer,
  keywordCount: integer,
} as const;
const channelStatsProperties = { ...countProperties, chatCount: integer, ruleCount: integer } as const;
const totals = {
  type: 'object',
  additionalProperties: false,
  required: Object.keys(totalsProperties),
  properties: totalsProperties,
} as const;
const channelStats = {
  type: 'object',
  additionalProperties: false,
  required: Object.keys(channelStatsProperties),
  properties: channelStatsProperties,
} as const;
const channelErrors: { 404: { description: string; example: { code: string; error: string } } } = {
  404: {
    description: 'Unknown notification channel or one owned by another user.',
    example: { code: 'NOTIFICATION_CHANNEL_NOT_FOUND', error: 'Notification channel not found' },
  },
};
const parameters: {
  platform: string;
  channelId: number;
  from: number;
  to: number;
  limit: number;
  offset: number;
  status: string;
} = {
  platform: 'telegram',
  channelId: 1,
  from: 1794268800,
  to: 1794355200,
  limit: 20,
  offset: 0,
  status: 'failed',
};
const pagination: { nextOffset: null; truncated: boolean } = { nextOffset: null, truncated: false };
export const listNotificationChannelsContract = defineAiRouteContract('listNotificationChannels', {
  method: 'GET',
  path: '/notification-channels',
  schema: {
    tags: ['notifications'],
    summary: 'Inspect owned notification channel configuration and poller health',
    description:
      'Read-only, no Bot tokens, proxy credentials, URLs or provider errors. Telegram pollerState describes command polling, not whether outbound pushes work. Discord gateway health is unknown here. A missing heartbeat or configured credential is not a provider connectivity test. No test notifications are sent.',
    querystring: { type: 'object', additionalProperties: false, properties: { platform, ...pageProperties } },
    response: {
      200: {
        ...pageSchema('channels', channel),
        required: ['now', 'channels', 'pagination'],
        properties: { ...pageSchema('channels', channel).properties, now: integer },
      },
      ...errors,
    },
  },
  examples: {
    errors: channelErrors,
    parameters,
    success: { now: 1794355200, channels: [], pagination },
  },
}) satisfies RouteContract;
export const getNotificationStatsContract = defineAiRouteContract('getNotificationStats', {
  method: 'GET',
  path: '/notifications/stats',
  schema: {
    tags: ['notifications'],
    summary: 'Inspect owned notification hit and delivery totals',
    description:
      'Same rule/target statistics as the management UI, scoped to the token owner. Time filters apply to hit/job creation times, not original message time or failure time. Default last 24 hours, at most 31 days. hitCount is stored rule/message/keyword rows, not unique messages; sentCount/pushCount are notification jobs and successRate is null with no jobs. Queued/in-progress jobs can lower the observed ratio. No job is not proof of no match: quiet hours, throttles and disabled destinations can suppress enqueueing. Channels are capped at 100; narrow by platform/channelId if truncated.',
    querystring: { type: 'object', additionalProperties: false, properties: filters },
    response: {
      200: {
        type: 'object',
        additionalProperties: false,
        required: ['from', 'to', 'totals', 'channels', 'channelsTruncated'],
        properties: {
          from: integer,
          to: integer,
          totals,
          channels: { type: 'array', items: channelStats },
          channelsTruncated: { type: 'boolean' },
        },
      },
      ...errors,
    },
  },
  examples: {
    errors: channelErrors,
    parameters,
    success: {
      from: 1794268800,
      to: 1794355200,
      totals: {
        platform: 'all',
        channelConfigId: 0,
        hitCount: 0,
        pushCount: 0,
        sentCount: 0,
        failedCount: 0,
        deadCount: 0,
        successRate: null,
        channelCount: 0,
        chatCount: 0,
        ruleCount: 0,
        keywordCount: 0,
      },
      channels: [],
      channelsTruncated: false,
    },
  },
}) satisfies RouteContract;
export const listNotificationPushJobsContract = defineAiRouteContract('listNotificationPushJobs', {
  method: 'GET',
  path: '/notifications/push-jobs',
  schema: {
    tags: ['notifications'],
    summary: 'Inspect recent owned notification delivery outcomes',
    description:
      'Time filters apply to job creation time, not failure time. Default last 24 hours, maximum 31 days, scoped by owner and optional platform/channelId/status. Returns fixed failure categories inferred from server-side errors, never original errors, claims, payloads or credentials. A null category is unknown, not proof of health; a category is a diagnostic hint, not a confirmed root cause. Use monitor-rule hits/routes to distinguish matching, suppression and actual delivery. Paginate explicitly.',
    querystring: {
      type: 'object',
      additionalProperties: false,
      properties: { ...filters, ...pageProperties, status: state },
    },
    response: {
      200: {
        ...pageSchema('jobs', job),
        required: ['from', 'to', 'jobs', 'pagination'],
        properties: { ...pageSchema('jobs', job).properties, from: integer, to: integer },
      },
      ...errors,
    },
  },
  examples: {
    errors: channelErrors,
    parameters,
    success: { from: 1794268800, to: 1794355200, jobs: [], pagination },
  },
}) satisfies RouteContract;
export const notificationDiagnosticContracts = [
  listNotificationChannelsContract,
  getNotificationStatsContract,
  listNotificationPushJobsContract,
] as const;
