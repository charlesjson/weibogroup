import type { FastifyInstance } from 'fastify';
import type { RealtimeEvent } from '../../types.js';
import { rootLogger } from '../../logger.js';
import { buildWordCloudResult } from '../../services/wordcloud.js';
import { requirePrincipal } from '../user-auth.js';
import type { MessagePageCursor, MessagePageQuery, MessageSearchMode } from '../../db/types.js';
import type { AccountListCursor } from '../../db/repo/accounts.js';
import type { GroupListCursor } from '../../db/repo/groups.js';
import type { ViewerContext } from '../context.js';
import {
  compactMessages, parseAccountGroupScope, parseDayRange, withActiveFlag,
} from '../services/common.js';
import {
  decodeAccountCursor,
  decodeGroupCursor,
  decodeMessageCursor,
  encodeAccountCursor,
  encodeGroupCursor,
  encodeMessageCursor,
  createMessageCursorScope,
  type MessageCursorScope,
} from '../services/cursors.js';
import { sendGroupImageMessage, sendGroupTextMessage, sendGroupVideoMessage, recallGroupMessage, uploadGroupImage, uploadGroupVideo } from '../services/weibo/client.js';
import { presentSearchRows } from '../services/search-presentation.js';
import { SearchQuerySyntaxError, parseSearchQuery } from '../../db/utils.js';

/** Max image payload for viewer image sends (base64-decoded bytes). */
const MAX_IMAGE_BYTES = 25 * 1024 * 1024;
const MAX_VIDEO_BYTES = 100 * 1024 * 1024;
const MAX_VIDEO_DURATION_SECONDS = 300;
import {
  InvalidSemanticCursorError,
  SemanticSearchUnavailableError,
  type SearchMessagesResult,
} from '../../semantic-search/service.js';
import { registerContractRoute } from '../contracts/common.js';
import {
  findFirstMessageInRangeContract,
  getAssetsBatchContract,
  getKeywordStatsContract,
  getMessageContextContract,
  getMessagesBatchContract,
  getMessageTimelineContract,
  getMessageWindowContract,
  getPlatformStatsContract,
  getUserProfileContract,
  getUsersBatchContract,
  getWordCloudContract,
  listAccountsContract,
  listGroupMembersContract,
  listGroupsContract,
  listUserMessageStatsContract,
  listUsersContract,
  searchMessagesContract,
  sendGroupImageContract,
  sendGroupMessageContract,
  sendGroupVideoContract,
  recallGroupMessageContract,
  resolveQueryRouteContract,
  type AccountGroupParams,
  type AssetBatchBody,
  type CursorPaginationQuery,
  type GroupListRequestQuery,
  type KeywordStatsQuery,
  type MessageBatchBody,
  type MessageContextQuery,
  type MessageJumpQuery,
  type MessageListQuery,
  type MessageTimelineQuery,
  type MessageWindowQuery,
  type MemberListQuery,
  type PaginationQuery,
  type Period,
  type QueryRouteBoundary,
  type SendGroupImageBody,
  type SendGroupMessageBody,
  type UserBatchBody,
  type UserListQuery,
  type UserMessageStatsQuery,
  type UserParams,
  type WordCloudRequestQuery,
} from '../contracts/v1/routes.js';

interface ApiErrorResponse {
  code: string;
  error: string;
}

const apiError = (code: string, error: string): ApiErrorResponse => ({ code, error });

/**
 * Record validation failures without persisting the query itself. Search
 * terms can contain personal or otherwise sensitive text, so diagnostics only
 * retain the endpoint, query length, and stable failure category.
 */
function logSearchValidationFailure(
  endpoint: 'messages' | 'timeline',
  rawQuery: string | undefined,
  reason: 'blank' | 'syntax',
): void {
  rootLogger.warn({
    endpoint,
    queryLength: rawQuery?.length ?? 0,
    reason,
  }, 'search query rejected');
}

