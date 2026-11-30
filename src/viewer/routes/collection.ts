import type { FastifyInstance } from 'fastify';
import type { RealtimeEvent } from '../../types.js';
import type { ViewerContext } from '../context.js';
import { registerContractRoute, type RouteContract } from '../contracts/common.js';
import { resolveQueryRouteContract } from '../contracts/v1/routes.js';
import * as contracts from '../contracts/collection.js';
import { HistoryJobService, presentHistoryJob } from '../services/history-jobs.js';
import { collectionStatus } from '../services/collection-status.js';
import { apiPage } from '../services/api-pagination.js';
import { ApiRequestError } from '../services/api-errors.js';
import { requirePrincipal } from '../user-auth.js';
import type { AccountSessionStatus } from '../../db/types.js';

export function registerCollectionApiRoutes(
  app: FastifyInstance,
  context: ViewerContext,
  broadcast: (event: RealtimeEvent) => void,
): void {
  const service: HistoryJobService = new HistoryJobService(context.db, broadcast);
  const external = (
    contract: Parameters<typeof resolveQueryRouteContract>[1],
  ): Omit<RouteContract, 'path'> & { readonly path: string } =>
    resolveQueryRouteContract('external', contract);
  registerContractRoute<{ Querystring: contracts.HistoryJobsQuery }>(
    app,
    external(contracts.listHistoryJobsContract),
    {},
    async (request) => {
      const query: contracts.HistoryJobsQuery = request.query;
      const ownerUserId: string = requirePrincipal(request).userId;
      if (query.groupId && !query.accountId)
        throw new ApiRequestError('ACCOUNT_REQUIRED', 'accountId is required with groupId');
      if (query.accountId && !(await context.db.accounts.getAccount(query.accountId, ownerUserId)))
        throw new ApiRequestError('ACCOUNT_NOT_FOUND', 'Account not found', 404);
      if (query.groupId && query.accountId)
        await service.requireGroup(query.accountId, query.groupId, ownerUserId);
      const jobs: Awaited<ReturnType<typeof context.db.groups.listHistoryJobsPage>> =
        await context.db.groups.listHistoryJobsPage({
          ...query,
          ownerUserId,
          limit: (query.limit ?? 20) + 1,
        });
      return apiPage('jobs', jobs.map(presentHistoryJob), query);
    },
  );
  registerContractRoute<{ Params: contracts.HistoryJobIdParams }>(
    app,
    external(contracts.getHistoryJobContract),
    {},
    async (request) => ({
      job: presentHistoryJob(await service.get(Number(request.params.id), requirePrincipal(request).userId)),
    }),
  );
  registerContractRoute<{ Querystring: contracts.AccountGroupParams }>(
    app,
    external(contracts.getActiveHistoryJobContract),
    {},
    async (request) => {
      const job: Awaited<ReturnType<typeof service.active>> = await service.active(
        request.query.accountId,
        request.query.groupId,
        requirePrincipal(request).userId,
      );
      return { job: job ? presentHistoryJob(job) : null };
    },
  );
  registerContractRoute<{ Body: contracts.HistoryJobBody }>(
    app,
    external(contracts.createHistoryJobContract),
    {},
    async (request) => ({
      job: presentHistoryJob(await service.createPages(request.body, requirePrincipal(request).userId)),
    }),
  );
  registerContractRoute<{ Body: contracts.BackfillJobBody }>(
    app,
    external(contracts.createHistoryBackfillContract),
    {},
    async (request) => ({
      job: presentHistoryJob(await service.createBackfill(request.body, requirePrincipal(request).userId)),
    }),
  );
  for (const [contract, action] of [
    [contracts.pauseHistoryJobContract, 'pause'],
    [contracts.resumeHistoryJobContract, 'resume'],
    [contracts.cancelHistoryJobContract, 'cancel'],
    [contracts.retryHistoryJobContract, 'retry'],
  ] as const) {
    registerContractRoute<{ Params: contracts.HistoryJobIdParams }>(
      app,
      external(contract),
      {},
      async (request) => ({
        job: presentHistoryJob(
          await service.control(Number(request.params.id), requirePrincipal(request).userId, action),
        ),
      }),
    );
  }
  registerContractRoute<{ Params: contracts.AccountGroupParams }>(
    app,
    external(contracts.requestGroupProfileSyncContract),
    {},
    async (request) => ({
      job: presentHistoryJob(
        await service.syncProfiles(
          request.params.accountId,
          request.params.groupId,
          requirePrincipal(request).userId,
        ),
      ),
    }),
  );
  registerContractRoute<{ Querystring: contracts.CrawlerStatusQuery }>(
    app,
    external(contracts.getCrawlerStatusContract),
    {},
    async (request) => {
      const owner: string = requirePrincipal(request).userId;
      if (request.query.accountId && !(await context.db.accounts.getAccount(request.query.accountId, owner)))
        throw new ApiRequestError('ACCOUNT_NOT_FOUND', 'Account not found', 404);
      const snapshot: Awaited<ReturnType<typeof collectionStatus>> = await collectionStatus(context, owner, {
        ...request.query,
        limit: (request.query.limit ?? 20) + 1,
      });
      const rows: {
        accountId: string;
        label: string;
        screenName: string | null;
        enabled: boolean;
        sessionStatus: AccountSessionStatus;
        sessionCheckedAt: number | null;
        breakerState: string;
        online: boolean;
        workerLeaseActive: boolean;
        lastBeatAt: number | null;
        lastRealtimeAt: number | null;
        lastPollOkAt: number | null;
        requestsLastMin: number;
        queueDepth: number;
        oldestDueAt: number | null;
        failedJobs24h: number;
        pendingCommands: number;
      }[] = snapshot.accounts.map((account) => ({
        accountId: account.accountId,
        label: account.label ?? '',
        screenName: account.screenName ?? null,
        enabled: account.enabled,
        sessionStatus: account.sessionStatus,
        sessionCheckedAt: account.sessionCheckedAt ?? null,
        breakerState: account.breakerState,
        online: account.online,
        workerLeaseActive: account.workerLeaseActive,
        lastBeatAt: account.lastBeatAt,
        lastRealtimeAt: account.lastRealtimeAt,
        lastPollOkAt: account.lastPollOkAt,
        requestsLastMin: account.requestsLastMin,
        queueDepth: account.queueDepth,
        oldestDueAt: account.oldestDueAt,
        failedJobs24h: account.failedJobs24h,
        pendingCommands: account.pendingCommands,
      }));
      return {
        now: snapshot.now,
        staleAfterSeconds: snapshot.staleAfterSeconds,
        ...apiPage('accounts', rows, request.query),
      };
    },
  );
  registerContractRoute<{ Params: contracts.AccountGroupParams }>(
    app,
    external(contracts.getGroupCollectionStatusContract),
    {},
    async (request) => {
      const { accountId, groupId }: contracts.AccountGroupParams = request.params;
      const owner: string = requirePrincipal(request).userId;
      const group: Awaited<ReturnType<typeof context.db.groups.getCollectionGroup>> =
        await context.db.groups.getCollectionGroup(accountId, groupId, owner);
      if (!group) throw new ApiRequestError('GROUP_NOT_FOUND', 'Group not found', 404);
      const [state, gaps, active]: [
        Awaited<ReturnType<typeof context.db.groups.getState>>,
        Awaited<ReturnType<typeof context.db.groups.getGapSummary>>,
        Awaited<ReturnType<typeof context.db.groups.getActiveHistoryJob>>,
      ] = await Promise.all([
        context.db.groups.getState(accountId, groupId),
        context.db.groups.getGapSummary(accountId, groupId, owner),
        context.db.groups.getActiveHistoryJob(accountId, groupId, owner),
      ]);
      return {
        accountId,
        groupId,
        tracked: group.tracked === 1,
        newestMid: state.newestMid ?? null,
        oldestMid: state.oldestMid ?? null,
        lastPollAt: state.lastPollAt ?? null,
        lastHistoryAt: state.lastHistoryAt ?? null,
        openGapCount: gaps.total,
        hasOpenGap: gaps.total > 0,
        gaps: gaps.gaps,
        gapsTruncated: gaps.total > 100,
        activeJob: active ? presentHistoryJob(active) : null,
      };
    },
  );
}
