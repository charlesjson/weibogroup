import type { ViewerContext } from '../context.js';
import { buildAccountWorkerHealth, HEARTBEAT_STALE_SECONDS } from './crawler-health.js';
import type { WorkerHeartbeatRecord } from '../../db/types.js';

/** Same owner-scoped health calculation for browser and OpenAPI adapters. */
export async function collectionStatus(
  context: ViewerContext,
  ownerUserId: string,
  page: { accountId?: string; limit?: number; offset?: number } = {},
) {
  const [now, accounts]: [
    Awaited<ReturnType<typeof context.db.groups.currentEpoch>>,
    Awaited<ReturnType<typeof context.db.accounts.listCrawlerAccounts>>,
  ] = await Promise.all([
    context.db.groups.currentEpoch(),
    context.db.accounts.listCrawlerAccounts(ownerUserId, page),
  ]);
  const accountIds: string[] = accounts.map((account) => account.accountId);
  const workerKeys: string[] = accounts.map((account) => account.configId || account.accountId);
  const [leases, heartbeats, jobAggregates, commandAggregates]: [
    Awaited<ReturnType<typeof context.db.accounts.listAccountLeases>>,
    Awaited<ReturnType<typeof context.db.heartbeats.listHeartbeats>>,
    Awaited<ReturnType<typeof context.db.groups.getHistoryJobAggregates>>,
    Awaited<ReturnType<typeof context.db.commands.getCommandBacklogAggregates>>,
  ] = await Promise.all([
    context.db.accounts.listAccountLeases(workerKeys),
    context.db.heartbeats.listHeartbeats(workerKeys),
    context.db.groups.getHistoryJobAggregates(now, ownerUserId, accountIds),
    context.db.commands.getCommandBacklogAggregates(accountIds),
  ]);

  const leasesByKey: Map<
    string,
    { leaseKey: string; owner: string; expiresAt: number; acquiredAt: number; updatedAt: number }
  > = new Map(leases.map((lease) => [lease.leaseKey, lease]));
  const workerHealthByAccount: ReturnType<typeof buildAccountWorkerHealth> = buildAccountWorkerHealth(
    accounts,
    heartbeats,
    now,
  );
  const jobsByAccount: Map<
    string,
    { accountId: string; queueDepth: number; oldestDueAt: number | null; failedJobs24h: number }
  > = new Map(jobAggregates.map((stats) => [stats.accountId, stats]));
  const commandsByAccount: Map<string, { accountId: string; pendingCommands: number }> = new Map(
    commandAggregates.map((stats) => [stats.accountId, stats]),
  );

  return {
    now,
    staleAfterSeconds: HEARTBEAT_STALE_SECONDS,
    accounts: accounts.map((account) => {
      const workerHealth: ReturnType<typeof workerHealthByAccount.get> = workerHealthByAccount.get(
        account.accountId,
      );
      const workerKey: string = workerHealth?.workerKey ?? account.configId ?? account.accountId;
      const lease: ReturnType<typeof leasesByKey.get> = leasesByKey.get(workerKey);
      const heartbeat: WorkerHeartbeatRecord | undefined = workerHealth?.heartbeat;
      const jobs: ReturnType<typeof jobsByAccount.get> = jobsByAccount.get(account.accountId);
      const commands: ReturnType<typeof commandsByAccount.get> = commandsByAccount.get(account.accountId);
      const leaseActive: boolean = Boolean(lease && lease.expiresAt > now);
      const online: boolean = workerHealth?.online ?? false;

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
        workerLeaseActive: leaseActive,
        leaseOwner: leaseActive ? (lease?.owner ?? null) : null,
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
  };
}
