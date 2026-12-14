import {
  nullableIntegerSchema as nullableInteger,
  nullableStringSchema as nullableString,
  openObjectSchema,
} from '../common.js';
import { WEIBO_MEDIA_TYPES, WEIBO_MESSAGE_TYPES, WEIBO_SUB_TYPES } from '../../../types.js';

export const assetSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['accountId', 'groupId', 'messageId', 'assetKey', 'assetType', 'url', 'title'],
  properties: {
    accountId: { type: 'string' },
    groupId: { type: 'string' },
    messageId: { type: 'string' },
    assetKey: { type: 'string' },
    assetType: { type: 'string' },
    url: nullableString,
    title: nullableString,
    metadata: openObjectSchema,
  },
} as const;

export const messageResourceKeySchema = {
  type: 'object',
  additionalProperties: false,
  required: ['accountId', 'groupId', 'messageId'],
  properties: {
    accountId: { type: 'string' },
    groupId: { type: 'string' },
    messageId: { type: 'string' },
  },
} as const;

export const assetResourceKeySchema = {
  type: 'object',
  additionalProperties: false,
  required: ['accountId', 'groupId', 'messageId', 'assetType', 'assetKey'],
  properties: {
    ...messageResourceKeySchema.properties,
    assetType: { type: 'string' },
    assetKey: { type: 'string' },
  },
} as const;

export const searchMatchSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['score', 'mode', 'lexicalScore', 'semanticScore', 'snippet', 'highlights'],
  properties: {
    score: {
      type: 'number',
      description: 'Applied relevance score; compare scores only within the same query and mode.',
    },
    mode: { type: 'string', enum: ['lexical', 'semantic', 'hybrid'] },
    matchSource: {
      type: 'string',
      enum: ['lexical', 'semantic', 'hybrid'],
      description: 'Which retrieval channel(s) matched this row.',
    },
    lexicalScore: {
      anyOf: [{ type: 'number' }, { type: 'null' }],
      description: 'Raw lexical score when the row was present in the lexical candidate set.',
    },
    semanticScore: {
      anyOf: [{ type: 'number' }, { type: 'null' }],
      description: 'Cosine similarity when the row was present in the semantic candidate set.',
    },
    snippet: {
      anyOf: [{ type: 'string' }, { type: 'null' }],
      description: 'Bounded plain-text content excerpt. It never contains injected HTML markup.',
    },
    highlights: {
      type: 'array',
      description: 'Character offsets into the original named message field.',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['field', 'start', 'end', 'matchedText'],
        properties: {
          field: { type: 'string', enum: ['content', 'senderName', 'senderUid'] },
          start: { type: 'integer', minimum: 0 },
          end: { type: 'integer', minimum: 0 },
          matchedText: { type: 'string' },
        },
      },
    },
    snippetHighlights: {
      type: 'array',
      description: 'UTF-16 character spans relative to snippet.',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['start', 'end'],
        properties: {
          start: { type: 'integer', minimum: 0 },
          end: { type: 'integer', minimum: 0 },
        },
      },
    },
  },
} as const;

