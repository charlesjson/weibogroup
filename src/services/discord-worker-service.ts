import { loadConfig } from '../config.js';
import { ChatDatabase } from '../db/index.js';
import { rootLogger } from '../logger.js';
import { applyPushDeliveryResult } from '../notify/push-worker.js';
import { discordProviderFromRow, type DiscordProvider } from './discord/provider.js';

interface DiscordConfigCacheEntry {
  id: number;
  label: string;
  botToken: string;
  provider: DiscordProvider;
}

export async function startDiscordWorker(): Promise<void> {
  const config = loadConfig();
  const db = await ChatDatabase.open(config.databaseUrl);
  const log = rootLogger.child({ component: 'discord-worker' });
  log.info({ db: config.databaseUrl }, 'discord worker starting');

  const clients = new Map<number, DiscordConfigCacheEntry>();
  const tokenOwners = new Map<string, number>();
  let configCache = new Map<number, DiscordConfigCacheEntry>();
  let shuttingDown = false;
  let sendLoopRunning = false;

  async function refreshConfigCache(): Promise<Awaited<ReturnType<ChatDatabase['discord']['listEnabledDiscordConfigs']>>> {
    const rows = await db.discord.listEnabledDiscordConfigs();
    const next = new Map<number, DiscordConfigCacheEntry>();
    for (const row of rows) {
      const existing = configCache.get(row.id);
      next.set(row.id, existing && existing.botToken === row.botToken
        ? existing
        : { id: row.id, label: row.label, botToken: row.botToken, provider: discordProviderFromRow(db, row) });
    }
    configCache = next;
    return rows;
  }

  function startClient(row: Awaited<ReturnType<typeof refreshConfigCache>>[number]): void {
    if (tokenOwners.has(row.botToken)) {
      log.warn({ configId: row.id, ownerConfigId: tokenOwners.get(row.botToken), label: row.label }, 'duplicate discord token detected; gateway client only started once for this token');
      return;
    }
    const provider = configCache.get(row.id)?.provider || discordProviderFromRow(db, row);
    clients.set(row.id, { id: row.id, label: row.label, botToken: row.botToken, provider });
    tokenOwners.set(row.botToken, row.id);
    provider.start()
      .then(() => log.info({ configId: row.id, label: row.label }, 'discord worker gateway client started'))
      .catch((error) => log.error({ err: error, configId: row.id, label: row.label }, 'discord worker gateway client failed to start'));
  }

  async function stopClient(configId: number): Promise<void> {
    const entry = clients.get(configId);
    if (!entry) return;
    tokenOwners.delete(entry.botToken);
    await entry.provider.stop?.().catch(() => undefined);
    clients.delete(configId);
  }

  async function refreshClients(): Promise<void> {
    const rows = await refreshConfigCache();
    const enabledIds = new Set(rows.map((row) => row.id));
    for (const [configId] of clients) {
      if (!enabledIds.has(configId)) await stopClient(configId);
    }
    for (const row of rows) {
      if (clients.has(row.id)) continue;
      startClient(row);
    }
  }

  async function sendPushJob(job: Awaited<ReturnType<ChatDatabase['rules']['claimPushJobs']>>[number]): Promise<void> {
    const entry = configCache.get(job.channelConfigId);
    if (!entry) {
      await db.rules.markPushJobDead(job.id, 'discord config not found or disabled');
      return;
    }
    try {
      const alert = JSON.parse(job.alertJson) as {
        matchedKeywords?: string[];
        senderName?: string;
        content?: string;
        groupName?: string;
        messageTime?: number;
      };
      const result = await entry.provider.sendAlert(
        { platform: 'discord', channelConfigId: job.channelConfigId, chatId: job.targetChat },
        {
          matchedKeywords: alert.matchedKeywords || [],
          senderName: alert.senderName || '',
          content: alert.content || '',
          groupName: alert.groupName || '',
          messageTime: alert.messageTime ?? Math.floor(Date.now() / 1000),
        },
        job.template || undefined,
      );
      await applyPushDeliveryResult(db, {
        platform: 'discord',
        channelConfigId: job.channelConfigId,
        chatId: job.targetChat,
        jobId: job.id,
        attempts: job.attempts,
        result,
      });
    } catch (error) {
      await applyPushDeliveryResult(db, {
        platform: 'discord',
        channelConfigId: job.channelConfigId,
        chatId: job.targetChat,
        jobId: job.id,
        attempts: job.attempts,
        result: { ok: false, description: error instanceof Error ? error.message : String(error) },
      });
    }
  }

  async function runSendLoop(final = false): Promise<void> {
    if (sendLoopRunning || (shuttingDown && !final)) return;
    sendLoopRunning = true;
    try {
      await refreshConfigCache();
      const pushJobs = await db.rules.claimPushJobs('discord', 50);
      if (pushJobs.length > 0) log.info({ count: pushJobs.length }, 'discord worker claimed push_jobs');
      for (const job of pushJobs) {
        if (shuttingDown && !final) break;
        await sendPushJob(job);
      }
    } finally {
      sendLoopRunning = false;
    }
  }

  await refreshClients();
  const pollerRefreshLoop = setInterval(() => {
    refreshClients().catch((error) => {
      log.error({ err: error instanceof Error ? error.message : String(error) }, 'discord worker failed to refresh gateway clients');
    });
  }, 10_000);
  const sendLoop = setInterval(() => {
    runSendLoop().catch((error) => {
      log.error({ err: error instanceof Error ? error.message : String(error) }, 'discord worker send loop failed');
    });
  }, 2_000);
  await runSendLoop();

  async function shutdown(signal: string): Promise<void> {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(sendLoop);
    clearInterval(pollerRefreshLoop);
    log.info({ signal }, 'discord worker shutting down');
    while (sendLoopRunning) await new Promise((r) => setTimeout(r, 100));
    await runSendLoop(true).catch(() => undefined);
    for (const [configId] of clients) await stopClient(configId);
    await db.close();
    process.exit(0);
  }

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}
