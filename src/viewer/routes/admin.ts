import type { FastifyInstance } from 'fastify';
import { registerContractRoute } from '../contracts/common.js';
import { rootLogger } from '../../logger.js';
import { parseAccountGroupScope, parseDayRange } from '../services/common.js';
import { buildAccountWorkerHealth } from '../services/crawler-health.js';
import { sendMessageExport } from '../services/export.js';
import { exportFilenameBase } from '../../exports/message-format.js';
import { runBackgroundExport, withExportAdmission } from '../services/export-admission.js';
import { ExportJobs, ExportQueueFullError } from '../services/export-jobs.js';
import { serializeMessages } from '../../exports/runtime.js';
import { buildUserMessagesExport } from '../../exports/user-export.js';
import { sendUserMessagesExport } from '../services/user-export.js';
import { buildWordCloudResult } from '../../services/wordcloud.js';
import { createAiSummaryPdfStream } from '../services/pdf-export.js';
import { join } from 'node:path';
import type { ViewerContext } from '../context.js';
import { parseExportKeywords, type MessageTrashTarget } from '../../db/repo/messages.js';
import { compactMessages } from '../../utils/helpers.js';
import { requirePrincipal } from '../user-auth.js';
import {
  deleteMessagesContract,
  exportAdminAiAnalysisJobPdfContract,
  exportMessagesContract,
  exportUserMessagesContract,
  createMessageExportJobContract,
  createUserExportJobContract,
  listExportJobsContract,
  downloadExportJobContract,
  getAdminKeywordStatsContract,
  getAdminStatsContract,
  getAdminTimeSeriesContract,
  getAdminUserStatsContract,
  getAdminWordCloudContract,
  listAdminAiAnalysisJobsContract,
  listAdminHistoryJobsContract,
  listTrashMessagesContract,
  purgeTrashMessagesContract,
  refetchFidMetadataContract,
  restoreTrashMessagesContract,
  TIME_SERIES_PERIODS,
  type AdminExportQuery,
  type AdminUserExportQuery,
  type AdminExportJobParams,
  type AdminAiAnalysisJobParams,
  type AdminAiAnalysisJobPdfQuery,
  type AdminAiAnalysisJobsQuery,
  type AdminAiAnalysisJobResponse,
  type AdminHistoryJobsQuery,
  type AdminKeywordStatsQuery,
  type AdminStatsScopeQuery,
  type AdminTimeSeriesQuery,
  type AdminTrashMutationBody,
  type AdminTrashQuery,
  type AdminWordCloudQuery,
  type DeleteMessagesParams,
  type DeleteMessagesQuery,
  type TimeSeriesPeriod,
} from '../contracts/admin.js';
import type { AiAnalysisJob } from '../../db/repo/ai-analysis-jobs.js';

function parseTrashTarget(body: AdminTrashMutationBody):
  | { ok: true; target: MessageTrashTarget }
  | { ok: false; code: string; error: string } {
  const hasKeys = Array.isArray(body.keys) && body.keys.length > 0;
  const hasScope = body.accountId !== undefined || body.groupId !== undefined;
  if (hasKeys && hasScope) {
    return { ok: false, code: 'AMBIGUOUS_TRASH_TARGET', error: 'provide keys or an account scope, not both' };
  }
  if (hasKeys) return { ok: true, target: { keys: body.keys } };
  if (body.groupId && !body.accountId) {
    return { ok: false, code: 'ACCOUNT_ID_REQUIRED', error: 'accountId is required when groupId is provided' };
  }
  if (!body.accountId) {
    return { ok: false, code: 'TRASH_TARGET_REQUIRED', error: 'keys or accountId is required' };
  }
  return { ok: true, target: { accountId: body.accountId, groupId: body.groupId } };
}

function timeSeriesPeriod(value: unknown): TimeSeriesPeriod {
  return TIME_SERIES_PERIODS.find((period: TimeSeriesPeriod) => period === value) ?? 'daily';
}

function publicAdminAiAnalysisJob(job: AiAnalysisJob): AdminAiAnalysisJobResponse {
  return {
    id: job.id,
    accountId: job.accountId,
    groupId: job.groupId,
    fromDate: job.fromDate,
    toDate: job.toDate,
    kind: job.kind,
    status: job.status,
    question: job.question,
    messageCount: job.messageCount,
    sampledMessageCount: job.sampledMessageCount,
    processedChunks: job.processedChunks,
    totalChunks: job.totalChunks,
    usedMessageCount: job.usedMessageCount,
    truncated: job.truncated,
    model: job.model,
    content: job.content,
    errorCode: job.errorCode,
    error: job.error,
    promptTemplateId: job.promptTemplateId,
    promptTemplateVersion: job.promptTemplateVersion,
    promptProfileId: job.promptProfileId,
    promptProfileVersion: job.promptProfileVersion,
    promptProfileName: job.promptProfileName,
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
  };
}

