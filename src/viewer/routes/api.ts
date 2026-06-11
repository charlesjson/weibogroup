import type { FastifyInstance, FastifySchema } from 'fastify';
import * as XLSX from 'xlsx';
import type { RealtimeEvent } from '../../types.js';
import { rootLogger } from '../../logger.js';
import { parseLimit, withActiveFlag } from '../services/common.js';
import { proxyAsset, refetchMissingFidMeta, sendGroupTextMessage } from '../services/weibo-client.js';
import type { ViewerContext } from '../context.js';

// ── Shared JSON Schema fragments ──────────────────────────────────────────────

const accountIdParam = { type: 'string' as const, minLength: 1 };
const groupIdParam = { type: 'string' as const, minLength: 1 };

const requiredAccountGroupQS: FastifySchema = {
  querystring: {
    type: 'object',
    required: ['accountId', 'groupId'],
    properties: { accountId: accountIdParam, groupId: groupIdParam },
  },
};

const requiredAccountGroupMessageQS: FastifySchema = {
  querystring: {
    type: 'object',
    required: ['accountId', 'groupId', 'messageId'],
    properties: {
      accountId: accountIdParam,
      groupId: groupIdParam,
      messageId: { type: 'string', minLength: 1 },
    },
  },
};

// ── Helpers ──────────────────────────────────────────────────────────────────

function compactMessages(messages: Array<Record<string, unknown>>, includeRaw = false): Array<Record<string, unknown>> {
  if (includeRaw) return messages;
  return messages.map(({ rawJson, ...message }) => message);
}

function parseSafeInt(value: string | undefined, defaultVal: number): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, Math.floor(n)) : defaultVal;
}

const MAX_CONTENT_LENGTH = 5000;

