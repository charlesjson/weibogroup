import type { FastifyInstance } from 'fastify';
import { registerContractRoute } from '../contracts/common.js';
import type { ViewerContext } from '../context.js';
import { buildAccountWorkerHealth, HEARTBEAT_STALE_SECONDS } from '../services/crawler-health.js';
import { requirePrincipal } from '../user-auth.js';
import {
  crawlerStatusContract,
  liveHealthContract,
  readyHealthContract,
} from '../contracts/crawler-status.js';

export function registerCrawlerStatusRoutes(app: FastifyInstance, context: ViewerContext): void {
  registerContractRoute(app, liveHealthContract, {}, async () => ({ ok: true }));

  registerContractRoute(app, readyHealthContract, {}, async (_request, reply) => {
    try {
      await context.db.ping();
      return { ok: true };
    } catch {
      return reply.code(503).send({ ok: false, error: 'database unavailable' });
    }
  });

  registerContractRoute(app, crawlerStatusContract, {}, async (request) => {
    const now = await context.db.groups.currentEpoch();
    const ownerUserId = requirePrincipal(request).userId;
    const [accounts, leases, heartbeats, jobAggregates, commandAggregates] = await Promise.all([
      context.db.accounts.listCrawlerAccounts(ownerUserId),
      context.db.accounts.listAccountLeases(),
      context.db.heartbeats.listHeartbeats(),
      context.db.groups.getHistoryJobAggregates(now, ownerUserId),
      context.db.commands.getCommandBacklogAggregates(),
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
    };
  });
}