export const searchExecutionSchema = {
  type: 'object',
  additionalProperties: false,
  required: [
    'requestedMode',
    'appliedMode',
    'semanticApplied',
    'fallbackReason',
    'embeddingModel',
    'candidateLimit',
    'semanticCandidateCount',
    'candidateSetTruncated',
  ],
  properties: {
    requestedMode: {
      type: 'string',
      enum: ['lexical', 'semantic', 'hybrid'],
      description: 'Search mode requested by the caller.',
    },
    appliedMode: {
      type: 'string',
      enum: ['lexical', 'semantic', 'hybrid'],
      description: 'Search mode actually used after any explicit fallback.',
    },
    semanticApplied: {
      type: 'boolean',
      description: 'True only when semantic scoring contributed to this page.',
    },
    fallbackReason: {
      anyOf: [
        {
          type: 'string',
          enum: [
            'not_configured',
            'provider_error',
            'index_error',
            'index_empty',
            'no_semantic_terms',
            'complex_expression',
            'cursor_pinned_lexical',
          ],
        },
        { type: 'null' },
      ],
      description:
        'Why the request fell back from semantic/hybrid ranking; null means no fallback was needed.',
    },
    embeddingModel: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    candidateLimit: { anyOf: [{ type: 'integer' }, { type: 'null' }] },
    semanticCandidateCount: { type: 'integer', minimum: 0 },
    candidateSetTruncated: {
      type: 'boolean',
      description:
        'True when semantic or hybrid ranking was limited to a bounded candidate window; false does not prove archive completeness when indexing has gaps.',
    },
    lexicalCandidateCount: {
      type: 'integer',
      minimum: 0,
      description: 'Number of lexical candidate rows evaluated.',
    },
    tookMs: {
      type: 'integer',
      minimum: 0,
      description: 'End-to-end search execution time in milliseconds.',
    },
    embeddingMs: {
      type: 'integer',
      minimum: 0,
      description: 'Query embedding lookup/generation time in milliseconds.',
    },
    embeddingCached: {
      type: 'boolean',
      description: 'True when the query embedding was served from the in-memory cache.',
    },
    fallbackDetail: {
      anyOf: [
        { type: 'string', enum: ['timeout', 'rate_limited', 'auth_error', 'network_error'] },
        { type: 'null' },
      ],
      description: 'Granular error category when semantic embedding fell back to lexical search.',
    },
    indexCoverage: {
      anyOf: [{ type: 'number', minimum: 0, maximum: 1 }, { type: 'null' }],
      description: 'Ratio (0..1) of eligible messages with ready embeddings when status cache is warm.',
    },
  },
} as const;

export const messageSchema = {
  type: 'object',
  additionalProperties: false,
  required: [
    'accountId',
    'groupId',
    'groupName',
    'messageId',
    'messageTime',
    'senderUid',
    'senderName',
    'senderAvatarUrl',
    'senderProfileUrl',
    'content',
    'messageType',
    'subType',
    'mediaType',
    'recallStatus',
    'isRecalled',
    'isSystem',
    'messageKind',
    'assets',
  ],
  properties: {
    accountId: { type: 'string' },
    groupId: { type: 'string' },
    groupName: nullableString,
    messageId: { type: 'string' },
    messageTime: {
      ...nullableInteger,
      description: 'Message time as a Unix timestamp in seconds; null means the source had no usable time.',
    },
    senderUid: nullableString,
    senderName: nullableString,
    senderAvatarUrl: nullableString,
    senderProfileUrl: nullableString,
    content: nullableString,
    messageType: {
      ...nullableInteger,
      description: `Weibo envelope code. Known values: ${WEIBO_MESSAGE_TYPES.LEGACY_CHAT}=legacy text, ${WEIBO_MESSAGE_TYPES.CHAT}=chat, ${WEIBO_MESSAGE_TYPES.SYSTEM_NOTICE}=system notice, ${WEIBO_MESSAGE_TYPES.RECALL}=recall; unknown codes are preserved.`,
    },
    subType: {
      ...nullableInteger,
      description: `Weibo subtype code. Known values: ${WEIBO_SUB_TYPES.SAFETY_NOTICE}=platform safety/fraud reminder (also used by recall placeholders); unknown codes are preserved.`,
    },
    mediaType: {
      ...nullableInteger,
      description: `Weibo media code. Known values: ${WEIBO_MEDIA_TYPES.TEXT}=text, ${WEIBO_MEDIA_TYPES.IMAGE}=image, ${WEIBO_MEDIA_TYPES.AUDIO}=audio, ${WEIBO_MEDIA_TYPES.FILE}=file, ${WEIBO_MEDIA_TYPES.EMOTICON_CARD}=emoticon card, ${WEIBO_MEDIA_TYPES.VIDEO}=video, ${WEIBO_MEDIA_TYPES.LINK}=link, ${WEIBO_MEDIA_TYPES.RED_ENVELOPE}=red envelope, ${WEIBO_MEDIA_TYPES.WEIBO_STATUS}=Weibo status, ${WEIBO_MEDIA_TYPES.ANIMATED_EMOJI}=animated emoji. Location, card, and forward payloads are inferred from their fields; unknown codes are preserved.`,
    },
    recallStatus: nullableInteger,
    isRecalled: { type: 'boolean' },
    isSystem: { type: 'boolean' },
    messageKind: { type: 'string' },
    quote: { anyOf: [openObjectSchema, { type: 'null' }] },
    rawJson: openObjectSchema,
    assets: { type: 'array', items: assetSchema },
    search: searchMatchSchema,
  },
} as const;

