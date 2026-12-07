import { PERMISSION_LEVELS } from '../../db/repo/whitelist.js';
import type { SupportedLocale } from '../../i18n/locale.js';
import { defineRouteContract, PG_INTEGER_MAX, type RouteContract } from './common.js';

export const NOTIFY_PLATFORMS = ['telegram', 'discord'] as const;
export type NotifyPlatform = (typeof NOTIFY_PLATFORMS)[number];
export type BooleanQueryValue = '1' | '0' | 'true' | 'false';
export type PermissionLevel = (typeof PERMISSION_LEVELS)[number];

export interface ChannelBody {
  platform?: NotifyPlatform;
  label?: string;
  botToken?: string;
  applicationId?: string;
  enabled?: boolean;
  proxyType?: string;
  proxyHost?: string;
  proxyPort?: number;
  proxyUsername?: string;
  proxyPassword?: string;
  apiBase?: string;
  apiRoot?: string;
  defaultTarget?: string;
  remarks?: string;
  locale?: SupportedLocale;
}
export interface ChannelParams {
  platform: NotifyPlatform;
  id: string;
}
export interface ChannelTestParams {
  platform: string;
  id: string;
}
export type ChannelPatchBody = Omit<ChannelBody, 'platform'> & {
  clearProxyPassword?: boolean;
};
export interface NumericIdParams {
  id: string;
}
export interface ChannelListQuery {
  platform?: NotifyPlatform;
}
export interface TargetListQuery extends ChannelListQuery {
  channelId?: number;
  enabled?: BooleanQueryValue;
  q?: string;
}
export interface WhitelistListQuery extends ChannelListQuery {
  channelId?: number;
  chatId?: string;
  level?: PermissionLevel;
  enabled?: BooleanQueryValue;
}
export interface RuleListQuery extends TargetListQuery {
  targetId?: number;
  limit?: number;
}
export interface RuleHitsQuery {
  limit?: number;
}
export interface PushJobListQuery extends ChannelListQuery {
  channelId?: number;
  status?: 'queued' | 'sending' | 'delivering' | 'sent' | 'failed' | 'dead' | 'cancelled';
  limit?: number;
}
export interface ActivityLogListQuery extends ChannelListQuery {
  channelId?: number;
  kind?: string;
  chatId?: string;
  from?: number;
  to?: number;
  limit?: number;
}
export interface NotifyStatsQuery {
  from?: number;
  to?: number;
  platform?: NotifyPlatform;
  channelId?: number;
  chatId?: string;
}
export interface TargetBody {
  platform?: NotifyPlatform;
  channelConfigId?: number;
  channelId?: number;
  chatId?: string;
  chatType?: string;
  displayName?: string;
  username?: string;
  source?: string;
  enabled?: boolean;
}
export type TargetPatchBody = Pick<
  TargetBody,
  'chatId' | 'chatType' | 'displayName' | 'username' | 'source' | 'enabled'
>;
export interface TargetTestBody {
  message?: string;
}
export interface GrantBody {
  platform?: NotifyPlatform;
  channelConfigId?: number;
  channelId?: number;
  chatId?: string;
  chatType?: string;
  displayName?: string;
  userId?: string;
  userName?: string;
  level?: string;
  enabled?: boolean;
}
export type GrantPatchBody = Pick<GrantBody, 'level' | 'enabled' | 'chatType' | 'displayName' | 'userName'>;
export interface TargetParseBody extends Record<string, unknown> {
  platform?: unknown;
  lines?: unknown;
}
export interface AuthCodeBody {
  level?: unknown;
  note?: unknown;
  maxUses?: unknown;
  expiresAt?: unknown;
}
export interface RuleDestinationBody {
  targetId: number;
  template?: string;
  pushStrategy?: Record<string, unknown>;
  enabled?: boolean;
}
export interface RuleWriteBody extends Record<string, unknown> {
  platform?: NotifyPlatform;
  channelConfigId?: number;
  channelId?: number;
  targetId?: number;
  targetIds?: number[];
  destinations?: RuleDestinationBody[];
}
export interface RuleBatchBody {
  action?: string;
  ids?: number[];
}
export interface RuleImportRowInput {
  platform?: unknown;
  channelConfigId?: unknown;
  channelId?: unknown;
  targetId?: unknown;
  chatId?: unknown;
  name?: unknown;
  keywords?: unknown;
  matchType?: unknown;
  sourceAccounts?: unknown;
  sourceGroups?: unknown;
  sourceSenderUids?: unknown;
  sourceSenderNames?: unknown;
  ingestSources?: unknown;
  template?: unknown;
  pushStrategy?: unknown;
  enabled?: unknown;
}
export interface RuleImportBody {
  rows?: RuleImportRowInput[];
  apply?: boolean;
}

