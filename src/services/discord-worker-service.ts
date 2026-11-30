import { loadConfig } from '../config.js';
import { ChatDatabase } from '../db/index.js';
import { rootLogger } from '../logger.js';
import { createPushJobPump, type AlertDeliveryAdapter } from '../notify/delivery.js';
import { discordProviderFromRow, type DiscordProvider } from './discord/provider.js';
import { databaseLogTarget } from '../utils/connection-string.js';
import type { Logger } from 'pino';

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

type EnabledDiscordConfigRow = Awaited<
  ReturnType<ChatDatabase['discord']['listEnabledDiscordConfigs']>
>[number];

export async function startDiscordWorker(): Promise<void> {
  const config: ReturnType<typeof loadConfig> = loadConfig();
  const db: ChatDatabase = await ChatDatabase.open(config.databaseUrl);
  const log: Logger<never, boolean> = rootLogger.child({ component: 'discord-worker' });
  log.info({ db: databaseLogTarget(config.databaseUrl) }, 'discord worker starting');

  const clients = new Map<number, DiscordConfigCacheEntry>();
  // Login is asynchronous. Reserve ids/tokens during login so refresh ticks do
  // not duplicate clients, then promote the client only after login succeeds.
  const startingClients = new Map<number, StartingDiscordClient>();
  const startingTokenOwners = new Map<string, number>();
  const tokenOwners = new Map<string, number>();
  let configCache = new Map<number, DiscordConfigCacheEntry>();
  let shuttingDown: boolean = false;
  let refreshingClients: boolean = false;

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
      locale: row.locale,
    });
  }

  async function refreshConfigCache(): Promise<
    Awaited<ReturnType<ChatDatabase['discord']['listEnabledDiscordConfigs']>>
  > {
    const rows: Awaited<ReturnType<typeof db.discord.listEnabledDiscordConfigs>> =
      await db.discord.listEnabledDiscordConfigs();
    const next = new Map<number, DiscordConfigCacheEntry>();
    for (const row of rows) {
      const fingerprint: string = configFingerprint(row);
      const existing: DiscordConfigCacheEntry | undefined = configCache.get(row.id);
      next.set(
        row.id,
        existing && existing.fingerprint === fingerprint
          ? { ...existing, label: row.label }
          : {
              id: row.id,
              label: row.label,
              botToken: row.botToken,
              fingerprint,
              provider: discordProviderFromRow(db, row, config.timezone),
            },
      );
    }
    configCache = next;
    return rows;
  }

  async function startClient(row: EnabledDiscordConfigRow): Promise<void> {
    const fingerprint: string = configFingerprint(row);
    const tokenOwner: number | undefined =
      tokenOwners.get(row.botToken) ?? startingTokenOwners.get(row.botToken);
    if (tokenOwner != null) {
      log.warn(
        { configId: row.id, ownerConfigId: tokenOwner, label: row.label },
        'duplicate discord token detected; gateway client only started once for this token',
      );
      return;
    }
    if (startingClients.has(row.id)) return;

    const cached: DiscordConfigCacheEntry | undefined = configCache.get(row.id);
    const provider: DiscordProvider =
      cached?.fingerprint === fingerprint
        ? cached.provider
        : discordProviderFromRow(db, row, config.timezone);
    startingClients.set(row.id, { botToken: row.botToken, fingerprint });
    startingTokenOwners.set(row.botToken, row.id);
    try {
      await provider.start();
      const current: DiscordConfigCacheEntry | undefined = configCache.get(row.id);
      const owner: number | undefined = tokenOwners.get(row.botToken);
      if (
        shuttingDown ||
        !current ||
        current.fingerprint !== fingerprint ||
        (owner != null && owner !== row.id)
      ) {
        await provider.stop?.().catch(() => undefined);
        log.info(
          { configId: row.id, label: row.label },
          'discord worker gateway client start discarded after config changed',
        );
        return;
      }
      clients.set(row.id, { id: row.id, label: row.label, botToken: row.botToken, fingerprint, provider });
      tokenOwners.set(row.botToken, row.id);
      log.info({ configId: row.id, label: row.label }, 'discord worker gateway client started');
    } catch (error: unknown) {
      log.error(
        { err: error, configId: row.id, label: row.label },
        'discord worker gateway client failed to start',
      );
    } finally {
      startingClients.delete(row.id);
      if (startingTokenOwners.get(row.botToken) === row.id) startingTokenOwners.delete(row.botToken);
    }
  }

  async function stopClient(configId: number): Promise<void> {
    const entry: DiscordConfigCacheEntry | undefined = clients.get(configId);
    if (!entry) return;
    tokenOwners.delete(entry.botToken);
    await entry.provider.stop?.().catch(() => undefined);
    clients.delete(configId);
  }

  async function refreshClients(): Promise<void> {
    if (refreshingClients || shuttingDown) return;
    refreshingClients = true;
    try {
      const rows: Awaited<ReturnType<typeof refreshConfigCache>> = await refreshConfigCache();
      if (shuttingDown) return;
      const desired: Map<number, string> = new Map(rows.map((row) => [row.id, configFingerprint(row)]));
      for (const [configId, entry] of clients) {
        if (desired.get(configId) !== entry.fingerprint) await stopClient(configId);
      }
      for (const row of rows) {
        if (shuttingDown) return;
        if (clients.has(row.id) || startingClients.has(row.id)) continue;
        await startClient(row);
      }
    } finally {
      refreshingClients = false;
    }
  }

  const deliveryAdapter: AlertDeliveryAdapter = {
    platform: 'discord',
    async send(job, alert) {
      const entry: DiscordConfigCacheEntry | undefined = configCache.get(job.channelConfigId);
      if (!entry) return { ok: false, permanent: true, description: 'discord config not found or disabled' };
      return entry.provider.sendAlert(
        { platform: 'discord', channelConfigId: job.channelConfigId, chatId: job.targetChat },
        alert,
        job.template || undefined,
      );
    },
  };

  const pump: ReturnType<typeof createPushJobPump> = createPushJobPump({
    db,
    adapter: deliveryAdapter,
    refresh: refreshConfigCache,
    isShuttingDown: () => shuttingDown,
    log,
  });

  await refreshClients();
  const pollerRefreshLoop: NodeJS.Timeout = setInterval(() => {
    refreshClients().catch((error: unknown) => {
      log.error(
        { err: error instanceof Error ? error.message : String(error) },
        'discord worker failed to refresh gateway clients',
      );
    });
  }, 10_000);
  const sendLoop: NodeJS.Timeout = setInterval(() => {
    pump.run().catch((error: unknown) => {
      log.error(
        { err: error instanceof Error ? error.message : String(error) },
        'discord worker send loop failed',
      );
    });
  }, 2_000);
  await pump.run();

  async function shutdown(signal: string): Promise<void> {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(sendLoop);
    clearInterval(pollerRefreshLoop);
    log.info({ signal }, 'discord worker shutting down');
    const waitDeadline: number = Date.now() + 15_000;
    while (pump.isRunning() && Date.now() < waitDeadline) {
      await new Promise((r) => setTimeout(r, 100));
    }
    if (pump.isRunning()) {
      log.warn('discord worker pump did not finish within shutdown timeout; forcing cleanup');
    }
    await pump.run(true).catch(() => undefined);
    for (const [configId] of clients) await stopClient(configId);
    await db.close();
    process.exit(0);
  }

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}
