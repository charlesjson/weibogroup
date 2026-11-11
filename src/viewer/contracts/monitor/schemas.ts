import { apiErrorSchema, nullableIntegerSchema, nullableStringSchema, PG_INTEGER_MAX } from '../common.js';
import { INGEST_SOURCES } from '../../../notify/ingest-sources.js';

const id = { type: 'integer', minimum: 1, maximum: PG_INTEGER_MAX } as const;

export const text = { type: 'string', minLength: 1, maxLength: 512, pattern: '\\S' } as const;

const list = { type: 'array', maxItems: 100, uniqueItems: true, items: text } as const;

const storedStrings = { type: 'array', items: { type: 'string' } } as const;

export const platform = {
  type: 'string',
  enum: ['telegram', 'discord'],
  description: 'Notification platform of the existing targets and rule.',
} as const;

const flag = { type: 'integer', enum: [0, 1] } as const;

const strategy = {
  type: 'object',
  additionalProperties: false,
  properties: {
    throttleSec: { type: 'integer', minimum: 0, maximum: 86400 },
    maxPerHour: { type: 'integer', minimum: 0, maximum: 10000 },
    silentFrom: { type: 'string', pattern: '^(?:[01][0-9]|2[0-3]):[0-5][0-9]$' },
    silentTo: { type: 'string', pattern: '^(?:[01][0-9]|2[0-3]):[0-5][0-9]$' },
  },
} as const;

const destinationWrite = {
  type: 'object',
  additionalProperties: false,
  required: ['targetId'],
  properties: {
    targetId: {
      ...id,
      description: 'Owned target ID discovered with listNotificationTargets; never guess a chat ID.',
    },
    template: { type: 'string', maxLength: 4000 },
    pushStrategy: strategy,
    enabled: { type: 'boolean' },
  },
} as const;

export const writeProperties = {
  name: { type: 'string', maxLength: 200 },
  keywords: {
    ...list,
    description:
      'Literal keywords ORed together; not the Boolean q search syntax. Empty is allowed for sender-only rules.',
  },
  matchType: {
    type: 'string',
    enum: ['contains', 'exact', 'regex'],
    description:
      'Existing case-insensitive matcher: substring, trimmed whole content, or regex (maximum 200 characters per pattern).',
  },
  sourceAccounts: { ...list, description: 'Owned source account IDs. Empty means all owned accounts.' },
  sourceGroups: {
    ...list,
    description:
      'Group IDs filtered within the selected source accounts; empty means all their groups. Account and group filters are independent AND conditions.',
  },
  sourceSenderUids: {
    ...list,
    description:
      'Stable sender UIDs, ORed together. If keywords are also set, sender and keyword conditions are ANDed.',
  },
  ingestSources: {
    type: 'array',
    minItems: 1,
    maxItems: INGEST_SOURCES.length,
    uniqueItems: true,
    items: { type: 'string', enum: INGEST_SOURCES },
    description:
      'Defaults to realtime/latest-poll. Selecting backfill sources changes which newly ingested events are eligible; it does not replay already processed history.',
  },
  enabled: { type: 'boolean' },
  destinations: {
    type: 'array',
    minItems: 1,
    maxItems: 100,
    items: destinationWrite,
    description:
      'Complete destination list. PATCH replaces this list; preserve existing entries when changing one route. Each destination has independent delivery settings.',
  },
} as const;

const destination = {
  type: 'object',
  additionalProperties: false,
  required: [
    'id',
    'targetId',
    'platform',
    'channelConfigId',
    'targetChat',
    'targetEnabled',
    'enabled',
    'template',
    'pushStrategy',
  ],
  properties: {
    id,
    targetId: id,
    platform,
    channelConfigId: id,
    targetChat: { type: 'string' },
    targetEnabled: flag,
    enabled: flag,
    template: { type: 'string' },
    pushStrategy: { type: 'object', additionalProperties: true },
  },
} as const;