const idSchema = { type: 'string', pattern: '^\\d+$' } as const;
const idParamsSchema = {
  type: 'object',
  required: ['id'],
  properties: { id: idSchema },
} as const;
const channelParamsSchema = {
  type: 'object',
  required: ['platform', 'id'],
  properties: { platform: { type: 'string', enum: NOTIFY_PLATFORMS }, id: idSchema },
} as const;
const nonBlankQueryString = {
  type: 'string',
  minLength: 1,
  maxLength: 500,
  pattern: '\\S',
} as const;
const platformQueryProperty = { type: 'string', enum: NOTIFY_PLATFORMS } as const;
const channelIdQueryProperty = { type: 'integer', minimum: 1, maximum: PG_INTEGER_MAX } as const;
const booleanQueryProperty = { type: 'string', enum: ['1', '0', 'true', 'false'] } as const;
const emptyQuerySchema = { type: 'object', additionalProperties: false } as const;

export const notifyStatsQuerySchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    from: { type: 'integer', minimum: 0, maximum: PG_INTEGER_MAX },
    to: { type: 'integer', minimum: 0, maximum: PG_INTEGER_MAX },
    platform: platformQueryProperty,
    channelId: channelIdQueryProperty,
    chatId: nonBlankQueryString,
  },
} as const;

const channelBodyProperties = {
  platform: { type: 'string', enum: NOTIFY_PLATFORMS },
  label: { type: 'string' },
  botToken: { type: 'string' },
  applicationId: { type: 'string' },
  enabled: { type: 'boolean' },
  proxyType: { type: 'string' },
  proxyHost: { type: 'string' },
  proxyPort: { type: 'integer', minimum: 0, maximum: 65535 },
  proxyUsername: { type: 'string' },
  proxyPassword: { type: 'string' },
  apiBase: { type: 'string' },
  apiRoot: { type: 'string' },
  defaultTarget: { type: 'string' },
  remarks: { type: 'string' },
  locale: { type: 'string', enum: ['zh-CN', 'en'] },
} as const;
const { platform: _channelPlatformSchema, ...channelPatchBaseProperties }: typeof channelBodyProperties =
  channelBodyProperties;
const channelPatchProperties = {
  ...channelPatchBaseProperties,
  clearProxyPassword: { type: 'boolean' },
} as const;

const targetBodyProperties = {
  platform: { type: 'string', enum: NOTIFY_PLATFORMS },
  channelConfigId: { type: 'integer', minimum: 1 },
  channelId: { type: 'integer', minimum: 1 },
  chatId: { type: 'string' },
  chatType: { type: 'string' },
  displayName: { type: 'string' },
  username: { type: 'string' },
  source: { type: 'string' },
  enabled: { type: 'boolean' },
} as const;
const {
  platform: _targetPlatformSchema,
  channelConfigId: _targetChannelConfigSchema,
  channelId: _targetChannelSchema,
  ...targetPatchProperties
}: typeof targetBodyProperties = targetBodyProperties;

