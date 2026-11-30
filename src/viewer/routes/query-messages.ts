import type { FastifyInstance } from 'fastify';
import type { MessagePageQuery, MessageSearchMode } from '../../db/types.js';
import { parseSearchQuery, SearchQuerySyntaxError } from '../../db/utils.js';
import { rootLogger } from '../../logger.js';
import {
  InvalidSemanticCursorError,
  SemanticSearchUnavailableError,
  type SearchMessagesResult,
} from '../../semantic-search/service.js';
import type { ViewerContext } from '../context.js';
import { createApiError, registerContractRoute, type ApiErrorBody } from '../contracts/common.js';
import {
  findFirstMessageInRangeContract,
  getAssetsBatchContract,
  getMessageContextContract,
  getMessagesBatchContract,
  getMessageTimelineContract,
  getMessageWindowContract,
  resolveQueryRouteContract,
  searchMessagesContract,
  type AssetBatchBody,
  type MessageBatchBody,
  type MessageContextQuery,
  type MessageJumpQuery,
  type MessageListQuery,
  type MessageTimelineQuery,
  type MessageWindowQuery,
  type QueryRouteBoundary,
} from '../contracts/v1/routes.js';
import {
  compactMessages,
  parseAccountGroupScope,
  parseDayRange,
  parseTimeBucketPeriod,
} from '../services/common.js';
import {
  createMessageCursorScope,
  decodeMessageCursor,
  encodeMessageCursor,
  type MessageCursorScope,
} from '../services/cursors.js';
import { presentSearchRows } from '../services/search-presentation.js';
import { requirePrincipal } from '../user-auth.js';

/** Validate both search surfaces consistently; never log the search text itself. */
function validateExpressionSearch(
  endpoint: 'messages' | 'timeline',
  rawQuery: string | undefined,
): ReturnType<typeof createApiError> | undefined {
  const reject = (reason: 'blank' | 'syntax', message: string): ApiErrorBody => {
    rootLogger.warn({ endpoint, queryLength: rawQuery?.length ?? 0, reason }, 'search query rejected');
    return createApiError('INVALID_SEARCH', message);
  };
  if (rawQuery !== undefined && !rawQuery.trim()) {
    return reject('blank', 'q must contain at least one non-whitespace character');
  }
  if (rawQuery?.trim()) {
    try {
      parseSearchQuery(rawQuery);
    } catch (error: unknown) {
      if (error instanceof SearchQuerySyntaxError) return reject('syntax', error.message);
      throw error;
    }
  }
  return undefined;
}

function parseMessagePageQuery(
  query: MessageListQuery,
  range: { fromTs?: number; toTs?: number },
  defaultLimit = 100,
): { pageQuery: MessagePageQuery; raw: boolean; cursorScope: MessageCursorScope } {
  const order: 'asc' | 'desc' = query.order === 'asc' ? 'asc' : 'desc';
  const sort: 'time' | 'relevance' = query.sort === 'relevance' ? 'relevance' : 'time';
  const searchMode: MessageSearchMode =
    query.searchMode === 'semantic' || query.searchMode === 'hybrid' ? query.searchMode : 'lexical';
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
  const cursorScope: MessageCursorScope = createMessageCursorScope(
    pageQuery,
    query.from ?? null,
    query.to ?? null,
    range.fromTs ?? null,
    range.toTs ?? null,
  );
  pageQuery.cursor = decodeMessageCursor(query.cursor, cursorScope);
  return {
    pageQuery,
    raw: query.raw === '1',
    cursorScope,
  };
}

