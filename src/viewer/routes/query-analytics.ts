import type { FastifyInstance } from 'fastify';
import { buildWordCloudResult } from '../../services/wordcloud.js';
import type { ViewerContext } from '../context.js';
import { createApiError, registerContractRoute } from '../contracts/common.js';
import {
  getKeywordStatsContract,
  getPlatformStatsContract,
  getWordCloudContract,
  listUserMessageStatsContract,
  resolveQueryRouteContract,
  type KeywordStatsQuery,
  type QueryRouteBoundary,
  type UserMessageStatsQuery,
  type WordCloudRequestQuery,
} from '../contracts/v1/routes.js';
import {
  parseAccountGroupScope,
  parseDayRange,
  parseTimeBucketPeriod,
} from '../services/common.js';
import { requirePrincipal } from '../user-auth.js';

export function registerAnalyticsQueryRoutes(
  app: FastifyInstance,
  context: ViewerContext,
  boundary: QueryRouteBoundary,
): void {
  const db = context.db;
  registerContractRoute(
    app,
    resolveQueryRouteContract(boundary, getPlatformStatsContract),
    {},
    async (request) => db.messages.getAdminStats(requirePrincipal(request).userId),
  );

  registerContractRoute<{ Querystring: UserMessageStatsQuery }>(
    app,
    resolveQueryRouteContract(boundary, listUserMessageStatsContract),
    {},
    async (request, reply) => {
      const { accountId, groupId, from, to, limit: pageSize = 100, offset: pageOffset = 0 } = request.query;
      const range = parseDayRange(from, to, context.config.timezone);
      if (!range.ok) return reply.code(400).send(createApiError(range.code, range.error));
      const rows = await db.messages.getUserMessageStats(accountId, groupId, {
        limit: pageSize + 1,
        offset: pageOffset,
        ownerUserId: requirePrincipal(request).userId,
        fromTs: range.fromTs,
        toTs: range.toTs,
      });
      const users = rows.slice(0, pageSize);
      return { users, nextOffset: rows.length > pageSize ? pageOffset + users.length : null };
    },
  );

  registerContractRoute<{ Querystring: KeywordStatsQuery }>(
    app,
    resolveQueryRouteContract(boundary, getKeywordStatsContract),
    {},
    async (request, reply) => {
      const { keyword, period, accountId, groupId, from, to } = request.query;
      const scope = parseAccountGroupScope(accountId, groupId);
      if (!scope.ok) {
        reply.code(400);
        return createApiError(scope.code, scope.error);
      }
      const normalizedKeyword = keyword?.trim() ?? '';
      if (!normalizedKeyword) {
        reply.code(400);
        return createApiError('INVALID_KEYWORD', 'keyword must contain at least one non-whitespace character');
      }
      const p = parseTimeBucketPeriod(period);
      const range = parseDayRange(from, to, context.config.timezone);
      if (!range.ok) return reply.code(400).send(createApiError(range.code, range.error));
      return {
        buckets: await db.keywords.getKeywordTimeSeries(
          normalizedKeyword,
          p,
          accountId,
          groupId,
          context.config.timezone,
          requirePrincipal(request).userId,
          range,
        ),
      };
    },
  );

  registerContractRoute<{ Querystring: WordCloudRequestQuery }>(
    app,
    resolveQueryRouteContract(boundary, getWordCloudContract),
    {
      // Let the handler turn required-field validation into the stable API error
      // envelope instead of Fastify's framework-specific validation response.
      attachValidation: true,
    },
    async (request, reply) => {
      const { accountId, groupId, senderUid, from, to, limit = 100 } = request.query;
      const scope = parseAccountGroupScope(accountId, groupId);
      if (!scope.ok) {
        reply.code(400);
        return createApiError(scope.code, scope.error);
      }
      if (!accountId || !groupId) {
        reply.code(400);
        return createApiError('ACCOUNT_GROUP_REQUIRED', 'accountId and groupId are required');
      }
      if (request.validationError) {
        reply.code(400);
        return createApiError('INVALID_REQUEST', request.validationError.message);
      }
      const range = parseDayRange(from, to, context.config.timezone);
      if (!range.ok) {
        reply.code(400);
        return createApiError(range.code, range.error);
      }
      return buildWordCloudResult(db, {
        ownerUserId: requirePrincipal(request).userId,
        accountId,
        groupId,
        senderUid,
        fromTs: range.fromTs,
        toTs: range.toTs,
        limit,
      });
    },
  );
}
