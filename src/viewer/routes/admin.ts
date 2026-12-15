import type { FastifyInstance, FastifyReply } from 'fastify';
import { registerContractRoute } from '../contracts/common.js';
import { rootLogger } from '../../logger.js';
import { parseAccountGroupScope, parseDayRange } from '../services/common.js';
import { buildAccountWorkerHealth } from '../services/crawler-health.js';
import { buildMessageExportArtifact, resolveMessageExport, sendMessageExport } from '../services/export.js';
import { withExportAdmission } from '../services/export-admission.js';
import { getExportService } from '../services/export-service.js';
import { buildUserMessagesExport } from '../../exports/user-export.js';
import { sendExportDownload } from '../services/export-download.js';
import type { ViewerContext } from '../context.js';
import type { MessageTrashTarget } from '../../db/repo/messages.js';
import { compactMessages } from '../../utils/helpers.js';
import { requirePrincipal } from '../user-auth.js';
import {
  deleteMessagesContract,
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
  type AdminAiAnalysisJobsQuery,
  type AdminAiAnalysisJobResponse,
  type AdminHistoryJobsQuery,
  type AdminKeywordStatsQuery,
  type AdminStatsScopeQuery,
  type AdminTimeSeriesQuery,
  type AdminTrashMutationBody,
  type AdminTrashQuery,
  type DeleteMessagesParams,
  type DeleteMessagesQuery,
  type TimeSeriesPeriod,
} from '../contracts/admin.js';
import type { AiAnalysisJob } from '../../db/repo/ai-analysis-jobs.js';
import type { HistoryJobStatus } from '../../db/types.js';