export function registerMessagesQueryRoutes(
  app: FastifyInstance,
  context: ViewerContext,
  boundary: QueryRouteBoundary,
): void {
  const db: typeof context.db = context.db;
  registerContractRoute<{ Querystring: MessageListQuery }>(
    app,
    resolveQueryRouteContract(boundary, searchMessagesContract),
    {},
    async (request, reply) => {
      const query: MessageListQuery = request.query;
      const searchError: ReturnType<typeof validateExpressionSearch> = validateExpressionSearch(
        'messages',
        query.q,
      );
      if (searchError) return reply.code(400).send(searchError);
      if (query.sort === 'relevance' && query.q === undefined) {
        reply.code(400);
        return createApiError('SEARCH_QUERY_REQUIRED', 'q is required when sort is relevance');
      }
      if (query.sort === 'relevance' && query.order === 'asc') {
        reply.code(400);
        return createApiError(
          'INVALID_SEARCH_ORDER',
          'relevance sorting only supports descending score order',
        );
      }
      if (query.searchMode !== undefined && query.searchMode !== 'lexical' && query.sort !== 'relevance') {
        reply.code(400);
        return createApiError(
          'SEARCH_MODE_REQUIRES_RELEVANCE',
          'semantic and hybrid searchMode require sort=relevance',
        );
      }
      if (query.searchMode !== undefined && query.searchMode !== 'lexical' && query.q === undefined) {
        reply.code(400);
        return createApiError('SEARCH_QUERY_REQUIRED', 'q is required for semantic and hybrid searchMode');
      }
      const scope: ReturnType<typeof parseAccountGroupScope> = parseAccountGroupScope(
        query.accountId,
        query.groupId,
      );
      if (!scope.ok) {
        reply.code(400);
        return createApiError(scope.code, scope.error);
      }
      const range: ReturnType<typeof parseDayRange> = parseDayRange(
        query.from,
        query.to,
        context.config.timezone,
      );
      if (!range.ok) {
        reply.code(400);
        return createApiError(range.code, range.error);
      }
      let parsed: { pageQuery: MessagePageQuery; raw: boolean; cursorScope: MessageCursorScope };
      try {
        parsed = parseMessagePageQuery(query, range);
      } catch {
        rootLogger.warn({ endpoint: 'messages', reason: 'invalid_cursor' }, 'message search cursor rejected');
        reply.code(400);
        return createApiError('INVALID_CURSOR', 'cursor is not a valid message-page cursor');
      }
      parsed.pageQuery.ownerUserId = requirePrincipal(request).userId;
      let result: SearchMessagesResult;
      try {
        result = await context.semanticSearch.searchMessages(
          parsed.pageQuery,
          parsed.pageQuery.searchMode ?? 'lexical',
        );
      } catch (error: unknown) {
        if (error instanceof InvalidSemanticCursorError) {
          rootLogger.warn(
            {
              endpoint: 'messages',
              requestedMode: parsed.pageQuery.searchMode ?? 'lexical',
              reason: 'invalid_cursor',
            },
            'semantic search cursor rejected',
          );
          reply.code(400);
          return createApiError('INVALID_CURSOR', error.message);
        }
        if (error instanceof SemanticSearchUnavailableError) {
          rootLogger.warn(
            {
              endpoint: 'messages',
              requestedMode: parsed.pageQuery.searchMode ?? 'lexical',
              reason: 'unavailable',
            },
            'semantic search unavailable',
          );
          reply.code(503);
          return createApiError(
            'SEMANTIC_SEARCH_UNAVAILABLE',
            'Semantic search is temporarily unavailable; retry this cursor later',
          );
        }
        throw error;
      }
      const messages: Record<string, unknown>[] = compactMessages(
        presentSearchRows(result.page.messages, parsed.pageQuery.search, query.includeSearchMetadata),
        parsed.raw,
      );
      const nextCursor: string | null = encodeMessageCursor(result.page.nextCursor, parsed.cursorScope);
      const searchTruncated: boolean = result.execution?.candidateSetTruncated === true;
      return {
        messages,
        nextCursor,
        search: result.execution,
        pagination: {
          complete: nextCursor === null && !searchTruncated,
          pagesFetched: 1,
          returnedMessageCount: messages.length,
          truncated: searchTruncated,
        },
      };
    },
  );

  registerContractRoute<{ Body: MessageBatchBody }>(
    app,
    resolveQueryRouteContract(boundary, getMessagesBatchContract),
    {
      config: { apiTokenScope: 'api:read' },
    },
    async (request) => {
      const messages: Record<string, unknown>[] = await db.messages.getMessagesByKeys(
        request.body.keys,
        requirePrincipal(request).userId,
      );
      const found: Set<string> = new Set(
        messages.map(
          (message) =>
            `${String(message.accountId)}\0${String(message.groupId)}\0${String(message.messageId)}`,
        ),
      );
      return {
        messages: compactMessages(messages, request.body.raw === true),
        missing: request.body.keys.filter(
          (key) => !found.has(`${key.accountId}\0${key.groupId}\0${key.messageId}`),
        ),
      };
    },
  );

  registerContractRoute<{ Body: AssetBatchBody }>(
    app,
    resolveQueryRouteContract(boundary, getAssetsBatchContract),
    {
      config: { apiTokenScope: 'api:read' },
    },
    async (request) => {
      const assets: Record<string, unknown>[] = await db.messages.getAssetsByKeys(
        request.body.keys,
        requirePrincipal(request).userId,
      );
      const found: Set<string> = new Set(
        assets.map(
          (asset) =>
            `${String(asset.accountId)}\0${String(asset.groupId)}\0${String(asset.messageId)}` +
            `\0${String(asset.assetType)}\0${String(asset.assetKey)}`,
        ),
      );
      return {
        assets,
        missing: request.body.keys.filter(
          (key) =>
            !found.has(
              `${key.accountId}\0${key.groupId}\0${key.messageId}\0${key.assetType}\0${key.assetKey}`,
            ),
        ),
      };
    },
  );

  registerContractRoute<{ Querystring: MessageContextQuery }>(
    app,
    resolveQueryRouteContract(boundary, getMessageContextContract),
    {},
    async (request, reply) => {
      const {
        accountId,
        groupId,
        messageId,
        before = 30,
        after = 30,
        raw,
      }: MessageContextQuery = request.query;
      const messages: Record<string, unknown>[] = await db.messages.messageContext({
        accountId,
        groupId,
        messageId,
        before,
        after,
        ownerUserId: requirePrincipal(request).userId,
      });
      if (messages.length === 0) {
        reply.code(404);
        return createApiError('MESSAGE_NOT_FOUND', 'target message was not found');
      }
      return {
        messages: compactMessages(messages, raw === '1'),
        targetMessageId: messageId,
      };
    },
  );

  registerContractRoute<{ Querystring: MessageWindowQuery }>(
    app,
    resolveQueryRouteContract(boundary, getMessageWindowContract),
    {},
    async (request, reply) => {
      const {
        accountId,
        groupId,
        limit = 80,
        beforeMessageId,
        afterMessageId,
        afterMessageTime,
        senderUid,
      }: MessageWindowQuery = request.query;
      if (afterMessageTime !== undefined && !afterMessageId) {
        return reply
          .code(400)
          .send(createApiError('INVALID_CURSOR', 'afterMessageTime requires afterMessageId'));
      }
      if (beforeMessageId && afterMessageId) {
        reply.code(400);
        return createApiError(
          'AMBIGUOUS_CURSOR',
          'beforeMessageId and afterMessageId are mutually exclusive',
        );
      }
      return {
        messages: compactMessages(
          await db.messages.messageWindow({
            accountId,
            groupId,
            limit,
            beforeMessageId,
            afterMessageId,
            afterMessageTime,
            senderUid,
            ownerUserId: requirePrincipal(request).userId,
          }),
        ),
      };
    },
  );

  registerContractRoute<{ Querystring: MessageJumpQuery }>(
    app,
    resolveQueryRouteContract(boundary, findFirstMessageInRangeContract),
    {},
    async (request, reply) => {
      const { accountId, groupId, from: fromDay, to: toDay }: MessageJumpQuery = request.query;
      const range: ReturnType<typeof parseDayRange> = parseDayRange(fromDay, toDay, context.config.timezone);
      if (!range.ok) {
        reply.code(400);
        return createApiError(range.code, range.error);
      }
      const messageId: string | undefined = await db.messages.findFirstMessageInRange(
        accountId,
        groupId,
        range.fromTs!,
        range.toTs!,
        requirePrincipal(request).userId,
      );
      return { messageId: messageId ?? null };
    },
  );

  registerContractRoute<{ Querystring: MessageTimelineQuery }>(
    app,
    resolveQueryRouteContract(boundary, getMessageTimelineContract),
    {},
    async (request, reply) => {
      const { period, accountId, groupId, senderUid, q, from, to }: MessageTimelineQuery = request.query;
      const searchError: ReturnType<typeof validateExpressionSearch> = validateExpressionSearch(
        'timeline',
        q,
      );
      if (searchError) return reply.code(400).send(searchError);
      const scope: ReturnType<typeof parseAccountGroupScope> = parseAccountGroupScope(accountId, groupId);
      if (!scope.ok) {
        reply.code(400);
        return createApiError(scope.code, scope.error);
      }
      const range: ReturnType<typeof parseDayRange> = parseDayRange(from, to, context.config.timezone);
      if (!range.ok) {
        reply.code(400);
        return createApiError(range.code, range.error);
      }
      const p: 'daily' | 'weekly' | 'monthly' = parseTimeBucketPeriod(period);
      return {
        buckets: await db.messages.getMessageTimeSeries(p, accountId, groupId, {
          senderUid,
          search: q,
          fromTs: range.fromTs,
          toTs: range.toTs,
          timezone: context.config.timezone,
          ownerUserId: requirePrincipal(request).userId,
        }),
      };
    },
  );
}
