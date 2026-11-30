import { rootLogger } from '../../logger.js';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { ViewerContext } from '../context.js';
import type { AdminExportQuery, AdminUserExportQuery } from '../contracts/admin.js';
import { ExportJobs } from './export-jobs.js';
import { runBackgroundExport } from './export-admission.js';
import { buildMessageExportArtifact, resolveMessageExport } from './export.js';
import { buildUserMessagesExport } from '../../exports/user-export.js';
import { exportFilenameBase, type ExportFormat } from '../../exports/message-format.js';
import { createWorkerRpcClient, WorkerRpcUnavailableError } from '../../worker-rpc/client.js';
import { parseDayRange } from './common.js';

function messageContentType(format: ExportFormat): string {
  if (format === 'xlsx') return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  if (format === 'json') return 'application/json; charset=utf-8';
  return 'text/csv; charset=utf-8';
}

function userExportStem(groupId: string, senderUid: string, from?: string, to?: string): string {
  const safeSender: string = senderUid.replace(/[^\w.-]/gu, '_').slice(0, 64);
  const safeGroup: string = groupId.replace(/[^\w.-]/gu, '_').slice(0, 64);
  return `user_${safeSender}_${safeGroup}_${from ?? 'all'}_${to ?? 'now'}`.replace(/[^\w\-_.]/g, '_');
}

export class ExportRequestError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly statusCode = 400,
  ) {
    super(message);
  }
}

/** Shared UI/AI entry point over the existing queue, renderers and admission slot. */
export class ExportService {
  private readonly jobs: ExportJobs;
  private readonly workerClient: ReturnType<typeof createWorkerRpcClient> = createWorkerRpcClient();

  constructor(private readonly context: ViewerContext) {
    this.jobs = new ExportJobs(
      context.exportJobsDir ?? join(process.cwd(), 'data', 'exports'),
      (owner, job) => {
        void context
          .notifyTask?.(owner, {
            type: 'task-updated',
            task: 'export',
            id: job.id,
            accountId: job.accountId,
            groupId: job.groupId,
            status: job.status,
          })
          .catch((err) => rootLogger.warn({ err }, 'export notification failed'));
      },
    );
  }

  private async requireGroup(ownerUserId: string, accountId: string, groupId: string): Promise<string> {
    const group: Awaited<ReturnType<typeof this.context.db.groups.getGroup>> =
      await this.context.db.groups.getGroup(accountId, groupId, ownerUserId);
    if (!group) {
      throw new ExportRequestError('GROUP_NOT_FOUND', 'Group not found', 404);
    }
    return group.name || groupId;
  }

  async createMessages(ownerUserId: string, input: AdminExportQuery) {
    const resolved: ReturnType<typeof resolveMessageExport> = resolveMessageExport(
      input,
      this.context.config.timezone,
    );
    if (!resolved.ok) throw new ExportRequestError(resolved.code, resolved.error);
    const {
      accountId,
      groupId,
      senderUid,
      from,
      to,
      format = 'csv',
      locale = 'zh-CN',
    }: AdminExportQuery = input;
    await this.requireGroup(ownerUserId, accountId, groupId);
    const filenameBase: string =
      exportFilenameBase(groupId, from, to, resolved.keyword) +
      (senderUid ? `_sender_${senderUid.replace(/[^\w.-]/gu, '_').slice(0, 64)}` : '');
    return this.jobs.submit(
      ownerUserId,
      { kind: 'messages', accountId, groupId, format },
      (signal, outputPath) =>
        runBackgroundExport(async (activeSignal) => {
          if (this.workerClient?.isAvailable()) {
            try {
              const res: Awaited<ReturnType<typeof this.workerClient.exportMessages>> =
                await this.workerClient.exportMessages(
                  {
                    ownerUserId,
                    accountId,
                    groupId,
                    fromTs: resolved.fromTs,
                    toTs: resolved.toTs,
                    senderUid,
                    keyword: resolved.keyword,
                    order: input.order,
                    format,
                    locale,
                    timeZone: this.context.config.timezone,
                    maxRows: input.limit,
                    outputPath,
                  },
                  activeSignal,
                );
              return {
                filePath: outputPath,
                size: res.size,
                filename: `${filenameBase}.${format}`,
                contentType: messageContentType(format),
                result: {
                  messageCount: res.rowCount,
                  rowLimit: res.limit,
                  truncated: res.truncated,
                },
              };
            } catch (error: unknown) {
              if (!(error instanceof WorkerRpcUnavailableError)) throw error;
            }
          }
          const { artifact, exported }: Awaited<ReturnType<typeof buildMessageExportArtifact>> =
            await buildMessageExportArtifact(this.context, input, resolved, ownerUserId, activeSignal);
          return {
            ...artifact,
            result: {
              messageCount: exported.rows.length,
              rowLimit: exported.rowLimit,
              truncated: exported.truncated,
            },
          };
        }, signal),
    );
  }

