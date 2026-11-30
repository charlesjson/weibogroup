import type { AppConfig } from '../../config.js';
import type { ChatDatabase } from '../../db/index.js';
import type { EventPublisher } from '../../event-bus.js';
import type { Logger } from '../../logger.js';
import type { WeiboGateway } from '../../weibo/gateway.js';
import type { FidWorkQueue } from './fid-queue.js';
import type { AccountSessionGovernor } from './governor.js';
import type { ResolvedGroup } from './types.js';
import { initSessionAndQueueGapFills } from './history.js';
import { pollLatest } from './messages.js';
import type { HistoryJobRecord } from '../../db/types.js';

interface CollectionPassContext {
  db: ChatDatabase;
  gateway: WeiboGateway;
  config: AppConfig;
  publisher: EventPublisher;
  groups: ResolvedGroup[];
  fidQueue: FidWorkQueue;
  log: Logger;
  shouldStop?: () => boolean;
  governor?: AccountSessionGovernor;
}

export async function runStartupCollectionPass(ctx: CollectionPassContext): Promise<void> {
  for (const group of ctx.groups) {
    if (ctx.shouldStop?.()) return;
    const gLog: import('pino').Logger<never, boolean> = ctx.log.child({ group: group.name });
    await initSessionAndQueueGapFills(
      ctx.db,
      ctx.gateway,
      ctx.config,
      ctx.publisher,
      group,
      ctx.fidQueue,
      gLog,
      ctx.governor,
    );
    if (
      ctx.config.historyScrollPages > 0 &&
      !(await ctx.db.groups.hasCompletedInitialBackfillJob(group.accountId, group.id))
    ) {
      const job: Awaited<ReturnType<typeof ctx.db.groups.enqueueInitialBackfillJob>> =
        await ctx.db.groups.enqueueInitialBackfillJob(group.accountId, group.id, {
          requestCount: ctx.config.queryCount,
          requestedPages: ctx.config.historyScrollPages,
        });
      gLog.info({ jobId: job.id, pages: job.requestedPages }, 'initial-backfill job queued');
    }
    const profileJob: HistoryJobRecord = await ctx.db.groups.enqueueProfileSyncJob(group.accountId, group.id);
    gLog.info({ jobId: profileJob.id }, 'profile-sync job queued');
  }
}

async function runLatestPollPass(ctx: CollectionPassContext): Promise<void> {
  for (const group of ctx.groups) {
    if (ctx.shouldStop?.()) return;
    const gLog: import('pino').Logger<never, boolean> = ctx.log.child({ group: group.name });
    await pollLatest(
      ctx.db,
      ctx.gateway,
      ctx.config,
      ctx.publisher,
      group,
      'once',
      ctx.fidQueue,
      gLog,
      ctx.governor,
    );
  }
}

export async function runOneShotCollectionPass(
  ctx: CollectionPassContext,
  latestGateway: WeiboGateway = ctx.gateway,
): Promise<void> {
  await runStartupCollectionPass(ctx);
  await runLatestPollPass({ ...ctx, gateway: latestGateway });
}
