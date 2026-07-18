import type fastifySwagger = require('@fastify/swagger');
import type { FastifySchema } from 'fastify';
import { apiErrorSchema } from './routes/v1-schemas.js';
import { isRecord } from '../utils/helpers.js';

export const AI_BEARER_SECURITY_SCHEME = 'aiBearer';

type ResponseSchemas = Record<string, unknown>;

const DEFAULT_CURSOR_EXAMPLE = Buffer.from(JSON.stringify({
  version: 1,
  position: {
    messageTime: 1_751_846_400,
    messageId: '5000123456789012',
    accountId: 'account-id',
    groupId: 'group-id',
  },
  filterKey: JSON.stringify([null, null, null, null, null, null, 'desc']),
}), 'utf8').toString('base64url');

const AI_PARAMETER_EXAMPLES: Readonly<Record<string, string | number>> = {
  accountId: 'account-id',
  groupId: 'group-id',
  uid: '1234567890',
  senderUid: '1234567890',
  messageId: '5000123456789012',
  beforeMessageId: '5000123456789012',
  afterMessageId: '5000123456789013',
  q: 'incident report',
  keyword: '故障',
  from: '2026-07-01',
  to: '2026-07-07',
  limit: 100,
  offset: 0,
  cursor: DEFAULT_CURSOR_EXAMPLE,
  order: 'desc',
  sort: 'time',
  searchMode: 'lexical',
  raw: '0',
  period: 'daily',
  before: 30,
  after: 30,
};

const accountExample = {
  accountId: 'account-id', configId: null, label: 'Research account',
  profileDir: '/profiles/account-id', uid: '1234567890', screenName: 'Example account',
  avatarUrl: null, enabled: true, archivedAt: null, groupCount: 1, messageCount: 42,
};

const groupExample = {
  accountId: 'account-id', groupId: 'group-id', name: 'Example group', tracked: true,
  displayOrder: 0, messageCount: 42, firstMessageTime: 1_751_328_000,
  lastMessageTime: 1_751_846_400, newestMid: '5000123456789012',
  oldestMid: '5000123456789000', lastPollAt: 1_751_846_400, gapFilledAt: 1_751_846_400,
  active: true, openGapCount: 0, hasOpenGap: false,
};

const userExample = {
  uid: '1234567890', screenName: 'Example user', gender: null, birthday: null,
  location: null, education: null, workExperience: null, sunshineCredit: null,
  registeredAt: null, statusesCount: null, friendsCount: null, followersCount: null,
  description: null, profileUrl: null, avatarUrl: null, avatarHdUrl: null,
  weiboLevel: null, memberLevel: null, verified: 0, verifiedType: null,
  verifiedReason: null, scrapedAt: 1_751_846_400, updatedAt: 1_751_846_400,
};

const messageExample = {
  accountId: 'account-id', groupId: 'group-id', groupName: 'Example group',
  messageId: '5000123456789012', messageTime: 1_751_846_400,
  senderUid: '1234567890', senderName: 'Example user', senderAvatarUrl: null,
  senderProfileUrl: null, content: 'Example archived message', messageType: 1,
  subType: null, mediaType: null, recallStatus: null, isRecalled: false,
  isSystem: false, messageKind: 'user', assets: [],
};

const searchMessageExample = {
  ...messageExample,
  search: {
    score: 3.82,
    mode: 'lexical',
    lexicalScore: 3.82,
    semanticScore: null,
    snippet: 'Example archived message',
    highlights: [{ field: 'content', start: 0, end: 7, matchedText: 'Example' }],
  },
};

const AI_SUCCESS_EXAMPLES: Readonly<Record<string, unknown>> = {
  listAccounts: { accounts: [accountExample], nextCursor: null },
  listGroups: { groups: [groupExample], nextCursor: null },
  listGroupMembers: { members: [userExample], total: 1 },
  listUsers: { users: [userExample], total: 1 },
  getUserProfile: { user: userExample },
  getUsersBatch: { users: [userExample], missingUids: [] },
  searchMessages: {
    messages: [searchMessageExample],
    nextCursor: null,
    search: {
      requestedMode: 'lexical', appliedMode: 'lexical', semanticApplied: false,
      fallbackReason: null, embeddingModel: null, candidateLimit: null, semanticCandidateCount: 0,
    },
  },
  getMessagesBatch: { messages: [messageExample], missing: [] },
  getAssetsBatch: { assets: [], missing: [] },
  getMessageContext: { messages: [messageExample], targetMessageId: messageExample.messageId },
  getMessageWindow: { messages: [messageExample] },
  findFirstMessageInRange: { messageId: messageExample.messageId },
  getMessageTimeline: { buckets: [{ label: '2026-07-01', count: 42 }] },
  getPlatformStats: { trackedGroups: 1, totalMessages: 42, scrapedUsers: 10, totalMembers: 12 },
  listUserMessageStats: {
    users: [{ uid: '1234567890', screenName: 'Example user', msgCount: 42, lastMessageTime: 1_751_846_400 }],
    nextOffset: null,
  },
  getKeywordStats: { buckets: [{ label: '2026-07-01', count: 3 }] },
  getWordCloud: {
    words: [{ text: '故障', count: 3 }], sampleSize: 42, sampleLimit: 20_000, truncated: false,
  },
};

