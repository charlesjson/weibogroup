import type { ViewerContext } from '../context.js';
import { buildAccountWorkerHealth, HEARTBEAT_STALE_SECONDS } from './crawler-health.js';

/** Same owner-scoped health calculation for browser and OpenAPI adapters. */
export async function collectionStatus(
  context: ViewerContext,
  ownerUserId: string,
  page: { accountId?: string; limit?: number; offset?: number } = {},
) {
  const [now, accounts] = await Promise.all([
    context.db.groups.currentEpoch(),
    context.db.accounts.listCrawlerAccounts(ownerUserId, page),
  ]);
  const accountIds = accounts.map((account) => account.accountId);
  const workerKeys = accounts.map((account) => account.configId || account.accountId);
  const [leases, heartbeats, jobAggregates, commandAggregates] = await Promise.all([
    context.db.accounts.listAccountLeases(workerKeys),
    context.db.heartbeats.listHeartbeats(workerKeys),
    context.db.groups.getHistoryJobAggregates(now, ownerUserId, accountIds),
    context.db.commands.getCommandBacklogAggregates(accountIds),
  ]);

  const leasesByKey = new Map(leases.map((lease) => [lease.leaseKey, lease]));
  const workerHealthByAccount = buildAccountWorkerHealth(accounts, heartbeats, now);
  const jobsByAccount = new Map(jobAggregates.map((stats) => [stats.accountId, stats]));
  const commandsByAccount = new Map(commandAggregates.map((stats) => [stats.accountId, stats]));

  return {
    now,
    staleAfterSeconds: HEARTBEAT_STALE_SECONDS,
    accounts: accounts.map((account) => {
      const workerHealth = workerHealthByAccount.get(account.accountId);
      const workerKey = workerHealth?.workerKey ?? account.configId ?? account.accountId;
      const lease = leasesByKey.get(workerKey);
      const heartbeat = workerHealth?.heartbeat;
      const jobs = jobsByAccount.get(account.accountId);
      const commands = commandsByAccount.get(account.accountId);
      const leaseActive = Boolean(lease && lease.expiresAt > now);
      const online = workerHealth?.online ?? false;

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