export const accountSchema = {
  type: 'object',
  additionalProperties: false,
  required: [
    'accountId',
    'label',
    'uid',
    'screenName',
    'avatarUrl',
    'enabled',
    'archivedAt',
    'displayOrder',
    'groupCount',
    'messageCount',
  ],
  properties: {
    accountId: { type: 'string' },
    label: nullableString,
    uid: nullableString,
    screenName: nullableString,
    avatarUrl: nullableString,
    enabled: { type: 'boolean' },
    archivedAt: nullableInteger,
    displayOrder: nullableInteger,
    groupCount: { type: 'integer' },
    messageCount: { type: 'integer' },
  },
} as const;

export const managedAccountSchema = {
  ...accountSchema,
  required: [...accountSchema.required, 'configId', 'profileDir'],
  properties: {
    ...accountSchema.properties,
    sessionStatus: { type: 'string' },
    configId: nullableString,
    profileDir: { type: 'string' },
  },
} as const;

export const readStateFields = {
  readMessageId: nullableString,
  readMessageTime: nullableInteger,
  unreadCount: {
    type: 'integer',
    minimum: 0,
    description: 'Visible archived messages after this owner’s reading position.',
  },
  firstUnreadMessageId: nullableString,
} as const;

export const groupSchema = {
  type: 'object',
  additionalProperties: false,
  required: [
    'accountId',
    'groupId',
    'name',
    'tracked',
    'displayOrder',
    'messageCount',
    'firstMessageTime',
    'lastMessageTime',
    'newestMid',
    'oldestMid',
    'lastPollAt',
    'gapFilledAt',
    'active',
    'openGapCount',
    'hasOpenGap',
  ],
  properties: {
    ...readStateFields,
    accountId: { type: 'string' },
    groupId: { type: 'string' },
    name: { type: 'string' },
    avatarUrl: nullableString,
    tracked: { type: 'boolean' },
    displayOrder: nullableInteger,
    messageCount: {
      type: 'integer',
      description:
        'Number of messages currently archived for this group; it may be incomplete when hasOpenGap is true.',
    },
    firstMessageTime: {
      ...nullableInteger,
      description:
        'Earliest archived message time as Unix seconds, or null when no timed message is stored; not proof of the upstream history boundary.',
    },
    lastMessageTime: {
      ...nullableInteger,
      description:
        'Latest archived message time as Unix seconds, or null when no timed message is stored; not proof that newer upstream history is absent.',
    },
    newestMid: nullableString,
    oldestMid: nullableString,
    lastPollAt: {
      ...nullableInteger,
      description: 'Most recent successful poll time as Unix seconds, or null.',
    },
    gapFilledAt: {
      ...nullableInteger,
      description: 'Most recent recorded gap-fill time as Unix seconds, or null.',
    },
    active: {
      type: 'boolean',
      description: 'Whether this tracked group has polled within the configured active window.',
    },
    openGapCount: {
      type: 'integer',
      description:
        'Number of known unfilled crawl gaps. A positive value means archived messages may be incomplete.',
    },
    hasOpenGap: {
      type: 'boolean',
      description: 'True when openGapCount is positive; do not claim archive completeness while true.',
    },
  },
} as const;

