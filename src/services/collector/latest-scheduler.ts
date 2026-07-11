import type { Page } from 'playwright';
import type { AppConfig } from '../../config.js';
import { ChatDatabase } from '../../db/index.js';
import type { Logger } from '../../logger.js';
import type { EventPublisher } from '../../event-bus.js';
import type { WeiboGateway } from '../../weibo/gateway.js';
import { trackedGroups } from './accounts.js';
import type { FidWorkQueue } from './fid-queue.js';
import { pollLatest } from './messages.js';
import type { ResolvedGroup, RuntimeAccount } from './types.js';
import type { AccountSessionGovernor } from './governor.js';

export interface LatestScheduler {
  refreshGroups(): Promise<void>;
  has(groupId: string): boolean;
  trigger(groupId: string, reason: string): Promise<void>;
  triggerAll(reason: string): Promise<void>;
  groups(): ResolvedGroup[];
}

export function createLatestScheduler(
  db: ChatDatabase,
  page: Page,
  gateway: WeiboGateway,
  config: AppConfig,
  publisher: EventPublisher,
  fidQueue: FidWorkQueue,
  account: RuntimeAccount,
  log: Logger,
  governor?: AccountSessionGovernor,
): LatestScheduler {
  const byId = new Map<string, ResolvedGroup>();
  const running = new Set<string>();
  const pending = new Set<string>();

  async function refreshGroups(): Promise<void> {
    const groups = await trackedGroups(db, page, account, log);
    byId.clear();
    for (const group of groups) byId.set(group.id, group);
  }

  async function run(group: ResolvedGroup, reason: string): Promise<void> {
    if (running.has(group.id)) {
      pending.add(group.id);
      return;
    }

    running.add(group.id);
    const gLog = log.child({ group: group.name });
    try {
      gLog.info({ reason }, 'latest refresh triggered');
      await pollLatest(db, gateway, config, publisher, group, reason, fidQueue, gLog, governor);
    } finally {
      running.delete(group.id);
      if (pending.delete(group.id)) await run(group, 'queued-update');
    }
  }

  return {
    async refreshGroups(): Promise<void> {
      await refreshGroups();
    },
    has(groupId: string): boolean {
      return byId.has(groupId);
    },
    async trigger(groupId: string, reason: string): Promise<void> {
      const group = byId.get(groupId);
      if (group) await run(group, reason);
    },
    async triggerAll(reason: string): Promise<void> {
      await refreshGroups();
      for (const group of byId.values()) await run(group, reason);
    },
    groups(): ResolvedGroup[] {
      return [...byId.values()];
    },
  };
}
