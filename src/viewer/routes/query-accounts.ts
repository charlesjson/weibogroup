import type { FastifyInstance } from 'fastify';
import type { AccountListCursor } from '../../db/repo/accounts.js';
import type { GroupListCursor } from '../../db/repo/groups.js';
import type { ViewerContext } from '../context.js';
import { createApiError, registerContractRoute } from '../contracts/common.js';
import {
  markGroupAllReadContract,
  markGroupReadContract,
  getUserProfileContract,
  getUsersBatchContract,
  listAccountsContract,
  listGroupMembersContract,
  listGroupsContract,
  listUsersContract,
  resolveQueryRouteContract,
  type AccountGroupParams,
  type CursorPaginationQuery,
  type GroupListRequestQuery,
  type MemberListQuery,
  type MarkGroupReadBody,
  type QueryRouteBoundary,
  type UserBatchBody,
  type UserListQuery,
  type UserParams,
} from '../contracts/v1/routes.js';
import { parseAccountGroupScope, withActiveFlag } from '../services/common.js';
import {
  decodeAccountCursor,
  decodeGroupCursor,
  encodeAccountCursor,
  encodeGroupCursor,
} from '../services/cursors.js';
import { requirePrincipal } from '../user-auth.js';

function textField(row: Record<string, unknown>, key: string): string | undefined {
  const value: unknown = row[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

async function addGroupCrawlHealth(
  context: ViewerContext,
  rows: Array<Record<string, unknown>>,
  accountId?: string,
  ownerUserId?: string,
): Promise<Array<Record<string, unknown>>> {
  const [gapCounts, nowEpoch]: [{ accountId: string; groupId: string; openGapCount: number }[], number] =
    await Promise.all([
      context.db.groups.getOpenGapCounts(accountId, ownerUserId),
      context.db.groups.currentEpoch(),
    ]);
  const openGapsByGroup: Map<string, number> = new Map<string, number>(
    gapCounts.map((gap) => [`${gap.accountId}\0${gap.groupId}`, gap.openGapCount]),
  );
  return withActiveFlag(context, rows, nowEpoch).map((row) => {
    const aid: string | undefined = textField(row, 'accountId');
    const gid: string | undefined = textField(row, 'groupId');
    if (!aid || !gid) return { ...row, openGapCount: 0, hasOpenGap: false };
    const openGapCount: number = openGapsByGroup.get(`${aid}\0${gid}`) ?? 0;
    return {
      ...row,
      tracked: row.tracked === true || row.tracked === 1,
      openGapCount,
      hasOpenGap: openGapCount > 0,
    };
  });
}

export function registerAccountsQueryRoutes(
  app: FastifyInstance,
  context: ViewerContext,
  boundary: QueryRouteBoundary,
): void {
  const db: typeof context.db = context.db;
  registerContractRoute<{ Querystring: CursorPaginationQuery }>(
    app,
    resolveQueryRouteContract(boundary, listAccountsContract),
    {},
    async (request, reply) => {
      let cursor: AccountListCursor | undefined;
      try {
        cursor = decodeAccountCursor(request.query.cursor);
      } catch {
        reply.code(400);
        return createApiError('INVALID_CURSOR', 'cursor is not a valid account-page cursor');
      }
      const page: Awaited<ReturnType<typeof db.accounts.listAccountsPage>> =
        await db.accounts.listAccountsPage({
          limit: request.query.limit ?? 100,
          cursor,
          ownerUserId: requirePrincipal(request).userId,
        });
      return {
        accounts: page.accounts.map(({ configId: _configId, profileDir: _profileDir, ...account }) => ({
          ...account,
          enabled: account.enabled !== 0,
        })),
        nextCursor: encodeAccountCursor(page.nextCursor),
      };
    },
  );

  registerContractRoute<{ Querystring: GroupListRequestQuery }>(
    app,
    resolveQueryRouteContract(boundary, listGroupsContract),
    {},
    async (request, reply) => {
      const { accountId, limit = 200, q }: GroupListRequestQuery = request.query;
      let cursor: GroupListCursor | undefined;
      try {
        cursor = decodeGroupCursor(request.query.cursor, accountId, q);
      } catch {
        reply.code(400);
        return createApiError('INVALID_CURSOR', 'cursor is not a valid group-page cursor for these filters');
      }
      const ownerUserId: string = requirePrincipal(request).userId;
      const page: Awaited<ReturnType<typeof db.groups.listGroupsPage>> = await db.groups.listGroupsPage({
        accountId,
        q,
        limit,
        cursor,
        ownerUserId,
      });
      return {
        groups: await addGroupCrawlHealth(context, page.groups, accountId, ownerUserId),
        nextCursor: encodeGroupCursor(page.nextCursor, accountId, q),
      };
    },
  );

  registerContractRoute<{ Params: AccountGroupParams; Body: MarkGroupReadBody }>(
    app,
    resolveQueryRouteContract(boundary, markGroupReadContract),
    {},
    async (request, reply) => {
      const { accountId, groupId }: AccountGroupParams = request.params;
      const owner: string = requirePrincipal(request).userId;
      const marked: Awaited<ReturnType<typeof db.groups.markRead>> = await db.groups.markRead(
        owner,
        accountId,
        groupId,
        request.body.messageId,
      );
      if (!marked?.found)
        return reply.code(404).send(createApiError('MESSAGE_NOT_FOUND', 'Message not found'));
      const state: Awaited<ReturnType<typeof db.groups.readState>> = await db.groups.readState(
        owner,
        accountId,
        groupId,
      );
      if (!state) return reply.code(404).send(createApiError('GROUP_NOT_FOUND', 'Group not found'));
      if (marked.advanced) context.notifyReadPosition?.(owner, accountId, groupId, state);
      return state;
    },
  );

  registerContractRoute<{ Params: AccountGroupParams }>(
    app,
    resolveQueryRouteContract(boundary, markGroupAllReadContract),
    {},
    async (request, reply) => {
      const { accountId, groupId }: AccountGroupParams = request.params;
      const owner: string = requirePrincipal(request).userId;
      const existing: Awaited<ReturnType<typeof db.groups.readState>> = await db.groups.readState(
        owner,
        accountId,
        groupId,
      );
      if (!existing) return reply.code(404).send(createApiError('GROUP_NOT_FOUND', 'Group not found'));
      const marked: Awaited<ReturnType<typeof db.groups.markAllRead>> = await db.groups.markAllRead(
        owner,
        accountId,
        groupId,
      );
      const state: Awaited<ReturnType<typeof db.groups.readState>> = await db.groups.readState(
        owner,
        accountId,
        groupId,
      );
      if (!state) return reply.code(404).send(createApiError('GROUP_NOT_FOUND', 'Group not found'));
      if (marked?.advanced) context.notifyReadPosition?.(owner, accountId, groupId, state);
      return state;
    },
  );

  registerContractRoute<{ Params: AccountGroupParams; Querystring: MemberListQuery }>(
    app,
    resolveQueryRouteContract(boundary, listGroupMembersContract),
    {},
    async (request) => {
      const { accountId, groupId }: AccountGroupParams = request.params;
      const { limit = 200, offset = 0, q }: MemberListQuery = request.query;
      const ownerUserId: string = requirePrincipal(request).userId;
      const members: Record<string, unknown>[] = await db.users.listUserProfiles({
        accountId,
        groupId,
        limit,
        offset,
        ownerUserId,
        q,
      });
      // This endpoint lists scraped profiles, not raw membership rows. Keep the
      // advertised total in the same result domain so clients do not keep paging
      // for members that cannot appear until their profile has been scraped.
      const total: number = await db.users.countUserProfiles({ accountId, groupId, ownerUserId, q });
      return { members, total };
    },
  );

  registerContractRoute<{ Querystring: UserListQuery }>(
    app,
    resolveQueryRouteContract(boundary, listUsersContract),
    {},
    async (request, reply) => {
      const { accountId, groupId, limit = 200, offset = 0, q }: UserListQuery = request.query;
      const scope: ReturnType<typeof parseAccountGroupScope> = parseAccountGroupScope(accountId, groupId);
      if (!scope.ok) {
        reply.code(400);
        return createApiError(scope.code, scope.error);
      }
      const opts: {
        accountId: string | undefined;
        groupId: string | undefined;
        q: string | undefined;
        ownerUserId: string;
      } = { accountId, groupId, q, ownerUserId: requirePrincipal(request).userId };
      const users: Record<string, unknown>[] = await db.users.listUserProfiles({
        ...opts,
        limit,
        offset,
      });
      const total: number = await db.users.countUserProfiles(opts);
      return { users, total };
    },
  );

  registerContractRoute<{ Body: UserBatchBody }>(
    app,
    resolveQueryRouteContract(boundary, getUsersBatchContract),
    {
      config: { apiTokenScope: 'api:read' },
    },
    async (request) => {
      const users: Record<string, unknown>[] = await db.users.getUserProfilesByUids(
        request.body.uids,
        requirePrincipal(request).userId,
      );
      const found: Set<string> = new Set(users.map((user) => String(user.uid)));
      return { users, missingUids: request.body.uids.filter((uid) => !found.has(uid)) };
    },
  );

  registerContractRoute<{ Params: UserParams }>(
    app,
    resolveQueryRouteContract(boundary, getUserProfileContract),
    {},
    async (request, reply) => {
      const { uid }: UserParams = request.params;
      const profile: Record<string, unknown> | undefined = await db.users.getUserProfile(
        uid,
        requirePrincipal(request).userId,
      );
      if (!profile) {
        reply.code(404);
        return createApiError('USER_NOT_FOUND', 'User not found');
      }
      return { user: profile };
    },
  );
}
