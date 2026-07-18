import type { FastifyInstance } from 'fastify';
import type { RealtimeEvent } from '../../types.js';
import { rootLogger } from '../../logger.js';
import type { ViewerContext } from '../context.js';

const accountIdQS = { type: 'string' as const, minLength: 1 };
const groupIdQS = { type: 'string' as const, minLength: 1 };
const idParam = { type: 'string' as const, pattern: '^\\d+$' as const };

interface HistoryJobBody {
  accountId: string;
  groupId: string;
  count?: number;
  pages?: number;
}

interface BackfillJobBody {
  accountId: string;
  groupId: string;
  count?: number;
  intervalSeconds?: number;
  durationMinutes?: number;
}

export function registerHistoryRoutes(
  app: FastifyInstance,
  context: ViewerContext,
  broadcast: (payload: RealtimeEvent | { type: 'ready' }) => void,
): void {
  app.get<{ Querystring: { accountId: string; groupId: string } }>('/api/history/jobs/active', {
    schema: {
      querystring: {
        type: 'object', additionalProperties: false, required: ['accountId', 'groupId'],
        properties: { accountId: accountIdQS, groupId: groupIdQS },
      },
    },
  }, async (request) => {
    const { accountId, groupId } = request.query;
    return { job: await context.db.groups.getActiveHistoryJob(accountId, groupId) ?? null };
  });

  app.get<{ Params: { id: string } }>('/api/history/jobs/:id', {
    schema: {
      params: { type: 'object', additionalProperties: false, required: ['id'], properties: { id: idParam } },
    },
  }, async (request, reply) => {
    const id = Number.parseInt(request.params.id, 10);
    const job = await context.db.groups.getHistoryJob(id);
    if (!job) return reply.code(404).send({ error: 'job not found' });
    return { job };
  });

  app.post<{ Body: HistoryJobBody }>('/api/history/jobs', {
    schema: {
      body: {
        type: 'object', additionalProperties: false, required: ['accountId', 'groupId'],
        properties: {
          accountId: { type: 'string', minLength: 1 },
          groupId: { type: 'string', minLength: 1 },
          count: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
          pages: { type: 'integer', minimum: 1, maximum: 5, default: 1 },
        },
      },
    },
  }, async (request) => {
    const { accountId, groupId, count: pageCount = 20, pages: pageNum = 1 } = request.body;
    rootLogger.info({ accountId, groupId, count: pageCount, pages: pageNum }, 'history job enqueued');
    const job = await context.db.groups.enqueueHistoryJob(accountId, groupId, pageCount, pageNum);
    broadcast({
      type: 'history-job-updated',
      id: job.id, accountId: job.accountId, groupId: job.groupId,
      status: job.status, fetchedCount: job.fetchedCount,
      savedCount: job.savedCount, exhausted: job.exhausted,
      cursorMid: job.cursorMid, error: job.error,
    });
    return { ok: true, job };
  });

  // Deep backfill: walk a designated group's history back to the beginning, like
  // `npm run history --group …`. Runs in the collector until exhausted or stopped.
  app.post<{ Body: BackfillJobBody }>('/api/history/jobs/backfill', {
    schema: {
      body: {
        type: 'object', additionalProperties: false, required: ['accountId', 'groupId'],
        properties: {
          accountId: { type: 'string', minLength: 1 },
          groupId: { type: 'string', minLength: 1 },
          count: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
          intervalSeconds: { type: 'integer', minimum: 1, maximum: 3600, default: 6 },
          durationMinutes: { type: 'integer', minimum: 0, maximum: 10080, default: 0 },
        },
      },
    },
  }, async (request) => {
    const {
      accountId, groupId, count: requestCount = 20, intervalSeconds: interval = 6, durationMinutes = 0,
    } = request.body;
    const duration = durationMinutes * 60;
    rootLogger.info({ accountId, groupId, count: requestCount, intervalSeconds: interval, durationSeconds: duration }, 'history backfill enqueued');
    const job = await context.db.groups.enqueueBackfillJob(accountId, groupId, {
      requestCount,
      intervalSeconds: interval,
      durationSeconds: duration,
    });
    broadcast({
      type: 'history-job-updated',
      id: job.id, accountId: job.accountId, groupId: job.groupId,
      status: job.status, fetchedCount: job.fetchedCount,
      savedCount: job.savedCount, exhausted: job.exhausted,
      cursorMid: job.cursorMid, error: job.error,
    });
    return { ok: true, job };
  });

  // Stop a running/queued job — the "Ctrl+C" equivalent. The collector finishes the
  // current page (no data loss) and seals the job as canceled.
  app.post<{ Params: { id: string } }>('/api/history/jobs/:id/cancel', {
    schema: {
      params: { type: 'object', additionalProperties: false, required: ['id'], properties: { id: idParam } },
    },
  }, async (request, reply) => {
    const id = Number.parseInt(request.params.id, 10);
    const job = await context.db.groups.requestCancelHistoryJob(id);
    if (!job) return reply.code(404).send({ error: 'job not found' });
    rootLogger.info({ id, status: job.status }, 'history job cancel requested');
    broadcast({
      type: 'history-job-updated',
      id: job.id, accountId: job.accountId, groupId: job.groupId,
      status: job.status, fetchedCount: job.fetchedCount,
      savedCount: job.savedCount, exhausted: job.exhausted,
      cursorMid: job.cursorMid, error: job.error,
    });
    return { ok: true, job };
  });
}
