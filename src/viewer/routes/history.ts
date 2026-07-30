import type { FastifyInstance } from 'fastify';
import { registerContractRoute } from '../contracts/common.js';
import type { RealtimeEvent } from '../../types.js';
import { rootLogger } from '../../logger.js';
import type { ViewerContext } from '../context.js';
import type { HistoryJobRecord } from '../../db/types.js';
import { requirePrincipal } from '../user-auth.js';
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
  const broadcastJob = (job: HistoryJobRecord): void => {
    broadcast({
      type: 'history-job-updated',
      id: job.id, accountId: job.accountId, groupId: job.groupId,
      status: job.status, fetchedCount: job.fetchedCount,
      savedCount: job.savedCount, exhausted: job.exhausted,
      cursorMid: job.cursorMid, error: job.error,
    });
  };
  registerContractRoute<{ Querystring: ActiveHistoryJobQuery }>(app, getActiveHistoryJobContract, {}, async (request, reply) => {
    const { accountId, groupId } = request.query;
    if (!await context.db.groups.getGroup(accountId, groupId, requirePrincipal(request).userId)) {
      return reply.code(404).send({ code: 'GROUP_NOT_FOUND', error: 'Group not found' });
    }
    return {
      job: await context.db.groups.getActiveHistoryJob(
        accountId, groupId, requirePrincipal(request).userId,
      ) ?? null,
    };
  });

  registerContractRoute<{ Params: HistoryJobIdParams }>(app, getHistoryJobContract, {}, async (request, reply) => {
    const id = Number.parseInt(request.params.id, 10);
    const job = await context.db.groups.getHistoryJob(id, requirePrincipal(request).userId);
    if (!job) return reply.code(404).send({ error: 'job not found' });
    return { job };
  });

  registerContractRoute<{ Body: HistoryJobBody }>(app, createHistoryJobContract, {}, async (request, reply) => {
    const { accountId, groupId, count: pageCount = 20, pages: pageNum = 1 } = request.body;
    const ownerUserId = requirePrincipal(request).userId;
    const job = await context.db.groups.enqueueHistoryJob(accountId, groupId, pageCount, pageNum, ownerUserId);
    if (!job) return reply.code(404).send({ code: 'GROUP_NOT_FOUND', error: 'Group not found' });
    rootLogger.info({ accountId, groupId, count: pageCount, pages: pageNum }, 'history job enqueued');
    broadcastJob(job);
    return { ok: true, job };
  });

  // Deep backfill: walk a designated group's history back to the beginning, like
  // `npm run history --group …`. Runs in the collector until exhausted or stopped.
  registerContractRoute<{ Body: BackfillJobBody }>(app, createHistoryBackfillContract, {}, async (request, reply) => {
    const {
      accountId, groupId, count: requestCount = 20, intervalSeconds: interval = 6, durationMinutes = 0,
    } = request.body;
    const ownerUserId = requirePrincipal(request).userId;
    const duration = durationMinutes * 60;
    const job = await context.db.groups.enqueueBackfillJob(accountId, groupId, {
      requestCount,
      intervalSeconds: interval,
      durationSeconds: duration,
    }, ownerUserId);
    if (!job) return reply.code(404).send({ code: 'GROUP_NOT_FOUND', error: 'Group not found' });
    rootLogger.info({ accountId, groupId, count: requestCount, intervalSeconds: interval, durationSeconds: duration }, 'history backfill enqueued');
    broadcastJob(job);
    return { ok: true, job };
  });

  // Stop a running/queued job — the "Ctrl+C" equivalent. The collector finishes the
  // current page (no data loss) and seals the job as canceled.
  registerContractRoute<{ Params: HistoryJobIdParams }>(app, cancelHistoryJobContract, {}, async (request, reply) => {
    const id = Number.parseInt(request.params.id, 10);
    const ownerUserId = requirePrincipal(request).userId;
    if (!await context.db.groups.getHistoryJob(id, ownerUserId)) {
      return reply.code(404).send({ error: 'job not found' });
    }
    const job = await context.db.groups.requestCancelHistoryJob(id, ownerUserId);
    if (!job) return reply.code(404).send({ error: 'job not found' });
    rootLogger.info({ id, status: job.status }, 'history job cancel requested');
    broadcastJob(job);
    return { ok: true, job };
  });

  registerContractRoute<{ Params: HistoryJobIdParams }>(app, pauseHistoryJobContract, {}, async (request, reply) => {
    const id = Number.parseInt(request.params.id, 10);
    const ownerUserId = requirePrincipal(request).userId;
    const current = await context.db.groups.getHistoryJob(id, ownerUserId);
    if (!current) return reply.code(404).send({ code: 'HISTORY_JOB_NOT_FOUND', error: 'History job not found' });
    if (current.status !== 'queued' && current.status !== 'running') {
      return reply.code(409).send({ code: 'HISTORY_JOB_NOT_PAUSABLE', error: `Cannot pause a ${current.status} job` });
    }
    const job = await context.db.groups.pauseHistoryJob(id, ownerUserId);
    if (!job) return reply.code(409).send({ code: 'HISTORY_JOB_STATE_CHANGED', error: 'History job state changed; refresh and retry' });
    rootLogger.info({ id }, 'history job paused');
    broadcastJob(job);
    return { ok: true, job };
  });

  registerContractRoute<{ Params: HistoryJobIdParams }>(app, resumeHistoryJobContract, {}, async (request, reply) => {
    const id = Number.parseInt(request.params.id, 10);
    const ownerUserId = requirePrincipal(request).userId;
    const current = await context.db.groups.getHistoryJob(id, ownerUserId);
    if (!current) return reply.code(404).send({ code: 'HISTORY_JOB_NOT_FOUND', error: 'History job not found' });
    if (current.status !== 'paused') {
      return reply.code(409).send({ code: 'HISTORY_JOB_NOT_RESUMABLE', error: `Cannot resume a ${current.status} job` });
    }
    const job = await context.db.groups.resumeHistoryJob(id, ownerUserId);
    if (!job) return reply.code(409).send({ code: 'HISTORY_JOB_STATE_CHANGED', error: 'History job state changed; refresh and retry' });
    rootLogger.info({ id }, 'history job resumed');
    broadcastJob(job);
    return { ok: true, job };
  });

  registerContractRoute<{ Params: HistoryJobIdParams }>(app, retryHistoryJobContract, {}, async (request, reply) => {
    const id = Number.parseInt(request.params.id, 10);
    const ownerUserId = requirePrincipal(request).userId;
    const current = await context.db.groups.getHistoryJob(id, ownerUserId);
    if (!current) return reply.code(404).send({ code: 'HISTORY_JOB_NOT_FOUND', error: 'History job not found' });
    if (current.status !== 'failed') {
      return reply.code(409).send({ code: 'HISTORY_JOB_NOT_RETRYABLE', error: `Cannot retry a ${current.status} job` });
    }
    const active = current.jobKind === 'catchup' && current.sessionId !== undefined
      ? await context.db.groups.getActiveCatchupJobForSession(current.sessionId)
      : await context.db.groups.getActiveHistoryJobForKind(current.accountId, current.groupId, current.jobKind, ownerUserId);
    if (active) {
      return reply.code(409).send({
        code: 'HISTORY_JOB_ALREADY_ACTIVE',
        error: `An active replacement job already exists: ${active.id}`,
      });
    }
    const job = await context.db.groups.retryFailedHistoryJob(id, ownerUserId);
    if (!job) return reply.code(409).send({ code: 'HISTORY_JOB_RETRY_CONFLICT', error: 'A replacement job was created concurrently' });
    rootLogger.info({ id, retryJobId: job.id }, 'history job retried');
    broadcastJob(job);
    return { ok: true, job };
  });

  registerContractRoute<{ Params: AccountGroupParams }>(app, requestProfileSyncContract, {}, async (request, reply) => {
    const { accountId, groupId } = request.params;
    const job = await context.db.groups.requestProfileSyncJob(
      accountId, groupId, requirePrincipal(request).userId,
    );
    if (!job) return reply.code(404).send({ code: 'GROUP_NOT_FOUND', error: 'Group not found' });
    rootLogger.info({ accountId, groupId, jobId: job.id }, 'profile sync requested manually');
    broadcastJob(job);
    return { ok: true, job };
  });
}