const grantBodyProperties = {
  platform: { type: 'string', enum: NOTIFY_PLATFORMS },
  channelConfigId: { type: 'integer', minimum: 1 },
  channelId: { type: 'integer', minimum: 1 },
  chatId: { type: 'string' },
  chatType: { type: 'string' },
  displayName: { type: 'string' },
  userId: { type: 'string' },
  userName: { type: 'string' },
  level: { type: 'string', enum: PERMISSION_LEVELS },
  enabled: { type: 'boolean' },
} as const;
const {
  platform: _grantPlatformSchema,
  channelConfigId: _grantChannelConfigSchema,
  channelId: _grantChannelSchema,
  chatId: _grantChatSchema,
  userId: _grantUserSchema,
  ...grantPatchProperties
}: typeof grantBodyProperties = grantBodyProperties;

// AJV owns transport-level coercion and primitive validation. Flexible rule
// arrays/strings are deliberately parsed by notify/rule-intake.ts instead.
const ruleBodyProperties = {
  platform: { type: 'string', enum: NOTIFY_PLATFORMS },
  channelConfigId: { type: 'number' },
  channelId: { type: 'number' },
  targetId: { type: 'number' },
  targetIds: {
    type: 'array',
    minItems: 1,
    maxItems: 200,
    uniqueItems: true,
    items: { type: 'integer', minimum: 1, maximum: PG_INTEGER_MAX },
  },
  destinations: {
    type: 'array',
    minItems: 1,
    maxItems: 200,
    items: {
      type: 'object',
      required: ['targetId'],
      additionalProperties: false,
      properties: {
        targetId: { type: 'integer', minimum: 1, maximum: PG_INTEGER_MAX },
        template: { type: 'string' },
        pushStrategy: { type: 'object' },
        enabled: { type: 'boolean' },
      },
    },
  },
  name: { type: 'string' },
  matchType: { type: 'string', enum: ['contains', 'exact', 'regex'] },
  template: { type: 'string' },
  pushStrategy: { type: 'object' },
  enabled: { type: 'boolean' },
} as const;
const createRuleBodySchema = {
  type: 'object',
  anyOf: [{ required: ['targetId'] }, { required: ['targetIds'] }, { required: ['destinations'] }],
  properties: ruleBodyProperties,
} as const;
const updateRuleBodySchema = { type: 'object', properties: ruleBodyProperties } as const;

export const listChannelsContract = defineRouteContract({
  method: 'GET',
  path: '/api/admin/channels',
  schema: {
    querystring: {
      type: 'object',
      additionalProperties: false,
      properties: { platform: platformQueryProperty },
    },
  },
}) satisfies RouteContract;
export const createChannelContract = defineRouteContract({
  method: 'POST',
  path: '/api/admin/channels',
  schema: { body: { type: 'object', additionalProperties: false, properties: channelBodyProperties } },
}) satisfies RouteContract;
export const updateChannelContract = defineRouteContract({
  method: 'PATCH',
  path: '/api/admin/channels/:platform/:id',
  schema: {
    params: channelParamsSchema,
    body: { type: 'object', additionalProperties: false, properties: channelPatchProperties },
  },
}) satisfies RouteContract;
export const deleteChannelContract = defineRouteContract({
  method: 'DELETE',
  path: '/api/admin/channels/:platform/:id',
  schema: { params: channelParamsSchema },
}) satisfies RouteContract;
export const testChannelContract = defineRouteContract({
  method: 'POST',
  path: '/api/admin/channels/:platform/:id/test',
  schema: {
    params: {
      type: 'object',
      required: ['platform', 'id'],
      properties: { platform: { type: 'string' }, id: idSchema },
    },
  },
}) satisfies RouteContract;

