import type { FastifyInstance } from 'fastify';
import * as XLSX from 'xlsx';
import type { RealtimeEvent } from '../../event-bus.js';
import { rootLogger } from '../../logger.js';
import { parseLimit, withActiveFlag } from '../services/common.js';
import { proxyAsset, refetchMissingFidMeta, sendGroupTextMessage } from '../services/weibo-client.js';
import type { ViewerContext } from '../context.js';

function compactMessages(messages: Array<Record<string, unknown>>, includeRaw = false): Array<Record<string, unknown>> {
  if (includeRaw) return messages;
  return messages.map(({ rawJson, ...message }) => message);
}

function parseSafeInt(value: string | undefined, defaultVal: number): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, Math.floor(n)) : defaultVal;
}

export async function registerApiRoutes(
  app: FastifyInstance,
  context: ViewerContext,
  broadcast: (payload: RealtimeEvent | { type: 'ready' }) => void,
): Promise<void> {
  // ---------------------------------------------------------------------------
  // Accounts
  // ---------------------------------------------------------------------------

  app.get('/api/accounts', async () => ({ accounts: context.db.listAccounts() }));

  app.post<{ Body: { accountId?: string; label?: string; profileDir?: string; enabled?: boolean } }>('/api/admin/accounts', async (request, reply) => {
    const body = request.body || {};
    if (!body.accountId || !body.profileDir) return reply.code(400).send({ error: 'accountId and profileDir are required' });
    context.db.upsertAccount({
      accountId: body.accountId,
      label: body.label || body.accountId,
      profileDir: body.profileDir,
      enabled: body.enabled !== false,
    });
    return { ok: true, account: context.db.getAccount(body.accountId) };
  });

  // ---------------------------------------------------------------------------
  // Groups
  // ---------------------------------------------------------------------------

  app.get<{ Params: { accountId: string } }>('/api/accounts/:accountId/groups', async (request) => ({
    groups: withActiveFlag(context, context.db.listGroups(decodeURIComponent(request.params.accountId))),
  }));

  app.patch<{ Params: { accountId: string; groupId: string }; Body: { tracked?: boolean } }>(
    '/api/admin/accounts/:accountId/groups/:groupId',
    async (request) => {
      context.db.setGroupTracked(decodeURIComponent(request.params.accountId), decodeURIComponent(request.params.groupId), Boolean(request.body?.tracked));
      return { ok: true };
    },
  );

  // Flat list — kept for the viewer's group column which doesn't always have accountId in scope
  app.get<{ Querystring: { accountId?: string } }>('/api/groups', async (request) => ({
    groups: withActiveFlag(context, context.db.listGroups(request.query.accountId || undefined)),
  }));

  // ---------------------------------------------------------------------------
  // Members — accountId is part of the composite key, so it belongs in the path
  // ---------------------------------------------------------------------------

  app.get<{ Params: { accountId: string; groupId: string }; Querystring: { limit?: string; offset?: string } }>(
    '/api/accounts/:accountId/groups/:groupId/members',
    async (request, reply) => {
      const accountId = decodeURIComponent(request.params.accountId);
      const groupId = decodeURIComponent(request.params.groupId);
      const { limit, offset } = request.query;
      const profiles = context.db.listUserProfiles({
        accountId,
        groupId,
        limit: parseLimit(limit, 200, 2000),
        offset: parseSafeInt(offset, 0),
      });
      const total = context.db.getGroupMemberCount(accountId, groupId);
      return { members: profiles, total };
    },
  );

  // ---------------------------------------------------------------------------
  // Messages
  // ---------------------------------------------------------------------------

  app.get<{ Querystring: { accountId?: string; groupId?: string; q?: string; limit?: string; raw?: string } }>('/api/messages', async (request) => ({
    messages: compactMessages(context.db.listMessages({
      accountId: request.query.accountId || undefined,
      groupId: request.query.groupId || undefined,
      search: request.query.q || undefined,
      limit: parseLimit(request.query.limit),
    }), request.query.raw === '1'),
  }));

  app.get<{ Querystring: { accountId?: string; groupId?: string; limit?: string; beforeMessageId?: string; afterMessageId?: string } }>(
    '/api/messages/window',
    async (request, reply) => {
      const accountId = request.query.accountId || '';
      const groupId = request.query.groupId || '';
      if (!accountId || !groupId) return reply.code(400).send({ error: 'accountId and groupId are required' });
      return {
        messages: compactMessages(context.db.messageWindow({
          accountId,
          groupId,
          limit: parseLimit(request.query.limit, 80, 200),
          beforeMessageId: request.query.beforeMessageId || undefined,
          afterMessageId: request.query.afterMessageId || undefined,
        })),
      };
    },
  );

  app.get<{ Querystring: { accountId?: string; groupId?: string; q?: string; limit?: string } }>(
    '/api/messages/search',
    async (request) => ({
      messages: context.db.listMessages({
        accountId: request.query.accountId || undefined,
        groupId: request.query.groupId || undefined,
        search: request.query.q || undefined,
        limit: parseLimit(request.query.limit, 100, 1000),
      }).reverse().map((message) => ({
        accountId: message.accountId,
        groupId: message.groupId,
        groupName: message.groupName,
        messageId: message.messageId,
        messageTime: message.messageTime,
        senderUid: message.senderUid,
        senderName: message.senderName,
        content: message.content,
        mediaType: message.mediaType,
      })),
    }),
  );

  app.get<{ Querystring: { accountId?: string; groupId?: string; messageId?: string; before?: string; after?: string; raw?: string } }>(
    '/api/messages/context',
    async (request, reply) => {
      const { accountId = '', groupId = '', messageId = '' } = request.query;
      if (!accountId || !groupId || !messageId) return reply.code(400).send({ error: 'accountId, groupId and messageId are required' });
      return {
        messages: compactMessages(context.db.messageContext({
          accountId,
          groupId,
          messageId,
          before: parseSafeInt(request.query.before, 30),
          after: parseSafeInt(request.query.after, 30),
        }), request.query.raw === '1'),
        targetMessageId: messageId,
      };
    },
  );

  app.get<{ Querystring: { accountId?: string; groupId?: string; date?: string } }>(
    '/api/messages/jump',
    async (request, reply) => {
      const { accountId = '', groupId = '', date = '' } = request.query;
      if (!accountId || !groupId || !date) return reply.code(400).send({ error: 'accountId, groupId and date are required' });
      // End of selected date in UTC (23:59:59Z), so we land on the last message of that day
      const beforeTs = Math.floor(new Date(date + 'T23:59:59Z').getTime() / 1000);
      if (isNaN(beforeTs)) return reply.code(400).send({ error: 'invalid date format, expected YYYY-MM-DD' });
      const messageId = context.db.findMessageNearDate(accountId, groupId, beforeTs);
      return { messageId: messageId ?? null };
    },
  );

  app.post<{ Body: { accountId?: string; groupId?: string; content?: string } }>('/api/messages/send', async (request, reply) => {
    const accountId = request.body?.accountId?.trim();
    const groupId = request.body?.groupId?.trim();
    const content = request.body?.content?.trim();
    if (!accountId || !groupId || !content) return reply.code(400).send({ error: 'accountId, groupId and content are required' });
    rootLogger.info({ accountId, groupId, len: content.length }, 'message send');
    const event = await sendGroupTextMessage(context, accountId, groupId, content);
    broadcast(event);
    return { ok: true, event };
  });

  // ---------------------------------------------------------------------------
  // History jobs — static route (/active) must be registered before /:id
  // ---------------------------------------------------------------------------

  app.get<{ Querystring: { accountId?: string; groupId?: string } }>('/api/history/jobs/active', async (request, reply) => {
    const accountId = request.query.accountId?.trim();
    const groupId = request.query.groupId?.trim();
    if (!accountId || !groupId) return reply.code(400).send({ error: 'accountId and groupId are required' });
    return { job: context.db.getActiveHistoryJob(accountId, groupId) ?? null };
  });

  app.get<{ Params: { id: string } }>('/api/history/jobs/:id', async (request, reply) => {
    const id = Number(request.params.id);
    if (!Number.isFinite(id) || id <= 0) return reply.code(400).send({ error: 'invalid job id' });
    const job = context.db.getHistoryJob(id);
    if (!job) return reply.code(404).send({ error: 'job not found' });
    return { job };
  });

  app.post<{ Body: { accountId?: string; groupId?: string; count?: number; pages?: number } }>('/api/history/jobs', async (request, reply) => {
    const accountId = request.body?.accountId?.trim();
    const groupId = request.body?.groupId?.trim();
    if (!accountId || !groupId) return reply.code(400).send({ error: 'accountId and groupId are required' });
    const count = parseLimit(request.body?.count, 20, 100);
    const pages = parseLimit(request.body?.pages, 1, 5);
    rootLogger.info({ accountId, groupId, count, pages }, 'history job enqueued');
    const job = context.db.enqueueHistoryJob(accountId, groupId, count, pages);
    const payload = {
      type: 'history-job-updated' as const,
      id: job.id,
      accountId: job.accountId,
      groupId: job.groupId,
      status: job.status,
      fetchedCount: job.fetchedCount,
      savedCount: job.savedCount,
      exhausted: job.exhausted,
      cursorMid: job.cursorMid,
      error: job.error,
    };
    broadcast(payload);
    return { ok: true, job };
  });

  // ---------------------------------------------------------------------------
  // Assets
  // ---------------------------------------------------------------------------

  app.get<{ Querystring: { accountId?: string; url?: string; filename?: string } }>('/api/assets/proxy', async (request, reply) => {
    const accountId = request.query.accountId;
    const assetUrl = request.query.url;
    if (!accountId || !assetUrl) return reply.code(400).send({ error: 'accountId and url are required' });
    try {
      const proxied = await proxyAsset(context, accountId, assetUrl);
      for (const [name, value] of Object.entries(proxied.headers)) reply.header(name, value);
      const filename = request.query.filename;
      if (filename) {
        const safe = filename.replace(/[^\w一-鿿　-〿＀-￯.\-_ ()[\]]/g, '_');
        reply.header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(safe)}`);
      }
      return reply.code(proxied.status).send(proxied.body);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const status = /not found/i.test(message) ? 404 : /required|allowed|cookies/i.test(message) ? 400 : 500;
      return reply.code(status).send({ error: message });
    }
  });

  // ---------------------------------------------------------------------------
  // Admin — stats, export, jobs log, users
  // ---------------------------------------------------------------------------

  app.get('/api/admin/stats', async () => context.db.getAdminStats());

  app.get<{ Querystring: { period?: string; accountId?: string; groupId?: string } }>(
    '/api/admin/stats/timeseries',
    async (request) => {
      const { period = 'daily', accountId, groupId } = request.query;
      const p = ['daily', 'weekly', 'monthly'].includes(period) ? (period as 'daily' | 'weekly' | 'monthly') : 'daily';
      return { buckets: context.db.getMessageTimeSeries(p, accountId, groupId) };
    },
  );

  app.get<{ Querystring: { keyword?: string; period?: string; accountId?: string; groupId?: string } }>(
    '/api/admin/stats/keyword',
    async (request, reply) => {
      const { keyword = '', period = 'daily', accountId, groupId } = request.query;
      if (!keyword.trim()) return reply.code(400).send({ error: 'keyword is required' });
      const p = ['daily', 'weekly', 'monthly'].includes(period) ? (period as 'daily' | 'weekly' | 'monthly') : 'daily';
      return { buckets: context.db.getKeywordTimeSeries(keyword.trim(), p, accountId, groupId) };
    },
  );

  app.get<{ Querystring: { accountId?: string; groupId?: string; from?: string; to?: string; format?: string } }>(
    '/api/admin/export',
    async (request, reply) => {
      const { accountId = '', groupId = '', from, to, format = 'csv' } = request.query;
      if (!accountId || !groupId) return reply.code(400).send({ error: 'accountId and groupId are required' });
      // Append 'Z' so dates are interpreted as UTC midnight, not server-local time
      const fromTs = from ? Math.floor(new Date(from + 'T00:00:00Z').getTime() / 1000) : undefined;
      const toTs = to ? Math.floor(new Date(to + 'T23:59:59Z').getTime() / 1000) : undefined;
      const rows = context.db.exportMessages({ accountId, groupId, from: fromTs, to: toTs });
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
        // Auto-width: cap content column at 60 chars
        ws['!cols'] = [12, 20, 16, 16, 14, 60].map((w) => ({ wch: w }));
        const wb = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(wb, ws, '消息');
        const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
        reply.header('content-type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        reply.header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(safeBase + '.xlsx')}`);
        return reply.send(buf);
      }

      // Default: CSV with UTF-8 BOM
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
    },
  );

  app.get<{ Querystring: { accountId?: string; status?: string; limit?: string; offset?: string } }>(
    '/api/admin/history-jobs',
    async (request) => {
      const { accountId, status, limit, offset } = request.query;
      return context.db.listHistoryJobsAdmin({
        accountId: accountId || undefined,
        status: status || undefined,
        limit: parseSafeInt(limit, 50),
        offset: parseSafeInt(offset, 0),
      });
    },
  );

  app.post('/api/admin/refetch-fid-meta', async () => {
    const result = await refetchMissingFidMeta(context);
    return { ok: true, ...result };
  });

  // ---------------------------------------------------------------------------
  // Admin — destructive: accountId belongs in the path, not the query string
  // ---------------------------------------------------------------------------

  app.delete<{ Params: { accountId: string }; Querystring: { groupId?: string } }>(
    '/api/admin/accounts/:accountId/messages',
    async (request) => {
      const accountId = decodeURIComponent(request.params.accountId);
      const groupId = request.query.groupId || undefined;
      const deleted = context.db.deleteMessages(accountId, groupId);
      rootLogger.info({ accountId, groupId: groupId ?? null, deleted }, 'messages deleted');
      return { ok: true, deleted };
    },
  );

  // ---------------------------------------------------------------------------
  // Users
  // ---------------------------------------------------------------------------

  app.get<{ Querystring: { accountId?: string; groupId?: string; limit?: string; offset?: string } }>('/api/users', async (request) => {
    const { accountId, groupId, limit, offset } = request.query;
    const opts = {
      accountId: accountId || undefined,
      groupId: groupId || undefined,
    };
    const profiles = context.db.listUserProfiles({ ...opts, limit: parseLimit(limit, 200, 2000), offset: parseSafeInt(offset, 0) });
    const total = context.db.countUserProfiles(opts);
    return { users: profiles, total };
  });

  app.get<{ Params: { uid: string } }>('/api/users/:uid', async (request, reply) => {
    const profile = context.db.getUserProfile(decodeURIComponent(request.params.uid));
    if (!profile) return reply.code(404).send({ error: 'User not found' });
    return { user: profile };
  });
}
