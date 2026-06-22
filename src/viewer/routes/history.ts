import type { FastifyInstance } from 'fastify';
import type { RealtimeEvent } from '../../types.js';
import { rootLogger } from '../../logger.js';
import { parseLimit, parseSafeInt } from '../services/common.js';
import type { ViewerContext } from '../context.js';

const accountIdQS = { type: 'string' as const, minLength: 1 };
const groupIdQS = { type: 'string' as const, minLength: 1 };
const idParam = { type: 'string' as const, pattern: '^\\d+$' as const };

export function registerHistoryRoutes(
  app: FastifyInstance,
  context: ViewerContext,
  broadcast: (payload: RealtimeEvent | { type: 'ready' }) => void,
): void {
  app.get('/api/history/jobs/active', {
    schema: {
      querystring: {
        type: 'object', required: ['accountId', 'groupId'],
        properties: { accountId: accountIdQS, groupId: groupIdQS },
      },
    },
  }, async (request) => {
    const { accountId, groupId } = (request.query || {}) as Record<string, string>;
    return { job: await context.db.groups.getActiveHistoryJob(accountId, groupId) ?? null };
  });

  app.get('/api/history/jobs/:id', {
    schema: {
      params: { type: 'object', required: ['id'], properties: { id: idParam } },
    },
  }, async (request, reply) => {
    const id = Number((request.params as Record<string, string>).id);
    const job = await context.db.groups.getHistoryJob(id);
    if (!job) return reply.code(404).send({ error: 'job not found' });
    return { job };
  });

  app.post('/api/history/jobs', {
    schema: {
      body: {
        type: 'object', required: ['accountId', 'groupId'],
        properties: {
          accountId: { type: 'string', minLength: 1 },
          groupId: { type: 'string', minLength: 1 },
          count: { type: 'number', minimum: 1, maximum: 100 },
          pages: { type: 'number', minimum: 1, maximum: 5 },
        },
      },
    },
  }, async (request) => {
    const { accountId, groupId, count, pages } = request.body as Record<string, unknown>;
    const pageCount = parseLimit(count, 20, 100);
    const pageNum = parseLimit(pages, 1, 5);
    rootLogger.info({ accountId, groupId, count: pageCount, pages: pageNum }, 'history job enqueued');
    const job = await context.db.groups.enqueueHistoryJob(String(accountId), String(groupId), pageCount, pageNum);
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