export async function registerApiRoutes(
  app: FastifyInstance,
  context: ViewerContext,
  broadcast: (payload: RealtimeEvent | { type: 'ready' }) => void,
): Promise<void> {
  // ---------------------------------------------------------------------------
  // Accounts
  // ---------------------------------------------------------------------------

  app.get('/api/accounts', async () => ({ accounts: await context.db.listAccounts() }));

  app.post('/api/admin/accounts', {
    schema: {
      body: {
        type: 'object',
        required: ['accountId', 'profileDir'],
        properties: {
          accountId: { type: 'string', minLength: 1 },
          profileDir: { type: 'string', minLength: 1 },
          label: { type: 'string' },
          enabled: { type: 'boolean' },
        },
      },
    },
  }, async (request) => {
    const { accountId, profileDir, label, enabled } = request.body as Record<string, unknown>;
    await context.db.upsertAccount({
      accountId: String(accountId),
      label: String(label || accountId),
      profileDir: String(profileDir),
      enabled: enabled !== false,
    });
    return { ok: true, account: await context.db.getAccount(String(accountId)) };
  });

  // ---------------------------------------------------------------------------
  // Groups
  // ---------------------------------------------------------------------------

  app.get('/api/accounts/:accountId/groups', async (request) => {
    const { accountId } = request.params as Record<string, string>;
    return { groups: withActiveFlag(context, await context.db.listGroups(decodeURIComponent(accountId))) };
  });

  app.patch('/api/admin/accounts/:accountId/groups/:groupId', async (request) => {
    const { accountId, groupId } = request.params as Record<string, string>;
    const { tracked } = (request.body || {}) as Record<string, unknown>;
    await context.db.setGroupTracked(decodeURIComponent(accountId), decodeURIComponent(groupId), Boolean(tracked));
    return { ok: true };
  });

  app.get('/api/groups', async (request) => {
    const { accountId } = (request.query || {}) as Record<string, string | undefined>;
    return { groups: withActiveFlag(context, await context.db.listGroups(accountId || undefined)) };
  });

  // ---------------------------------------------------------------------------
  // Members
  // ---------------------------------------------------------------------------

  app.get('/api/accounts/:accountId/groups/:groupId/members', async (request) => {
    const { accountId, groupId } = request.params as Record<string, string>;
    const { limit, offset } = (request.query || {}) as Record<string, string | undefined>;
    const aid = decodeURIComponent(accountId);
    const gid = decodeURIComponent(groupId);
    const profiles = await context.db.listUserProfiles({
      accountId: aid,
      groupId: gid,
      limit: parseLimit(limit, 200, 2000),
      offset: parseSafeInt(offset, 0),
    });
    const total = await context.db.getGroupMemberCount(aid, gid);
    return { members: profiles, total };
  });

  // ---------------------------------------------------------------------------
  // Messages
  // ---------------------------------------------------------------------------

  app.get('/api/messages', async (request) => {
    const { accountId, groupId, q, limit, raw } = (request.query || {}) as Record<string, string | undefined>;
    return {
      messages: compactMessages(await context.db.listMessages({
        accountId: accountId || undefined,
        groupId: groupId || undefined,
        search: q || undefined,
        limit: parseLimit(limit),
      }), raw === '1'),
    };
  });

  app.get('/api/messages/window', {
    schema: {
      querystring: {
        type: 'object',
        required: ['accountId', 'groupId'],
        properties: {
          accountId: accountIdParam,
          groupId: groupIdParam,
          limit: { type: 'string' },
          beforeMessageId: { type: 'string' },
          afterMessageId: { type: 'string' },
        },
      },
    },
  }, async (request) => {
    const { accountId, groupId, limit, beforeMessageId, afterMessageId } = (request.query || {}) as Record<string, string | undefined>;
    return {
      messages: compactMessages(await context.db.messageWindow({
        accountId: accountId!,
        groupId: groupId!,
        limit: parseLimit(limit, 80, 200),
        beforeMessageId: beforeMessageId || undefined,
        afterMessageId: afterMessageId || undefined,
      })),
    };
  });

  app.get('/api/messages/search', async (request) => {
    const { accountId, groupId, q, limit } = (request.query || {}) as Record<string, string | undefined>;
    return {
      messages: (await context.db.listMessages({
        accountId: accountId || undefined,
        groupId: groupId || undefined,
        search: q || undefined,
        limit: parseLimit(limit, 100, 1000),
      })).reverse().map((message) => ({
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
    };
  });

  app.get('/api/messages/context', {
    schema: requiredAccountGroupMessageQS,
  }, async (request) => {
    const { accountId, groupId, messageId, before, after, raw } = (request.query || {}) as Record<string, string | undefined>;
    return {
      messages: compactMessages(await context.db.messageContext({
        accountId: accountId!,
        groupId: groupId!,
        messageId: messageId!,
        before: parseSafeInt(before, 30),
        after: parseSafeInt(after, 30),
      }), raw === '1'),
      targetMessageId: messageId,
    };
  });

  app.get('/api/messages/jump', {
    schema: {
      querystring: {
        type: 'object',
        required: ['accountId', 'groupId', 'fromTs', 'toTs'],
        properties: {
          accountId: accountIdParam,
          groupId: groupIdParam,
          fromTs: { type: 'string', pattern: '^\\d+$' },
          toTs: { type: 'string', pattern: '^\\d+$' },
        },
      },
    },
  }, async (request) => {
    const { accountId, groupId, fromTs, toTs } = (request.query || {}) as Record<string, string>;
    const from = Number(fromTs);
    const to = Number(toTs);
    if (!Number.isFinite(from) || !Number.isFinite(to) || from > to) {
      return { messageId: null };
    }
    const messageId = await context.db.findFirstMessageInRange(accountId, groupId, from, to);
    return { messageId: messageId ?? null };
  });

  app.post('/api/messages/send', {
    schema: {
      body: {
        type: 'object',
        required: ['accountId', 'groupId', 'content'],
        properties: {
          accountId: { type: 'string', minLength: 1 },
          groupId: { type: 'string', minLength: 1 },
          content: { type: 'string', minLength: 1, maxLength: MAX_CONTENT_LENGTH },
        },
      },
    },
  }, async (request) => {
    const { accountId, groupId, content } = request.body as Record<string, string>;
    rootLogger.info({ accountId, groupId, len: content.length }, 'message send');
    const event = await sendGroupTextMessage(context, accountId, groupId, content);
    broadcast(event);
    return { ok: true, event };
  });

  // ---------------------------------------------------------------------------
  // History jobs — static route (/active) must be registered before /:id
  // ---------------------------------------------------------------------------

  app.get('/api/history/jobs/active', {
    schema: requiredAccountGroupQS,
  }, async (request) => {
    const { accountId, groupId } = (request.query || {}) as Record<string, string>;
    return { job: await context.db.getActiveHistoryJob(accountId, groupId) ?? null };
  });

  app.get('/api/history/jobs/:id', async (request, reply) => {
    const id = Number((request.params as Record<string, string>).id);
    if (!Number.isFinite(id) || id <= 0) return reply.code(400).send({ error: 'invalid job id' });
    const job = await context.db.getHistoryJob(id);
    if (!job) return reply.code(404).send({ error: 'job not found' });
    return { job };
  });

  app.post('/api/history/jobs', {
    schema: {
      body: {
        type: 'object',
        required: ['accountId', 'groupId'],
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
    const job = await context.db.enqueueHistoryJob(String(accountId), String(groupId), pageCount, pageNum);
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

  app.get('/api/assets/proxy', async (request, reply) => {
    const { accountId, url, filename } = (request.query || {}) as Record<string, string | undefined>;
    if (!accountId || !url) return reply.code(400).send({ error: 'accountId and url are required' });
    try {
      const proxied = await proxyAsset(context, accountId, url);
      for (const [name, value] of Object.entries(proxied.headers)) reply.header(name, value);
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

  app.get('/api/admin/stats/timeseries', async (request) => {
    const { period = 'daily', accountId, groupId } = (request.query || {}) as Record<string, string | undefined>;
    const p = ['daily', 'weekly', 'monthly'].includes(period) ? (period as 'daily' | 'weekly' | 'monthly') : 'daily';
    return { buckets: await context.db.getMessageTimeSeries(p, accountId, groupId) };
  });

  app.get('/api/admin/stats/keyword', {
    schema: {
      querystring: {
        type: 'object',
        required: ['keyword'],
        properties: {
          keyword: { type: 'string', minLength: 1 },
          period: { type: 'string', enum: ['daily', 'weekly', 'monthly'] },
          accountId: { type: 'string' },
          groupId: { type: 'string' },
        },
      },
    },
  }, async (request) => {
    const { keyword, period = 'daily', accountId, groupId } = (request.query || {}) as Record<string, string | undefined>;
    const p = ['daily', 'weekly', 'monthly'].includes(period) ? (period as 'daily' | 'weekly' | 'monthly') : 'daily';
    return { buckets: await context.db.getKeywordTimeSeries(keyword!.trim(), p, accountId, groupId) };
  });

  app.get('/api/admin/stats/wordcloud', {
    schema: {
      querystring: {
        type: 'object',
        properties: {
          accountId: { type: 'string' },
          groupId: { type: 'string' },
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
        accountId: accountId || undefined,
        groupId: groupId || undefined,
        fromTs, toTs,
        limit: limit ? Number(limit) : 100,
      }),
    };
  });

  app.get('/api/admin/export', {
    schema: requiredAccountGroupQS,
  }, async (request, reply) => {
    const { accountId, groupId, from, to, format = 'csv' } = (request.query || {}) as Record<string, string | undefined>;
    // Append 'Z' so dates are interpreted as UTC midnight, not server-local time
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
  });

  app.get('/api/admin/history-jobs', async (request) => {
    const { accountId, status, limit, offset } = (request.query || {}) as Record<string, string | undefined>;
    return context.db.listHistoryJobsAdmin({
      accountId: accountId || undefined,
      status: status || undefined,
      limit: parseSafeInt(limit, 50),
      offset: parseSafeInt(offset, 0),
    });
  });

  app.post('/api/admin/refetch-fid-meta', async () => {
    const result = await refetchMissingFidMeta(context);
    return { ok: true, ...result };
  });

  // ---------------------------------------------------------------------------
  // Admin — destructive
  // ---------------------------------------------------------------------------

  app.delete('/api/admin/accounts/:accountId/messages', async (request) => {
    const { accountId } = request.params as Record<string, string>;
    const { groupId } = (request.query || {}) as Record<string, string | undefined>;
    const deleted = await context.db.deleteMessages(decodeURIComponent(accountId), groupId || undefined);
    rootLogger.info({ accountId, groupId: groupId ?? null, deleted }, 'messages deleted');
    return { ok: true, deleted };
  });

  // ---------------------------------------------------------------------------
  // Users
  // ---------------------------------------------------------------------------

  app.get('/api/users', async (request) => {
    const { accountId, groupId, limit, offset } = (request.query || {}) as Record<string, string | undefined>;
    const opts = { accountId: accountId || undefined, groupId: groupId || undefined };
    const profiles = await context.db.listUserProfiles({ ...opts, limit: parseLimit(limit, 200, 2000), offset: parseSafeInt(offset, 0) });
    const total = await context.db.countUserProfiles(opts);
    return { users: profiles, total };
  });

  app.get('/api/users/:uid', async (request, reply) => {
    const { uid } = request.params as Record<string, string>;
    const profile = await context.db.getUserProfile(decodeURIComponent(uid));
    if (!profile) return reply.code(404).send({ error: 'User not found' });
    return { user: profile };
  });
}
