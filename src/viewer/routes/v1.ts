import type { FastifyInstance } from 'fastify';
import type { RealtimeEvent } from '../../types.js';
import { rootLogger } from '../../logger.js';
import { buildWordCloud } from '../../services/wordcloud.js';
import type { ViewerContext } from '../context.js';
import {
  compactMessages, parseLimit, parseSafeInt, withActiveFlag, dayStartEpoch, dayEndEpoch,
} from '../services/common.js';
import { buildMessageExport, exportFilenameBase, type ExportFormat } from '../services/export.js';
import { sendGroupTextMessage } from '../services/weibo/client.js';

// Response items are documented as open objects so fast-json-stringify never
// strips the rich message/user fields the query endpoints return.
const openObject = { type: 'object' as const, additionalProperties: true };
const errorObject = { type: 'object' as const, properties: { error: { type: 'string' as const } } };
const arrayOf = (key: string) => ({
  type: 'object' as const,
  properties: { [key]: { type: 'array' as const, items: openObject } },
});

const MAX_CONTENT_LENGTH = 5000;
const HEARTBEAT_STALE_SECONDS = 90;

function textField(row: Record<string, unknown>, key: string): string | undefined {
  const value = row[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function normalizeVerificationAction(input: unknown): Record<string, unknown> | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const body = input as Record<string, unknown>;
  const type = body.type;
  if (type === 'refresh') return { type };
  if (type === 'click') {
    const xRatio = Number(body.xRatio);
    const yRatio = Number(body.yRatio);
    if (!Number.isFinite(xRatio) || !Number.isFinite(yRatio)) return undefined;
    if (xRatio < 0 || xRatio > 1 || yRatio < 0 || yRatio > 1) return undefined;
    return { type, xRatio, yRatio };
  }
  if (type === 'drag') {
    const rawPoints = Array.isArray(body.points) ? body.points.slice(0, 80) : [];
    const points = rawPoints.map((point) => {
      if (!point || typeof point !== 'object') return undefined;
      const p = point as Record<string, unknown>;
      const xRatio = Number(p.xRatio);
      const yRatio = Number(p.yRatio);
      if (!Number.isFinite(xRatio) || !Number.isFinite(yRatio)) return undefined;
      return {
        xRatio: Math.max(0, Math.min(1, xRatio)),
        yRatio: Math.max(0, Math.min(1, yRatio)),
      };
    }).filter((point): point is { xRatio: number; yRatio: number } => !!point);
    if (points.length < 2) return undefined;
    return { type, points };
  }
  return undefined;
}

/**
 * Add crawl-health fields to group rows so query clients can decide whether a
 * group is complete enough for summarization before fetching messages.
 */
async function listGroupsWithCrawlHealth(context: ViewerContext, accountId?: string): Promise<Array<Record<string, unknown>>> {
  const [rows, gapCounts] = await Promise.all([
    context.db.groups.listGroups(accountId),
    context.db.groups.getOpenGapCounts(accountId),
  ]);
  const openGapsByGroup = new Map(gapCounts.map((gap) => [`${gap.accountId}\0${gap.groupId}`, gap.openGapCount]));
  return withActiveFlag(context, rows).map((row) => {
    const aid = textField(row, 'accountId');
    const gid = textField(row, 'groupId');
    if (!aid || !gid) return { ...row, openGapCount: 0, hasOpenGap: false };
    const openGapCount = openGapsByGroup.get(`${aid}\0${gid}`) ?? 0;
    return {
      ...row,
      openGapCount,
      hasOpenGap: openGapCount > 0,
    };
  });
}

/**
 * Public read-only crawler status. This intentionally mirrors the admin status
 * signal but excludes mutating controls so UI clients and LLM tools can inspect
 * data freshness without receiving write-capable endpoints.
 */
async function buildCrawlStatus(context: ViewerContext): Promise<Record<string, unknown>> {
  const now = Math.floor(Date.now() / 1000);
  const [accounts, leases, heartbeats, jobAggregates, commandAggregates, groups] = await Promise.all([
    context.db.accounts.listCrawlerAccounts(),
    context.db.accounts.listAccountLeases(),
    context.db.heartbeats.listHeartbeats(),
    context.db.groups.getHistoryJobAggregates(now),
    context.db.commands.getCommandBacklogAggregates(),
    listGroupsWithCrawlHealth(context),
  ]);

  const leasesByKey = new Map(leases.map((lease) => [lease.leaseKey, lease]));
  const heartbeatsByKey = new Map(heartbeats.map((heartbeat) => [heartbeat.workerKey, heartbeat]));
  const jobsByAccount = new Map(jobAggregates.map((stats) => [stats.accountId, stats]));
  const commandsByAccount = new Map(commandAggregates.map((stats) => [stats.accountId, stats]));

  return {
    now,
    staleAfterSeconds: HEARTBEAT_STALE_SECONDS,
    accounts: accounts.map((account) => {
      const workerKey = account.configId || account.accountId;
      const lease = leasesByKey.get(workerKey);
      const heartbeat = heartbeatsByKey.get(workerKey);
      const jobs = jobsByAccount.get(account.accountId);
      const commands = commandsByAccount.get(account.accountId);
      const leaseActive = Boolean(lease && lease.expiresAt > now);
      const online = Boolean(heartbeat && now - heartbeat.lastBeatAt <= HEARTBEAT_STALE_SECONDS);

      return {
        accountId: account.accountId,
        label: account.label,
        screenName: account.screenName,
        enabled: account.enabled === 1,
        sessionStatus: account.sessionStatus,
        sessionCheckedAt: account.sessionCheckedAt,
        breakerState: heartbeat?.breakerState ?? 'unknown',
        workerKey,
        online,
        leaseOwner: leaseActive ? lease?.owner ?? null : null,
        leaseExpiresAt: lease?.expiresAt ?? null,
        lastBeatAt: heartbeat?.lastBeatAt ?? null,
        lastRealtimeAt: heartbeat?.lastRealtimeAt ?? null,
        lastPollOkAt: heartbeat?.lastPollOkAt ?? null,
        requestsLastMin: heartbeat?.requestsLastMin ?? 0,
        queueDepth: jobs?.queueDepth ?? 0,
        oldestDueAt: jobs?.oldestDueAt ?? null,
        failedJobs24h: jobs?.failedJobs24h ?? 0,
        pendingCommands: commands?.pendingCommands ?? 0,
      };
    }),
    groups,
  };
}

/**
 * Versioned, resource-oriented REST surface for external data queries and the UI.
 * Adds OpenAPI tags + response schemas for the docs at /api/docs.
 */
export function registerV1Routes(
  app: FastifyInstance,
  context: ViewerContext,
  broadcast: (payload: RealtimeEvent | { type: 'ready' }) => void,
): void {
  const db = context.db;

  // ── Accounts & groups ──────────────────────────────────────────────────────
  app.get('/api/v1/accounts', {
    schema: { tags: ['accounts'], summary: 'List monitored accounts', response: { 200: arrayOf('accounts') } },
  }, async () => ({ accounts: await db.accounts.listAccounts() }));

  app.get('/api/v1/accounts/:accountId/groups', {
    schema: {
      tags: ['accounts'], summary: 'List an account\'s groups',
      params: { type: 'object', required: ['accountId'], properties: { accountId: { type: 'string' } } },
      response: { 200: arrayOf('groups') },
    },
  }, async (request) => {
    const { accountId } = request.params as Record<string, string>;
    return { groups: await listGroupsWithCrawlHealth(context, decodeURIComponent(accountId)) };
  });

  app.get('/api/v1/groups', {
    schema: {
      tags: ['accounts'], summary: 'List groups with message coverage and crawl gap status',
      querystring: { type: 'object', properties: { accountId: { type: 'string' } } },
      response: { 200: arrayOf('groups') },
    },
  }, async (request) => {
    const { accountId } = (request.query || {}) as Record<string, string | undefined>;
    return { groups: await listGroupsWithCrawlHealth(context, accountId || undefined) };
  });

  app.get('/api/v1/crawl-status', {
    schema: {
      tags: ['crawler'], summary: 'Read-only crawler, queue and group coverage status',
      response: { 200: openObject },
    },
  }, async () => buildCrawlStatus(context));

  app.get('/api/v1/users/:senderUid/messages', {
    schema: {
      tags: ['users', 'messages'], summary: 'List messages from a sender',
      params: { type: 'object', required: ['senderUid'], properties: { senderUid: { type: 'string', minLength: 1 } } },
      querystring: {
        type: 'object',
        properties: {
          accountId: { type: 'string' }, groupId: { type: 'string' },
          q: { type: 'string', description: 'Optional full-text filter within this sender\'s messages' },
          from: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
          to: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
          limit: { type: 'string', pattern: '^\\d+$' },
          raw: { type: 'string', enum: ['0', '1'] },
        },
      },
      response: { 200: arrayOf('messages') },
    },
  }, async (request) => {
    const { senderUid } = request.params as Record<string, string>;
    const { accountId, groupId, q, from, to, limit, raw } = (request.query || {}) as Record<string, string | undefined>;
    return {
      messages: compactMessages(await db.messages.listMessages({
        accountId: accountId || undefined,
        groupId: groupId || undefined,
        senderUid: decodeURIComponent(senderUid),
        search: q || undefined,
        fromTs: dayStartEpoch(from),
        toTs: dayEndEpoch(to),
        limit: parseLimit(limit),
      }), raw === '1'),
    };
  });

  app.get('/api/v1/accounts/:accountId/groups/:groupId/members', {
    schema: {
      tags: ['users'], summary: 'List a group\'s members',
      params: {
        type: 'object', required: ['accountId', 'groupId'],
        properties: { accountId: { type: 'string' }, groupId: { type: 'string' } },
      },
      querystring: {
        type: 'object',
        properties: { limit: { type: 'string', pattern: '^\\d+$' }, offset: { type: 'string', pattern: '^\\d+$' } },
      },
      response: { 200: { type: 'object', properties: { members: { type: 'array', items: openObject }, total: { type: 'integer' } } } },
    },
  }, async (request) => {
    const { accountId, groupId } = request.params as Record<string, string>;
    const { limit, offset } = (request.query || {}) as Record<string, string | undefined>;
    const aid = decodeURIComponent(accountId);
    const gid = decodeURIComponent(groupId);
    const members = await db.users.listUserProfiles({ accountId: aid, groupId: gid, limit: parseLimit(limit, 200, 2000), offset: parseSafeInt(offset, 0) });
    const total = await db.users.getGroupMemberCount(aid, gid);
    return { members, total };
  });

  // ── Messages ───────────────────────────────────────────────────────────────
  app.get('/api/v1/messages', {
    schema: {
      tags: ['messages'], summary: 'List / search messages',
      querystring: {
        type: 'object',
        properties: {
          accountId: { type: 'string' }, groupId: { type: 'string' }, senderUid: { type: 'string' },
          q: { type: 'string', description: 'Full-text search over content and sender' },
          from: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: 'Inclusive start day (UTC)' },
          to: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: 'Inclusive end day (UTC)' },
          limit: { type: 'string', pattern: '^\\d+$' },
          raw: { type: 'string', enum: ['0', '1'], description: 'Include raw_json when 1' },
        },
      },
      response: { 200: arrayOf('messages') },
    },
  }, async (request) => {
    const { accountId, groupId, senderUid, q, from, to, limit, raw } = (request.query || {}) as Record<string, string | undefined>;
    return {
      messages: compactMessages(await db.messages.listMessages({
        accountId: accountId || undefined, groupId: groupId || undefined,
        senderUid: senderUid || undefined, search: q || undefined,
        fromTs: dayStartEpoch(from), toTs: dayEndEpoch(to),
        limit: parseLimit(limit),
      }), raw === '1'),
    };
  });

  app.get('/api/v1/messages/context', {
    schema: {
      tags: ['messages'], summary: 'Fetch messages around a target message',
      querystring: {
        type: 'object', required: ['accountId', 'groupId', 'messageId'],
        properties: {
          accountId: { type: 'string', minLength: 1 }, groupId: { type: 'string', minLength: 1 },
          messageId: { type: 'string', minLength: 1 },
          before: { type: 'string', pattern: '^\\d+$' }, after: { type: 'string', pattern: '^\\d+$' },
          raw: { type: 'string', enum: ['0', '1'] },
        },
      },
      response: { 200: { type: 'object', properties: { messages: { type: 'array', items: openObject }, targetMessageId: { type: 'string' } } } },
    },
  }, async (request) => {
    const { accountId, groupId, messageId, before, after, raw } = (request.query || {}) as Record<string, string | undefined>;
    return {
      messages: compactMessages(await db.messages.messageContext({
        accountId: accountId!, groupId: groupId!, messageId: messageId!,
        before: parseSafeInt(before, 30), after: parseSafeInt(after, 30),
      }), raw === '1'),
      targetMessageId: messageId,
    };
  });

  app.get('/api/v1/messages/window', {
    schema: {
      tags: ['messages'], summary: 'Fetch a message window around a cursor',
      querystring: {
        type: 'object', required: ['accountId', 'groupId'],
        properties: {
          accountId: { type: 'string', minLength: 1 }, groupId: { type: 'string', minLength: 1 },
          limit: { type: 'string', pattern: '^\\d+$' },
          beforeMessageId: { type: 'string' }, afterMessageId: { type: 'string' },
          senderUid: { type: 'string' },
        },
      },
      response: { 200: arrayOf('messages') },
    },
  }, async (request) => {
    const { accountId, groupId, limit, beforeMessageId, afterMessageId, senderUid } = (request.query || {}) as Record<string, string | undefined>;
    return {
      messages: compactMessages(await db.messages.messageWindow({
        accountId: accountId!, groupId: groupId!,
        limit: parseLimit(limit, 80, 200),
        beforeMessageId: beforeMessageId || undefined,
        afterMessageId: afterMessageId || undefined,
        senderUid: senderUid || undefined,
      })),
    };
  });

  app.get('/api/v1/messages/search', {
    schema: {
      tags: ['messages'], summary: 'Search messages for the viewer dropdown',
      querystring: {
        type: 'object', required: ['q'],
        properties: {
          accountId: { type: 'string' }, groupId: { type: 'string' },
          senderUid: { type: 'string' },
          q: { type: 'string', minLength: 1 },
          limit: { type: 'string', pattern: '^\\d+$' },
        },
      },
      response: { 200: arrayOf('messages') },
    },
  }, async (request) => {
    const { accountId, groupId, senderUid, q, limit } = (request.query || {}) as Record<string, string | undefined>;
    return {
      messages: (await db.messages.listMessages({
        accountId: accountId || undefined, groupId: groupId || undefined,
        senderUid: senderUid || undefined,
        search: q || undefined,
        limit: parseLimit(limit, 100, 1000),
      })).reverse().map((message) => ({
        accountId: message.accountId, groupId: message.groupId,
        groupName: message.groupName, messageId: message.messageId,
        messageTime: message.messageTime, senderUid: message.senderUid,
        senderName: message.senderName, content: message.content,
        mediaType: message.mediaType,
      })),
    };
  });

  app.get('/api/v1/messages/jump', {
    schema: {
      tags: ['messages'], summary: 'Find the first message in a time range',
      querystring: {
        type: 'object', required: ['accountId', 'groupId', 'fromTs', 'toTs'],
        properties: {
          accountId: { type: 'string', minLength: 1 }, groupId: { type: 'string', minLength: 1 },
          fromTs: { type: 'string', pattern: '^\\d+$' },
          toTs: { type: 'string', pattern: '^\\d+$' },
        },
      },
      response: {
        200: {
          type: 'object',
          properties: { messageId: { anyOf: [{ type: 'string' }, { type: 'null' }] } },
        },
      },
    },
  }, async (request) => {
    const { accountId, groupId, fromTs, toTs } = (request.query || {}) as Record<string, string>;
    const from = Number(fromTs), to = Number(toTs);
    if (!Number.isFinite(from) || !Number.isFinite(to) || from > to) {
      return { messageId: null };
    }
    const messageId = await db.messages.findFirstMessageInRange(accountId, groupId, from, to);
    return { messageId: messageId ?? null };
  });

  app.get('/api/v1/messages/timeline', {
    schema: {
      tags: ['messages', 'analytics'], summary: 'Message volume timeline with the same filters as message search',
      querystring: {
        type: 'object',
        properties: {
          period: { type: 'string', enum: ['daily', 'weekly', 'monthly'] },
          accountId: { type: 'string' }, groupId: { type: 'string' }, senderUid: { type: 'string' },
          q: { type: 'string', description: 'Full-text search over content and sender' },
          from: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
          to: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
        },
      },
      response: { 200: arrayOf('buckets') },
    },
  }, async (request) => {
    const { period = 'daily', accountId, groupId, senderUid, q, from, to } = (request.query || {}) as Record<string, string | undefined>;
    const p = (['daily', 'weekly', 'monthly'] as const).includes(period as never) ? (period as 'daily' | 'weekly' | 'monthly') : 'daily';
    return {
      buckets: await db.messages.getMessageTimeSeries(p, accountId, groupId, {
        senderUid: senderUid || undefined,
        search: q || undefined,
        fromTs: dayStartEpoch(from),
        toTs: dayEndEpoch(to),
      }),
    };
  });

  app.post('/api/v1/accounts/:accountId/groups/:groupId/messages', {
    schema: {
      tags: ['messages'], summary: 'Send a text message to a group',
      params: {
        type: 'object', required: ['accountId', 'groupId'],
        properties: { accountId: { type: 'string' }, groupId: { type: 'string' } },
      },
      body: { type: 'object', required: ['content'], properties: { content: { type: 'string', minLength: 1, maxLength: MAX_CONTENT_LENGTH } } },
      response: { 200: { type: 'object', properties: { ok: { type: 'boolean' }, event: openObject } } },
    },
  }, async (request) => {
    const { accountId, groupId } = request.params as Record<string, string>;
    const { content } = request.body as Record<string, string>;
    const aid = decodeURIComponent(accountId);
    const gid = decodeURIComponent(groupId);
    rootLogger.info({ accountId: aid, groupId: gid, len: content.length }, 'v1 message send');
    const event = await sendGroupTextMessage(context, aid, gid, content);
    broadcast(event);
    return { ok: true, event };
  });

  // ── Analytics ──────────────────────────────────────────────────────────────
  app.get('/api/v1/analytics/stats', {
    schema: { tags: ['analytics'], summary: 'Aggregate platform stats', response: { 200: openObject } },
  }, async () => db.messages.getAdminStats());

  app.get('/api/v1/analytics/user-messages', {
    schema: {
      tags: ['analytics'], summary: 'Per-user message counts',
      querystring: { type: 'object', required: ['accountId'], properties: { accountId: { type: 'string', minLength: 1 }, groupId: { type: 'string' } } },
      response: { 200: arrayOf('users') },
    },
  }, async (request) => {
    const { accountId, groupId } = (request.query || {}) as Record<string, string | undefined>;
    return { users: await db.messages.getUserMessageStats(accountId!, groupId || undefined) };
  });

  app.get('/api/v1/analytics/timeseries', {
    schema: {
      tags: ['analytics'], summary: 'Message volume over time',
      querystring: {
        type: 'object',
        properties: {
          period: { type: 'string', enum: ['daily', 'weekly', 'monthly'] },
          accountId: { type: 'string' }, groupId: { type: 'string' }, senderUid: { type: 'string' },
          q: { type: 'string', description: 'Full-text search over content and sender' },
          from: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
          to: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
        },
      },
      response: { 200: arrayOf('buckets') },
    },
  }, async (request) => {
    const { period = 'daily', accountId, groupId, senderUid, q, from, to } = (request.query || {}) as Record<string, string | undefined>;
    const p = (['daily', 'weekly', 'monthly'] as const).includes(period as never) ? (period as 'daily' | 'weekly' | 'monthly') : 'daily';
    return {
      buckets: await db.messages.getMessageTimeSeries(p, accountId, groupId, {
        senderUid: senderUid || undefined,
        search: q || undefined,
        fromTs: dayStartEpoch(from),
        toTs: dayEndEpoch(to),
      }),
    };
  });

  app.get('/api/v1/analytics/keyword-stats', {
    schema: {
      tags: ['keywords'], summary: 'Keyword hit counts over time',
      querystring: {
        type: 'object', required: ['keyword'],
        properties: {
          keyword: { type: 'string', minLength: 1 }, period: { type: 'string', enum: ['daily', 'weekly', 'monthly'] },
          accountId: { type: 'string' }, groupId: { type: 'string' },
        },
      },
      response: { 200: arrayOf('buckets') },
    },
  }, async (request) => {
    const { keyword, period = 'daily', accountId, groupId } = (request.query || {}) as Record<string, string | undefined>;
    const p = (['daily', 'weekly', 'monthly'] as const).includes(period as never) ? (period as 'daily' | 'weekly' | 'monthly') : 'daily';
    return { buckets: await db.keywords.getKeywordTimeSeries(keyword!.trim(), p, accountId, groupId) };
  });

  app.get('/api/v1/analytics/wordcloud', {
    schema: {
      tags: ['analytics'], summary: 'Top words in a group',
      querystring: {
        type: 'object',
        properties: {
          accountId: { type: 'string' }, groupId: { type: 'string' }, senderUid: { type: 'string' },
          from: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' }, to: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
          limit: { type: 'string', pattern: '^\\d+$' },
        },
      },
      response: { 200: arrayOf('words') },
    },
  }, async (request) => {
    const { accountId, groupId, senderUid, from, to, limit } = (request.query || {}) as Record<string, string | undefined>;
    return {
      words: await buildWordCloud(db, {
        accountId, groupId, senderUid: senderUid || undefined,
        fromTs: dayStartEpoch(from), toTs: dayEndEpoch(to),
        limit: limit ? Number(limit) : 100,
      }),
    };
  });

  app.get('/api/v1/analytics/export', {
    schema: {
      tags: ['analytics'], summary: 'Export messages as CSV or XLSX',
      querystring: {
        type: 'object', required: ['accountId', 'groupId'],
        properties: {
          accountId: { type: 'string', minLength: 1 }, groupId: { type: 'string', minLength: 1 },
          senderUid: { type: 'string' },
          from: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' }, to: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
          format: { type: 'string', enum: ['csv', 'xlsx', 'json'] },
        },
      },
    },
  }, async (request, reply) => {
    const { accountId, groupId, senderUid, from, to, format = 'csv' } = (request.query || {}) as Record<string, string | undefined>;
    const rows = await db.messages.exportMessages({ accountId: accountId!, groupId: groupId!, senderUid: senderUid || undefined, from: dayStartEpoch(from), to: dayEndEpoch(to) });
    const artifact = buildMessageExport(rows, format as ExportFormat, exportFilenameBase(groupId!, from, to));
    reply.header('content-type', artifact.contentType);
    reply.header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(artifact.filename)}`);
    return reply.send(artifact.body);
  });

  // ── Onboarding (documented mirror of /api/admin/onboarding) ─────────────────
  app.post('/api/v1/onboarding', {
    schema: {
      tags: ['onboarding'], summary: 'Start a browser-login onboarding session',
      body: {
        type: 'object', required: ['mode'],
        properties: { mode: { type: 'string', enum: ['qr', 'sms'] }, label: { type: 'string' }, phone: { type: 'string', pattern: '^\\d{6,20}$' } },
      },
      response: { 200: { type: 'object', properties: { session: openObject } }, 400: errorObject },
    },
  }, async (request, reply) => {
    const { mode, label, phone } = request.body as { mode: 'qr' | 'sms'; label?: string; phone?: string };
    if (mode === 'sms' && !phone) { reply.code(400); return { error: 'phone is required for SMS onboarding' }; }
    return { session: await db.onboarding.createSession({ mode, label, phone }) };
  });

  app.get('/api/v1/onboarding/:id', {
    schema: {
      tags: ['onboarding'], summary: 'Poll an onboarding session',
      params: { type: 'object', required: ['id'], properties: { id: { type: 'string', pattern: '^\\d+$' } } },
      response: { 200: { type: 'object', properties: { session: openObject } }, 404: errorObject },
    },
  }, async (request, reply) => {
    const session = await db.onboarding.getSession(Number((request.params as { id: string }).id));
    if (!session) { reply.code(404); return { error: 'session not found' }; }
    return { session };
  });

  app.post('/api/v1/onboarding/:id/resend-code', {
    schema: {
      tags: ['onboarding'], summary: 'Request another SMS onboarding code',
      params: { type: 'object', required: ['id'], properties: { id: { type: 'string', pattern: '^\\d+$' } } },
      response: { 200: { type: 'object', properties: { session: openObject } }, 409: errorObject },
    },
  }, async (request, reply) => {
    const session = await db.onboarding.requestSmsResend(Number((request.params as { id: string }).id));
    if (!session) { reply.code(409); return { error: 'SMS code can only be resent while the session is awaiting a code' }; }
    return { session };
  });

  app.post('/api/v1/onboarding/:id/verification-action', {
    schema: {
      tags: ['onboarding'], summary: 'Submit an operator click/drag for a manual verification challenge',
      params: { type: 'object', required: ['id'], properties: { id: { type: 'string', pattern: '^\\d+$' } } },
      body: { type: 'object', required: ['type'], additionalProperties: true },
      response: { 200: { type: 'object', properties: { session: openObject } }, 400: errorObject, 404: errorObject, 409: errorObject },
    },
  }, async (request, reply) => {
    const id = Number((request.params as { id: string }).id);
    const action = normalizeVerificationAction(request.body);
    if (!action) { reply.code(400); return { error: 'invalid verification action' }; }
    const existing = await db.onboarding.getSession(id);
    if (!existing) { reply.code(404); return { error: 'session not found' }; }
    if (existing.status !== 'awaiting_verification') {
      reply.code(409);
      return { error: 'verification action can only be submitted while awaiting verification' };
    }
    const session = await db.onboarding.setVerificationAction(id, JSON.stringify(action));
    return { session: session ?? existing };
  });
}
