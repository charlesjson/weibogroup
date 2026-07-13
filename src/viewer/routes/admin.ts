import type { FastifyInstance } from 'fastify';
import { rootLogger } from '../../logger.js';
import { parseSafeInt, dayStartEpoch, dayEndEpoch } from '../services/common.js';
import { isWorkerHeartbeatOnline } from '../services/crawler-health.js';
import { buildMessageExport, exportFilenameBase, type ExportFormat } from '../services/export.js';
import { buildWordCloud } from '../../services/wordcloud.js';
import type { ViewerContext } from '../context.js';

const accountIdQS = { type: 'string' as const, minLength: 1 };
const groupIdQS = { type: 'string' as const, minLength: 1 };
const accountIdParam = { type: 'string' as const };
const idParam = { type: 'string' as const, pattern: '^\\d+$' as const };

export function registerAdminRoutes(app: FastifyInstance, context: ViewerContext): void {
  // Stats
  app.get('/api/admin/stats', async () => context.db.messages.getAdminStats());

  app.get('/api/admin/stats/users', {
    schema: {
      querystring: {
        type: 'object',
        properties: { accountId: { type: 'string' }, groupId: { type: 'string' } },
      },
    },
  }, async (request) => {
    const { accountId, groupId } = (request.query || {}) as Record<string, string | undefined>;
    if (!accountId) return { users: [] };
    return { users: await context.db.messages.getUserMessageStats(accountId, groupId || undefined) };
  });

  app.get('/api/admin/stats/timeseries', {
    schema: {
      querystring: {
        type: 'object',
        properties: {
          period: { type: 'string', enum: ['daily', 'weekly', 'monthly'] },
          accountId: { type: 'string' }, groupId: { type: 'string' },
        },
      },
    },
  }, async (request) => {
    const { period = 'daily', accountId, groupId } = (request.query || {}) as Record<string, string | undefined>;
    const p = (['daily', 'weekly', 'monthly'] as const).includes(period as any) ? (period as 'daily' | 'weekly' | 'monthly') : 'daily';
    return { buckets: await context.db.messages.getMessageTimeSeries(p, accountId, groupId) };
  });

  app.get('/api/admin/stats/keyword', {
    schema: {
      querystring: {
        type: 'object', required: ['keyword'],
        properties: {
          keyword: { type: 'string', minLength: 1 },
          period: { type: 'string', enum: ['daily', 'weekly', 'monthly'] },
          accountId: { type: 'string' }, groupId: { type: 'string' },
        },
      },
    },
  }, async (request) => {
    const { keyword, period = 'daily', accountId, groupId } = (request.query || {}) as Record<string, string | undefined>;
    const p = (['daily', 'weekly', 'monthly'] as const).includes(period as any) ? (period as 'daily' | 'weekly' | 'monthly') : 'daily';
    return { buckets: await context.db.keywords.getKeywordTimeSeries(keyword!.trim(), p, accountId, groupId) };
  });

  app.get('/api/admin/stats/wordcloud', {
    schema: {
      querystring: {
        type: 'object',
        properties: {
          accountId: { type: 'string' }, groupId: { type: 'string' }, senderUid: { type: 'string' },
          from: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
          to: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
          limit: { type: 'string', pattern: '^\\d+$' },
        },
      },
    },
  }, async (request) => {
    const { accountId, groupId, senderUid, from, to, limit } = (request.query || {}) as Record<string, string | undefined>;
    const fromTs = dayStartEpoch(from, context.config.timezone);
    const toTs = dayEndEpoch(to, context.config.timezone);
    return {
      words: await buildWordCloud(context.db, {
        accountId, groupId, senderUid: senderUid || undefined, fromTs, toTs,
        limit: limit ? Number(limit) : 100,
      }),
    };
  });

  // Export
  app.get('/api/admin/export', {
    schema: {
      querystring: {
        type: 'object', required: ['accountId', 'groupId'],
        properties: {
          accountId: accountIdQS, groupId: groupIdQS,
          from: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
          to: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
          format: { type: 'string', enum: ['csv', 'xlsx', 'json'] },
        },
      },
    },
  }, async (request, reply) => {
    const { accountId, groupId, from, to, format = 'csv' } = (request.query || {}) as Record<string, string | undefined>;
    const rows = await context.db.messages.exportMessages({
      accountId: accountId!, groupId: groupId!, from: dayStartEpoch(from, context.config.timezone), to: dayEndEpoch(to, context.config.timezone),
    });
    rootLogger.info({ accountId, groupId, from, to, format, rows: rows.length }, 'export');

    const artifact = buildMessageExport(rows, format as ExportFormat, exportFilenameBase(groupId!, from, to), context.config.timezone);
    reply.header('content-type', artifact.contentType);
    reply.header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(artifact.filename)}`);
    return reply.send(artifact.body);
  });

  app.get('/api/admin/history-jobs', {
    schema: {
      querystring: {
        type: 'object',
        properties: {
          accountId: { type: 'string' }, status: { type: 'string' },
          limit: { type: 'string', pattern: '^\\d+$' },
          offset: { type: 'string', pattern: '^\\d+$' },
        },
      },
    },
  }, async (request) => {
    const { accountId, status, limit, offset } = (request.query || {}) as Record<string, string | undefined>;
    const [result, now, accounts, heartbeats] = await Promise.all([
      context.db.groups.listHistoryJobsAdmin({
        accountId: accountId || undefined, status: status || undefined,
        limit: parseSafeInt(limit, 50), offset: parseSafeInt(offset, 0),
      }),
      context.db.groups.currentEpoch(),
      context.db.accounts.listCrawlerAccounts(),
      context.db.heartbeats.listHeartbeats(),
    ]);
    const workerKeyByAccount = new Map(accounts.map((account) => [
      account.accountId,
      account.configId || account.accountId,
    ]));
    const heartbeatByWorker = new Map(heartbeats.map((heartbeat) => [heartbeat.workerKey, heartbeat]));
    return {
      ...result,
      jobs: result.jobs.map((job) => {
        const heartbeat = heartbeatByWorker.get(workerKeyByAccount.get(job.accountId) || job.accountId);
        const workerOnline = isWorkerHeartbeatOnline(heartbeat?.lastBeatAt, now);
        const runtimeStatus = !workerOnline && (job.status === 'running' || job.status === 'canceling')
          ? 'paused'
          : job.status;
        return { ...job, workerOnline, runtimeStatus };
      }),
    };
  });

  // Destructive
  app.delete('/api/admin/accounts/:accountId/messages', {
    schema: {
      params: {
        type: 'object', required: ['accountId'],
        properties: { accountId: accountIdParam },
      },
      querystring: {
        type: 'object', properties: { groupId: { type: 'string' } },
      },
    },
  }, async (request) => {
    const { accountId } = request.params as Record<string, string>;
    const { groupId } = (request.query || {}) as Record<string, string | undefined>;
    const deleted = await context.db.messages.deleteMessages(decodeURIComponent(accountId), groupId || undefined);
    rootLogger.info({ accountId, groupId: groupId ?? null, deleted }, 'messages deleted');
    return { ok: true, deleted };
  });

  app.post('/api/admin/refetch-fid-meta', async () => {
    const broken = await context.db.messages.listBrokenFidAssets();
    const groups = new Map<string, { accountId: string; groupId: string }>();
    for (const asset of broken) {
      groups.set(`${asset.accountId}:${asset.groupId}`, { accountId: asset.accountId, groupId: asset.groupId });
    }
    await Promise.all([...groups.values()].map(({ accountId, groupId }) => context.db.commands.enqueueCommand({
      accountId,
      groupId,
      kind: 'repair-fids',
      ttlSeconds: 300,
    })));
    return { ok: true, total: broken.length, updated: 0, failed: 0, queued: groups.size };
  });
}
