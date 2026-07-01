import { Telegraf } from 'telegraf';
import { loadConfig } from '../config.js';
import { ChatDatabase } from '../db/index.js';
import { rootLogger } from '../logger.js';
import { sendTelegramAlert, type ProxyConfig } from './telegram-notifier.js';
import { toProxyConfig, createAgent } from './telegram/proxy.js';
import { COMMAND_DEFS, parseAdminChatIds, registerAdminCommands } from './telegram/commands.js';

function retryDelaySec(attempts: number, errorCode?: number): number {
  if (errorCode === 429) return Math.min(30 * Math.max(1, attempts + 1), 300);
  return Math.min(5 * Math.pow(2, attempts), 300);
}

interface BotCacheEntry {
  id: number;
  label: string;
  botToken: string;
  proxy?: ProxyConfig;
}

export async function startTelegramWorker(): Promise<void> {
  const config = loadConfig();
  const db = await ChatDatabase.open(config.databaseUrl);
  const log = rootLogger.child({ component: 'telegram-worker' });
  log.info({ db: config.databaseUrl }, 'telegram worker starting');
  const pollers = new Map<number, Telegraf>();
  const tokenOwners = new Map<string, number>();
  let botCache = new Map<number, BotCacheEntry>();
  let shuttingDown = false;
  let sendLoopRunning = false;

  async function refreshBotCache(): Promise<Array<{
    id: number;
    label: string;
    botToken: string;
    chatId: string;
    adminChatIds: string;
    proxyType: string;
    proxyHost: string;
    proxyPort: number;
    proxyUsername: string;
    proxyPassword: string;
  }>> {
    const bots = await db.telegram.listEnabledTelegramBots();
    const next = new Map<number, BotCacheEntry>();
    for (const bot of bots) {
      next.set(bot.id, {
        id: bot.id,
        label: bot.label,
        botToken: bot.botToken,
        proxy: toProxyConfig(bot.proxyType, bot.proxyHost, bot.proxyPort, bot.proxyUsername, bot.proxyPassword),
      });
    }
    botCache = next;
    return bots;
  }

  function startPolling(botRow: {
    id: number;
    label: string;
    botToken: string;
    chatId: string;
    adminChatIds: string;
    proxyType: string;
    proxyHost: string;
    proxyPort: number;
    proxyUsername: string;
    proxyPassword: string;
  }): void {
    if (tokenOwners.has(botRow.botToken)) {
      log.warn({
        botId: botRow.id,
        ownerBotId: tokenOwners.get(botRow.botToken),
        label: botRow.label,
      }, 'duplicate bot token detected; command polling only started once for this token');
      return;
    }

    const proxy = toProxyConfig(
      botRow.proxyType,
      botRow.proxyHost,
      botRow.proxyPort,
      botRow.proxyUsername,
      botRow.proxyPassword,
    );
    const telegrafOpts: Record<string, unknown> = {};
    if (proxy) telegrafOpts.telegram = { agent: createAgent(proxy) };

    const bot = new Telegraf(botRow.botToken, telegrafOpts as any);

    const adminChatIds = parseAdminChatIds(botRow.adminChatIds);

    bot.telegram.setMyCommands(COMMAND_DEFS).catch((error) => {
      log.warn({ err: error, botId: botRow.id }, 'failed to register bot commands');
    });

    bot.start(async (ctx) => {
      await ctx.reply(
        '这个 Bot 由系统托管。\n发送 /help 查看可用命令。关键词与推送规则可在此处（白名单会话内）或 viewer 管理后台配置。',
      );
    });

    // Config commands (/keywords, /addkeyword, /mute, …) gated by the admin allowlist.
    registerAdminCommands(bot, { db, botId: botRow.id, adminChatIds, log });

    bot.catch((error, ctx) => {
      log.error({ err: error, botId: botRow.id, updateType: ctx.updateType }, 'telegraf command error');
    });

    bot.launch({ dropPendingUpdates: true })
      .then(() => {
        log.info({ botId: botRow.id, label: botRow.label }, 'telegram worker poller started');
      })
      .catch((error) => {
        log.error({ err: error, botId: botRow.id, label: botRow.label }, 'telegram worker poller failed to start');
      });

    pollers.set(botRow.id, bot);
    tokenOwners.set(botRow.botToken, botRow.id);
  }

  async function stopPolling(botId: number): Promise<void> {
    const bot = pollers.get(botId);
    if (!bot) return;
    const botEntry = botCache.get(botId);
    if (botEntry) tokenOwners.delete(botEntry.botToken);
    try {
      bot.stop('shutdown');
    } catch {
      // ignore stop errors
    }
    pollers.delete(botId);
  }

  async function refreshPollers(): Promise<void> {
    const bots = await refreshBotCache();
    const enabledIds = new Set(bots.map((bot) => bot.id));
    for (const [botId] of pollers) {
      if (!enabledIds.has(botId)) await stopPolling(botId);
    }
    for (const bot of bots) {
      if (pollers.has(bot.id)) continue;
      startPolling(bot);
    }
  }

  // `final` is set only by the shutdown drain: it lets the loop run (and finish
  // sending) one last time even though `shuttingDown` is already true. Without
  // it the drain would no-op, and any jobs it claimed would sit in `sending`
  // until the 900s stale-claim timeout.
  async function runSendLoop(final = false): Promise<void> {
    if (sendLoopRunning || (shuttingDown && !final)) return;
    sendLoopRunning = true;
    try {
      await refreshBotCache();
      const jobs = await db.telegram.claimTelegramJobs(50);
      if (jobs.length === 0) return;
      log.info({ count: jobs.length }, 'telegram worker claimed telegram_jobs');

      for (const job of jobs) {
        if (shuttingDown && !final) break;
        const bot = botCache.get(job.botId);
        if (!bot) {
          await db.telegram.markTelegramJobDead(job.id, 'bot not found or disabled');
          log.warn({ jobId: job.id, botId: job.botId }, 'telegram worker dropped job for missing bot');
          continue;
        }

        try {
          const alert = JSON.parse(job.alertJson) as {
            matchedKeywords?: string[];
            senderName?: string;
            content?: string;
            groupName?: string;
            messageTime?: number;
          };
          const result = await sendTelegramAlert(
            bot.botToken,
            job.targetChat,
            {
              matchedKeywords: alert.matchedKeywords || job.keywords,
              senderName: alert.senderName || '',
              content: alert.content || '',
              groupName: alert.groupName || '',
              messageTime: alert.messageTime ?? Math.floor(Date.now() / 1000),
            },
            bot.proxy,
            job.template || undefined,
            {
              botLabel: bot.label,
              target: job.targetChat,
              messageId: `job-${job.id}`,
            },
          );

          if (result.ok) {
            await db.telegram.markTelegramJobSent(job.id);
            log.info({
              jobId: job.id,
              routeId: job.routeId,
              botId: job.botId,
              targetChat: job.targetChat,
              keywordHitIds: job.keywordHitIds,
            }, 'telegram worker delivered job');
            continue;
          }

          if (result.errorCode === 400 || result.errorCode === 401 || result.errorCode === 403) {
            await db.telegram.markTelegramJobDead(job.id, result.description || `telegram ${result.errorCode}`);
            log.warn({
              jobId: job.id,
              routeId: job.routeId,
              botId: job.botId,
              targetChat: job.targetChat,
              errorCode: result.errorCode,
            }, 'telegram worker marked job dead');
            continue;
          }

          const delay = retryDelaySec(job.attempts, result.errorCode);
          await db.telegram.markTelegramJobFailed(job.id, result.description || 'telegram send failed', delay);
          log.warn({
            jobId: job.id,
            routeId: job.routeId,
            botId: job.botId,
            targetChat: job.targetChat,
            attempts: job.attempts + 1,
            retryInSec: delay,
            errorCode: result.errorCode,
          }, 'telegram worker scheduled job retry');
        } catch (error) {
          const delay = retryDelaySec(job.attempts);
          await db.telegram.markTelegramJobFailed(
            job.id,
            error instanceof Error ? error.message : String(error),
            delay,
          );
          log.error({
            err: error instanceof Error ? error.message : String(error),
            jobId: job.id,
            botId: job.botId,
            routeId: job.routeId,
          }, 'telegram worker failed while sending job');
        }
      }
    } finally {
      sendLoopRunning = false;
    }
  }

  await refreshPollers();
  const pollerRefreshLoop = setInterval(() => {
    refreshPollers().catch((error) => {
      log.error({ err: error instanceof Error ? error.message : String(error) }, 'telegram worker failed to refresh bot pollers');
    });
  }, 10_000);

  const sendLoop = setInterval(() => {
    runSendLoop().catch((error) => {
      log.error({ err: error instanceof Error ? error.message : String(error) }, 'telegram worker send loop failed');
    });
  }, 2_000);

  await runSendLoop();

  async function shutdown(signal: string): Promise<void> {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(sendLoop);
    clearInterval(pollerRefreshLoop);
    log.info({ signal }, 'telegram worker shutting down');

    // Wait for in-flight send operation to complete, then drain once more
    while (sendLoopRunning) {
      await new Promise((r) => setTimeout(r, 100));
    }
    // One final flush to deliver any jobs claimed in this drain pass.
    try {
      await runSendLoop(true);
    } catch {
      // ignore
    }

    for (const [botId] of pollers) {
      await stopPolling(botId);
    }
    await db.close();
    process.exit(0);
  }

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}
