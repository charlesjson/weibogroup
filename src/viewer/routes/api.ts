import type { FastifyInstance } from 'fastify';
import * as XLSX from 'xlsx';
import type { RealtimeEvent } from '../../types.js';
import { rootLogger } from '../../logger.js';
import { validateTelegramBotToken, type ProxyConfig } from '../../services/telegram-notifier.js';
import { parseLimit, withActiveFlag } from '../services/common.js';
import { proxyAsset, refetchMissingFidMeta, sendGroupTextMessage } from '../services/weibo-client.js';
import type { ViewerContext } from '../context.js';

// ── Shared JSON Schema fragments ──────────────────────────────────────────────

const accountIdQS = { type: 'string' as const, minLength: 1 };
const groupIdQS = { type: 'string' as const, minLength: 1 };

const accountIdParam = { type: 'string' as const };
const groupIdParam = { type: 'string' as const };
const uidParam = { type: 'string' as const };
const idParam = { type: 'string' as const, pattern: '^\\d+$' as const };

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

function toProxyConfig(
  proxyType: string, proxyHost: string, proxyPort: number,
  proxyUsername: string, proxyPassword: string,
): ProxyConfig | undefined {
  if ((proxyType !== 'http' && proxyType !== 'socks5') || !proxyHost || !proxyPort) return undefined;
  return { type: proxyType as ProxyConfig['type'], host: proxyHost, port: proxyPort, username: proxyUsername || undefined, password: proxyPassword || undefined };
}

// ── Route registration ───────────────────────────────────────────────────────