function parseTrashTarget(
  body: AdminTrashMutationBody,
): { ok: true; target: MessageTrashTarget } | { ok: false; code: string; error: string } {
  const hasKeys: boolean = Array.isArray(body.keys) && body.keys.length > 0;
  const hasScope: boolean = body.accountId !== undefined || body.groupId !== undefined;
  if (hasKeys && hasScope) {
    return { ok: false, code: 'AMBIGUOUS_TRASH_TARGET', error: 'provide keys or an account scope, not both' };
  }
  if (hasKeys) return { ok: true, target: { keys: body.keys } };
  if (body.groupId && !body.accountId) {
    return {
      ok: false,
      code: 'ACCOUNT_ID_REQUIRED',
      error: 'accountId is required when groupId is provided',
    };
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
    profileId: job.profileId,
    model: job.model,
    reasoningEffort: job.reasoningEffort,
    reasoningContent: job.reasoningContent,
    params: job.paramsJson,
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
  const exportJobs: ReturnType<typeof getExportService> = getExportService(context);
  // Stats
  registerContractRoute(app, getAdminStatsContract, {}, async (request) =>
    context.db.messages.getAdminStats(requirePrincipal(request).userId),
  );

  registerContractRoute<{ Querystring: AdminStatsScopeQuery }>(
    app,
    getAdminUserStatsContract,
    {},
    async (request, reply) => {
      const { accountId, groupId }: AdminStatsScopeQuery = request.query;
      const scope: ReturnType<typeof parseAccountGroupScope> = parseAccountGroupScope(accountId, groupId);
      if (!scope.ok) return reply.code(400).send({ code: scope.code, error: scope.error });
      if (!accountId) return { users: [] };
      return {
        users: await context.db.messages.getUserMessageStats(accountId, groupId, {
          ownerUserId: requirePrincipal(request).userId,
        }),
      };
    },
  );

  registerContractRoute<{ Querystring: AdminTimeSeriesQuery }>(
    app,
    getAdminTimeSeriesContract,
    {},
    async (request, reply) => {
      const { period = 'daily', accountId, groupId }: AdminTimeSeriesQuery = request.query;
      const scope: ReturnType<typeof parseAccountGroupScope> = parseAccountGroupScope(accountId, groupId);
      if (!scope.ok) return reply.code(400).send({ code: scope.code, error: scope.error });
      const p: TimeSeriesPeriod = timeSeriesPeriod(period);
      return {
        buckets: await context.db.messages.getMessageTimeSeries(p, accountId, groupId, {
          timezone: context.config.timezone,
          ownerUserId: requirePrincipal(request).userId,
        }),
      };
    },
  );

  registerContractRoute<{ Querystring: AdminKeywordStatsQuery }>(
    app,
    getAdminKeywordStatsContract,
    {},
    async (request, reply) => {
      const { keyword, period = 'daily', accountId, groupId }: AdminKeywordStatsQuery = request.query;
      const scope: ReturnType<typeof parseAccountGroupScope> = parseAccountGroupScope(accountId, groupId);
      if (!scope.ok) return reply.code(400).send({ code: scope.code, error: scope.error });
      const normalizedKeyword: string = keyword?.trim() ?? '';
      if (!normalizedKeyword) {
        return reply.code(400).send({ code: 'INVALID_KEYWORD', error: 'keyword must not be blank' });
      }
      const p: TimeSeriesPeriod = timeSeriesPeriod(period);
      return {
        buckets: await context.db.keywords.getKeywordTimeSeries(
          normalizedKeyword,
          p,
          accountId,
          groupId,
          context.config.timezone,
          requirePrincipal(request).userId,
        ),
      };
    },
  );

  // Export
  registerContractRoute<{ Querystring: AdminExportQuery }>(
    app,
    exportMessagesContract,
    {},
    async (request, reply) =>
      withExportAdmission(reply, async (signal) => {
        const resolved: ReturnType<typeof resolveMessageExport> = resolveMessageExport(
          request.query,
          context.config.timezone,
        );
        if (!resolved.ok) return reply.code(400).send({ code: resolved.code, error: resolved.error });
        const result: Awaited<ReturnType<typeof buildMessageExportArtifact>> =
          await buildMessageExportArtifact(
            context,
            request.query,
            resolved,
            requirePrincipal(request).userId,
            signal,
          );
        const { accountId, groupId, from, to, keyword, format = 'csv' }: AdminExportQuery = request.query;
        rootLogger.info(
          { accountId, groupId, from, to, keyword, format, rows: result.exported.rows.length },
          'export',
        );
        return sendMessageExport(reply, result);
      }),
  );

  // Per-user export: all messages of one sender as a Markdown+images zip.
  registerContractRoute<{ Querystring: AdminUserExportQuery }>(
    app,
    exportUserMessagesContract,
    {},
    async (request, reply) =>
      withExportAdmission(reply, async (signal) => {
        const {
          accountId,
          groupId,
          senderUid,
          from,
          to,
          format = 'zip',
          locale = 'zh-CN',
        }: AdminUserExportQuery = request.query;
        const range: ReturnType<typeof parseDayRange> = parseDayRange(from, to, context.config.timezone);
        if (!range.ok) return reply.code(400).send({ code: range.code, error: range.error });
        const result: Awaited<ReturnType<typeof buildUserMessagesExport>> = await buildUserMessagesExport(
          context,
          {
            accountId,
            groupId,
            senderUid,
            from,
            to,
            format,
            locale,
            fromTs: range.fromTs,
            toTs: range.toTs,
            signal,
          },
          requirePrincipal(request).userId,
        );
        if (!result) {
          return reply
            .code(404)
            .send({ code: 'NO_MESSAGES', error: 'No messages found for this sender in the selected scope' });
        }
        rootLogger.info(
          {
            accountId,
            groupId,
            senderUid,
            from,
            to,
            format,
            messages: result.messageCount,
            assets: result.assetCount,
            failedAssets: result.failedAssetCount,
            failedAssetReasons: result.failedAssetReasons,
            truncated: result.truncated,
          },
          'user export',
        );
        return sendExportDownload(reply, result, {
          'x-result-count': result.messageCount,
          'x-result-truncated': result.truncated,
          'x-export-assets': result.assetCount,
          'x-export-failed-assets': result.failedAssetCount,
        });
      }),
  );

  registerContractRoute<{ Body: AdminExportQuery }>(
    app,
    createMessageExportJobContract,
    {},
    async (request, reply) =>
      reply
        .code(202)
        .send({ job: await exportJobs.createMessages(requirePrincipal(request).userId, request.body) }),
  );

  registerContractRoute<{ Body: AdminUserExportQuery }>(
    app,
    createUserExportJobContract,
    {},
    async (request, reply) =>
      reply
        .code(202)
        .send({ job: await exportJobs.createUser(requirePrincipal(request).userId, request.body) }),
  );

  registerContractRoute(app, listExportJobsContract, {}, async (request, reply) => {
    reply.header('cache-control', 'no-store');
    return { jobs: await exportJobs.list(requirePrincipal(request).userId) };
  });

  registerContractRoute<{ Params: AdminExportJobParams }>(
    app,
    downloadExportJobContract,
    {},
    async (request, reply) => {
      const result: Awaited<ReturnType<typeof exportJobs.open>> = await exportJobs.open(
        request.params.id,
        requirePrincipal(request).userId,
      );
      if (!result)
        return reply.code(404).send({ code: 'NOT_FOUND', error: 'Export not found or unavailable' });
      return sendExportDownload(
        reply,
        {
          filename: result.job.filename!,
          contentType: result.job.contentType!,
          body: result.stream,
        },
        { 'content-length': result.job.size! },
      );
    },
  );

  registerContractRoute<{ Querystring: AdminHistoryJobsQuery }>(
    app,
    listAdminHistoryJobsContract,
    {},
    async (request) => {
      const { accountId, status, limit = 50, offset = 0 }: AdminHistoryJobsQuery = request.query;
      const ownerUserId: string = requirePrincipal(request).userId;
      const [result, now, accounts, heartbeats]: [
        Awaited<ReturnType<typeof context.db.groups.listHistoryJobsAdmin>>,
        Awaited<ReturnType<typeof context.db.groups.currentEpoch>>,
        Awaited<ReturnType<typeof context.db.accounts.listCrawlerAccounts>>,
        Awaited<ReturnType<typeof context.db.heartbeats.listHeartbeats>>,
      ] = await Promise.all([
        context.db.groups.listHistoryJobsAdmin({
          accountId,
          status,
          limit,
          offset,
          ownerUserId,
        }),
        context.db.groups.currentEpoch(),
        context.db.accounts.listCrawlerAccounts(ownerUserId),
        context.db.heartbeats.listHeartbeats(),
      ]);
      const workerHealthByAccount: ReturnType<typeof buildAccountWorkerHealth> = buildAccountWorkerHealth(
        accounts,
        heartbeats,
        now,
      );
      return {
        ...result,
        jobs: result.jobs.map((job) => {
          const workerOnline: boolean = workerHealthByAccount.get(job.accountId)?.online ?? false;
          const runtimeStatus: HistoryJobStatus =
            !workerOnline && (job.status === 'running' || job.status === 'canceling') ? 'paused' : job.status;
          return { ...job, workerOnline, runtimeStatus };
        }),
      };
    },
  );

  registerContractRoute<{ Querystring: AdminAiAnalysisJobsQuery }>(
    app,
    listAdminAiAnalysisJobsContract,
    {},
    async (request) => {
      const result: Awaited<ReturnType<typeof context.db.aiAnalysisJobs.listForOwner>> =
        await context.db.aiAnalysisJobs.listForOwner(requirePrincipal(request).userId, {
          ...request.query,
          previewContent: true,
        });
      return {
        total: result.total,
        jobs: result.jobs.map((job) => ({ ...publicAdminAiAnalysisJob(job), contentIsPreview: true })),
      };
    },
  );

  registerContractRoute<{ Querystring: AdminTrashQuery }>(
    app,
    listTrashMessagesContract,
    {},
    async (request, reply) => {
      const { accountId, groupId, limit = 50, offset = 0 }: AdminTrashQuery = request.query;
      const scope: ReturnType<typeof parseAccountGroupScope> = parseAccountGroupScope(accountId, groupId);
      if (!scope.ok) return reply.code(400).send({ code: scope.code, error: scope.error });
      const result: Awaited<ReturnType<typeof context.db.messages.listDeletedMessages>> =
        await context.db.messages.listDeletedMessages({
          accountId,
          groupId,
          limit,
          offset,
          ownerUserId: requirePrincipal(request).userId,
        });
      return { messages: compactMessages(result.messages), total: result.total };
    },
  );

  registerContractRoute<{ Body: AdminTrashMutationBody }>(
    app,
    restoreTrashMessagesContract,
    {},
    async (request, reply) => {
      const parsed: ReturnType<typeof parseTrashTarget> = parseTrashTarget(request.body);
      if (!parsed.ok) return reply.code(400).send({ code: parsed.code, error: parsed.error });
      const restored: number = await context.db.messages.restoreDeletedMessages(
        parsed.target,
        requirePrincipal(request).userId,
      );
      rootLogger.info({ restored }, 'messages restored from trash');
      return { ok: true, restored };
    },
  );

  registerContractRoute<{ Body: AdminTrashMutationBody }>(
    app,
    purgeTrashMessagesContract,
    {},
    async (request, reply) => {
      const parsed: ReturnType<typeof parseTrashTarget> = parseTrashTarget(request.body);
      if (!parsed.ok) return reply.code(400).send({ code: parsed.code, error: parsed.error });
      const deleted: Awaited<ReturnType<typeof context.db.messages.purgeDeletedMessages>> =
        await context.db.messages.purgeDeletedMessages(parsed.target, requirePrincipal(request).userId);
      rootLogger.info({ deleted }, 'messages permanently purged from trash');
      return { ok: true, deleted };
    },
  );

  // Destructive
  registerContractRoute<{ Params: DeleteMessagesParams; Querystring: DeleteMessagesQuery }>(
    app,
    deleteMessagesContract,
    {},
    async (request) => {
      const { accountId }: DeleteMessagesParams = request.params;
      const { groupId }: DeleteMessagesQuery = request.query;
      const deleted: number = await context.db.messages.deleteMessages(
        accountId,
        groupId,
        requirePrincipal(request).userId,
      );
      rootLogger.info({ accountId, groupId: groupId ?? null, deleted }, 'messages deleted');
      return { ok: true, deleted };
    },
  );

  registerContractRoute(app, refetchFidMetadataContract, {}, async (request) => {
    const broken: Awaited<ReturnType<typeof context.db.messages.listBrokenFidAssets>> =
      await context.db.messages.listBrokenFidAssets({
        ownerUserId: requirePrincipal(request).userId,
      });
    const groups = new Map<string, { accountId: string; groupId: string }>();
    for (const asset of broken) {
      groups.set(`${asset.accountId}:${asset.groupId}`, {
        accountId: asset.accountId,
        groupId: asset.groupId,
      });
    }
    await Promise.all(
      [...groups.values()].map(({ accountId, groupId }) =>
        context.db.commands.enqueueCommand({
          accountId,
          groupId,
          kind: 'repair-fids',
          ttlSeconds: 300,
        }),
      ),
    );
    return { ok: true, total: broken.length, updated: 0, failed: 0, queued: groups.size };
  });
}
