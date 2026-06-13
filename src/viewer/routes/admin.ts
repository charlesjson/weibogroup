import type { FastifyInstance } from 'fastify';
import * as XLSX from 'xlsx';
import { rootLogger } from '../../logger.js';
import { parseSafeInt } from '../services/common.js';
import { refetchMissingFidMeta } from '../services/weibo-client.js';
import type { ViewerContext } from '../context.js';

const accountIdQS = { type: 'string' as const, minLength: 1 };
const groupIdQS = { type: 'string' as const, minLength: 1 };
const accountIdParam = { type: 'string' as const };
const idParam = { type: 'string' as const, pattern: '^\\d+$' as const };

export function registerAdminRoutes(app: FastifyInstance, context: ViewerContext): void {
  // Stats
  app.get('/api/admin/stats', async () => context.db.getAdminStats());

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
    return { users: await context.db.getUserMessageStats(accountId, groupId || undefined) };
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
    return { buckets: await context.db.getMessageTimeSeries(p, accountId, groupId) };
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
    return { buckets: await context.db.getKeywordTimeSeries(keyword!.trim(), p, accountId, groupId) };
  });

  app.get('/api/admin/stats/wordcloud', {
    schema: {
      querystring: {
        type: 'object',
        properties: {
          accountId: { type: 'string' }, groupId: { type: 'string' },
          from: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
          to: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
          limit: { type: 'string', pattern: '^\\d+$' },
        },
      },
    },
  }, async (request) => {
    const { accountId, groupId, from, to, limit } = (request.query || {}) as Record<string, string | undefined>;
    const fromTs = from ? Math.floor(new Date(from + 'T00:00:00Z').getTime() / 1000) : undefined;
    const toTs = to ? Math.floor(new Date(to + 'T23:59:59Z').getTime() / 1000) : undefined;
    const { buildWordCloud } = await import('../../services/wordcloud.js');
    return {
      words: await buildWordCloud(context.db, {
        accountId, groupId, fromTs, toTs,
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
          format: { type: 'string', enum: ['csv', 'xlsx'] },
        },
      },
    },
  }, async (request, reply) => {
    const { accountId, groupId, from, to, format = 'csv' } = (request.query || {}) as Record<string, string | undefined>;
    const fromTs = from ? Math.floor(new Date(from + 'T00:00:00Z').getTime() / 1000) : undefined;
    const toTs = to ? Math.floor(new Date(to + 'T23:59:59Z').getTime() / 1000) : undefined;
    const rows = await context.db.exportMessages({ accountId: accountId!, groupId: groupId!, from: fromTs, to: toTs });
    rootLogger.info({ accountId, groupId, from, to, format, rows: rows.length }, 'export');

    const fmtTime = (ts: number | null) => {
      if (ts == null) return '';
      return new Date(ts * 1000).toISOString().replace('T', ' ').slice(0, 19);
    };
    const baseFilename = `messages_${groupId}_${from ?? 'all'}_${to ?? 'now'}`;
    const safeBase = baseFilename.replace(/[^\w\-_.]/g, '_');

    if (format === 'xlsx') {
      const sheetData = [
        ['消息ID', '时间', '发送者UID', '发送者昵称', '消息类型', '内容'],
        ...rows.map((r) => [r.messageId, fmtTime(r.messageTime), r.senderUid ?? '', r.senderName ?? '', r.messageKind, r.content ?? '']),
      ];
      const ws = XLSX.utils.aoa_to_sheet(sheetData);
      ws['!cols'] = [12, 20, 16, 16, 14, 60].map((w) => ({ wch: w }));
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, '消息');
      const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
      reply.header('content-type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      reply.header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(safeBase + '.xlsx')}`);
      return reply.send(buf);
    }

    const csvEscape = (v: string | null | undefined) => {
      if (v == null) return '';
      const s = String(v).replace(/\r\n?|\n/g, ' ');
      return s.includes(',') || s.includes('"') ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const header = '消息ID,时间,发送者UID,发送者昵称,消息类型,内容\n';
    const body = rows
      .map((r) => [r.messageId, fmtTime(r.messageTime), r.senderUid, r.senderName, r.messageKind, r.content]
        .map(csvEscape).join(','))
      .join('\n');
    reply.header('content-type', 'text/csv; charset=utf-8');
    reply.header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(safeBase + '.csv')}`);
    return '﻿' + header + body;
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
    return context.db.listHistoryJobsAdmin({
      accountId: accountId || undefined, status: status || undefined,
      limit: parseSafeInt(limit, 50), offset: parseSafeInt(offset, 0),
    });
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
    const deleted = await context.db.deleteMessages(decodeURIComponent(accountId), groupId || undefined);
    rootLogger.info({ accountId, groupId: groupId ?? null, deleted }, 'messages deleted');
    return { ok: true, deleted };
  });

  app.post('/api/admin/refetch-fid-meta', async () => {
    const result = await refetchMissingFidMeta(context);
    return { ok: true, ...result };
  });
}