export const userProfileSchema = {
  type: 'object',
  additionalProperties: false,
  required: [
    'uid',
    'screenName',
    'gender',
    'birthday',
    'location',
    'education',
    'workExperience',
    'sunshineCredit',
    'registeredAt',
    'statusesCount',
    'friendsCount',
    'followersCount',
    'description',
    'profileUrl',
    'avatarUrl',
    'avatarHdUrl',
    'weiboLevel',
    'memberLevel',
    'verified',
    'verifiedType',
    'verifiedReason',
    'scrapedAt',
    'updatedAt',
  ],
  properties: {
    uid: { type: 'string' },
    screenName: nullableString,
    gender: nullableString,
    birthday: nullableString,
    location: nullableString,
    education: nullableString,
    workExperience: nullableString,
    sunshineCredit: nullableInteger,
    registeredAt: nullableString,
    statusesCount: nullableInteger,
    friendsCount: nullableInteger,
    followersCount: nullableInteger,
    description: nullableString,
    profileUrl: nullableString,
    avatarUrl: nullableString,
    avatarHdUrl: nullableString,
    weiboLevel: nullableInteger,
    memberLevel: nullableInteger,
    verified: { type: 'integer' },
    verifiedType: nullableInteger,
    verifiedReason: nullableString,
    scrapedAt: { type: 'integer' },
    updatedAt: { type: 'integer' },
  },
} as const;

export const messagePaginationSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['complete', 'pagesFetched', 'returnedMessageCount', 'truncated'],
  properties: {
    complete: {
      type: 'boolean',
      description:
        'True when the result set ends on this page and the search candidate set was not truncated.',
    },
    pagesFetched: {
      type: 'integer',
      minimum: 1,
      description: 'Number of REST pages returned by this request (one).',
    },
    returnedMessageCount: {
      type: 'integer',
      minimum: 0,
      description: 'Number of message records included in this response.',
    },
    truncated: {
      type: 'boolean',
      description:
        'True when the search candidate set was truncated. Use nextCursor to determine whether another result page is available.',
    },
  },
} as const;

export const messagePageSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['messages', 'nextCursor', 'search', 'pagination'],
  properties: {
    messages: { type: 'array', items: messageSchema, description: 'This page of archived messages.' },
    nextCursor: {
      ...nullableString,
      description: 'Opaque cursor for the next searchMessages page; null means pagination is complete.',
    },
    pagination: messagePaginationSchema,
    search: {
      anyOf: [searchExecutionSchema, { type: 'null' }],
      description: 'Applied ranking and fallback metadata; null when no text/relevance search was requested.',
    },
  },
} as const;

export const timeBucketSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['label', 'count'],
  properties: {
    label: { type: 'string' },
    count: { type: 'integer' },
  },
} as const;

export const userMessageStatSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['uid', 'screenName', 'avatarUrl', 'msgCount', 'lastMessageTime'],
  properties: {
    uid: nullableString,
    screenName: nullableString,
    avatarUrl: nullableString,
    msgCount: { type: 'integer' },
    lastMessageTime: nullableInteger,
  },
} as const;

interface ArrayItemSchema {
  readonly type: 'array';
  readonly items: Record<string, unknown>;
}

interface ArrayEnvelopeSchema<K extends string> {
  readonly type: 'object';
  readonly additionalProperties: false;
  readonly required: readonly [K];
  readonly properties: Record<K, ArrayItemSchema>;
}

export function arrayEnvelopeSchema<K extends string>(
  key: K,
  itemSchema: Record<string, unknown>,
): ArrayEnvelopeSchema<K> {
  return {
    type: 'object' as const,
    additionalProperties: false,
    required: [key] as const,
    properties: { [key]: { type: 'array' as const, items: itemSchema } } as Record<K, ArrayItemSchema>,
  };
}
