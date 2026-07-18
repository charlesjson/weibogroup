import type { FastifyInstance } from 'fastify';
import { MAX_MESSAGE_CONTENT_LENGTH, type RealtimeEvent } from '../../types.js';
import { rootLogger } from '../../logger.js';
import { buildWordCloudResult } from '../../services/wordcloud.js';
import type { MessagePageCursor, MessagePageQuery } from '../../db/types.js';
import type { ViewerContext } from '../context.js';
import {
  compactMessages, parseDayRange, withActiveFlag,
} from '../services/common.js';
import { exportFilenameBase, sendMessageExport, type ExportFormat } from '../services/export.js';
import { sendGroupTextMessage } from '../services/weibo/client.js';
import {
  accountSchema,
  apiErrorSchema,
  arrayEnvelopeSchema,
  groupSchema,
  messagePageSchema,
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
const nonBlankIdentifierSchema = {
  type: 'string' as const, minLength: 1, maxLength: 512, pattern: '\\S',
};
const PG_INTEGER_MIN = -2_147_483_648;
const PG_INTEGER_MAX = 2_147_483_647;

const messageQueryProperties = {
  accountId: nonBlankIdentifierSchema,
  groupId: nonBlankIdentifierSchema,
  senderUid: nonBlankIdentifierSchema,
  q: { type: 'string' as const, minLength: 1, maxLength: 500, description: 'Non-blank full-text search over content and sender; supports from:<sender>' },
  from: { type: 'string' as const, pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: 'Inclusive valid calendar day in the configured application timezone (YYYY-MM-DD)' },
  to: { type: 'string' as const, pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: 'Inclusive valid calendar day in the configured application timezone (YYYY-MM-DD)' },
  limit: { type: 'integer' as const, minimum: 1, maximum: 1000, default: 100, description: 'Page size' },
  cursor: { type: 'string' as const, minLength: 1, maxLength: 4096, pattern: '\\S', description: 'Opaque cursor returned as nextCursor' },
  order: { type: 'string' as const, enum: ['asc', 'desc'], description: 'Sort order; desc returns newest first' },
  raw: { type: 'string' as const, enum: ['0', '1'], description: 'Include raw_json when 1' },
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
  raw?: '0' | '1';
}

interface AccountGroupParams {
  accountId: string;
  groupId: string;
}

interface PaginationQuery {
  limit?: number;
  offset?: number;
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

function parsePeriod(value: string | undefined): Period {
  return value === 'weekly' || value === 'monthly' ? value : 'daily';
}

function textField(row: Record<string, unknown>, key: string): string | undefined {
  const value = row[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function messageCursorFilterKey(query: MessagePageQuery): string {
  return JSON.stringify([
    query.accountId ?? null,
    query.groupId ?? null,
    query.senderUid ?? null,
    query.search ?? null,
    query.fromTs ?? null,
    query.toTs ?? null,
    query.order ?? 'desc',
  ]);
}

function encodeMessageCursor(cursor: MessagePageCursor | undefined, query: MessagePageQuery): string | null {
  if (!cursor) return null;
  return Buffer.from(JSON.stringify({ version: 1, position: cursor, filterKey: messageCursorFilterKey(query) }), 'utf8')
    .toString('base64url');
}

function decodeMessageCursor(cursor: string | undefined, expectedFilterKey: string): MessagePageCursor | undefined {
  if (!cursor) return undefined;
  const decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as Record<string, unknown>;
  const position = decoded.position;
  if (
    decoded.version !== 1
    || decoded.filterKey !== expectedFilterKey
    || typeof position !== 'object'
    || position === null
    || Array.isArray(position)
  ) {
    throw new Error('invalid cursor');
  }
  const fields = position as Record<string, unknown>;
  const messageTime = fields.messageTime;
  const messageId = typeof fields.messageId === 'string' ? fields.messageId : '';
  const accountId = typeof fields.accountId === 'string' ? fields.accountId : '';
  const groupId = typeof fields.groupId === 'string' ? fields.groupId : '';
  if (
    typeof messageTime !== 'number'
    || !Number.isInteger(messageTime)
    || messageTime < PG_INTEGER_MIN
    || messageTime > PG_INTEGER_MAX
    || !messageId
    || !accountId
    || !groupId
  ) {
    throw new Error('invalid cursor');
  }
  return { messageTime, messageId, accountId, groupId };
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
  const pageQuery: MessagePageQuery = {
    accountId: query.accountId || undefined,
    groupId: query.groupId || undefined,
    senderUid: query.senderUid || undefined,
    search: query.q || undefined,
    fromTs: range.fromTs,
    toTs: range.toTs,
    limit: query.limit ?? defaultLimit,
    order,
  };
  pageQuery.cursor = decodeMessageCursor(query.cursor, messageCursorFilterKey(pageQuery));
  return {
    pageQuery,
    raw: query.raw === '1',
  };
}

function normalizeVerificationAction(input: unknown): Record<string, unknown> | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const body = input as Record<string, unknown>;
  const type = body.type;
  if (type === 'refresh') return { type };
  if (type === 'click') {
    const xRatio = Number(body.xRatio);
    const yRatio = Number(body.yRatio);
    if (!Number.isFinite(xRatio) || !Number.isFinite(yRatio)) return undefined;
    if (xRatio < 0 || xRatio > 1 || yRatio < 0 || yRatio > 1) return undefined;
    return { type, xRatio, yRatio };
  }
  if (type === 'drag') {
    const rawPoints: unknown[] = Array.isArray(body.points) ? body.points.slice(0, 80) : [];
    const points = rawPoints.map((point) => {
      if (!point || typeof point !== 'object') return undefined;
      const p = point as Record<string, unknown>;
      const xRatio = Number(p.xRatio);
      const yRatio = Number(p.yRatio);
      if (!Number.isFinite(xRatio) || !Number.isFinite(yRatio)) return undefined;
      return {
        xRatio: Math.max(0, Math.min(1, xRatio)),
        yRatio: Math.max(0, Math.min(1, yRatio)),
      };
    }).filter((point): point is { xRatio: number; yRatio: number } => !!point);
    if (points.length < 2) return undefined;
    return { type, points };
  }
  return undefined;
}

/**
 * Add crawl-health fields to group rows so query clients can decide whether a
 * group is complete enough for summarization before fetching messages.
 */
async function listGroupsWithCrawlHealth(context: ViewerContext, accountId?: string): Promise<Array<Record<string, unknown>>> {
  const [rows, gapCounts] = await Promise.all([
    context.db.groups.listGroups(accountId),
    context.db.groups.getOpenGapCounts(accountId),
  ]);
  const nowEpoch = await context.db.groups.currentEpoch();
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
  app.get('/api/v1/accounts', {
    schema: {
      operationId: 'listAccounts',
      tags: ['accounts'],
      summary: 'List monitored accounts',
      description: 'Returns account identifiers and aggregate group/message counts.',
      querystring: { type: 'object', additionalProperties: false },
      response: { 200: arrayEnvelopeSchema('accounts', accountSchema) },
    },
  }, async () => ({
    accounts: (await db.accounts.listAccounts()).map((account) => ({
      ...account,
      enabled: account.enabled !== 0,
    })),
  }));

  app.get<{ Querystring: Pick<UserListQuery, 'accountId'> }>('/api/v1/groups', {
    schema: {
      operationId: 'listGroups',
      tags: ['accounts'], summary: 'List groups with message coverage and crawl gap status',
      description: 'Use hasOpenGap/openGapCount before treating a group as complete for summarization.',
      querystring: {
        type: 'object', additionalProperties: false,
        properties: { accountId: { ...nonBlankIdentifierSchema, description: 'Optional account scope' } },
      },
      response: { 200: arrayEnvelopeSchema('groups', groupSchema) },
    },
  }, async (request) => {
    const { accountId } = request.query;
    return { groups: await listGroupsWithCrawlHealth(context, accountId) };
  });

  app.get<{ Params: AccountGroupParams; Querystring: PaginationQuery }>('/api/v1/accounts/:accountId/groups/:groupId/members', {
    schema: {
      operationId: 'listGroupMembers',
      tags: ['users'], summary: 'List a group\'s members',
      params: {
        type: 'object', additionalProperties: false, required: ['accountId', 'groupId'],
        properties: { accountId: nonBlankIdentifierSchema, groupId: nonBlankIdentifierSchema },
      },
      querystring: {
        type: 'object', additionalProperties: false,
        properties: {
          limit: { type: 'integer', minimum: 1, maximum: 2000, default: 200 },
          offset: { type: 'integer', minimum: 0, default: 0 },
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
    const aid = decodeURIComponent(accountId);
    const gid = decodeURIComponent(groupId);
    const members = await db.users.listUserProfiles({ accountId: aid, groupId: gid, limit, offset });
    const total = await db.users.getGroupMemberCount(aid, gid);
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
          accountId: nonBlankIdentifierSchema,
          groupId: { ...nonBlankIdentifierSchema, description: 'Requires accountId because group IDs are account-scoped' },
          limit: { type: 'integer', minimum: 1, maximum: 2000, default: 200 },
          offset: { type: 'integer', minimum: 0, default: 0 },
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

  app.get<{ Params: { uid: string } }>('/api/v1/users/:uid', {
    schema: {
      operationId: 'getUserProfile',
      tags: ['users'], summary: 'Get one scraped user profile',
      params: {
        type: 'object', additionalProperties: false, required: ['uid'],
        properties: { uid: nonBlankIdentifierSchema },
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
    const profile = await db.users.getUserProfile(decodeURIComponent(uid));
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
      description: 'Reuse the same filters and order with nextCursor. Dates use the configured application timezone.',
      querystring: { type: 'object', additionalProperties: false, properties: messageQueryProperties },
      response: { 200: messagePageSchema, 400: errorObject },
    },
  }, async (request, reply) => {
    const query = request.query;
    if (query.q !== undefined && !query.q.trim()) {
      reply.code(400);
      return apiError('INVALID_SEARCH', 'q must contain at least one non-whitespace character');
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
    const page = await db.messages.listMessagesPage(parsed.pageQuery);
    return {
      messages: compactMessages(page.messages, parsed.raw),
      nextCursor: encodeMessageCursor(page.nextCursor, parsed.pageQuery),
    };
  });

  app.get<{ Querystring: MessageContextQuery }>('/api/v1/messages/context', {
    schema: {
      operationId: 'getMessageContext',
      tags: ['messages'], summary: 'Fetch messages around a target message',
      querystring: {
        type: 'object', additionalProperties: false, required: ['accountId', 'groupId', 'messageId'],
        properties: {
          accountId: nonBlankIdentifierSchema, groupId: nonBlankIdentifierSchema,
          messageId: nonBlankIdentifierSchema,
          before: { type: 'integer', minimum: 0, maximum: 200, default: 30 },
          after: { type: 'integer', minimum: 0, maximum: 200, default: 30 },
          raw: { type: 'string', enum: ['0', '1'] },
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
          accountId: nonBlankIdentifierSchema, groupId: nonBlankIdentifierSchema,
          limit: { type: 'integer', minimum: 1, maximum: 200, default: 80 },
          beforeMessageId: { ...nonBlankIdentifierSchema, description: 'Return older messages; mutually exclusive with afterMessageId' },
          afterMessageId: { ...nonBlankIdentifierSchema, description: 'Return newer messages; mutually exclusive with beforeMessageId' },
          senderUid: nonBlankIdentifierSchema,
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
      querystring: {
        type: 'object', additionalProperties: false, required: ['accountId', 'groupId', 'from', 'to'],
        properties: {
          accountId: nonBlankIdentifierSchema, groupId: nonBlankIdentifierSchema,
          from: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: 'Inclusive valid calendar day in the configured application timezone (YYYY-MM-DD)' },
          to: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: 'Inclusive valid calendar day in the configured application timezone (YYYY-MM-DD)' },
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
      querystring: {
        type: 'object', additionalProperties: false,
        properties: {
          period: { type: 'string', enum: ['daily', 'weekly', 'monthly'] },
          accountId: nonBlankIdentifierSchema, groupId: nonBlankIdentifierSchema, senderUid: nonBlankIdentifierSchema,
          q: { type: 'string', minLength: 1, maxLength: 500, description: 'Non-blank full-text search over content and sender' },
          from: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
          to: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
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

  app.post('/api/v1/accounts/:accountId/groups/:groupId/messages', {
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
    const { accountId, groupId } = request.params as Record<string, string>;
    const { content } = request.body as Record<string, string>;
    const aid = decodeURIComponent(accountId);
    const gid = decodeURIComponent(groupId);
    rootLogger.info({ accountId: aid, groupId: gid, len: content.length }, 'v1 message send');
    const event = await sendGroupTextMessage(context, aid, gid, content);
    broadcast(event);
    return { ok: true, event };
  });

  // ── Analytics ──────────────────────────────────────────────────────────────
  app.get('/api/v1/analytics/stats', {
    schema: {
      operationId: 'getPlatformStats',
      tags: ['analytics'], summary: 'Aggregate platform stats',
      querystring: { type: 'object', additionalProperties: false },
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
          accountId: nonBlankIdentifierSchema, groupId: nonBlankIdentifierSchema,
          limit: { type: 'integer', minimum: 1, maximum: 500, default: 100 },
          offset: { type: 'integer', minimum: 0, default: 0 },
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
      querystring: {
        type: 'object', additionalProperties: false, required: ['keyword'],
        properties: {
          keyword: { type: 'string', minLength: 1, maxLength: 500, description: 'Non-blank literal keyword' },
          period: { type: 'string', enum: ['daily', 'weekly', 'monthly'], default: 'daily' },
          accountId: nonBlankIdentifierSchema, groupId: nonBlankIdentifierSchema,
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
          accountId: nonBlankIdentifierSchema, groupId: nonBlankIdentifierSchema, senderUid: nonBlankIdentifierSchema,
          from: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
          to: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
          limit: { type: 'integer', minimum: 1, maximum: 200, default: 100 },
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
  app.post('/api/v1/onboarding', {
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
    const { mode, label, phone } = request.body as { mode: 'qr' | 'sms'; label?: string; phone?: string };
    if (mode === 'sms' && !phone) { reply.code(400); return apiError('PHONE_REQUIRED', 'phone is required for SMS onboarding'); }
    return { session: await db.onboarding.createSession({ mode, label, phone }) };
  });

  app.get('/api/v1/onboarding/:id', {
    schema: {
      hide: true,
      operationId: 'getOnboarding',
      tags: ['onboarding'], summary: 'Poll an onboarding session',
      params: { type: 'object', required: ['id'], properties: { id: { type: 'string', pattern: '^\\d+$' } } },
      response: { 200: { type: 'object', properties: { session: openObject } }, 404: errorObject },
    },
  }, async (request, reply) => {
    const session = await db.onboarding.getSession(Number((request.params as { id: string }).id));
    if (!session) { reply.code(404); return apiError('ONBOARDING_NOT_FOUND', 'session not found'); }
    return { session };
  });

  app.post('/api/v1/onboarding/:id/resend-code', {
    schema: {
      hide: true,
      operationId: 'resendOnboardingCode',
      tags: ['onboarding'], summary: 'Request another SMS onboarding code',
      params: { type: 'object', required: ['id'], properties: { id: { type: 'string', pattern: '^\\d+$' } } },
      response: { 200: { type: 'object', properties: { session: openObject } }, 409: errorObject },
    },
  }, async (request, reply) => {
    const session = await db.onboarding.requestSmsResend(Number((request.params as { id: string }).id));
    if (!session) { reply.code(409); return apiError('ONBOARDING_NOT_AWAITING_CODE', 'SMS code can only be resent while the session is awaiting a code'); }
    return { session };
  });

  app.post('/api/v1/onboarding/:id/verification-action', {
    schema: {
      hide: true,
      operationId: 'submitOnboardingVerification',
      tags: ['onboarding'], summary: 'Submit an operator click/drag for a manual verification challenge',
      params: { type: 'object', required: ['id'], properties: { id: { type: 'string', pattern: '^\\d+$' } } },
      body: { type: 'object', required: ['type'], additionalProperties: true },
      response: { 200: { type: 'object', properties: { session: openObject } }, 400: errorObject, 404: errorObject, 409: errorObject },
    },
  }, async (request, reply) => {
    const id = Number((request.params as { id: string }).id);
    const action = normalizeVerificationAction(request.body);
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