export const monitorRuleSchema = {
  type: 'object',
  additionalProperties: false,
  required: [
    'id',
    'platform',
    'name',
    'keywords',
    'matchType',
    'sourceAccounts',
    'sourceGroups',
    'sourceSenderUids',
    'sourceSenderNames',
    'ingestSources',
    'enabled',
    'destinations',
    'createdAt',
    'updatedAt',
    'hitCount',
  ],
  properties: {
    id,
    platform,
    name: { type: 'string' },
    keywords: storedStrings,
    matchType: { type: 'string' },
    sourceAccounts: storedStrings,
    sourceGroups: storedStrings,
    sourceSenderUids: storedStrings,
    sourceSenderNames: storedStrings,
    ingestSources: storedStrings,
    enabled: flag,
    destinations: { type: 'array', items: destination },
    createdAt: { type: 'integer' },
    updatedAt: { type: 'integer' },
    hitCount: {
      type: 'integer',
      description:
        'Stored rule/message/keyword hit rows, not unique message count or successful notification count.',
    },
  },
} as const;

export const params = {
  type: 'object',
  additionalProperties: false,
  required: ['id'],
  properties: {
    id: {
      type: 'string',
      pattern: '^[1-9][0-9]{0,9}$',
      description: 'Rule ID returned by createMonitorRule or listMonitorRules.',
    },
  },
} as const;

export const pageProperties = {
  limit: {
    type: 'integer',
    minimum: 1,
    maximum: 100,
    default: 20,
    description: 'Maximum records on this page.',
  },
  offset: {
    type: 'integer',
    minimum: 0,
    maximum: 10000,
    default: 0,
    description: 'Use the returned nextOffset with the same filters; bounded to 10000.',
  },
} as const;

const pagination = {
  type: 'object',
  additionalProperties: false,
  required: ['nextOffset', 'truncated'],
  properties: {
    nextOffset: nullableIntegerSchema,
    truncated: {
      type: 'boolean',
      description: 'More records exist beyond this page. At the offset cap, narrow the filters.',
    },
  },
} as const;

export const ruleEnvelope = {
  type: 'object',
  additionalProperties: false,
  required: ['rule'],
  properties: { rule: monitorRuleSchema },
} as const;

export const errors = { 400: apiErrorSchema, 404: apiErrorSchema } as const;

export function pageEnvelope(key: string, item: Record<string, unknown>) {
  return {
    type: 'object',
    additionalProperties: false,
    required: [key, 'pagination'],
    properties: { [key]: { type: 'array', items: item }, pagination },
  };
}

export const notificationTargetSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['id', 'platform', 'channelConfigId', 'chatId', 'displayName', 'username', 'enabled'],
  properties: {
    id,
    platform,
    channelConfigId: id,
    chatId: { type: 'string' },
    displayName: { type: 'string' },
    username: { type: 'string' },
    enabled: flag,
  },
} as const;

export const monitorHitSchema = {
  type: 'object',
  additionalProperties: false,
  required: [
    'id',
    'accountId',
    'groupId',
    'messageId',
    'matchedKeyword',
    'messageTime',
    'senderUid',
    'senderName',
    'createdAt',
  ],
  properties: {
    id,
    accountId: text,
    groupId: text,
    messageId: text,
    matchedKeyword: { type: 'string' },
    messageTime: nullableIntegerSchema,
    senderUid: nullableStringSchema,
    senderName: nullableStringSchema,
    createdAt: { type: 'integer' },
  },
} as const;

export const monitorPushJobSchema = {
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
  ],
  properties: {
    id,
    ruleId: nullableIntegerSchema,
    destinationId: nullableIntegerSchema,
    platform,
    channelConfigId: id,
    targetChat: { type: 'string' },
    status: { type: 'string' },
    attempts: { type: 'integer' },
    createdAt: { type: 'integer' },
    updatedAt: { type: 'integer' },
    sentAt: nullableIntegerSchema,
  },
} as const;