export const listTargetsContract = defineRouteContract({
  method: 'GET',
  path: '/api/admin/targets',
  schema: {
    querystring: {
      type: 'object',
      additionalProperties: false,
      properties: {
        platform: platformQueryProperty,
        channelId: channelIdQueryProperty,
        enabled: booleanQueryProperty,
        q: nonBlankQueryString,
      },
    },
  },
}) satisfies RouteContract;
export const createTargetContract = defineRouteContract({
  method: 'POST',
  path: '/api/admin/targets',
  schema: {
    body: {
      type: 'object',
      additionalProperties: false,
      required: ['chatId'],
      anyOf: [{ required: ['channelConfigId'] }, { required: ['channelId'] }],
      properties: targetBodyProperties,
    },
  },
}) satisfies RouteContract;
export const updateTargetContract = defineRouteContract({
  method: 'PATCH',
  path: '/api/admin/targets/:id',
  schema: {
    params: idParamsSchema,
    body: { type: 'object', additionalProperties: false, properties: targetPatchProperties },
  },
}) satisfies RouteContract;
export const deleteTargetContract = defineRouteContract({
  method: 'DELETE',
  path: '/api/admin/targets/:id',
  schema: { params: idParamsSchema },
}) satisfies RouteContract;
export const testTargetContract = defineRouteContract({
  method: 'POST',
  path: '/api/admin/targets/:id/test',
  schema: {
    params: idParamsSchema,
    body: {},
  },
}) satisfies RouteContract;
export const parseTargetsContract = defineRouteContract({
  method: 'POST',
  path: '/api/admin/targets/parse',
  schema: { body: {} },
}) satisfies RouteContract;

export const listWhitelistContract = defineRouteContract({
  method: 'GET',
  path: '/api/admin/whitelist',
  schema: {
    querystring: {
      type: 'object',
      additionalProperties: false,
      properties: {
        platform: platformQueryProperty,
        channelId: channelIdQueryProperty,
        chatId: nonBlankQueryString,
        level: { type: 'string', enum: PERMISSION_LEVELS },
        enabled: booleanQueryProperty,
      },
    },
  },
}) satisfies RouteContract;
export const createWhitelistGrantContract = defineRouteContract({
  method: 'POST',
  path: '/api/admin/whitelist',
  schema: {
    body: {
      type: 'object',
      additionalProperties: false,
      required: ['chatId'],
      anyOf: [{ required: ['channelConfigId'] }, { required: ['channelId'] }],
      properties: grantBodyProperties,
    },
  },
}) satisfies RouteContract;
export const updateWhitelistGrantContract = defineRouteContract({
  method: 'PATCH',
  path: '/api/admin/whitelist/:id',
  schema: {
    params: idParamsSchema,
    body: { type: 'object', additionalProperties: false, properties: grantPatchProperties },
  },
}) satisfies RouteContract;
export const deleteWhitelistGrantContract = defineRouteContract({
  method: 'DELETE',
  path: '/api/admin/whitelist/:id',
  schema: { params: idParamsSchema },
}) satisfies RouteContract;
export const getWhitelistOverviewContract = defineRouteContract({
  method: 'GET',
  path: '/api/admin/whitelist/:id/overview',
  schema: { params: idParamsSchema, querystring: emptyQuerySchema },
}) satisfies RouteContract;

export const listAuthCodesContract = defineRouteContract({
  method: 'GET',
  path: '/api/admin/auth-codes',
  schema: { querystring: emptyQuerySchema },
}) satisfies RouteContract;
export const createAuthCodeContract = defineRouteContract({
  method: 'POST',
  path: '/api/admin/auth-codes',
  schema: { body: {} },
}) satisfies RouteContract;
export const deleteAuthCodeContract = defineRouteContract({
  method: 'DELETE',
  path: '/api/admin/auth-codes/:id',
  schema: { params: idParamsSchema },
}) satisfies RouteContract;