export async function registerApiRoutes(
  app: FastifyInstance,
  context: ViewerContext,
  broadcast: (payload: RealtimeEvent | { type: 'ready' }) => void,
): Promise<void> {
  // ═══════════════════════════════════════════════════════════════════════════
  // Accounts
  // ═══════════════════════════════════════════════════════════════════════════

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

  // ═══════════════════════════════════════════════════════════════════════════
  // Groups
  // ═══════════════════════════════════════════════════════════════════════════

  app.get('/api/accounts/:accountId/groups', {
    schema: { params: { type: 'object', required: ['accountId'], properties: { accountId: accountIdParam } } },
  }, async (request) => {
    const { accountId } = request.params as Record<string, string>;
    return { groups: withActiveFlag(context, await context.db.listGroups(decodeURIComponent(accountId))) };
  });

  app.patch('/api/admin/accounts/:accountId/groups/:groupId', {
    schema: {
      params: {
        type: 'object',
        required: ['accountId', 'groupId'],
        properties: { accountId: accountIdParam, groupId: groupIdParam },
      },
      body: {
        type: 'object',
        required: ['tracked'],
        properties: { tracked: { type: 'boolean' } },
      },
    },
  }, async (request) => {
    const { accountId, groupId } = request.params as Record<string, string>;
    const { tracked } = request.body as Record<string, unknown>;
    await context.db.setGroupTracked(decodeURIComponent(accountId), decodeURIComponent(groupId), Boolean(tracked));
    return { ok: true };
  });

  app.get('/api/groups', {
    schema: {
      querystring: {
        type: 'object',
        properties: { accountId: { type: 'string' } },
      },
    },
  }, async (request) => {
    const { accountId } = (request.query || {}) as Record<string, string | undefined>;
    return { groups: withActiveFlag(context, await context.db.listGroups(accountId || undefined)) };
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // Members
  // ═══════════════════════════════════════════════════════════════════════════

  app.get('/api/accounts/:accountId/groups/:groupId/members', {
    schema: {
      params: {
        type: 'object',
        required: ['accountId', 'groupId'],
        properties: { accountId: accountIdParam, groupId: groupIdParam },
      },
      querystring: {
        type: 'object',
        properties: {
          limit: { type: 'string', pattern: '^\\d+$' },
          offset: { type: 'string', pattern: '^\\d+$' },
        },
      },
    },
  }, async (request) => {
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

  // ═══════════════════════════════════════════════════════════════════════════
  // Messages
  // ═══════════════════════════════════════════════════════════════════════════

  app.get('/api/messages', {
    schema: {
      querystring: {
        type: 'object',
        properties: {
          accountId: { type: 'string' },
          groupId: { type: 'string' },
          senderUid: { type: 'string' },
          q: { type: 'string' },
          limit: { type: 'string', pattern: '^\\d+$' },
          raw: { type: 'string', enum: ['0', '1'] },
        },
      },
    },
  }, async (request) => {
    const { accountId, groupId, senderUid, q, limit, raw } = (request.query || {}) as Record<string, string | undefined>;
    return {
      messages: compactMessages(await context.db.listMessages({
        accountId: accountId || undefined,
        groupId: groupId || undefined,
        senderUid: senderUid || undefined,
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
          accountId: accountIdQS,
          groupId: groupIdQS,
          limit: { type: 'string', pattern: '^\\d+$' },
          beforeMessageId: { type: 'string' },
          afterMessageId: { type: 'string' },
          senderUid: { type: 'string' },
        },
      },
    },
  }, async (request) => {
    const { accountId, groupId, limit, beforeMessageId, afterMessageId, senderUid } = (request.query || {}) as Record<string, string | undefined>;
    return {
      messages: compactMessages(await context.db.messageWindow({
        accountId: accountId!,
        groupId: groupId!,
        limit: parseLimit(limit, 80, 200),
        beforeMessageId: beforeMessageId || undefined,
        afterMessageId: afterMessageId || undefined,
        senderUid: senderUid || undefined,
      })),
    };
  });

  app.get('/api/messages/search', {
    schema: {
      querystring: {
        type: 'object',
        required: ['q'],
        properties: {
          accountId: { type: 'string' },
          groupId: { type: 'string' },
          senderUid: { type: 'string' },
          q: { type: 'string', minLength: 1 },
          limit: { type: 'string', pattern: '^\\d+$' },
        },
      },
    },
  }, async (request) => {
    const { accountId, groupId, senderUid, q, limit } = (request.query || {}) as Record<string, string | undefined>;
    return {
      messages: (await context.db.listMessages({
        accountId: accountId || undefined,
        groupId: groupId || undefined,
        senderUid: senderUid || undefined,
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
    schema: {
      querystring: {
        type: 'object',
        required: ['accountId', 'groupId', 'messageId'],
        properties: {
          accountId: accountIdQS,
          groupId: groupIdQS,
          messageId: { type: 'string', minLength: 1 },
          before: { type: 'string', pattern: '^\\d+$' },
          after: { type: 'string', pattern: '^\\d+$' },
          raw: { type: 'string', enum: ['0', '1'] },
        },
      },
    },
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
          accountId: accountIdQS,
          groupId: groupIdQS,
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

  // ═══════════════════════════════════════════════════════════════════════════
  // History jobs — static route (/active) must be registered before /:id
  // ═══════════════════════════════════════════════════════════════════════════

  app.get('/api/history/jobs/active', {
    schema: {
      querystring: {
        type: 'object',
        required: ['accountId', 'groupId'],
        properties: { accountId: accountIdQS, groupId: groupIdQS },
      },
    },
  }, async (request) => {
    const { accountId, groupId } = (request.query || {}) as Record<string, string>;
    return { job: await context.db.getActiveHistoryJob(accountId, groupId) ?? null };
  });

  app.get('/api/history/jobs/:id', {
    schema: {
      params: { type: 'object', required: ['id'], properties: { id: idParam } },
    },
  }, async (request, reply) => {
    const id = Number((request.params as Record<string, string>).id);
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
    broadcast({
      type: 'history-job-updated',
      id: job.id,
      accountId: job.accountId,
      groupId: job.groupId,
      status: job.status,
      fetchedCount: job.fetchedCount,
      savedCount: job.savedCount,
      exhausted: job.exhausted,
      cursorMid: job.cursorMid,
      error: job.error,
    });
    return { ok: true, job };
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // Assets
  // ═══════════════════════════════════════════════════════════════════════════

  app.get('/api/assets/proxy', {
    schema: {
      querystring: {
        type: 'object',
        required: ['accountId', 'url'],
        properties: {
          accountId: { type: 'string', minLength: 1 },
          url: { type: 'string', minLength: 1 },
          filename: { type: 'string' },
        },
      },
    },
  }, async (request, reply) => {
    const { accountId, url, filename } = (request.query || {}) as Record<string, string | undefined>;
    try {
      const proxied = await proxyAsset(context, accountId!, url!);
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

  // ═══════════════════════════════════════════════════════════════════════════
  // Admin — stats, export, jobs log, users
  // ═══════════════════════════════════════════════════════════════════════════

  app.get('/api/admin/stats', async () => context.db.getAdminStats());

  app.get('/api/admin/stats/users', {
    schema: {
      querystring: {
        type: 'object',
        properties: {
          accountId: { type: 'string' },
          groupId: { type: 'string' },
        },
      },
    },
  }, async (request) => {
    const { accountId, groupId } = (request.query || {}) as Record<string, string | undefined>;
    if (!accountId) return { users: [] };
    const users = await context.db.getUserMessageStats(accountId, groupId || undefined);
    return { users };
  });

  app.get('/api/admin/stats/timeseries', {
    schema: {
      querystring: {
        type: 'object',
        properties: {
          period: { type: 'string', enum: ['daily', 'weekly', 'monthly'] },
          accountId: { type: 'string' },
          groupId: { type: 'string' },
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
    const p = (['daily', 'weekly', 'monthly'] as const).includes(period as any) ? (period as 'daily' | 'weekly' | 'monthly') : 'daily';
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
        accountId,
        groupId,
        fromTs, toTs,
        limit: limit ? Number(limit) : 100,
      }),
    };
  });

  app.get('/api/admin/export', {
    schema: {
      querystring: {
        type: 'object',
        required: ['accountId', 'groupId'],
        properties: {
          accountId: accountIdQS,
          groupId: groupIdQS,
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
          accountId: { type: 'string' },
          status: { type: 'string' },
          limit: { type: 'string', pattern: '^\\d+$' },
          offset: { type: 'string', pattern: '^\\d+$' },
        },
      },
    },
  }, async (request) => {
    const { accountId, status, limit, offset } = (request.query || {}) as Record<string, string | undefined>;
    return context.db.listHistoryJobsAdmin({
      accountId: accountId || undefined,
      status: status || undefined,
      limit: parseSafeInt(limit, 50),
      offset: parseSafeInt(offset, 0),
    });
  });


  // ═══════════════════════════════════════════════════════════════════════════
  // Admin — destructive
  // ═══════════════════════════════════════════════════════════════════════════

  app.delete('/api/admin/accounts/:accountId/messages', {
    schema: {
      params: {
        type: 'object',
        required: ['accountId'],
        properties: { accountId: accountIdParam },
      },
      querystring: {
        type: 'object',
        properties: { groupId: { type: 'string' } },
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

  // ═══════════════════════════════════════════════════════════════════════════
  // Admin — keyword alerts
  // ═══════════════════════════════════════════════════════════════════════════

  app.get('/api/admin/keyword-alerts', async () => {
    const keywords = await context.db.listKeywordAlerts();
    return { keywords };
  });

  app.post('/api/admin/keyword-alerts', {
    schema: {
      body: { type: 'object', required: ['keyword'], properties: { keyword: { type: 'string', minLength: 1 } } },
    },
  }, async (request, reply) => {
    const { keyword } = request.body as Record<string, string>;
    try {
      const result = await context.db.addKeywordAlert(keyword.trim());
      return { ok: true, keyword: result };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return reply.code(409).send({ error: message });
    }
  });

  app.delete('/api/admin/keyword-alerts/:id', {
    schema: { params: { type: 'object', required: ['id'], properties: { id: idParam } } },
  }, async (request) => {
    const id = Number((request.params as Record<string, string>).id);
    await context.db.deleteKeywordAlert(id);
    return { ok: true };
  });

  app.patch('/api/admin/keyword-alerts/:id', {
    schema: {
      params: { type: 'object', required: ['id'], properties: { id: idParam } },
      body: { type: 'object', required: ['enabled'], properties: { enabled: { type: 'boolean' } } },
    },
  }, async (request) => {
    const id = Number((request.params as Record<string, string>).id);
    const { enabled } = request.body as Record<string, unknown>;
    await context.db.setKeywordEnabled(id, Boolean(enabled));
    return { ok: true };
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // Admin — Telegram bot credentials and routing rules
  // ═══════════════════════════════════════════════════════════════════════════

  app.get('/api/admin/telegram-bots', async () => {
    const bots = await context.db.listTelegramBots();
    return {
      bots: bots.map((b) => ({
        id: b.id, label: b.label,
        botToken: `${b.botToken.slice(0, 8)}...${b.botToken.slice(-4)}`,
        chatId: b.chatId, enabled: b.enabled,
        proxyType: b.proxyType, proxyHost: b.proxyHost, proxyPort: b.proxyPort,
        proxyUsername: b.proxyUsername,
        createdAt: b.createdAt, updatedAt: b.updatedAt,
      })),
    };
  });

  app.post('/api/admin/telegram-bots', {
    schema: {
      body: {
        type: 'object', required: ['label', 'botToken'],
        properties: {
          label: { type: 'string', minLength: 1 },
          botToken: { type: 'string', minLength: 1 },
          chatId: { type: 'string' },
          proxyType: { type: 'string', enum: ['', 'http', 'socks5'] },
          proxyHost: { type: 'string' },
          proxyPort: { type: 'string' },
          proxyUsername: { type: 'string' },
          proxyPassword: { type: 'string' },
        },
      },
    },
  }, async (request) => {
    const body = request.body as Record<string, string>;
    const result = await context.db.upsertTelegramBot({
      label: body.label, botToken: body.botToken, chatId: body.chatId || '',
      proxyType: body.proxyType, proxyHost: body.proxyHost,
      proxyPort: body.proxyPort ? Number(body.proxyPort) : undefined,
      proxyUsername: body.proxyUsername, proxyPassword: body.proxyPassword,
    });
    return { ok: true, id: result.id };
  });

  app.patch('/api/admin/telegram-bots/:id', {
    schema: {
      params: { type: 'object', required: ['id'], properties: { id: idParam } },
      body: {
        type: 'object',
        properties: {
          label: { type: 'string' }, botToken: { type: 'string' }, chatId: { type: 'string' },
          enabled: { type: 'boolean' },
          proxyType: { type: 'string', enum: ['', 'http', 'socks5'] },
          proxyHost: { type: 'string' }, proxyPort: { type: 'string' },
          proxyUsername: { type: 'string' }, proxyPassword: { type: 'string' },
        },
      },
    },
  }, async (request) => {
    const id = Number((request.params as Record<string, string>).id);
    const body = request.body as Record<string, unknown>;
    await context.db.upsertTelegramBot({
      id, label: String(body.label || 'Bot'), botToken: String(body.botToken || ''),
      chatId: String(body.chatId || ''),
      enabled: body.enabled !== undefined ? Boolean(body.enabled) : undefined,
      proxyType: body.proxyType !== undefined ? String(body.proxyType) : undefined,
      proxyHost: body.proxyHost !== undefined ? String(body.proxyHost) : undefined,
      proxyPort: body.proxyPort !== undefined ? Number(body.proxyPort) : undefined,
      proxyUsername: body.proxyUsername !== undefined ? String(body.proxyUsername) : undefined,
      proxyPassword: body.proxyPassword !== undefined ? String(body.proxyPassword) : undefined,
    });
    if (body.enabled === false) await context.db.cancelBotTelegramJobs(id);
    return { ok: true };
  });

  app.delete('/api/admin/telegram-bots/:id', {
    schema: { params: { type: 'object', required: ['id'], properties: { id: idParam } } },
  }, async (request) => {
    const id = Number((request.params as Record<string, string>).id);
    await context.db.deleteTelegramBot(id);
    return { ok: true };
  });

  app.post('/api/admin/telegram-bots/:id/test', {
    schema: { params: { type: 'object', required: ['id'], properties: { id: idParam } } },
  }, async (request, reply) => {
    const id = Number((request.params as Record<string, string>).id);
    const bot = await context.db.getTelegramBotById(id);
    if (!bot) return reply.code(404).send({ error: 'Bot 不存在' });
    const proxy = toProxyConfig(bot.proxyType, bot.proxyHost, bot.proxyPort, bot.proxyUsername, bot.proxyPassword);
    const result = await validateTelegramBotToken(bot.botToken, proxy);
    if (result.ok) return { ok: true, botUsername: result.botUsername, botName: result.botName };
    return { ok: false, reason: result.reason, error: result.error };
  });

  app.get('/api/admin/telegram-routes', async () => {
    const routes = await context.db.listTelegramRoutes();
    return { routes };
  });

  app.post('/api/admin/telegram-routes', {
    schema: {
      body: {
        type: 'object',
        required: ['botId', 'label', 'targetChats'],
        properties: {
          botId: { type: 'number' },
          label: { type: 'string', minLength: 1 },
          targetChats: { type: 'string' },
          keywords: { type: 'string' },
          messageTemplate: { type: 'string' },
          enabled: { type: 'boolean' },
          filterAccounts: { type: 'string' },
          filterGroups: { type: 'string' },
          filterSenderUids: { type: 'string' },
          filterSenderNames: { type: 'string' },
        },
      },
    },
  }, async (request, reply) => {
    const body = request.body as Record<string, unknown>;
    const targetChats = String(body.targetChats || '').trim();
    if (!targetChats) {
      return reply.code(400).send({ error: '请至少配置一个推送目标群组或频道' });
    }
    const result = await context.db.createTelegramRoute({
      botId: Number(body.botId),
      label: String(body.label || ''),
      targetChats,
      keywords: body.keywords !== undefined ? String(body.keywords) : '',
      messageTemplate: body.messageTemplate !== undefined ? String(body.messageTemplate) : '',
      enabled: body.enabled !== undefined ? Boolean(body.enabled) : true,
      filterAccounts: body.filterAccounts !== undefined ? String(body.filterAccounts) : '',
      filterGroups: body.filterGroups !== undefined ? String(body.filterGroups) : '',
      filterSenderUids: body.filterSenderUids !== undefined ? String(body.filterSenderUids) : '',
      filterSenderNames: body.filterSenderNames !== undefined ? String(body.filterSenderNames) : '',
    });
    return { ok: true, id: result.id };
  });

  app.patch('/api/admin/telegram-routes/:id', {
    schema: {
      params: { type: 'object', required: ['id'], properties: { id: idParam } },
      body: {
        type: 'object',
        properties: {
          botId: { type: 'number' },
          label: { type: 'string' },
          targetChats: { type: 'string' },
          keywords: { type: 'string' },
          messageTemplate: { type: 'string' },
          enabled: { type: 'boolean' },
          filterAccounts: { type: 'string' },
          filterGroups: { type: 'string' },
          filterSenderUids: { type: 'string' },
          filterSenderNames: { type: 'string' },
        },
      },
    },
  }, async (request, reply) => {
    const id = Number((request.params as Record<string, string>).id);
    const body = request.body as Record<string, unknown>;
    if (body.targetChats !== undefined && !String(body.targetChats).trim()) {
      return reply.code(400).send({ error: '请至少配置一个推送目标群组或频道' });
    }
    await context.db.updateTelegramRoute({
      id,
      botId: body.botId !== undefined ? Number(body.botId) : undefined,
      label: body.label !== undefined ? String(body.label) : undefined,
      targetChats: body.targetChats !== undefined ? String(body.targetChats).trim() : undefined,
      keywords: body.keywords !== undefined ? String(body.keywords) : undefined,
      messageTemplate: body.messageTemplate !== undefined ? String(body.messageTemplate) : undefined,
      enabled: body.enabled !== undefined ? Boolean(body.enabled) : undefined,
      filterAccounts: body.filterAccounts !== undefined ? String(body.filterAccounts) : undefined,
      filterGroups: body.filterGroups !== undefined ? String(body.filterGroups) : undefined,
      filterSenderUids: body.filterSenderUids !== undefined ? String(body.filterSenderUids) : undefined,
      filterSenderNames: body.filterSenderNames !== undefined ? String(body.filterSenderNames) : undefined,
    });
    return { ok: true };
  });

  app.delete('/api/admin/telegram-routes/:id', {
    schema: { params: { type: 'object', required: ['id'], properties: { id: idParam } } },
  }, async (request) => {
    const id = Number((request.params as Record<string, string>).id);
    await context.db.deleteTelegramRoute(id);
    return { ok: true };
  });

  app.get('/api/admin/telegram-jobs', {
    schema: {
      querystring: {
        type: 'object',
        properties: {
          limit: { type: 'string', pattern: '^\\d+$' },
        },
      },
    },
  }, async (request) => {
    const limit = Math.min(100, Math.max(1, Number((request.query as Record<string, string> | undefined)?.limit || '30')));
    const jobs = await context.db.listRecentTelegramJobs(limit);
    return { jobs };
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // Users
  // ═══════════════════════════════════════════════════════════════════════════

  app.get('/api/users', {
    schema: {
      querystring: {
        type: 'object',
        properties: {
          accountId: { type: 'string' },
          groupId: { type: 'string' },
          limit: { type: 'string', pattern: '^\\d+$' },
          offset: { type: 'string', pattern: '^\\d+$' },
        },
      },
    },
  }, async (request) => {
    const { accountId, groupId, limit, offset } = (request.query || {}) as Record<string, string | undefined>;
    const opts = { accountId: accountId || undefined, groupId: groupId || undefined };
    const profiles = await context.db.listUserProfiles({ ...opts, limit: parseLimit(limit, 200, 2000), offset: parseSafeInt(offset, 0) });
    const total = await context.db.countUserProfiles(opts);
    return { users: profiles, total };
  });

  app.get('/api/users/:uid', {
    schema: {
      params: { type: 'object', required: ['uid'], properties: { uid: uidParam } },
    },
  }, async (request, reply) => {
    const { uid } = request.params as Record<string, string>;
    const profile = await context.db.getUserProfile(decodeURIComponent(uid));
    if (!profile) return reply.code(404).send({ error: 'User not found' });
    return { user: profile };
  });
}