  async createUser(ownerUserId: string, input: AdminUserExportQuery) {
    const {
      accountId,
      groupId,
      senderUid,
      from,
      to,
      format = 'zip',
      locale = 'zh-CN',
    }: AdminUserExportQuery = input;
    const range: ReturnType<typeof parseDayRange> = parseDayRange(from, to, this.context.config.timezone);
    if (!range.ok) throw new ExportRequestError(range.code, range.error);
    const groupName: string = await this.requireGroup(ownerUserId, accountId, groupId);
    const stem: string = userExportStem(groupId, senderUid, from, to);
    return this.jobs.submit(ownerUserId, { kind: 'user', accountId, groupId, format }, (signal, outputPath) =>
      runBackgroundExport(async (activeSignal) => {
        if (this.workerClient?.isAvailable()) {
          try {
            const res: Awaited<ReturnType<typeof this.workerClient.exportUser>> =
              await this.workerClient.exportUser(
                {
                  ownerUserId,
                  accountId,
                  groupId,
                  senderUid,
                  groupName,
                  from,
                  to,
                  fromTs: range.fromTs,
                  toTs: range.toTs,
                  locale,
                  timeZone: this.context.config.timezone,
                  stem,
                  outputPath,
                },
                activeSignal,
              );
            if (res.rowCount === 0) {
              await rm(outputPath, { force: true }).catch(() => undefined);
              throw new Error('NO_MESSAGES');
            }
            return {
              filePath: outputPath,
              size: res.size,
              filename: `${stem}.zip`,
              contentType: 'application/zip',
              result: {
                messageCount: res.rowCount,
                truncated: res.truncated,
                assetCount: res.assets.downloaded,
                failedAssetCount: res.assets.failed,
              },
            };
          } catch (error: unknown) {
            if (!(error instanceof WorkerRpcUnavailableError)) throw error;
          }
        }
        const artifact: Awaited<ReturnType<typeof buildUserMessagesExport>> = await buildUserMessagesExport(
          this.context,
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
            signal: activeSignal,
          },
          ownerUserId,
        );
        if (!artifact) throw new Error('NO_MESSAGES');
        return {
          ...artifact,
          result: {
            messageCount: artifact.messageCount,
            truncated: artifact.truncated,
            assetCount: artifact.assetCount,
            failedAssetCount: artifact.failedAssetCount,
          },
        };
      }, signal),
    );
  }

  list(ownerUserId: string) {
    return this.jobs.list(ownerUserId);
  }
  get(id: string, ownerUserId: string) {
    return this.jobs.get(id, ownerUserId);
  }
  open(id: string, ownerUserId: string) {
    return this.jobs.open(id, ownerUserId);
  }
  close() {
    return this.jobs.close();
  }
}

/** A single persisted queue per Viewer; both surfaces see the same jobs/quota. */
export function getExportService(context: ViewerContext): ExportService {
  if (!context.exportService) {
    context.exportService = new ExportService(context);
    context.app.addHook('onClose', async () => {
      await context.exportService!.close();
    });
  }
  return context.exportService;
}
