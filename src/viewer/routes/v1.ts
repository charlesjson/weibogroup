import type { FastifyInstance } from 'fastify';
import { MAX_MESSAGE_CONTENT_LENGTH, type RealtimeEvent } from '../../types.js';
import { rootLogger } from '../../logger.js';
import { buildWordCloudResult } from '../../services/wordcloud.js';
import { parseVerificationAction } from '../../services/verification-action.js';
import type { MessagePageCursor, MessagePageQuery, MessageSearchMode } from '../../db/types.js';
import type { AccountListCursor } from '../../db/repo/accounts.js';
import type { GroupListCursor } from '../../db/repo/groups.js';
import type { AssetResourceKey, MessageResourceKey } from '../../db/repo/messages.js';
import type { ViewerContext } from '../context.js';
import {
  compactMessages, parseDayRange, withActiveFlag,
} from '../services/common.js';
import { exportFilenameBase, sendMessageExport, type ExportFormat } from '../services/export.js';
import { sendGroupTextMessage } from '../services/weibo/client.js';
import { isRecord } from '../../utils/helpers.js';
import { presentSearchRows } from '../services/search-presentation.js';
import {
  InvalidSemanticCursorError,
  SemanticSearchUnavailableError,
  type SearchMessagesResult,
} from '../../semantic-search/service.js';
import {
  accountSchema,
  apiErrorSchema,
  assetResourceKeySchema,
  assetSchema,
  arrayEnvelopeSchema,
  groupSchema,
  messagePageSchema,
  messageResourceKeySchema,
  messageSchema,
  openObjectSchema,
  timeBucketSchema,
  userMessageStatSchema,
  userProfileSchema,
  wordEntrySchema,
} from './v1-schemas.js';

const errorObject = apiErrorSchema;
const openObject = openObjectSchema;
const apiError = (code: string, error: string) => ({ code, error });
const NO_CONTROL_CHARACTERS_PATTERN = '^[^\\u0000-\\u001F\\u007F]*$';
const SAFE_IDENTIFIER_PATTERN = '^(?!\\.{1,2}$)(?=[^\\u0000-\\u001F\\u007F]*\\S)[^\\u0000-\\u001F\\u007F]+$';
const nonBlankIdentifierSchema = {
  type: 'string' as const, minLength: 1, maxLength: 512, pattern: SAFE_IDENTIFIER_PATTERN,
};
const accountIdSchema = {
  ...nonBlankIdentifierSchema,
  description: 'Account identifier returned by listAccounts.',
};
const groupIdSchema = {
  ...nonBlankIdentifierSchema,
  description: 'Account-scoped group identifier returned by listGroups; always pair it with accountId.',
};
const userIdSchema = {
  ...nonBlankIdentifierSchema,
  description: 'Weibo user identifier returned in message senderUid or a user/member response.',
};
const messageIdSchema = {
  ...nonBlankIdentifierSchema,
  description: 'Message identifier returned by searchMessages or another message operation.',
};
const fromDaySchema = {
  type: 'string' as const,
  pattern: '^\\d{4}-\\d{2}-\\d{2}$',
  description: 'Inclusive valid calendar day in the configured application timezone (YYYY-MM-DD).',
};
const toDaySchema = {
  ...fromDaySchema,
  description: 'Inclusive valid calendar day in the configured application timezone (YYYY-MM-DD); must not precede from.',
};
const periodSchema = {
  type: 'string' as const,
  enum: ['daily', 'weekly', 'monthly'],
  default: 'daily',
  description: 'Calendar bucket size in the configured application timezone.',
};
const PG_INTEGER_MIN = -2_147_483_648;
const PG_INTEGER_MAX = 2_147_483_647;
const offsetSchema = {
  type: 'integer' as const,
  minimum: 0,
  maximum: PG_INTEGER_MAX,
  default: 0,
  description: 'Zero-based result offset; advance by the number of returned rows.',
};

const messageQueryProperties = {
  accountId: accountIdSchema,
  groupId: groupIdSchema,
  senderUid: userIdSchema,
  q: {
    type: 'string' as const, minLength: 1, maxLength: 500,
    pattern: NO_CONTROL_CHARACTERS_PATTERN,
    description: 'Non-blank full-text search over content and sender; supports from:<sender>',
  },
  from: fromDaySchema,
  to: toDaySchema,
  limit: { type: 'integer' as const, minimum: 1, maximum: 1000, default: 100, description: 'Maximum messages in this page.' },
  cursor: {
    type: 'string' as const, minLength: 1, maxLength: 4096, pattern: '^[A-Za-z0-9_-]+$',
    description: 'Opaque nextCursor from the preceding searchMessages response; reuse it with identical filters and order.',
  },
  order: { type: 'string' as const, enum: ['asc', 'desc'], default: 'desc', description: 'Message order; desc returns newest first.' },
  sort: {
    type: 'string' as const,
    enum: ['time', 'relevance'],
    default: 'time',
    description: 'time preserves chronological order; relevance requires q and ranks matches using searchMode.',
  },
  searchMode: {
    type: 'string' as const,
    enum: ['lexical', 'semantic', 'hybrid'],
    default: 'lexical',
    description: 'Relevance engine. semantic/hybrid require q with sort=relevance; first-page provider/index failures return an explicit lexical fallback.',
  },
  raw: { type: 'string' as const, enum: ['0', '1'], default: '0', description: 'Set to 1 to include each message rawJson payload; this can substantially increase response size.' },
};

type Period = 'daily' | 'weekly' | 'monthly';

interface MessageListQuery {
  accountId?: string;
  groupId?: string;
  senderUid?: string;
  q?: string;
  from?: string;
  to?: string;
  limit?: number;
  cursor?: string;
  order?: 'asc' | 'desc';
  sort?: 'time' | 'relevance';
  searchMode?: MessageSearchMode;
  raw?: '0' | '1';
}

interface AccountGroupParams {
  accountId: string;
  groupId: string;
}

interface SendGroupMessageBody {
  content: string;
}

interface StartOnboardingBody {
  mode: 'qr' | 'sms';
  label?: string;
  phone?: string;
}

interface OnboardingIdParams {
  id: number;
}

