import { rootLogger } from '../../logger.js';
import { join } from 'node:path';
import type { ViewerContext } from '../context.js';
import type { AdminExportQuery, AdminUserExportQuery } from '../contracts/admin.js';
import { ExportJobs } from './export-jobs.js';
import { runBackgroundExport } from './export-admission.js';
import { buildMessageExportArtifact, resolveMessageExport } from './export.js';
import { buildUserMessagesExport } from '../../exports/user-export.js';
import { parseDayRange } from './common.js';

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

  private async requireGroup(ownerUserId: string, accountId: string, groupId: string): Promise<void> {
    if (!(await this.context.db.groups.getGroup(accountId, groupId, ownerUserId))) {
      throw new ExportRequestError('GROUP_NOT_FOUND', 'Group not found', 404);
    }
  }

  async createMessages(ownerUserId: string, input: AdminExportQuery) {
    const resolved = resolveMessageExport(input, this.context.config.timezone);
    if (!resolved.ok) throw new ExportRequestError(resolved.code, resolved.error);
    const { accountId, groupId, format = 'csv' } = input;
    await this.requireGroup(ownerUserId, accountId, groupId);
    return this.jobs.submit(ownerUserId, { kind: 'messages', accountId, groupId, format }, (signal) =>
      runBackgroundExport(async (activeSignal) => {
        const { artifact, exported } = await buildMessageExportArtifact(
          this.context,
          input,
          resolved,
          ownerUserId,
          activeSignal,
        );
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
    const { accountId, groupId, senderUid, from, to, format = 'zip', locale = 'zh-CN' } = input;
    const range = parseDayRange(from, to, this.context.config.timezone);
    if (!range.ok) throw new ExportRequestError(range.code, range.error);
    await this.requireGroup(ownerUserId, accountId, groupId);
    return this.jobs.submit(ownerUserId, { kind: 'user', accountId, groupId, format }, (signal) =>
      runBackgroundExport(async (activeSignal) => {
        const artifact = await buildUserMessagesExport(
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
