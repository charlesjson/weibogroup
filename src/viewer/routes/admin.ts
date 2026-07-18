import type { FastifyInstance } from 'fastify';
import { rootLogger } from '../../logger.js';
import { parseDayRange } from '../services/common.js';
import { buildAccountWorkerHealth } from '../services/crawler-health.js';
import { exportFilenameBase, sendMessageExport, type ExportFormat } from '../services/export.js';
import { buildWordCloudResult } from '../../services/wordcloud.js';
import type { ViewerContext } from '../context.js';

const accountIdQS = { type: 'string' as const, minLength: 1 };
const groupIdQS = { type: 'string' as const, minLength: 1 };
const accountIdParam = { type: 'string' as const, minLength: 1 };
const idParam = { type: 'string' as const, pattern: '^\\d+$' as const };
const TIME_SERIES_PERIODS = ['daily', 'weekly', 'monthly'] as const;
type TimeSeriesPeriod = (typeof TIME_SERIES_PERIODS)[number];

interface AdminStatsScopeQuery {
  accountId?: string;
  groupId?: string;
}

interface AdminTimeSeriesQuery extends AdminStatsScopeQuery {
  period?: TimeSeriesPeriod;
}

interface AdminKeywordStatsQuery extends AdminTimeSeriesQuery {
  keyword: string;
}

interface AdminWordCloudQuery extends AdminStatsScopeQuery {
  senderUid?: string;
  from?: string;
  to?: string;
  limit?: number;
}

interface AdminExportQuery {
  accountId: string;
  groupId: string;
  from?: string;
  to?: string;
  format?: ExportFormat;
  limit?: number;
}

interface AdminHistoryJobsQuery {
  accountId?: string;
  status?: string;
  limit?: number;
  offset?: number;
}

function timeSeriesPeriod(value: unknown): TimeSeriesPeriod {
  return TIME_SERIES_PERIODS.find((period: TimeSeriesPeriod) => period === value) ?? 'daily';
}

