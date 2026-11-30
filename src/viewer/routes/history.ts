import type { FastifyInstance } from 'fastify';
import type { RealtimeEvent } from '../../types.js';
import type { ViewerContext } from '../context.js';
import { registerContractRoute } from '../contracts/common.js';
import { requirePrincipal } from '../user-auth.js';
import { HistoryJobService } from '../services/history-jobs.js';
import {
  cancelHistoryJobContract,
  createHistoryBackfillContract,
  createHistoryJobContract,
  getActiveHistoryJobContract,
  getHistoryJobContract,
  pauseHistoryJobContract,
  requestProfileSyncContract,
  resumeHistoryJobContract,
  retryHistoryJobContract,
  type AccountGroupParams,
  type ActiveHistoryJobQuery,
  type BackfillJobBody,
  type HistoryJobBody,
  type HistoryJobIdParams,
} from '../contracts/history.js';

export function registerHistoryRoutes(
  app: FastifyInstance,
  context: ViewerContext,
  broadcast: (payload: RealtimeEvent | { type: 'ready' }) => void,
): void {
  const service: HistoryJobService = new HistoryJobService(context.db, broadcast);
  registerContractRoute<{ Querystring: ActiveHistoryJobQuery }>(
    app,
    getActiveHistoryJobContract,
    {},
    async (request) => ({
      job: await service.active(
        request.query.accountId,
        request.query.groupId,
        requirePrincipal(request).userId,
      ),
    }),
  );
  registerContractRoute<{ Params: HistoryJobIdParams }>(app, getHistoryJobContract, {}, async (request) => ({
    job: await service.get(Number(request.params.id), requirePrincipal(request).userId),
  }));
  registerContractRoute<{ Body: HistoryJobBody }>(app, createHistoryJobContract, {}, async (request) => ({
    ok: true,
    job: await service.createPages(request.body, requirePrincipal(request).userId),
  }));
  registerContractRoute<{ Body: BackfillJobBody }>(
    app,
    createHistoryBackfillContract,
    {},
    async (request) => ({
      ok: true,
      job: await service.createBackfill(request.body, requirePrincipal(request).userId),
    }),
  );
  for (const [contract, action] of [
    [cancelHistoryJobContract, 'cancel'],
    [pauseHistoryJobContract, 'pause'],
    [resumeHistoryJobContract, 'resume'],
    [retryHistoryJobContract, 'retry'],
  ] as const) {
    registerContractRoute<{ Params: HistoryJobIdParams }>(app, contract, {}, async (request) => ({
      ok: true,
      job: await service.control(Number(request.params.id), requirePrincipal(request).userId, action),
    }));
  }
  registerContractRoute<{ Params: AccountGroupParams }>(
    app,
    requestProfileSyncContract,
    {},
    async (request) => ({
      ok: true,
      job: await service.syncProfiles(
        request.params.accountId,
        request.params.groupId,
        requirePrincipal(request).userId,
      ),
    }),
  );
}