const onboardingIdParamsSchema = {
  type: 'object' as const,
  additionalProperties: false,
  required: ['id'],
  properties: {
    id: { type: 'integer' as const, minimum: 1, maximum: PG_INTEGER_MAX },
  },
};

interface PaginationQuery {
  limit?: number;
  offset?: number;
}

interface CursorPaginationQuery {
  limit?: number;
  cursor?: string;
}

interface GroupListRequestQuery extends CursorPaginationQuery {
  accountId?: string;
}

interface UserListQuery extends PaginationQuery {
  accountId?: string;
  groupId?: string;
}

interface MessageContextQuery extends AccountGroupParams {
  messageId: string;
  before?: number;
  after?: number;
  raw?: '0' | '1';
}

interface MessageWindowQuery extends AccountGroupParams {
  limit?: number;
  beforeMessageId?: string;
  afterMessageId?: string;
  senderUid?: string;
}

interface MessageJumpQuery extends AccountGroupParams {
  from: string;
  to: string;
}

interface MessageTimelineQuery {
  period?: Period;
  accountId?: string;
  groupId?: string;
  senderUid?: string;
  q?: string;
  from?: string;
  to?: string;
}

interface UserMessageStatsQuery extends PaginationQuery {
  accountId: string;
  groupId?: string;
}

interface KeywordStatsQuery {
  keyword: string;
  period?: Period;
  accountId?: string;
  groupId?: string;
}

interface WordCloudRequestQuery extends AccountGroupParams {
  senderUid?: string;
  from?: string;
  to?: string;
  limit?: number;
}

interface MessageExportQuery extends AccountGroupParams {
  senderUid?: string;
  from?: string;
  to?: string;
  format?: ExportFormat;
  limit?: number;
}

interface MessageBatchBody {
  keys: MessageResourceKey[];
  raw?: boolean;
}

interface UserBatchBody {
  uids: string[];
}

interface AssetBatchBody {
  keys: AssetResourceKey[];
}

function parsePeriod(value: string | undefined): Period {
  return value === 'weekly' || value === 'monthly' ? value : 'daily';
}