const ERROR_RESPONSE_METADATA: Readonly<Record<string, { description: string; example: unknown }>> = {
  '400': {
    description: 'The request schema or filter combination is invalid.',
    example: { code: 'INVALID_REQUEST', error: 'Request validation failed' },
  },
  '401': {
    description: 'The Bearer API token is missing, malformed, expired, revoked, or unknown.',
    example: { code: 'INVALID_API_TOKEN', error: 'The API token is invalid' },
  },
  '403': {
    description: 'The Bearer API token does not have the api:read scope.',
    example: { code: 'API_TOKEN_SCOPE_REQUIRED', error: 'The API token requires the api:read scope' },
  },
  '500': {
    description: 'An unexpected server failure occurred; internal details are never returned.',
    example: { code: 'INTERNAL_ERROR', error: 'Internal server error' },
  },
  '503': {
    description: 'A semantic/hybrid cursor cannot be continued while the embedding provider is unavailable.',
    example: {
      code: 'SEMANTIC_SEARCH_UNAVAILABLE',
      error: 'Semantic search is temporarily unavailable; retry this cursor later',
    },
  },
};

const NOT_FOUND_RESPONSE_METADATA: Readonly<Record<string, { description: string; example: unknown }>> = {
  getUserProfile: {
    description: 'No scraped profile exists for the requested uid.',
    example: { code: 'USER_NOT_FOUND', error: 'User not found' },
  },
  getMessageContext: {
    description: 'The target message does not exist in the requested account/group scope.',
    example: { code: 'MESSAGE_NOT_FOUND', error: 'Target message was not found' },
  },
};

const HTTP_METHODS = ['get', 'put', 'post', 'delete', 'patch', 'options', 'head', 'trace'] as const;

function enrichAiOpenApiDocument(document: unknown): void {
  if (!isRecord(document) || !isRecord(document.paths)) return;
  for (const [path, pathValue] of Object.entries(document.paths)) {
    if (!path.startsWith('/api/v1/') || !isRecord(pathValue)) continue;
    for (const method of HTTP_METHODS) {
      const operation = pathValue[method];
      if (!isRecord(operation)) continue;

      if (Array.isArray(operation.parameters)) {
        for (const parameter of operation.parameters) {
          if (!isRecord(parameter) || typeof parameter.name !== 'string') continue;
          if (Object.hasOwn(AI_PARAMETER_EXAMPLES, parameter.name)) {
            parameter.example = AI_PARAMETER_EXAMPLES[parameter.name];
          }
        }
      }

      if (!isRecord(operation.responses)) continue;
      const operationId = typeof operation.operationId === 'string' ? operation.operationId : '';
      for (const [status, response] of Object.entries(operation.responses)) {
        if (!isRecord(response)) continue;
        const responseMetadata = ERROR_RESPONSE_METADATA[status]
          ?? (status === '404' ? NOT_FOUND_RESPONSE_METADATA[operationId] : undefined);
        response.description = responseMetadata?.description
          ?? (status === '200'
            ? `Successful ${typeof operation.summary === 'string' ? operation.summary.toLowerCase() : 'operation'} response.`
            : 'Documented API response.');

        if (!isRecord(response.content)) continue;
        const jsonMedia = response.content['application/json'];
        if (!isRecord(jsonMedia)) continue;
        if (status === '200' && Object.hasOwn(AI_SUCCESS_EXAMPLES, operationId)) {
          jsonMedia.example = AI_SUCCESS_EXAMPLES[operationId];
        } else if (responseMetadata) {
          jsonMedia.example = responseMetadata.example;
        }
      }
    }
  }
}

function secureAiRoute(schema: FastifySchema, url: string): FastifySchema {
  if (!url.startsWith('/api/v1/') || schema.hide === true) return schema;
  const existingResponses = schema.response as ResponseSchemas | undefined;
  const responses: ResponseSchemas = {
    ...(existingResponses ?? {}),
    400: existingResponses?.['400'] ?? apiErrorSchema,
    401: apiErrorSchema,
    403: apiErrorSchema,
    500: apiErrorSchema,
  };
  return {
    ...schema,
    security: [{ [AI_BEARER_SECURITY_SCHEME]: [] }],
    response: responses,
  };
}

/** One OpenAPI contract shared by production and route-level contract tests. */
export function createOpenApiOptions(): fastifySwagger.FastifyDynamicSwaggerOptions {
  return {
    hideUntagged: true,
    openapi: {
      info: {
        title: 'Weibo Group AI API',
        description: 'Strict, versioned read API for querying archived Weibo group messages, users, groups and analytics. '
          + 'Use stable operationId values as AI tool names or expose them through the bundled MCP stdio adapter. '
          + 'Send API tokens as Bearer credentials.',
        version: '1.1.0',
      },
      servers: [{ url: '/', description: 'Current server' }],
      tags: [
        { name: 'accounts', description: 'Monitored Weibo accounts and account-scoped groups' },
        { name: 'messages', description: 'Archived group messages, search, context and timelines' },
        { name: 'users', description: 'Group members and scraped user profiles' },
        { name: 'crawler', description: 'Collection completeness and crawl health' },
        { name: 'keywords', description: 'Literal keyword hit statistics' },
        { name: 'analytics', description: 'Bounded analytical queries with truncation metadata' },
      ],
      components: {
        securitySchemes: {
          [AI_BEARER_SECURITY_SCHEME]: {
            type: 'http',
            scheme: 'bearer',
            bearerFormat: 'wg_ai_…',
            description: 'API token created by POST /api/admin/api-tokens. The raw value is shown once.',
          },
        },
      },
    },
    transform: ({ schema, url }) => ({ schema: secureAiRoute(schema, url), url }),
    transformObject: (documentObject) => {
      if ('openapiObject' in documentObject) {
        enrichAiOpenApiDocument(documentObject.openapiObject);
        return documentObject.openapiObject;
      }
      return documentObject.swaggerObject;
    },
  };
}