export const listRulesContract = defineRouteContract({
  method: 'GET',
  path: '/api/admin/rules',
  schema: {
    querystring: {
      type: 'object',
      additionalProperties: false,
      properties: {
        platform: platformQueryProperty,
        channelId: channelIdQueryProperty,
        targetId: { type: 'integer', minimum: 1, maximum: PG_INTEGER_MAX },
        enabled: booleanQueryProperty,
        q: nonBlankQueryString,
        limit: { type: 'integer', minimum: 1, maximum: 5000, default: 200 },
      },
    },
  },
}) satisfies RouteContract;
export const createRuleContract = defineRouteContract({
  method: 'POST',
  path: '/api/admin/rules',
  schema: { body: createRuleBodySchema },
}) satisfies RouteContract;
export const updateRuleContract = defineRouteContract({
  method: 'PATCH',
  path: '/api/admin/rules/:id',
  schema: { params: idParamsSchema, body: updateRuleBodySchema },
}) satisfies RouteContract;
export const deleteRuleContract = defineRouteContract({
  method: 'DELETE',
  path: '/api/admin/rules/:id',
  schema: { params: idParamsSchema },
}) satisfies RouteContract;
export const batchRulesContract = defineRouteContract({
  method: 'POST',
  path: '/api/admin/rules/batch',
  schema: { body: {} },
}) satisfies RouteContract;
export const importRulesContract = defineRouteContract({
  method: 'POST',
  path: '/api/admin/rules/import',
  schema: { body: {} },
}) satisfies RouteContract;
export const listRuleHitsContract = defineRouteContract({
  method: 'GET',
  path: '/api/admin/rules/:id/hits',
  schema: {
    params: idParamsSchema,
    querystring: {
      type: 'object',
      additionalProperties: false,
      properties: { limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 } },
    },
  },
}) satisfies RouteContract;

function notifyStatsContract(path: string): RouteContract {
  return defineRouteContract({ method: 'GET', path, schema: { querystring: notifyStatsQuerySchema } });
}
export const getNotifyOverviewContract: RouteContract = notifyStatsContract('/api/admin/stats/overview');
export const getNotifyStatsByChatContract: RouteContract = notifyStatsContract('/api/admin/stats/by-chat');
export const getNotifyStatsByRuleContract: RouteContract = notifyStatsContract('/api/admin/stats/by-rule');
export const getNotifyStatsByKeywordContract: RouteContract = notifyStatsContract(
  '/api/admin/stats/by-keyword',
);

export const listPushJobsContract = defineRouteContract({
  method: 'GET',
  path: '/api/admin/push-jobs',
  schema: {
    querystring: {
      type: 'object',
      additionalProperties: false,
      properties: {
        platform: platformQueryProperty,
        channelId: channelIdQueryProperty,
        status: {
          type: 'string',
          enum: ['queued', 'sending', 'delivering', 'sent', 'failed', 'dead', 'cancelled'],
        },
        limit: { type: 'integer', minimum: 1, maximum: 500, default: 50 },
      },
    },
  },
}) satisfies RouteContract;
export const retryPushJobContract = defineRouteContract({
  method: 'POST',
  path: '/api/admin/push-jobs/:id/retry',
  schema: {
    params: idParamsSchema,
  },
}) satisfies RouteContract;
export const listActivityLogsContract = defineRouteContract({
  method: 'GET',
  path: '/api/admin/activity-logs',
  schema: {
    querystring: {
      type: 'object',
      additionalProperties: false,
      properties: {
        platform: platformQueryProperty,
        channelId: channelIdQueryProperty,
        kind: nonBlankQueryString,
        chatId: nonBlankQueryString,
        from: { type: 'integer', minimum: 0, maximum: PG_INTEGER_MAX },
        to: { type: 'integer', minimum: 0, maximum: PG_INTEGER_MAX },
        limit: { type: 'integer', minimum: 1, maximum: 500, default: 100 },
      },
    },
  },
}) satisfies RouteContract;

export const notifyContracts = [
  listChannelsContract,
  createChannelContract,
  updateChannelContract,
  deleteChannelContract,
  testChannelContract,
  listTargetsContract,
  createTargetContract,
  updateTargetContract,
  deleteTargetContract,
  testTargetContract,
  parseTargetsContract,
  listWhitelistContract,
  createWhitelistGrantContract,
  updateWhitelistGrantContract,
  deleteWhitelistGrantContract,
  getWhitelistOverviewContract,
  listAuthCodesContract,
  createAuthCodeContract,
  deleteAuthCodeContract,
  listRulesContract,
  createRuleContract,
  updateRuleContract,
  deleteRuleContract,
  batchRulesContract,
  importRulesContract,
  listRuleHitsContract,
  getNotifyOverviewContract,
  getNotifyStatsByChatContract,
  getNotifyStatsByRuleContract,
  getNotifyStatsByKeywordContract,
  listPushJobsContract,
  retryPushJobContract,
  listActivityLogsContract,
] as const;