function parsePeriod(value: string | undefined): Period {
  return value === 'weekly' || value === 'monthly' ? value : 'daily';
}

function textField(row: Record<string, unknown>, key: string): string | undefined {
  const value = row[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function parseMessagePageQuery(
  query: MessageListQuery,
  range: { fromTs?: number; toTs?: number },
  defaultLimit = 100,
): { pageQuery: MessagePageQuery; raw: boolean; cursorScope: MessageCursorScope } {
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
  const cursorScope = createMessageCursorScope(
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

/**
 * Add crawl-health fields to group rows so query clients can decide whether a
 * group is complete enough for summarization before fetching messages.
 */
async function addGroupCrawlHealth(
  context: ViewerContext,
  rows: Array<Record<string, unknown>>,
  accountId?: string,
  ownerUserId?: string,
): Promise<Array<Record<string, unknown>>> {
  const [gapCounts, nowEpoch] = await Promise.all([
    context.db.groups.getOpenGapCounts(accountId, ownerUserId),
    context.db.groups.currentEpoch(),
  ]);
  const openGapsByGroup: Map<string, number> = new Map<string, number>(
    gapCounts.map((gap) => [`${gap.accountId}\0${gap.groupId}`, gap.openGapCount]),
  );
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
export function registerQueryRoutes(
  app: FastifyInstance,
  context: ViewerContext,
  broadcast: (payload: RealtimeEvent | { type: 'ready' }) => void,
  boundary: QueryRouteBoundary,
): void {
  const db = context.db;
  // ── Accounts & groups ──────────────────────────────────────────────────────
  registerContractRoute<{ Querystring: CursorPaginationQuery }>(app, resolveQueryRouteContract(boundary, listAccountsContract), {}, async (request, reply) => {
    let cursor: AccountListCursor | undefined;
    try {
      cursor = decodeAccountCursor(request.query.cursor);
    } catch {
      reply.code(400);
      return apiError('INVALID_CURSOR', 'cursor is not a valid account-page cursor');
    }
    const page = await db.accounts.listAccountsPage({
      limit: request.query.limit ?? 100,
      cursor,
      ownerUserId: requirePrincipal(request).userId,
    });
    return {
      accounts: page.accounts.map(({ configId: _configId, profileDir: _profileDir, ...account }) => ({
        ...account, enabled: account.enabled !== 0,
      })),
      nextCursor: encodeAccountCursor(page.nextCursor),
    };
  });

  registerContractRoute<{ Querystring: GroupListRequestQuery }>(app, resolveQueryRouteContract(boundary, listGroupsContract), {}, async (request, reply) => {
    const { accountId, limit = 200, q } = request.query;
    let cursor: GroupListCursor | undefined;
    try {
      cursor = decodeGroupCursor(request.query.cursor, accountId, q);
    } catch {
      reply.code(400);
      return apiError('INVALID_CURSOR', 'cursor is not a valid group-page cursor for these filters');
    }
    const ownerUserId = requirePrincipal(request).userId;
    const page = await db.groups.listGroupsPage({ accountId, q, limit, cursor, ownerUserId });
    return {
      groups: await addGroupCrawlHealth(context, page.groups, accountId, ownerUserId),
      nextCursor: encodeGroupCursor(page.nextCursor, accountId, q),
    };
  });

  registerContractRoute<{ Params: AccountGroupParams; Querystring: MemberListQuery }>(app, resolveQueryRouteContract(boundary, listGroupMembersContract), {}, async (request) => {
    const { accountId, groupId } = request.params;
    const { limit = 200, offset = 0, q } = request.query;
    const ownerUserId = requirePrincipal(request).userId;
    const members = await db.users.listUserProfiles({ accountId, groupId, limit, offset, ownerUserId, q });
    // This endpoint lists scraped profiles, not raw membership rows. Keep the
    // advertised total in the same result domain so clients do not keep paging
    // for members that cannot appear until their profile has been scraped.
    const total = await db.users.countUserProfiles({ accountId, groupId, ownerUserId, q });
    return { members, total };
  });

  registerContractRoute<{ Querystring: UserListQuery }>(app, resolveQueryRouteContract(boundary, listUsersContract), {}, async (request, reply) => {
    const { accountId, groupId, limit = 200, offset = 0, q } = request.query;
    const scope = parseAccountGroupScope(accountId, groupId);
    if (!scope.ok) {
      reply.code(400);
      return apiError(scope.code, scope.error);
    }
    const opts = { accountId, groupId, q, ownerUserId: requirePrincipal(request).userId };
    const users = await db.users.listUserProfiles({
      ...opts, limit, offset,
    });
    const total = await db.users.countUserProfiles(opts);
    return { users, total };
  });

  registerContractRoute<{ Body: UserBatchBody }>(app, resolveQueryRouteContract(boundary, getUsersBatchContract), {
    config: { apiTokenScope: 'api:read' },
}, async (request) => {
    const users = await db.users.getUserProfilesByUids(
      request.body.uids, requirePrincipal(request).userId,
    );
    const found = new Set(users.map((user) => String(user.uid)));
    return { users, missingUids: request.body.uids.filter((uid) => !found.has(uid)) };
  });

  registerContractRoute<{ Params: UserParams }>(app, resolveQueryRouteContract(boundary, getUserProfileContract), {}, async (request, reply) => {
    const { uid } = request.params;
    const profile = await db.users.getUserProfile(uid, requirePrincipal(request).userId);
    if (!profile) {
      reply.code(404);
      return apiError('USER_NOT_FOUND', 'User not found');
    }
    return { user: profile };
  });

  // ── Messages ───────────────────────────────────────────────────────────────
  registerContractRoute<{ Querystring: MessageListQuery }>(app, resolveQueryRouteContract(boundary, searchMessagesContract), {}, async (request, reply) => {
    const query = request.query;
    if (query.q !== undefined && !query.q.trim()) {
      logSearchValidationFailure('messages', query.q, 'blank');
      reply.code(400);
      return apiError('INVALID_SEARCH', 'q must contain at least one non-whitespace character');
    }
    if (query.q?.trim()) {
      try {
        parseSearchQuery(query.q);
      } catch (error) {
        if (error instanceof SearchQuerySyntaxError) {
          logSearchValidationFailure('messages', query.q, 'syntax');
          reply.code(400);
          return apiError('INVALID_SEARCH', error.message);
        }
        throw error;
      }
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
    const scope = parseAccountGroupScope(query.accountId, query.groupId);
    if (!scope.ok) {
      reply.code(400);
      return apiError(scope.code, scope.error);
    }
    const range = parseDayRange(query.from, query.to, context.config.timezone);
    if (!range.ok) {
      reply.code(400);
      return apiError(range.code, range.error);
    }
    let parsed: { pageQuery: MessagePageQuery; raw: boolean; cursorScope: MessageCursorScope };
    try {
      parsed = parseMessagePageQuery(query, range);
    } catch {
      rootLogger.warn({ endpoint: 'messages', reason: 'invalid_cursor' }, 'message search cursor rejected');
      reply.code(400);
      return apiError('INVALID_CURSOR', 'cursor is not a valid message-page cursor');
    }
    parsed.pageQuery.ownerUserId = requirePrincipal(request).userId;
    let result: SearchMessagesResult;
    try {
      result = await context.semanticSearch.searchMessages(
        parsed.pageQuery,
        parsed.pageQuery.searchMode ?? 'lexical',
      );
    } catch (error) {
      if (error instanceof InvalidSemanticCursorError) {
        rootLogger.warn({
          endpoint: 'messages',
          requestedMode: parsed.pageQuery.searchMode ?? 'lexical',
          reason: 'invalid_cursor',
        }, 'semantic search cursor rejected');
        reply.code(400);
        return apiError('INVALID_CURSOR', error.message);
      }
      if (error instanceof SemanticSearchUnavailableError) {
        rootLogger.warn({
          endpoint: 'messages',
          requestedMode: parsed.pageQuery.searchMode ?? 'lexical',
          reason: 'unavailable',
        }, 'semantic search unavailable');
        reply.code(503);
        return apiError(
          'SEMANTIC_SEARCH_UNAVAILABLE',
          'Semantic search is temporarily unavailable; retry this cursor later',
        );
      }
      throw error;
    }
    const messages = compactMessages(presentSearchRows(result.page.messages, parsed.pageQuery.search), parsed.raw);
    const nextCursor = encodeMessageCursor(result.page.nextCursor, parsed.cursorScope);
    const searchTruncated = result.execution?.candidateSetTruncated === true;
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
  });

  registerContractRoute<{ Body: MessageBatchBody }>(app, resolveQueryRouteContract(boundary, getMessagesBatchContract), {
    config: { apiTokenScope: 'api:read' },
}, async (request) => {
    const messages = await db.messages.getMessagesByKeys(
      request.body.keys, requirePrincipal(request).userId,
    );
    const found = new Set(messages.map((message) => (
      `${String(message.accountId)}\0${String(message.groupId)}\0${String(message.messageId)}`
    )));
    return {
      messages: compactMessages(messages, request.body.raw === true),
      missing: request.body.keys.filter((key) => !found.has(`${key.accountId}\0${key.groupId}\0${key.messageId}`)),
    };
  });

  registerContractRoute<{ Body: AssetBatchBody }>(app, resolveQueryRouteContract(boundary, getAssetsBatchContract), {
    config: { apiTokenScope: 'api:read' },
}, async (request) => {
    const assets = await db.messages.getAssetsByKeys(
      request.body.keys, requirePrincipal(request).userId,
    );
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

  registerContractRoute<{ Querystring: MessageContextQuery }>(app, resolveQueryRouteContract(boundary, getMessageContextContract), {}, async (request, reply) => {
    const { accountId, groupId, messageId, before = 30, after = 30, raw } = request.query;
    const messages = await db.messages.messageContext({
      accountId, groupId, messageId, before, after,
      ownerUserId: requirePrincipal(request).userId,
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

  registerContractRoute<{ Querystring: MessageWindowQuery }>(app, resolveQueryRouteContract(boundary, getMessageWindowContract), {}, async (request, reply) => {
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
        ownerUserId: requirePrincipal(request).userId,
      })),
    };
  });

  registerContractRoute<{ Querystring: MessageJumpQuery }>(app, resolveQueryRouteContract(boundary, findFirstMessageInRangeContract), {}, async (request, reply) => {
    const { accountId, groupId, from: fromDay, to: toDay } = request.query;
    const range = parseDayRange(fromDay, toDay, context.config.timezone);
    if (!range.ok) {
      reply.code(400);
      return apiError(range.code, range.error);
    }
    const messageId = await db.messages.findFirstMessageInRange(
      accountId, groupId, range.fromTs!, range.toTs!, requirePrincipal(request).userId,
    );
    return { messageId: messageId ?? null };
  });

  registerContractRoute<{ Querystring: MessageTimelineQuery }>(app, resolveQueryRouteContract(boundary, getMessageTimelineContract), {}, async (request, reply) => {
    const { period, accountId, groupId, senderUid, q, from, to } = request.query;
    if (q !== undefined && !q.trim()) {
      logSearchValidationFailure('timeline', q, 'blank');
      reply.code(400);
      return apiError('INVALID_SEARCH', 'q must contain at least one non-whitespace character');
    }
    if (q?.trim()) {
      try {
        parseSearchQuery(q);
      } catch (error) {
        if (error instanceof SearchQuerySyntaxError) {
          logSearchValidationFailure('timeline', q, 'syntax');
          reply.code(400);
          return apiError('INVALID_SEARCH', error.message);
        }
        throw error;
      }
    }
    const scope = parseAccountGroupScope(accountId, groupId);
    if (!scope.ok) {
      reply.code(400);
      return apiError(scope.code, scope.error);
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
        ownerUserId: requirePrincipal(request).userId,
      }),
    };
  });

  registerContractRoute<{ Params: AccountGroupParams; Body: SendGroupMessageBody }>(app, resolveQueryRouteContract(boundary, sendGroupMessageContract), {}, async (request, reply) => {
    const { accountId, groupId } = request.params;
    const { content } = request.body;
    if (!await db.accounts.getAccount(accountId, requirePrincipal(request).userId)) {
      return reply.code(404).send(apiError('ACCOUNT_NOT_FOUND', 'Account not found'));
    }
    rootLogger.info({ accountId, groupId, len: content.length }, 'UI message send');
    const event = await sendGroupTextMessage(context, accountId, groupId, content, undefined, broadcast);
    return { ok: true, event };
  });

  registerContractRoute<{ Params: AccountGroupParams; Body: SendGroupImageBody }>(app, resolveQueryRouteContract(boundary, sendGroupImageContract), {}, async (request, reply) => {
    const { accountId, groupId } = request.params;
    const { image, fileName } = request.body;
    if (!await db.accounts.getAccount(accountId, requirePrincipal(request).userId)) {
      return reply.code(404).send(apiError('ACCOUNT_NOT_FOUND', 'Account not found'));
    }
    const buffer = Buffer.from(image, 'base64');
    if (buffer.length === 0) {
      return reply.code(400).send(apiError('INVALID_IMAGE', 'Image payload is empty or not valid base64'));
    }
    if (buffer.length > MAX_IMAGE_BYTES) {
      return reply.code(413).send(apiError('IMAGE_TOO_LARGE', `Image exceeds the ${MAX_IMAGE_BYTES} byte limit`));
    }
    rootLogger.info({ accountId, groupId, bytes: buffer.length, fileName }, 'UI image send');
    const fid = await uploadGroupImage(context, accountId, groupId, buffer, fileName);
    const event = await sendGroupImageMessage(context, accountId, groupId, fid, undefined, broadcast);
    return { ok: true, event };
  });

  registerContractRoute<{ Params: AccountGroupParams }>(app, resolveQueryRouteContract(boundary, sendGroupVideoContract), {}, async (request, reply) => {
    const { accountId, groupId } = request.params;
    if (!await db.accounts.getAccount(accountId, requirePrincipal(request).userId)) {
      return reply.code(404).send(apiError('ACCOUNT_NOT_FOUND', 'Account not found'));
    }
    if (!request.isMultipart()) {
      return reply.code(400).send(apiError('INVALID_CONTENT_TYPE', 'Expected multipart/form-data'));
    }
    const file = await request.file({ limits: { files: 1, fields: 3, parts: 4, fileSize: MAX_VIDEO_BYTES } });
    if (!file) {
      return reply.code(400).send(apiError('NO_FILE', 'No video file provided'));
    }
    if (file.fieldname !== 'video' || file.mimetype !== 'video/mp4' || !file.filename.toLowerCase().endsWith('.mp4')) {
      file.file.resume();
      return reply.code(400).send(apiError('INVALID_VIDEO', 'Weibo chat only supports MP4 video files'));
    }
    const width: number = Number((file.fields.width as { value?: unknown } | undefined)?.value);
    const height: number = Number((file.fields.height as { value?: unknown } | undefined)?.value);
    const duration: number = Number((file.fields.duration as { value?: unknown } | undefined)?.value);
    const metadata = Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0
      && Number.isFinite(duration) && duration > 0 && duration < MAX_VIDEO_DURATION_SECONDS
      ? { width, height, duration }
      : undefined;
    const uploaded = await uploadGroupVideo(
      context, accountId, groupId, file.file, file.filename, file.mimetype, metadata,
    );
    try {
      rootLogger.info({ accountId, groupId, bytes: uploaded.bytes, name: file.filename }, 'UI video send');
      const fid = await uploaded.send();
      const event = await sendGroupVideoMessage(context, accountId, groupId, fid, undefined, broadcast);
      return { ok: true, event };
    } finally {
      await uploaded.cleanup();
    }
  });

  registerContractRoute<{ Params: AccountGroupParams & { messageId: string } }>(app, resolveQueryRouteContract(boundary, recallGroupMessageContract), {}, async (request, reply) => {
    const { accountId, groupId, messageId } = request.params;
    if (!await db.accounts.getAccount(accountId, requirePrincipal(request).userId)) {
      return reply.code(404).send(apiError('ACCOUNT_NOT_FOUND', 'Account not found'));
    }
    rootLogger.info({ accountId, groupId, messageId }, 'UI message recall');
    const event = await recallGroupMessage(context, accountId, groupId, messageId, undefined, broadcast);
    return { ok: true, event };
  });

  // ── Analytics ──────────────────────────────────────────────────────────────
  registerContractRoute(app, resolveQueryRouteContract(boundary, getPlatformStatsContract), {}, async (request) => db.messages.getAdminStats(requirePrincipal(request).userId));

  registerContractRoute<{ Querystring: UserMessageStatsQuery }>(app, resolveQueryRouteContract(boundary, listUserMessageStatsContract), {}, async (request, reply) => {
    const { accountId, groupId, from, to, limit: pageSize = 100, offset: pageOffset = 0 } = request.query;
    const range = parseDayRange(from, to, context.config.timezone);
    if (!range.ok) return reply.code(400).send(apiError(range.code, range.error));
    const rows = await db.messages.getUserMessageStats(accountId, groupId, {
      limit: pageSize + 1,
      offset: pageOffset,
      ownerUserId: requirePrincipal(request).userId,
      fromTs: range.fromTs, toTs: range.toTs,
    });
    const users = rows.slice(0, pageSize);
    return { users, nextOffset: rows.length > pageSize ? pageOffset + users.length : null };
  });

  registerContractRoute<{ Querystring: KeywordStatsQuery }>(app, resolveQueryRouteContract(boundary, getKeywordStatsContract), {}, async (request, reply) => {
    const { keyword, period, accountId, groupId, from, to } = request.query;
    const scope = parseAccountGroupScope(accountId, groupId);
    if (!scope.ok) {
      reply.code(400);
      return apiError(scope.code, scope.error);
    }
    const normalizedKeyword = keyword?.trim() ?? '';
    if (!normalizedKeyword) {
      reply.code(400);
      return apiError('INVALID_KEYWORD', 'keyword must contain at least one non-whitespace character');
    }
    const p = parsePeriod(period);
    const range = parseDayRange(from, to, context.config.timezone);
    if (!range.ok) return reply.code(400).send(apiError(range.code, range.error));
    return { buckets: await db.keywords.getKeywordTimeSeries(
      normalizedKeyword, p, accountId, groupId, context.config.timezone,
      requirePrincipal(request).userId,
      range,
    ) };
  });

  registerContractRoute<{ Querystring: WordCloudRequestQuery }>(app, resolveQueryRouteContract(boundary, getWordCloudContract), {
    // Let the handler turn required-field validation into the stable API error
    // envelope instead of Fastify's framework-specific validation response.
    attachValidation: true,
}, async (request, reply) => {
    const { accountId, groupId, senderUid, from, to, limit = 100 } = request.query;
    const scope = parseAccountGroupScope(accountId, groupId);
    if (!scope.ok) {
      reply.code(400);
      return apiError(scope.code, scope.error);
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
      ownerUserId: requirePrincipal(request).userId,
      accountId, groupId, senderUid,
      fromTs: range.fromTs, toTs: range.toTs,
      limit,
    });
  });

}
