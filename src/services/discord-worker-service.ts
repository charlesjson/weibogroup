import { loadConfig } from '../config.js';
import { ChatDatabase } from '../db/index.js';
import { rootLogger } from '../logger.js';
import { applyPushDeliveryResult } from '../notify/push-worker.js';
import { discordProviderFromRow, type DiscordProvider } from './discord/provider.js';

interface DiscordConfigCacheEntry {
  id: number;
  label: string;
  botToken: string;
  fingerprint: string;
  provider: DiscordProvider;
}

interface StartingDiscordClient {
  botToken: string;
  fingerprint: string;
}

type EnabledDiscordConfigRow = Awaited<ReturnType<ChatDatabase['discord']['listEnabledDiscordConfigs']>>[number];

export async function startDiscordWorker(): Promise<void> {
  const config = loadConfig();
  const db = await ChatDatabase.open(config.databaseUrl);
  const log = rootLogger.child({ component: 'discord-worker' });
  log.info({ db: config.databaseUrl }, 'discord worker starting');

  const clients = new Map<number, DiscordConfigCacheEntry>();
  // Login is asynchronous. Reserve ids/tokens during login so refresh ticks do
  // not duplicate clients, then promote the client only after login succeeds.
  const startingClients = new Map<number, StartingDiscordClient>();
  const startingTokenOwners = new Map<string, number>();
  const tokenOwners = new Map<string, number>();
  let configCache = new Map<number, DiscordConfigCacheEntry>();
  let shuttingDown = false;
  let sendLoopRunning = false;

  function configFingerprint(row: EnabledDiscordConfigRow): string {
    return JSON.stringify({
      botToken: row.botToken,
      applicationId: row.applicationId || '',
      proxyType: row.proxyType || '',
      proxyHost: row.proxyHost || '',
      proxyPort: row.proxyPort || 0,
      proxyUsername: row.proxyUsername || '',
      proxyPassword: row.proxyPassword || '',
      apiBase: row.apiBase || '',
      defaultTarget: row.defaultTarget || '',
    });
  }

  async function refreshConfigCache(): Promise<Awaited<ReturnType<ChatDatabase['discord']['listEnabledDiscordConfigs']>>> {
    const rows = await db.discord.listEnabledDiscordConfigs();
    const next = new Map<number, DiscordConfigCacheEntry>();
    for (const row of rows) {
      const fingerprint = configFingerprint(row);
      const existing = configCache.get(row.id);
      next.set(row.id, existing && existing.fingerprint === fingerprint
        ? { ...existing, label: row.label }
        : { id: row.id, label: row.label, botToken: row.botToken, fingerprint, provider: discordProviderFromRow(db, row) });
    }
    configCache = next;
    return rows;
  }

  async function startClient(row: EnabledDiscordConfigRow): Promise<void> {
    const fingerprint = configFingerprint(row);
    const tokenOwner = tokenOwners.get(row.botToken) ?? startingTokenOwners.get(row.botToken);
    if (tokenOwner != null) {
      log.warn({ configId: row.id, ownerConfigId: tokenOwner, label: row.label }, 'duplicate discord token detected; gateway client only started once for this token');
      return;
    }
    if (startingClients.has(row.id)) return;

    const cached = configCache.get(row.id);
    const provider = cached?.fingerprint === fingerprint ? cached.provider : discordProviderFromRow(db, row);
    startingClients.set(row.id, { botToken: row.botToken, fingerprint });
    startingTokenOwners.set(row.botToken, row.id);
    try {
      await provider.start();
      const current = configCache.get(row.id);
      const owner = tokenOwners.get(row.botToken);
      if (shuttingDown || !current || current.fingerprint !== fingerprint || (owner != null && owner !== row.id)) {
        await provider.stop?.().catch(() => undefined);
        log.info({ configId: row.id, label: row.label }, 'discord worker gateway client start discarded after config changed');
        return;
      }
      clients.set(row.id, { id: row.id, label: row.label, botToken: row.botToken, fingerprint, provider });
      tokenOwners.set(row.botToken, row.id);
      log.info({ configId: row.id, label: row.label }, 'discord worker gateway client started');
    } catch (error) {
      log.error({ err: error, configId: row.id, label: row.label }, 'discord worker gateway client failed to start');
    } finally {
      startingClients.delete(row.id);
      if (startingTokenOwners.get(row.botToken) === row.id) startingTokenOwners.delete(row.botToken);
    }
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
    const desired = new Map(rows.map((row) => [row.id, configFingerprint(row)]));
    for (const [configId, entry] of clients) {
      if (desired.get(configId) !== entry.fingerprint) await stopClient(configId);
    }
    for (const row of rows) {
      if (clients.has(row.id) || startingClients.has(row.id)) continue;
      await startClient(row);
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