function textField(row: Record<string, unknown>, key: string): string | undefined {
  const value = row[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function messageCursorFilterKey(query: MessagePageQuery): string {
  const key: unknown[] = [
    query.accountId ?? null,
    query.groupId ?? null,
    query.senderUid ?? null,
    query.search ?? null,
    query.fromTs ?? null,
    query.toTs ?? null,
    query.order ?? 'desc',
  ];
  // Preserve compatibility with existing chronological cursors. Relevance is
  // a distinct ordering and therefore gets a distinct filter key.
  if (query.sort === 'relevance') key.push('relevance');
  // Preserve existing lexical relevance cursors while separating semantic and
  // hybrid rankings, which use a different candidate set and score scale.
  if (query.sort === 'relevance' && query.searchMode && query.searchMode !== 'lexical') {
    key.push(query.searchMode);
  }
  return JSON.stringify(key);
}

function encodeMessageCursor(cursor: MessagePageCursor | undefined, query: MessagePageQuery): string | null {
  if (!cursor) return null;
  return Buffer.from(JSON.stringify({ version: 1, position: cursor, filterKey: messageCursorFilterKey(query) }), 'utf8')
    .toString('base64url');
}

function decodeMessageCursor(
  cursor: string | undefined,
  expectedFilterKey: string,
  sort: 'time' | 'relevance',
): MessagePageCursor | undefined {
  if (!cursor) return undefined;
  const decoded: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  if (!isRecord(decoded)) throw new Error('invalid cursor');
  const position = decoded.position;
  if (
    decoded.version !== 1
    || decoded.filterKey !== expectedFilterKey
    || !isRecord(position)
  ) {
    throw new Error('invalid cursor');
  }
  const messageTime = position.messageTime;
  const messageId = typeof position.messageId === 'string' ? position.messageId : '';
  const accountId = typeof position.accountId === 'string' ? position.accountId : '';
  const groupId = typeof position.groupId === 'string' ? position.groupId : '';
  const relevance = position.relevance;
  const searchMode = position.searchMode;
  const embeddingModel = position.embeddingModel;
  if (
    typeof messageTime !== 'number'
    || !Number.isInteger(messageTime)
    || messageTime < PG_INTEGER_MIN
    || messageTime > PG_INTEGER_MAX
    || !messageId
    || !accountId
    || !groupId
    || (sort === 'relevance' && (typeof relevance !== 'number' || !Number.isFinite(relevance)))
    || (sort === 'time' && relevance !== undefined)
    || (searchMode !== undefined && searchMode !== 'lexical' && searchMode !== 'semantic' && searchMode !== 'hybrid')
    || (sort === 'time' && (searchMode !== undefined || embeddingModel !== undefined))
    || ((searchMode === 'semantic' || searchMode === 'hybrid') && (typeof embeddingModel !== 'string' || !embeddingModel))
    || ((searchMode === undefined || searchMode === 'lexical') && embeddingModel !== undefined)
  ) {
    throw new Error('invalid cursor');
  }
  return {
    messageTime, messageId, accountId, groupId,
    ...(sort === 'relevance' ? { relevance: relevance as number } : {}),
    ...(searchMode !== undefined ? { searchMode } : {}),
    ...(typeof embeddingModel === 'string' ? { embeddingModel } : {}),
  };
}

interface ResourceCursorEnvelope {
  version: 1;
  resource: 'accounts' | 'groups';
  filterKey: string;
  position: Record<string, unknown>;
}

function encodeResourceCursor(
  resource: ResourceCursorEnvelope['resource'],
  filterKey: string,
  position: object | undefined,
): string | null {
  if (!position) return null;
  return Buffer.from(JSON.stringify({ version: 1, resource, filterKey, position }), 'utf8').toString('base64url');
}

function decodeResourceCursor(
  rawCursor: string | undefined,
  resource: ResourceCursorEnvelope['resource'],
  filterKey: string,
): Record<string, unknown> | undefined {
  if (!rawCursor) return undefined;
  const decoded: unknown = JSON.parse(Buffer.from(rawCursor, 'base64url').toString('utf8'));
  if (
    !isRecord(decoded)
    || decoded.version !== 1
    || decoded.resource !== resource
    || decoded.filterKey !== filterKey
    || !isRecord(decoded.position)
  ) throw new Error('invalid cursor');
  return decoded.position;
}

function decodeAccountCursor(rawCursor: string | undefined): AccountListCursor | undefined {
  const position = decodeResourceCursor(rawCursor, 'accounts', 'all');
  if (!position) return undefined;
  if (
    typeof position.updatedAt !== 'number'
    || !Number.isInteger(position.updatedAt)
    || position.updatedAt < PG_INTEGER_MIN
    || position.updatedAt > PG_INTEGER_MAX
    || typeof position.accountId !== 'string'
    || !position.accountId
  ) throw new Error('invalid cursor');
  return { updatedAt: position.updatedAt, accountId: position.accountId };
}

function groupCursorFilterKey(accountId?: string): string {
  return JSON.stringify([accountId ?? null]);
}

function decodeGroupCursor(rawCursor: string | undefined, accountId?: string): GroupListCursor | undefined {
  const position = decodeResourceCursor(rawCursor, 'groups', groupCursorFilterKey(accountId));
  if (!position) return undefined;
  const displayOrder = position.displayOrder;
  if (
    typeof position.accountId !== 'string'
    || !position.accountId
    || typeof position.groupId !== 'string'
    || !position.groupId
    || typeof position.name !== 'string'
    || (displayOrder !== null && (
      typeof displayOrder !== 'number'
      || !Number.isInteger(displayOrder)
      || displayOrder < PG_INTEGER_MIN
      || displayOrder > PG_INTEGER_MAX
    ))
  ) throw new Error('invalid cursor');
  return {
    accountId: position.accountId,
    groupId: position.groupId,
    name: position.name,
    displayOrder: displayOrder as number | null,
  };
}

function accountGroupScopeError(accountId?: string, groupId?: string): ReturnType<typeof apiError> | undefined {
  if (groupId && !accountId) {
    return apiError('ACCOUNT_ID_REQUIRED', 'accountId is required when groupId is provided');
  }
  return undefined;
}

function parseMessagePageQuery(
  query: MessageListQuery,
  range: { fromTs?: number; toTs?: number },
  defaultLimit = 100,
): { pageQuery: MessagePageQuery; raw: boolean } {
  const order = query.order === 'asc' ? 'asc' : 'desc';
  const sort = query.sort === 'relevance' ? 'relevance' : 'time';
  const searchMode: MessageSearchMode = query.searchMode === 'semantic' || query.searchMode === 'hybrid'
    ? query.searchMode
    : 'lexical';
  const pageQuery: MessagePageQuery = {
    accountId: query.accountId || undefined,
    groupId: query.groupId || undefined,
    senderUid: query.senderUid || undefined,
    search: query.q?.trim() || undefined,
    fromTs: range.fromTs,
    toTs: range.toTs,
    limit: query.limit ?? defaultLimit,
    order,
    sort,
    searchMode,
  };
  pageQuery.cursor = decodeMessageCursor(query.cursor, messageCursorFilterKey(pageQuery), sort);
  return {
    pageQuery,
    raw: query.raw === '1',
  };
}

/**
 * Add crawl-health fields to group rows so query clients can decide whether a
 * group is complete enough for summarization before fetching messages.
 */
async function addGroupCrawlHealth(
  context: ViewerContext,
  rows: Array<Record<string, unknown>>,
  accountId?: string,
): Promise<Array<Record<string, unknown>>> {
  const [gapCounts, nowEpoch] = await Promise.all([
    context.db.groups.getOpenGapCounts(accountId),
    context.db.groups.currentEpoch(),
  ]);
  const openGapsByGroup = new Map(gapCounts.map((gap) => [`${gap.accountId}\0${gap.groupId}`, gap.openGapCount]));
  return withActiveFlag(context, rows, nowEpoch).map((row) => {
    const aid = textField(row, 'accountId');
    const gid = textField(row, 'groupId');
    if (!aid || !gid) return { ...row, openGapCount: 0, hasOpenGap: false };
    const openGapCount = openGapsByGroup.get(`${aid}\0${gid}`) ?? 0;
    return {
      ...row,
      tracked: row.tracked === true || row.tracked === 1,
      openGapCount,
      hasOpenGap: openGapCount > 0,
    };
  });
}

/**
 * Versioned, resource-oriented REST surface for external data queries and the UI.
 * Adds OpenAPI tags + response schemas for the docs at /api/docs.
 */
export function registerV1Routes(
  app: FastifyInstance,
  context: ViewerContext,
  broadcast: (payload: RealtimeEvent | { type: 'ready' }) => void,
): void {
  const db = context.db;

  // ── Accounts & groups ──────────────────────────────────────────────────────
  app.get<{ Querystring: CursorPaginationQuery }>('/api/v1/accounts', {
    schema: {
      operationId: 'listAccounts',
      tags: ['accounts'],
      summary: 'List monitored accounts',
      description: 'Returns a stable keyset page of account identifiers and aggregate group/message counts. Reuse nextCursor unchanged.',
      querystring: {
        type: 'object', additionalProperties: false,
        properties: {
          limit: { type: 'integer', minimum: 1, maximum: 500, default: 100, description: 'Maximum accounts in this page.' },
          cursor: messageQueryProperties.cursor,
        },
      },
      response: {
        200: {
          type: 'object', additionalProperties: false, required: ['accounts', 'nextCursor'],
          properties: {
            accounts: { type: 'array', items: accountSchema },
            nextCursor: { anyOf: [{ type: 'string' }, { type: 'null' }] },
          },
        },
        400: errorObject,
      },
    },
  }, async (request, reply) => {
    let cursor: AccountListCursor | undefined;
    try {
      cursor = decodeAccountCursor(request.query.cursor);
    } catch {
      reply.code(400);
      return apiError('INVALID_CURSOR', 'cursor is not a valid account-page cursor');
    }
    const page = await db.accounts.listAccountsPage({ limit: request.query.limit ?? 100, cursor });
    return {
      accounts: page.accounts.map((account) => ({ ...account, enabled: account.enabled !== 0 })),
      nextCursor: encodeResourceCursor('accounts', 'all', page.nextCursor),
    };
  });

  app.get<{ Querystring: GroupListRequestQuery }>('/api/v1/groups', {
    schema: {
      operationId: 'listGroups',
      tags: ['accounts'], summary: 'List groups with message coverage and crawl gap status',
      description: 'Returns a stable keyset page. Use hasOpenGap/openGapCount before treating a group as complete for summarization.',
      querystring: {
        type: 'object', additionalProperties: false,
        properties: {
          accountId: { ...accountIdSchema, description: 'Optional account scope; omit it to list groups for every account.' },
          limit: { type: 'integer', minimum: 1, maximum: 1000, default: 200, description: 'Maximum groups in this page.' },
          cursor: messageQueryProperties.cursor,
        },
      },
      response: {
        200: {
          type: 'object', additionalProperties: false, required: ['groups', 'nextCursor'],
          properties: {
            groups: { type: 'array', items: groupSchema },
            nextCursor: { anyOf: [{ type: 'string' }, { type: 'null' }] },
          },
        },
        400: errorObject,
      },
    },
  }, async (request, reply) => {
    const { accountId, limit = 200 } = request.query;
    let cursor: GroupListCursor | undefined;
    try {
      cursor = decodeGroupCursor(request.query.cursor, accountId);
    } catch {
      reply.code(400);
      return apiError('INVALID_CURSOR', 'cursor is not a valid group-page cursor for these filters');
    }
    const page = await db.groups.listGroupsPage({ accountId, limit, cursor });
    return {
      groups: await addGroupCrawlHealth(context, page.groups, accountId),
      nextCursor: encodeResourceCursor('groups', groupCursorFilterKey(accountId), page.nextCursor),
    };
  });

  app.get<{ Params: AccountGroupParams; Querystring: PaginationQuery }>('/api/v1/accounts/:accountId/groups/:groupId/members', {
    schema: {
      operationId: 'listGroupMembers',
      tags: ['users'], summary: 'List a group\'s members',
      description: 'Returns one offset-based page plus the total number of stored profiles for this account/group pair.',
      params: {
        type: 'object', additionalProperties: false, required: ['accountId', 'groupId'],
        properties: { accountId: accountIdSchema, groupId: groupIdSchema },
      },
      querystring: {
        type: 'object', additionalProperties: false,
        properties: {
          limit: { type: 'integer', minimum: 1, maximum: 2000, default: 200, description: 'Maximum member profiles in this page.' },
          offset: offsetSchema,
        },
      },
      response: {
        200: {
          type: 'object', additionalProperties: false, required: ['members', 'total'],
          properties: { members: { type: 'array', items: userProfileSchema }, total: { type: 'integer' } },
        },
      },
    },
  }, async (request) => {
    const { accountId, groupId } = request.params;
    const { limit = 200, offset = 0 } = request.query;
    const members = await db.users.listUserProfiles({ accountId, groupId, limit, offset });
    const total = await db.users.getGroupMemberCount(accountId, groupId);
    return { members, total };
  });

  app.get<{ Querystring: UserListQuery }>('/api/v1/users', {
    schema: {
      operationId: 'listUsers',
      tags: ['users'], summary: 'List scraped user profiles',
      description: 'groupId is scoped by accountId; provide both when filtering to one group.',
      querystring: {
        type: 'object', additionalProperties: false,
        properties: {
          accountId: { ...accountIdSchema, description: 'Optional account membership scope; required when groupId is present.' },
          groupId: groupIdSchema,
          limit: { type: 'integer', minimum: 1, maximum: 2000, default: 200, description: 'Maximum user profiles in this page.' },
          offset: offsetSchema,
        },
      },
      response: {
        200: {
          type: 'object', additionalProperties: false, required: ['users', 'total'],
          properties: { users: { type: 'array', items: userProfileSchema }, total: { type: 'integer' } },
        },
        400: errorObject,
      },
    },
  }, async (request, reply) => {
    const { accountId, groupId, limit = 200, offset = 0 } = request.query;
    if (groupId && !accountId) {
      reply.code(400);
      return apiError('ACCOUNT_ID_REQUIRED', 'accountId is required when groupId is provided');
    }
    const opts = { accountId, groupId };
    const users = await db.users.listUserProfiles({
      ...opts, limit, offset,
    });
    const total = await db.users.countUserProfiles(opts);
    return { users, total };
  });

  app.post<{ Body: UserBatchBody }>('/api/v1/users/batch', {
    config: { apiTokenScope: 'api:read' },
    schema: {
      operationId: 'getUsersBatch',
      tags: ['users'], summary: 'Fetch multiple scraped user profiles in one request',
      description: 'Returns profiles in the requested UID order and explicitly reports UIDs without a scraped profile.',
      body: {
        type: 'object', additionalProperties: false, required: ['uids'],
        properties: {
          uids: {
            type: 'array', minItems: 1, maxItems: 200, uniqueItems: true,
            items: userIdSchema,
            description: 'Up to 200 unique UIDs obtained from member or message responses.',
          },
        },
      },
      response: {
        200: {
          type: 'object', additionalProperties: false, required: ['users', 'missingUids'],
          properties: {
            users: { type: 'array', items: userProfileSchema },
            missingUids: { type: 'array', items: { type: 'string' } },
          },
        },
      },
    },
  }, async (request) => {
    const users = await db.users.getUserProfilesByUids(request.body.uids);
    const found = new Set(users.map((user) => String(user.uid)));
    return { users, missingUids: request.body.uids.filter((uid) => !found.has(uid)) };
  });

  app.get<{ Params: { uid: string } }>('/api/v1/users/:uid', {
    schema: {
      operationId: 'getUserProfile',
      tags: ['users'], summary: 'Get one scraped user profile',
      description: 'Looks up one globally unique Weibo uid and returns 404 when no profile has been scraped.',
      params: {
        type: 'object', additionalProperties: false, required: ['uid'],
        properties: { uid: userIdSchema },
      },
      response: {
        200: {
          type: 'object', additionalProperties: false, required: ['user'],
          properties: { user: userProfileSchema },
        },
        404: errorObject,
      },
    },
  }, async (request, reply) => {
    const { uid } = request.params;
    const profile = await db.users.getUserProfile(uid);
    if (!profile) {
      reply.code(404);
      return apiError('USER_NOT_FOUND', 'User not found');
    }
    return { user: profile };
  });

  // ── Messages ───────────────────────────────────────────────────────────────
  app.get<{ Querystring: MessageListQuery }>('/api/v1/messages', {
    schema: {
      operationId: 'searchMessages',
      tags: ['messages'], summary: 'List/search messages with cursor pagination',
      description: 'Reuse the same filters, searchMode and order with nextCursor. Dates use the configured application timezone. semantic/hybrid first pages explicitly report whether vector search was applied or fell back to lexical ranking.',
      querystring: { type: 'object', additionalProperties: false, properties: messageQueryProperties },
      response: { 200: messagePageSchema, 400: errorObject, 503: errorObject },
    },
  }, async (request, reply) => {
    const query = request.query;
    if (query.q !== undefined && !query.q.trim()) {
      reply.code(400);
      return apiError('INVALID_SEARCH', 'q must contain at least one non-whitespace character');
    }
    if (query.sort === 'relevance' && query.q === undefined) {
      reply.code(400);
      return apiError('SEARCH_QUERY_REQUIRED', 'q is required when sort is relevance');
    }
    if (query.sort === 'relevance' && query.order === 'asc') {
      reply.code(400);
      return apiError('INVALID_SEARCH_ORDER', 'relevance sorting only supports descending score order');
    }
    if (query.searchMode !== undefined && query.searchMode !== 'lexical' && query.sort !== 'relevance') {
      reply.code(400);
      return apiError('SEARCH_MODE_REQUIRES_RELEVANCE', 'semantic and hybrid searchMode require sort=relevance');
    }
    if (query.searchMode !== undefined && query.searchMode !== 'lexical' && query.q === undefined) {
      reply.code(400);
      return apiError('SEARCH_QUERY_REQUIRED', 'q is required for semantic and hybrid searchMode');
    }
    const scopeError = accountGroupScopeError(query.accountId, query.groupId);
    if (scopeError) {
      reply.code(400);
      return scopeError;
    }
    const range = parseDayRange(query.from, query.to, context.config.timezone);
    if (!range.ok) {
      reply.code(400);
      return apiError(range.code, range.error);
    }
    let parsed: { pageQuery: MessagePageQuery; raw: boolean };
    try {
      parsed = parseMessagePageQuery(query, range);
    } catch {
      reply.code(400);
      return apiError('INVALID_CURSOR', 'cursor is not a valid message-page cursor');
    }
    let result: SearchMessagesResult;
    try {
      result = await context.semanticSearch.searchMessages(
        parsed.pageQuery,
        parsed.pageQuery.searchMode ?? 'lexical',
      );
    } catch (error) {
      if (error instanceof InvalidSemanticCursorError) {
        reply.code(400);
        return apiError('INVALID_CURSOR', error.message);
      }
      if (error instanceof SemanticSearchUnavailableError) {
        reply.code(503);
        return apiError(
          'SEMANTIC_SEARCH_UNAVAILABLE',
          'Semantic search is temporarily unavailable; retry this cursor later',
        );
      }
      throw error;
    }
    return {
      messages: presentSearchRows(compactMessages(result.page.messages, parsed.raw), parsed.pageQuery.search),
      nextCursor: encodeMessageCursor(result.page.nextCursor, parsed.pageQuery),
      search: result.execution,
    };
  });

  app.post<{ Body: MessageBatchBody }>('/api/v1/messages/batch', {
    config: { apiTokenScope: 'api:read' },
    schema: {
      operationId: 'getMessagesBatch',
      tags: ['messages'], summary: 'Fetch multiple messages in one request',
      description: 'Returns non-deleted messages in the requested key order and explicitly reports keys that were not found.',
      body: {
        type: 'object', additionalProperties: false, required: ['keys'],
        properties: {
          keys: {
            type: 'array', minItems: 1, maxItems: 200, uniqueItems: true,
            items: messageResourceKeySchema,
            description: 'Up to 200 unique account/group/message composite keys.',
          },
          raw: { type: 'boolean', default: false, description: 'Include rawJson payloads when true.' },
        },
      },
      response: {
        200: {
          type: 'object', additionalProperties: false, required: ['messages', 'missing'],
          properties: {
            messages: { type: 'array', items: messageSchema },
            missing: { type: 'array', items: messageResourceKeySchema },
          },
        },
      },
    },
  }, async (request) => {
    const messages = await db.messages.getMessagesByKeys(request.body.keys);
    const found = new Set(messages.map((message) => (
      `${String(message.accountId)}\0${String(message.groupId)}\0${String(message.messageId)}`
    )));
    return {
      messages: compactMessages(messages, request.body.raw === true),
      missing: request.body.keys.filter((key) => !found.has(`${key.accountId}\0${key.groupId}\0${key.messageId}`)),
    };
  });

  app.post<{ Body: AssetBatchBody }>('/api/v1/assets/batch', {
    config: { apiTokenScope: 'api:read' },
    schema: {
      operationId: 'getAssetsBatch',
      tags: ['messages'], summary: 'Fetch multiple attachment metadata records in one request',
      description: 'Returns attachment metadata in request order. Asset keys are message-scoped and must include assetType.',
      body: {
        type: 'object', additionalProperties: false, required: ['keys'],
        properties: {
          keys: {
            type: 'array', minItems: 1, maxItems: 200, uniqueItems: true,
            items: assetResourceKeySchema,
            description: 'Up to 200 unique attachment composite keys returned by message operations.',
          },
        },
      },
      response: {
        200: {
          type: 'object', additionalProperties: false, required: ['assets', 'missing'],
          properties: {
            assets: { type: 'array', items: assetSchema },
            missing: { type: 'array', items: assetResourceKeySchema },
          },
        },
      },
    },
  }, async (request) => {
    const assets = await db.messages.getAssetsByKeys(request.body.keys);
    const found = new Set(assets.map((asset) => (
      `${String(asset.accountId)}\0${String(asset.groupId)}\0${String(asset.messageId)}`
      + `\0${String(asset.assetType)}\0${String(asset.assetKey)}`
    )));
    return {
      assets,
      missing: request.body.keys.filter((key) => !found.has(
        `${key.accountId}\0${key.groupId}\0${key.messageId}\0${key.assetType}\0${key.assetKey}`,
      )),
    };
  });

  app.get<{ Querystring: MessageContextQuery }>('/api/v1/messages/context', {
    schema: {
      operationId: 'getMessageContext',
      tags: ['messages'], summary: 'Fetch messages around a target message',
      description: 'Returns the target plus bounded older/newer context in chronological order; use this to verify citations.',
      querystring: {
        type: 'object', additionalProperties: false, required: ['accountId', 'groupId', 'messageId'],
        properties: {
          accountId: accountIdSchema, groupId: groupIdSchema,
          messageId: messageIdSchema,
          before: { type: 'integer', minimum: 0, maximum: 200, default: 30, description: 'Maximum number of messages before the target.' },
          after: { type: 'integer', minimum: 0, maximum: 200, default: 30, description: 'Maximum number of messages after the target.' },
          raw: { type: 'string', enum: ['0', '1'], default: '0', description: 'Set to 1 to include each message rawJson payload.' },
        },
      },
      response: {
        200: {
          type: 'object', additionalProperties: false, required: ['messages', 'targetMessageId'],
          properties: { messages: { type: 'array', items: messageSchema }, targetMessageId: { type: 'string' } },
        },
        404: errorObject,
      },
    },
  }, async (request, reply) => {
    const { accountId, groupId, messageId, before = 30, after = 30, raw } = request.query;
    const messages = await db.messages.messageContext({
      accountId, groupId, messageId, before, after,
    });
    if (messages.length === 0) {
      reply.code(404);
      return apiError('MESSAGE_NOT_FOUND', 'target message was not found');
    }
    return {
      messages: compactMessages(messages, raw === '1'),
      targetMessageId: messageId,
    };
  });

  app.get<{ Querystring: MessageWindowQuery }>('/api/v1/messages/window', {
    schema: {
      operationId: 'getMessageWindow',
      tags: ['messages'], summary: 'Fetch a message window around a cursor',
      description: 'beforeMessageId and afterMessageId are mutually exclusive.',
      querystring: {
        type: 'object', additionalProperties: false, required: ['accountId', 'groupId'],
        properties: {
          accountId: accountIdSchema, groupId: groupIdSchema,
          limit: { type: 'integer', minimum: 1, maximum: 200, default: 80, description: 'Maximum messages in this window.' },
          beforeMessageId: { ...messageIdSchema, description: 'Return messages older than this ID; mutually exclusive with afterMessageId.' },
          afterMessageId: { ...messageIdSchema, description: 'Return messages newer than this ID; mutually exclusive with beforeMessageId.' },
          senderUid: { ...userIdSchema, description: 'Optional sender scope applied to both the cursor lookup and returned messages.' },
        },
      },
      response: { 200: arrayEnvelopeSchema('messages', messageSchema), 400: errorObject },
    },
  }, async (request, reply) => {
    const {
      accountId, groupId, limit = 80, beforeMessageId, afterMessageId, senderUid,
    } = request.query;
    if (beforeMessageId && afterMessageId) {
      reply.code(400);
      return apiError('AMBIGUOUS_CURSOR', 'beforeMessageId and afterMessageId are mutually exclusive');
    }
    return {
      messages: compactMessages(await db.messages.messageWindow({
        accountId, groupId, limit, beforeMessageId, afterMessageId, senderUid,
      })),
    };
  });

  app.get<{ Querystring: MessageJumpQuery }>('/api/v1/messages/jump', {
    schema: {
      operationId: 'findFirstMessageInRange',
      tags: ['messages'], summary: 'Find the first message in a date range',
      description: 'Returns the chronologically earliest matching message ID, or null when the account/group has no message in the range.',
      querystring: {
        type: 'object', additionalProperties: false, required: ['accountId', 'groupId', 'from', 'to'],
        properties: {
          accountId: accountIdSchema, groupId: groupIdSchema,
          from: fromDaySchema,
          to: toDaySchema,
        },
      },
      response: {
        200: {
          type: 'object', additionalProperties: false, required: ['messageId'],
          properties: { messageId: { anyOf: [{ type: 'string' }, { type: 'null' }] } },
        },
        400: errorObject,
      },
    },
  }, async (request, reply) => {
    const { accountId, groupId, from: fromDay, to: toDay } = request.query;
    const range = parseDayRange(fromDay, toDay, context.config.timezone);
    if (!range.ok) {
      reply.code(400);
      return apiError(range.code, range.error);
    }
    const messageId = await db.messages.findFirstMessageInRange(accountId, groupId, range.fromTs!, range.toTs!);
    return { messageId: messageId ?? null };
  });

  app.get<{ Querystring: MessageTimelineQuery }>('/api/v1/messages/timeline', {
    schema: {
      operationId: 'getMessageTimeline',
      tags: ['messages', 'analytics'], summary: 'Message volume timeline with the same filters as message search',
      description: 'Counts matching non-deleted messages in chronological calendar buckets using the configured application timezone.',
      querystring: {
        type: 'object', additionalProperties: false,
        properties: {
          period: periodSchema,
          accountId: accountIdSchema, groupId: groupIdSchema, senderUid: userIdSchema,
          q: {
            type: 'string', minLength: 1, maxLength: 500,
            pattern: NO_CONTROL_CHARACTERS_PATTERN,
            description: 'Non-blank full-text search over content and sender',
          },
          from: fromDaySchema,
          to: toDaySchema,
        },
      },
      response: { 200: arrayEnvelopeSchema('buckets', timeBucketSchema), 400: errorObject },
    },
  }, async (request, reply) => {
    const { period, accountId, groupId, senderUid, q, from, to } = request.query;
    if (q !== undefined && !q.trim()) {
      reply.code(400);
      return apiError('INVALID_SEARCH', 'q must contain at least one non-whitespace character');
    }
    const scopeError = accountGroupScopeError(accountId, groupId);
    if (scopeError) {
      reply.code(400);
      return scopeError;
    }
    const range = parseDayRange(from, to, context.config.timezone);
    if (!range.ok) {
      reply.code(400);
      return apiError(range.code, range.error);
    }
    const p = parsePeriod(period);
    return {
      buckets: await db.messages.getMessageTimeSeries(p, accountId, groupId, {
        senderUid,
        search: q,
        fromTs: range.fromTs,
        toTs: range.toTs,
        timezone: context.config.timezone,
      }),
    };
  });

  app.post<{ Params: AccountGroupParams; Body: SendGroupMessageBody }>('/api/v1/accounts/:accountId/groups/:groupId/messages', {
    schema: {
      hide: true,
      operationId: 'sendGroupMessage',
      tags: ['messages'], summary: 'Send a text message to a group',
      params: {
        type: 'object', required: ['accountId', 'groupId'],
        properties: { accountId: nonBlankIdentifierSchema, groupId: nonBlankIdentifierSchema },
      },
      body: { type: 'object', required: ['content'], properties: { content: { type: 'string', minLength: 1, maxLength: MAX_MESSAGE_CONTENT_LENGTH } } },
      response: { 200: { type: 'object', properties: { ok: { type: 'boolean' }, event: openObject } } },
    },
  }, async (request) => {
    const { accountId, groupId } = request.params;
    const { content } = request.body;
    rootLogger.info({ accountId, groupId, len: content.length }, 'v1 message send');
    const event = await sendGroupTextMessage(context, accountId, groupId, content);
    broadcast(event);
    return { ok: true, event };
  });

  // ── Analytics ──────────────────────────────────────────────────────────────
  app.get('/api/v1/analytics/stats', {
    schema: {
      operationId: 'getPlatformStats',
      tags: ['analytics'], summary: 'Aggregate platform stats',
      description: 'Returns global archive totals across every monitored account; this operation accepts no filters.',
      querystring: { type: 'object', additionalProperties: false, properties: {} },
      response: {
        200: {
          type: 'object', additionalProperties: false,
          required: ['trackedGroups', 'totalMessages', 'scrapedUsers', 'totalMembers'],
          properties: {
            trackedGroups: { type: 'integer' }, totalMessages: { type: 'integer' },
            scrapedUsers: { type: 'integer' }, totalMembers: { type: 'integer' },
          },
        },
      },
    },
  }, async () => db.messages.getAdminStats());

  app.get<{ Querystring: UserMessageStatsQuery }>('/api/v1/analytics/user-messages', {
    schema: {
      operationId: 'listUserMessageStats',
      tags: ['analytics'], summary: 'Per-user message counts',
      description: 'Returns one deterministic page ordered by message count descending.',
      querystring: {
        type: 'object', additionalProperties: false, required: ['accountId'],
        properties: {
          accountId: accountIdSchema,
          groupId: groupIdSchema,
          limit: {
            type: 'integer', minimum: 1, maximum: 500, default: 100,
            description: 'Maximum user-count rows in this page.',
          },
          offset: offsetSchema,
        },
      },
      response: {
        200: {
          type: 'object', additionalProperties: false, required: ['users', 'nextOffset'],
          properties: {
            users: { type: 'array', items: userMessageStatSchema },
            nextOffset: { anyOf: [{ type: 'integer' }, { type: 'null' }] },
          },
        },
      },
    },
  }, async (request) => {
    const { accountId, groupId, limit: pageSize = 100, offset: pageOffset = 0 } = request.query;
    const rows = await db.messages.getUserMessageStats(accountId, groupId, {
      limit: pageSize + 1,
      offset: pageOffset,
    });
    const users = rows.slice(0, pageSize);
    return { users, nextOffset: rows.length > pageSize ? pageOffset + users.length : null };
  });

  app.get<{ Querystring: KeywordStatsQuery }>('/api/v1/analytics/keyword-stats', {
    schema: {
      operationId: 'getKeywordStats',
      tags: ['keywords'], summary: 'Keyword hit counts over time',
      description: 'Counts literal, case-sensitive keyword matches in chronological calendar buckets.',
      querystring: {
        type: 'object', additionalProperties: false, required: ['keyword'],
        properties: {
          keyword: {
            type: 'string', minLength: 1, maxLength: 500,
            pattern: NO_CONTROL_CHARACTERS_PATTERN,
            description: 'Non-blank literal keyword to count; this is not a regular expression.',
          },
          period: periodSchema,
          accountId: accountIdSchema,
          groupId: groupIdSchema,
        },
      },
      response: { 200: arrayEnvelopeSchema('buckets', timeBucketSchema), 400: errorObject },
    },
  }, async (request, reply) => {
    const { keyword, period, accountId, groupId } = request.query;
    const scopeError = accountGroupScopeError(accountId, groupId);
    if (scopeError) {
      reply.code(400);
      return scopeError;
    }
    const normalizedKeyword = keyword?.trim() ?? '';
    if (!normalizedKeyword) {
      reply.code(400);
      return apiError('INVALID_KEYWORD', 'keyword must contain at least one non-whitespace character');
    }
    const p = parsePeriod(period);
    return { buckets: await db.keywords.getKeywordTimeSeries(
      normalizedKeyword, p, accountId, groupId, context.config.timezone,
    ) };
  });

  app.get<{ Querystring: WordCloudRequestQuery }>('/api/v1/analytics/wordcloud', {
    // Let the handler turn required-field validation into the stable API error
    // envelope instead of Fastify's framework-specific validation response.
    attachValidation: true,
    schema: {
      operationId: 'getWordCloud',
      tags: ['analytics'], summary: 'Top words in a group',
      description: 'Returns frequency results plus explicit sample-size and truncation metadata.',
      querystring: {
        type: 'object', additionalProperties: false,
        required: ['accountId', 'groupId'],
        properties: {
          accountId: accountIdSchema,
          groupId: groupIdSchema,
          senderUid: userIdSchema,
          from: fromDaySchema,
          to: toDaySchema,
          limit: {
            type: 'integer', minimum: 1, maximum: 200, default: 100,
            description: 'Maximum number of distinct words returned after frequency ranking.',
          },
        },
      },
      response: {
        200: {
          type: 'object', additionalProperties: false,
          required: ['words', 'sampleSize', 'sampleLimit', 'truncated'],
          properties: {
            words: { type: 'array', items: wordEntrySchema },
            sampleSize: { type: 'integer' }, sampleLimit: { type: 'integer' }, truncated: { type: 'boolean' },
          },
        },
        400: errorObject,
      },
    },
  }, async (request, reply) => {
    const { accountId, groupId, senderUid, from, to, limit = 100 } = request.query;
    const scopeError = accountGroupScopeError(accountId, groupId);
    if (scopeError) {
      reply.code(400);
      return scopeError;
    }
    if (!accountId || !groupId) {
      reply.code(400);
      return apiError('ACCOUNT_GROUP_REQUIRED', 'accountId and groupId are required');
    }
    if (request.validationError) {
      reply.code(400);
      return apiError('INVALID_REQUEST', request.validationError.message);
    }
    const range = parseDayRange(from, to, context.config.timezone);
    if (!range.ok) {
      reply.code(400);
      return apiError(range.code, range.error);
    }
    return buildWordCloudResult(db, {
      accountId, groupId, senderUid,
      fromTs: range.fromTs, toTs: range.toTs,
      limit,
    });
  });

  app.get<{ Querystring: MessageExportQuery }>('/api/v1/analytics/export', {
    schema: {
      hide: true,
      operationId: 'exportMessages',
      tags: ['analytics'], summary: 'Export messages as CSV or XLSX',
      querystring: {
        type: 'object', additionalProperties: false, required: ['accountId', 'groupId'],
        properties: {
          accountId: nonBlankIdentifierSchema, groupId: nonBlankIdentifierSchema,
          senderUid: nonBlankIdentifierSchema,
          from: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
          to: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
          format: { type: 'string', enum: ['csv', 'xlsx', 'json'] },
          limit: { type: 'integer', minimum: 1, maximum: 100000 },
        },
      },
      response: { 400: errorObject },
    },
  }, async (request, reply) => {
    const { accountId, groupId, senderUid, from, to, format = 'csv', limit } = request.query;
    const range = parseDayRange(from, to, context.config.timezone);
    if (!range.ok) return reply.code(400).send(apiError(range.code, range.error));
    const exported = await db.messages.exportMessagesResult({
      accountId, groupId, senderUid, from: range.fromTs, to: range.toTs, limit,
    });
    return sendMessageExport(
      reply, exported, format, exportFilenameBase(groupId, from, to), context.config.timezone,
    );
  });

  // ── Onboarding (documented mirror of /api/admin/onboarding) ─────────────────
  app.post<{ Body: StartOnboardingBody }>('/api/v1/onboarding', {
    schema: {
      hide: true,
      operationId: 'startOnboarding',
      tags: ['onboarding'], summary: 'Start a browser-login onboarding session',
      body: {
        type: 'object', required: ['mode'],
        properties: { mode: { type: 'string', enum: ['qr', 'sms'] }, label: { type: 'string' }, phone: { type: 'string', pattern: '^\\d{6,20}$' } },
      },
      response: { 200: { type: 'object', properties: { session: openObject } }, 400: errorObject },
    },
  }, async (request, reply) => {
    const { mode, label, phone } = request.body;
    if (mode === 'sms' && !phone) { reply.code(400); return apiError('PHONE_REQUIRED', 'phone is required for SMS onboarding'); }
    return { session: await db.onboarding.createSession({ mode, label, phone }) };
  });

  app.get<{ Params: OnboardingIdParams }>('/api/v1/onboarding/:id', {
    schema: {
      hide: true,
      operationId: 'getOnboarding',
      tags: ['onboarding'], summary: 'Poll an onboarding session',
      params: onboardingIdParamsSchema,
      response: { 200: { type: 'object', properties: { session: openObject } }, 404: errorObject },
    },
  }, async (request, reply) => {
    const session = await db.onboarding.getSession(request.params.id);
    if (!session) { reply.code(404); return apiError('ONBOARDING_NOT_FOUND', 'session not found'); }
    return { session };
  });

  app.post<{ Params: OnboardingIdParams }>('/api/v1/onboarding/:id/resend-code', {
    schema: {
      hide: true,
      operationId: 'resendOnboardingCode',
      tags: ['onboarding'], summary: 'Request another SMS onboarding code',
      params: onboardingIdParamsSchema,
      response: { 200: { type: 'object', properties: { session: openObject } }, 409: errorObject },
    },
  }, async (request, reply) => {
    const session = await db.onboarding.requestSmsResend(request.params.id);
    if (!session) { reply.code(409); return apiError('ONBOARDING_NOT_AWAITING_CODE', 'SMS code can only be resent while the session is awaiting a code'); }
    return { session };
  });

  app.post<{ Params: OnboardingIdParams; Body: unknown }>('/api/v1/onboarding/:id/verification-action', {
    schema: {
      hide: true,
      operationId: 'submitOnboardingVerification',
      tags: ['onboarding'], summary: 'Submit an operator click/drag for a manual verification challenge',
      params: onboardingIdParamsSchema,
      body: { type: 'object', required: ['type'], additionalProperties: true },
      response: { 200: { type: 'object', properties: { session: openObject } }, 400: errorObject, 404: errorObject, 409: errorObject },
    },
  }, async (request, reply) => {
    const { id } = request.params;
    const action = parseVerificationAction(request.body);
    if (!action) { reply.code(400); return apiError('INVALID_VERIFICATION_ACTION', 'invalid verification action'); }
    const existing = await db.onboarding.getSession(id);
    if (!existing) { reply.code(404); return apiError('ONBOARDING_NOT_FOUND', 'session not found'); }
    if (existing.status !== 'awaiting_verification') {
      reply.code(409);
      return apiError('ONBOARDING_NOT_AWAITING_VERIFICATION', 'verification action can only be submitted while awaiting verification');
    }
    const session = await db.onboarding.setVerificationAction(id, JSON.stringify(action));
    return { session: session ?? existing };
  });
}