export function registerAdminRoutes(app: FastifyInstance, context: ViewerContext): void {
  // Stats
  app.get('/api/admin/stats', {
    schema: { querystring: { type: 'object', additionalProperties: false } },
  }, async () => context.db.messages.getAdminStats());

  app.get<{ Querystring: AdminStatsScopeQuery }>('/api/admin/stats/users', {
    schema: {
      querystring: {
        type: 'object', additionalProperties: false,
        properties: { accountId: accountIdQS, groupId: groupIdQS },
      },
    },
  }, async (request, reply) => {
    const { accountId, groupId } = request.query;
    if (groupId && !accountId) {
      return reply.code(400).send({ code: 'ACCOUNT_ID_REQUIRED', error: 'accountId is required when groupId is provided' });
    }
    if (!accountId) return { users: [] };
    return { users: await context.db.messages.getUserMessageStats(accountId, groupId) };
  });

  app.get<{ Querystring: AdminTimeSeriesQuery }>('/api/admin/stats/timeseries', {
    schema: {
      querystring: {
        type: 'object', additionalProperties: false,
        properties: {
          period: { type: 'string', enum: ['daily', 'weekly', 'monthly'] },
          accountId: accountIdQS, groupId: groupIdQS,
        },
      },
    },
  }, async (request, reply) => {
    const { period = 'daily', accountId, groupId } = request.query;
    if (groupId && !accountId) {
      return reply.code(400).send({ code: 'ACCOUNT_ID_REQUIRED', error: 'accountId is required when groupId is provided' });
    }
    const p: TimeSeriesPeriod = timeSeriesPeriod(period);
    return { buckets: await context.db.messages.getMessageTimeSeries(
      p, accountId, groupId, { timezone: context.config.timezone },
    ) };
  });

  app.get<{ Querystring: AdminKeywordStatsQuery }>('/api/admin/stats/keyword', {
    schema: {
      querystring: {
        type: 'object', additionalProperties: false, required: ['keyword'],
        properties: {
          keyword: { type: 'string', minLength: 1 },
          period: { type: 'string', enum: ['daily', 'weekly', 'monthly'] },
          accountId: accountIdQS, groupId: groupIdQS,
        },
      },
    },
  }, async (request, reply) => {
    const { keyword, period = 'daily', accountId, groupId } = request.query;
    if (groupId && !accountId) {
      return reply.code(400).send({ code: 'ACCOUNT_ID_REQUIRED', error: 'accountId is required when groupId is provided' });
    }
    const normalizedKeyword = keyword?.trim() ?? '';
    if (!normalizedKeyword) {
      return reply.code(400).send({ code: 'INVALID_KEYWORD', error: 'keyword must not be blank' });
    }
    const p: TimeSeriesPeriod = timeSeriesPeriod(period);
    return { buckets: await context.db.keywords.getKeywordTimeSeries(
      normalizedKeyword, p, accountId, groupId, context.config.timezone,
    ) };
  });

  app.get<{ Querystring: AdminWordCloudQuery }>('/api/admin/stats/wordcloud', {
    schema: {
      querystring: {
        type: 'object', additionalProperties: false,
        properties: {
          accountId: accountIdQS, groupId: groupIdQS,
          senderUid: { type: 'string', minLength: 1 },
          from: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
          to: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
          limit: { type: 'integer', minimum: 1, maximum: 200, default: 100 },
        },
      },
    },
  }, async (request, reply) => {
    const { accountId, groupId, senderUid, from, to, limit = 100 } = request.query;
    if (groupId && !accountId) {
      return reply.code(400).send({ code: 'ACCOUNT_ID_REQUIRED', error: 'accountId is required when groupId is provided' });
    }
    const range = parseDayRange(from, to, context.config.timezone);
    if (!range.ok) return reply.code(400).send({ code: range.code, error: range.error });
    return buildWordCloudResult(context.db, {
      accountId, groupId, senderUid,
      fromTs: range.fromTs, toTs: range.toTs,
      limit,
    });
  });

  // Export
  app.get<{ Querystring: AdminExportQuery }>('/api/admin/export', {
    schema: {
      querystring: {
        type: 'object', additionalProperties: false, required: ['accountId', 'groupId'],
        properties: {
          accountId: accountIdQS, groupId: groupIdQS,
          from: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
          to: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
          format: { type: 'string', enum: ['csv', 'xlsx', 'json'] },
          limit: { type: 'integer', minimum: 1, maximum: 100000 },
        },
      },
    },
  }, async (request, reply) => {
    const { accountId, groupId, from, to, format = 'csv', limit } = request.query;
    const range = parseDayRange(from, to, context.config.timezone);
    if (!range.ok) return reply.code(400).send({ code: range.code, error: range.error });
    const exported = await context.db.messages.exportMessagesResult({
      accountId, groupId, from: range.fromTs, to: range.toTs, limit,
    });
    rootLogger.info({ accountId, groupId, from, to, format, rows: exported.rows.length }, 'export');

    return sendMessageExport(
      reply, exported, format, exportFilenameBase(groupId, from, to), context.config.timezone,
    );
  });

  app.get<{ Querystring: AdminHistoryJobsQuery }>('/api/admin/history-jobs', {
    schema: {
      querystring: {
        type: 'object', additionalProperties: false,
        properties: {
          accountId: accountIdQS, status: { type: 'string', minLength: 1 },
          limit: { type: 'integer', minimum: 1, maximum: 200, default: 50 },
          offset: { type: 'integer', minimum: 0, default: 0 },
        },
      },
    },
  }, async (request) => {
    const { accountId, status, limit = 50, offset = 0 } = request.query;
    const [result, now, accounts, heartbeats] = await Promise.all([
      context.db.groups.listHistoryJobsAdmin({
        accountId, status, limit, offset,
      }),
      context.db.groups.currentEpoch(),
      context.db.accounts.listCrawlerAccounts(),
      context.db.heartbeats.listHeartbeats(),
    ]);
    const workerHealthByAccount = buildAccountWorkerHealth(accounts, heartbeats, now);
    return {
      ...result,
      jobs: result.jobs.map((job) => {
        const workerOnline = workerHealthByAccount.get(job.accountId)?.online ?? false;
        const runtimeStatus = !workerOnline && (job.status === 'running' || job.status === 'canceling')
          ? 'paused'
          : job.status;
        return { ...job, workerOnline, runtimeStatus };
      }),
    };
  });

  // Destructive
  app.delete<{ Params: { accountId: string }; Querystring: { groupId?: string } }>('/api/admin/accounts/:accountId/messages', {
    schema: {
      params: {
        type: 'object', additionalProperties: false, required: ['accountId'],
        properties: { accountId: accountIdParam },
      },
      querystring: {
        type: 'object', additionalProperties: false, properties: { groupId: groupIdQS },
      },
    },
  }, async (request) => {
    const { accountId } = request.params;
    const { groupId } = request.query;
    const deleted = await context.db.messages.deleteMessages(decodeURIComponent(accountId), groupId);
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
