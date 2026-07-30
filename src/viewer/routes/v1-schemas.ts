const nullableString = { anyOf: [{ type: 'string' }, { type: 'null' }] } as const;
const nullableInteger = { anyOf: [{ type: 'integer' }, { type: 'null' }] } as const;

export const openObjectSchema = { type: 'object', additionalProperties: true } as const;

export const apiErrorSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['code', 'error'],
  properties: {
    code: { type: 'string', description: 'Stable machine-readable error code' },
    error: { type: 'string', description: 'Human-readable error message' },
  },
} as const;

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
        type: 'object', additionalProperties: false,
        required: ['field', 'start', 'end', 'matchedText'],
        properties: {
          field: { type: 'string', enum: ['content', 'senderName', 'senderUid'] },
          start: { type: 'integer', minimum: 0 },
          end: { type: 'integer', minimum: 0 },
          matchedText: { type: 'string' },
        },
      },
    },
  },
} as const;

export const searchExecutionSchema = {
  type: 'object',
  additionalProperties: false,
  required: [
    'requestedMode', 'appliedMode', 'semanticApplied', 'fallbackReason',
    'embeddingModel', 'candidateLimit', 'semanticCandidateCount',
  ],
  properties: {
    requestedMode: { type: 'string', enum: ['lexical', 'semantic', 'hybrid'] },
    appliedMode: { type: 'string', enum: ['lexical', 'semantic', 'hybrid'] },
    semanticApplied: { type: 'boolean' },
    fallbackReason: {
      anyOf: [
        { type: 'string', enum: ['not_configured', 'provider_error', 'index_error', 'index_empty', 'no_semantic_terms', 'cursor_pinned_lexical'] },
        { type: 'null' },
      ],
    },
    embeddingModel: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    candidateLimit: { anyOf: [{ type: 'integer' }, { type: 'null' }] },
    semanticCandidateCount: { type: 'integer', minimum: 0 },
  },
} as const;

export const messageSchema = {
  type: 'object',
  additionalProperties: false,
  required: [
    'accountId', 'groupId', 'groupName', 'messageId', 'messageTime',
    'senderUid', 'senderName', 'senderAvatarUrl', 'senderProfileUrl', 'content',
    'messageType', 'subType', 'mediaType', 'recallStatus', 'isRecalled',
    'isSystem', 'messageKind', 'assets',
  ],
  properties: {
    accountId: { type: 'string' },
    groupId: { type: 'string' },
    groupName: nullableString,
    messageId: { type: 'string' },
    messageTime: nullableInteger,
    senderUid: nullableString,
    senderName: nullableString,
    senderAvatarUrl: nullableString,
    senderProfileUrl: nullableString,
    content: nullableString,
    messageType: nullableInteger,
    subType: nullableInteger,
    mediaType: nullableInteger,
    recallStatus: nullableInteger,
    isRecalled: { type: 'boolean' },
    isSystem: { type: 'boolean' },
    messageKind: { type: 'string' },
    rawJson: openObjectSchema,
    assets: { type: 'array', items: assetSchema },
    search: searchMatchSchema,
  },
} as const;

export const accountSchema = {
  type: 'object',
  additionalProperties: false,
  required: [
    'accountId', 'label', 'uid', 'screenName',
    'avatarUrl', 'enabled', 'archivedAt', 'groupCount', 'messageCount',
  ],
  properties: {
    accountId: { type: 'string' },
    label: nullableString,
    uid: nullableString,
    screenName: nullableString,
    avatarUrl: nullableString,
    enabled: { type: 'boolean' },
    archivedAt: nullableInteger,
    groupCount: { type: 'integer' },
    messageCount: { type: 'integer' },
  },
} as const;

export const managedAccountSchema = {
  ...accountSchema,
  required: [...accountSchema.required, 'configId', 'profileDir'],
  properties: {
    ...accountSchema.properties,
    configId: nullableString,
    profileDir: { type: 'string' },
  },
} as const;

export const groupSchema = {
  type: 'object',
  additionalProperties: false,
  required: [
    'accountId', 'groupId', 'name', 'tracked', 'displayOrder', 'messageCount',
    'firstMessageTime', 'lastMessageTime', 'newestMid', 'oldestMid', 'lastPollAt',
    'gapFilledAt', 'active', 'openGapCount', 'hasOpenGap',
  ],
  properties: {
    accountId: { type: 'string' },
    groupId: { type: 'string' },
    name: { type: 'string' },
    tracked: { type: 'boolean' },
    displayOrder: nullableInteger,
    messageCount: { type: 'integer' },
    firstMessageTime: nullableInteger,
    lastMessageTime: nullableInteger,
    newestMid: nullableString,
    oldestMid: nullableString,
    lastPollAt: nullableInteger,
    gapFilledAt: nullableInteger,
    active: { type: 'boolean' },
    openGapCount: { type: 'integer' },
    hasOpenGap: { type: 'boolean' },
  },
} as const;

export const userProfileSchema = {
  type: 'object',
  additionalProperties: false,
  required: [
    'uid', 'screenName', 'gender', 'birthday', 'location', 'education',
    'workExperience', 'sunshineCredit', 'registeredAt', 'statusesCount',
    'friendsCount', 'followersCount', 'description', 'profileUrl', 'avatarUrl',
    'avatarHdUrl', 'weiboLevel', 'memberLevel', 'verified', 'verifiedType',
    'verifiedReason', 'scrapedAt', 'updatedAt',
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

export const messagePageSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['messages', 'nextCursor', 'search'],
  properties: {
    messages: { type: 'array', items: messageSchema },
    nextCursor: nullableString,
    search: { anyOf: [searchExecutionSchema, { type: 'null' }] },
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
  required: ['uid', 'screenName', 'msgCount', 'lastMessageTime'],
  properties: {
    uid: nullableString,
    screenName: nullableString,
    msgCount: { type: 'integer' },
    lastMessageTime: nullableInteger,
  },
} as const;

export const wordEntrySchema = {
  type: 'object',
  additionalProperties: false,
  required: ['text', 'count'],
  properties: {
    text: { type: 'string' },
    count: { type: 'integer' },
  },
} as const;

export function arrayEnvelopeSchema(key: string, itemSchema: Record<string, unknown>) {
  return {
    type: 'object' as const,
    additionalProperties: false,
    required: [key],
    properties: { [key]: { type: 'array' as const, items: itemSchema } },
  };
}