export function registerAdminRoutes(app: FastifyInstance, context: ViewerContext): void {
  const exportJobs = new ExportJobs(context.exportJobsDir ?? join(process.cwd(), 'data', 'exports'));
  app.addHook('onClose', async () => exportJobs.close());
  // Stats
  registerContractRoute(app, getAdminStatsContract, {}, async (request) => context.db.messages.getAdminStats(requirePrincipal(request).userId));

  registerContractRoute<{ Querystring: AdminStatsScopeQuery }>(app, getAdminUserStatsContract, {}, async (request, reply) => {
    const { accountId, groupId } = request.query;
    const scope = parseAccountGroupScope(accountId, groupId);
    if (!scope.ok) return reply.code(400).send({ code: scope.code, error: scope.error });
    if (!accountId) return { users: [] };
    return { users: await context.db.messages.getUserMessageStats(accountId, groupId, {
      ownerUserId: requirePrincipal(request).userId,
    }) };
  });

  registerContractRoute<{ Querystring: AdminTimeSeriesQuery }>(app, getAdminTimeSeriesContract, {}, async (request, reply) => {
    const { period = 'daily', accountId, groupId } = request.query;
    const scope = parseAccountGroupScope(accountId, groupId);
    if (!scope.ok) return reply.code(400).send({ code: scope.code, error: scope.error });
    const p: TimeSeriesPeriod = timeSeriesPeriod(period);
    return { buckets: await context.db.messages.getMessageTimeSeries(
      p, accountId, groupId, {
        timezone: context.config.timezone,
        ownerUserId: requirePrincipal(request).userId,
      },
    ) };
  });

  registerContractRoute<{ Querystring: AdminKeywordStatsQuery }>(app, getAdminKeywordStatsContract, {}, async (request, reply) => {
    const { keyword, period = 'daily', accountId, groupId } = request.query;
    const scope = parseAccountGroupScope(accountId, groupId);
    if (!scope.ok) return reply.code(400).send({ code: scope.code, error: scope.error });
    const normalizedKeyword = keyword?.trim() ?? '';
    if (!normalizedKeyword) {
      return reply.code(400).send({ code: 'INVALID_KEYWORD', error: 'keyword must not be blank' });
    }
    const p: TimeSeriesPeriod = timeSeriesPeriod(period);
    return { buckets: await context.db.keywords.getKeywordTimeSeries(
      normalizedKeyword, p, accountId, groupId, context.config.timezone,
      requirePrincipal(request).userId,
    ) };
  });

  registerContractRoute<{ Querystring: AdminWordCloudQuery }>(app, getAdminWordCloudContract, {}, async (request, reply) => {
    const { accountId, groupId, senderUid, from, to, limit = 100 } = request.query;
    const scope = parseAccountGroupScope(accountId, groupId);
    if (!scope.ok) return reply.code(400).send({ code: scope.code, error: scope.error });
    const range = parseDayRange(from, to, context.config.timezone);
    if (!range.ok) return reply.code(400).send({ code: range.code, error: range.error });
    return buildWordCloudResult(context.db, {
      ownerUserId: requirePrincipal(request).userId,
      accountId, groupId, senderUid,
      fromTs: range.fromTs, toTs: range.toTs,
      limit,
    });
  });

  // Export
  registerContractRoute<{ Querystring: AdminExportQuery }>(app, exportMessagesContract, {}, async (request, reply) => withExportAdmission(reply, async (signal) => {
    const { accountId, groupId, from, to, keyword, format = 'csv', limit, locale = 'zh-CN' } = request.query;
    const range = parseDayRange(from, to, context.config.timezone);
    if (!range.ok) return reply.code(400).send({ code: range.code, error: range.error });
    const keywordTerms = parseExportKeywords(keyword);
    if (keyword !== undefined && /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/u.test(keyword)) {
      return reply.code(400).send({ code: 'INVALID_KEYWORD', error: 'keyword contains unsupported control characters' });
    }
    if (keyword !== undefined && keywordTerms.length === 0) {
      return reply.code(400).send({ code: 'INVALID_KEYWORD', error: 'keyword must not be blank' });
    }
    const exported = await context.db.messages.exportMessagesResult({
      ownerUserId: requirePrincipal(request).userId,
      accountId, groupId, from: range.fromTs, to: range.toTs, keyword: keyword?.trim(), limit,
    });
    rootLogger.info({ accountId, groupId, from, to, keyword, format, rows: exported.rows.length }, 'export');

    return sendMessageExport(
      reply, exported, format, exportFilenameBase(groupId, from, to, keyword), context.config.timezone, locale, signal,
    );
  }));

  // Per-user export: all messages of one sender as PDF or a Markdown+images zip.
  registerContractRoute<{ Querystring: AdminUserExportQuery }>(app, exportUserMessagesContract, {}, async (request, reply) => withExportAdmission(reply, async (signal) => {
    const { accountId, groupId, senderUid, from, to, format = 'zip', locale = 'zh-CN' } = request.query;
    const range = parseDayRange(from, to, context.config.timezone);
    if (!range.ok) return reply.code(400).send({ code: range.code, error: range.error });
    const result = await buildUserMessagesExport(context, {
      accountId, groupId, senderUid, from, to, format, locale,
      fromTs: range.fromTs, toTs: range.toTs, signal,
    }, requirePrincipal(request).userId);
    if (!result) {
      return reply.code(404).send({ code: 'NO_MESSAGES', error: 'No messages found for this sender in the selected scope' });
    }
    rootLogger.info({
      accountId, groupId, senderUid, from, to, format,
      messages: result.messageCount, assets: result.assetCount,
      failedAssets: result.failedAssetCount, failedAssetReasons: result.failedAssetReasons,
      truncated: result.truncated,
    }, 'user export');
    return sendUserMessagesExport(reply, result);
  }));

  registerContractRoute<{ Body: AdminExportQuery }>(app, createMessageExportJobContract, {}, async (request, reply) => {
    const input = request.body;
    const range = parseDayRange(input.from, input.to, context.config.timezone);
    if (!range.ok) return reply.code(400).send({ code: range.code, error: range.error });
    const keywordTerms = parseExportKeywords(input.keyword);
    if (input.keyword !== undefined && (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/u.test(input.keyword) || keywordTerms.length === 0)) {
      return reply.code(400).send({ code: 'INVALID_KEYWORD', error: 'Invalid keyword' });
    }
    const { accountId, groupId, format = 'csv', locale = 'zh-CN', limit, from, to, keyword } = input;
    const ownerUserId = requirePrincipal(request).userId;
    try {
      const job = await exportJobs.submit(ownerUserId, { kind: 'messages', accountId, groupId, format }, (signal) => runBackgroundExport(async (activeSignal) => {
        const exported = await context.db.messages.exportMessagesResult({
          ownerUserId, accountId, groupId, from: range.fromTs, to: range.toTs, keyword: keyword?.trim(), limit,
        });
        return serializeMessages(exported.rows, format, exportFilenameBase(groupId, from, to, keyword), context.config.timezone, locale, activeSignal);
      }, signal));
      return reply.code(202).send({ job });
    } catch (error) {
      if (error instanceof ExportQueueFullError) return reply.code(429).send({ code: 'EXPORT_QUEUE_FULL', error: error.message });
      throw error;
    }
  });

  registerContractRoute<{ Body: AdminUserExportQuery }>(app, createUserExportJobContract, {}, async (request, reply) => {
    const { accountId, groupId, senderUid, from, to, format = 'zip', locale = 'zh-CN' } = request.body;
    const range = parseDayRange(from, to, context.config.timezone);
    if (!range.ok) return reply.code(400).send({ code: range.code, error: range.error });
    const ownerUserId = requirePrincipal(request).userId;
    try {
      const job = await exportJobs.submit(ownerUserId, { kind: 'user', accountId, groupId, format }, (signal) => runBackgroundExport(async (activeSignal) => {
        const result = await buildUserMessagesExport(context, {
          accountId, groupId, senderUid, from, to, format, locale,
          fromTs: range.fromTs, toTs: range.toTs, signal: activeSignal,
        }, ownerUserId);
        if (!result) throw new Error('NO_MESSAGES');
        return result;
      }, signal));
      return reply.code(202).send({ job });
    } catch (error) {
      if (error instanceof ExportQueueFullError) return reply.code(429).send({ code: 'EXPORT_QUEUE_FULL', error: error.message });
      throw error;
    }
  });

  registerContractRoute(app, listExportJobsContract, {}, async (request, reply) => {
    reply.header('cache-control', 'no-store');
    return { jobs: await exportJobs.list(requirePrincipal(request).userId) };
  });

  registerContractRoute<{ Params: AdminExportJobParams }>(app, downloadExportJobContract, {}, async (request, reply) => {
    const result = await exportJobs.open(request.params.id, requirePrincipal(request).userId);
    if (!result) return reply.code(404).send({ code: 'NOT_FOUND', error: 'Export not found or unavailable' });
    reply.header('content-type', result.job.contentType!);
    reply.header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(result.job.filename!)}`);
    reply.header('cache-control', 'private, no-store');
    reply.header('content-length', String(result.job.size));
    return reply.send(result.stream);
  });

  registerContractRoute<{ Querystring: AdminHistoryJobsQuery }>(app, listAdminHistoryJobsContract, {}, async (request) => {
    const { accountId, status, limit = 50, offset = 0 } = request.query;
    const ownerUserId = requirePrincipal(request).userId;
    const [result, now, accounts, heartbeats] = await Promise.all([
      context.db.groups.listHistoryJobsAdmin({
        accountId, status, limit, offset, ownerUserId,
      }),
      context.db.groups.currentEpoch(),
      context.db.accounts.listCrawlerAccounts(ownerUserId),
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

  registerContractRoute<{ Querystring: AdminAiAnalysisJobsQuery }>(app, listAdminAiAnalysisJobsContract, {}, async (request) => {
    const result = await context.db.aiAnalysisJobs.listForOwner(requirePrincipal(request).userId, { ...request.query, previewContent: true });
    return {
      total: result.total,
      jobs: result.jobs.map((job) => ({ ...publicAdminAiAnalysisJob(job), contentIsPreview: true })),
    };
  });

  registerContractRoute<{ Params: AdminAiAnalysisJobParams; Querystring: AdminAiAnalysisJobPdfQuery }>(
    app, exportAdminAiAnalysisJobPdfContract, {}, async (request, reply) => {
      const ownerUserId: string = requirePrincipal(request).userId;
      const { id } = request.params;
      const job = await context.db.aiAnalysisJobs.getForOwner(id, ownerUserId);
      if (!job) { reply.code(404).send({ code: 'NOT_FOUND', error: 'Job not found' }); return; }
      if (!job.content) { reply.code(409).send({ code: 'NO_CONTENT', error: 'Job has no content to export' }); return; }
      // An explicitly configured publicBaseUrl always wins; the browser
      // origin is only a fallback for the default server-local value, so PDF
      // citations stay clickable out of the box. Only http(s) origins count.
      const configuredBaseUrl: string = context.config.publicBaseUrl;
      const isDefaultFallback: boolean = configuredBaseUrl === `http://localhost:${context.config.webPort}/`;
      const browserBaseUrl: string | undefined = request.query.baseUrl?.trim();
      const publicBaseUrl: string = !isDefaultFallback
        || !browserBaseUrl
        || !/^https?:\/\//iu.test(browserBaseUrl)
        ? configuredBaseUrl
        : browserBaseUrl;
      const fontsDir: string = join(context.publicDir, 'fonts');
      const { stream, filename } = createAiSummaryPdfStream(job, fontsDir, { publicBaseUrl });
      reply.header('content-type', 'application/pdf');
      reply.header('content-disposition', `attachment; filename="${filename}"`);
      return reply.send(stream);
    },
  );

  registerContractRoute<{ Querystring: AdminTrashQuery }>(app, listTrashMessagesContract, {}, async (request, reply) => {
    const { accountId, groupId, limit = 50, offset = 0 } = request.query;
    const scope = parseAccountGroupScope(accountId, groupId);
    if (!scope.ok) return reply.code(400).send({ code: scope.code, error: scope.error });
    const result = await context.db.messages.listDeletedMessages({
      accountId, groupId, limit, offset, ownerUserId: requirePrincipal(request).userId,
    });
    return { messages: compactMessages(result.messages), total: result.total };
  });

  registerContractRoute<{ Body: AdminTrashMutationBody }>(app, restoreTrashMessagesContract, {}, async (request, reply) => {
    const parsed = parseTrashTarget(request.body);
    if (!parsed.ok) return reply.code(400).send({ code: parsed.code, error: parsed.error });
    const restored = await context.db.messages.restoreDeletedMessages(
      parsed.target, requirePrincipal(request).userId,
    );
    rootLogger.info({ restored }, 'messages restored from trash');
    return { ok: true, restored };
  });

  registerContractRoute<{ Body: AdminTrashMutationBody }>(app, purgeTrashMessagesContract, {}, async (request, reply) => {
    const parsed = parseTrashTarget(request.body);
    if (!parsed.ok) return reply.code(400).send({ code: parsed.code, error: parsed.error });
    const deleted = await context.db.messages.purgeDeletedMessages(
      parsed.target, requirePrincipal(request).userId,
    );
    rootLogger.info({ deleted }, 'messages permanently purged from trash');
    return { ok: true, deleted };
  });

  // Destructive
  registerContractRoute<{ Params: DeleteMessagesParams; Querystring: DeleteMessagesQuery }>(app, deleteMessagesContract, {}, async (request) => {
    const { accountId } = request.params;
    const { groupId } = request.query;
    const deleted = await context.db.messages.deleteMessages(
      accountId, groupId, requirePrincipal(request).userId,
    );
    rootLogger.info({ accountId, groupId: groupId ?? null, deleted }, 'messages deleted');
    return { ok: true, deleted };
  });

  registerContractRoute(app, refetchFidMetadataContract, {}, async (request) => {
    const broken = await context.db.messages.listBrokenFidAssets({
      ownerUserId: requirePrincipal(request).userId,
    });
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
