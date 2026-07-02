import { Telegraf } from 'telegraf';
import { loadConfig } from '../config.js';
import { ChatDatabase } from '../db/index.js';
import { rootLogger } from '../logger.js';
import { getPermission, normalizeAuthCode } from '../notify/auth.js';
import { retryDelaySec } from '../notify/push-worker.js';
import {
  cmdAddRuleCore,
  cmdDelRuleCore,
  cmdGrantCore,
  cmdHelpCore,
  cmdRecentCore,
  cmdRevokeCore,
  cmdRuleCardCore,
  cmdRulesCore,
  cmdSetRuleCore,
  cmdSetRuleMutedCore,
  cmdStatsCore,
  cmdStatusCore,
  type CommandKeyboard,
  type CommandScope,
} from '../notify/commands-core.js';
import { fetchTelegramChatMetadata, sendTelegramAlert, type ProxyConfig } from './telegram-notifier.js';
import { bindTelegramChat, telegramBindingChatType, telegramBindingDisplayName } from './telegram/binding.js';
import { isAdminSender, parseAdminAllowlist } from './telegram/commands.js';
import { createAgent, toProxyConfig } from './telegram/proxy.js';

interface BotCacheEntry {
  id: number;
  label: string;
  botToken: string;
  proxy?: ProxyConfig;
  apiRoot?: string;
}

const COMMAND_DEFS = [
  { command: 'start', description: '开始绑定' },
  { command: 'bind', description: '绑定授权码' },
  { command: 'status', description: '查看状态' },
  { command: 'rules', description: '查看规则' },
  { command: 'addrule', description: '添加规则' },
  { command: 'setrule', description: '修改规则' },
  { command: 'mute', description: '静音规则' },
  { command: 'unmute', description: '恢复规则' },
  { command: 'delrule', description: '删除规则' },
  { command: 'stats', description: '查看统计' },
  { command: 'recent', description: '最近推送' },
  { command: 'grant', description: '授权用户' },
  { command: 'revoke', description: '撤销授权' },
  { command: 'help', description: '查看帮助' },
];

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
    apiRoot: string;
    defaultTarget: string;
    remarks: string;
  }>> {
    const bots = await db.telegram.listEnabledTelegramBots();
    const next = new Map<number, BotCacheEntry>();
    for (const bot of bots) {
      next.set(bot.id, {
        id: bot.id,
        label: bot.label,
        botToken: bot.botToken,
        proxy: toProxyConfig(bot.proxyType, bot.proxyHost, bot.proxyPort, bot.proxyUsername, bot.proxyPassword),
        apiRoot: bot.apiRoot || undefined,
      });
    }
    botCache = next;
    return bots;
  }

  function startPolling(botRow: Awaited<ReturnType<typeof refreshBotCache>>[number]): void {
    if (tokenOwners.has(botRow.botToken)) {
      log.warn({ botId: botRow.id, ownerBotId: tokenOwners.get(botRow.botToken), label: botRow.label }, 'duplicate bot token detected; command polling only started once for this token');
      return;
    }

    const proxy = toProxyConfig(botRow.proxyType, botRow.proxyHost, botRow.proxyPort, botRow.proxyUsername, botRow.proxyPassword);
    const telegrafOpts: Record<string, unknown> = {};
    if (proxy || botRow.apiRoot) {
      telegrafOpts.telegram = {
        ...(proxy ? { agent: createAgent(proxy) } : {}),
        ...(botRow.apiRoot ? { apiRoot: botRow.apiRoot } : {}),
      };
    }
    const bot = new Telegraf(botRow.botToken, telegrafOpts as any);
    const emergencyAllowlist = parseAdminAllowlist(process.env.TELEGRAM_ADMIN_OVERRIDE || '');

    bot.telegram.setMyCommands(COMMAND_DEFS).catch((error) => {
      log.warn({ err: error, botId: botRow.id }, 'failed to register bot commands');
    });

    const arg = (text: string | undefined): string => (text ?? '').replace(/^\/\w+(@\w+)?\s*/, '');
    const keyboardExtra = (buttons: CommandKeyboard['buttons']): Record<string, unknown> | undefined => {
      if (!buttons.length) return undefined;
      return {
        reply_markup: {
          inline_keyboard: buttons.map((row) => row.map((button) => ({ text: button.text, callback_data: button.data }))),
        },
      };
    };
    const chatType = (ctx: any): string => telegramBindingChatType(ctx.chat);
    const displayName = (ctx: any): string => telegramBindingDisplayName(ctx.chat);

    async function scopeFor(ctx: any, write = false): Promise<CommandScope | undefined> {
      if (!ctx.chat?.id) {
        if (ctx.reply) await ctx.reply('无法识别当前会话。');
        return undefined;
      }
      const chatId = String(ctx.chat.id);
      const userId = ctx.from?.id != null ? String(ctx.from.id) : '';
      let actorLevel = await getPermission(db, {
        platform: 'telegram',
        channelConfigId: botRow.id,
        chatId,
        userId,
        write,
      });
      if (!actorLevel && isAdminSender({ chatId, userId, username: ctx.from?.username }, emergencyAllowlist)) {
        actorLevel = 'owner';
      }
      return {
        platform: 'telegram',
        channelConfigId: botRow.id,
        chatId,
        userId,
        userName: ctx.from?.username || '',
        actorLevel,
      };
    }

    async function audit(scope: CommandScope | undefined, action: string): Promise<void> {
      if (!scope) return;
      await db.activity.log({
        kind: 'command',
        platform: scope.platform,
        channelConfigId: scope.channelConfigId,
        chatId: scope.chatId,
        userId: scope.userId,
        action,
      });
    }

    async function upsertCurrentTarget(ctx: any): Promise<void> {
      if (!ctx.chat?.id) return;
      await db.targets.upsertTarget({
        platform: 'telegram',
        channelConfigId: botRow.id,
        chatId: String(ctx.chat.id),
        chatType: chatType(ctx),
        displayName: displayName(ctx),
        username: ctx.chat.username ? '@' + ctx.chat.username : '',
        source: 'bot',
      });
    }

    async function bindCurrentChat(ctx: any, rawCode: string): Promise<void> {
      const code = normalizeAuthCode(rawCode);
      if (!code) {
        await ctx.reply('用法：/bind <授权码>');
        return;
      }
      if (ctx.chat?.type === 'group' || ctx.chat?.type === 'supergroup' || ctx.chat?.type === 'channel') {
        await ctx.deleteMessage().catch(() => undefined);
      }
      const result = await bindTelegramChat({
        db,
        botId: botRow.id,
        rawCode: code,
        chat: ctx.chat,
        actor: ctx.from,
      });
      if (!result.ok) {
        await ctx.reply('⚠️ 授权码无效或已过期。请在后台重新生成。');
        return;
      }
      if (ctx.chat?.type === 'private') await ctx.reply('✅ 绑定成功，当前权限：' + result.level);
      else if (ctx.chat?.type === 'channel') await ctx.reply('✅ 本频道已加入白名单');
      else await ctx.reply('✅ 本群已加入白名单（操作者：' + (ctx.from?.username ? '@' + ctx.from.username : String(ctx.from?.id || '未知')) + '，权限：' + result.level + '）');
    }

    bot.start(async (ctx) => {
      await upsertCurrentTarget(ctx);
      await ctx.reply('请发送后台生成的授权码完成绑定。群组/频道请使用 /bind <授权码>，并确保 Bot 有权限删除包含授权码的消息。');
    });

    bot.help(async (ctx) => {
      const scope = await scopeFor(ctx);
      const fallback = { platform: 'telegram', channelConfigId: botRow.id, chatId: String(ctx.chat?.id || ''), userId: String(ctx.from?.id || '') };
      await ctx.reply(await cmdHelpCore(scope || fallback));
      await audit(scope, 'cmd./help');
    });

    bot.command('bind', (ctx) => bindCurrentChat(ctx, arg((ctx.message as { text?: string }).text)));
    bot.command('status', async (ctx) => {
      const scope = await scopeFor(ctx);
      if (!scope) return;
      await ctx.reply(await cmdStatusCore(db, scope));
      await audit(scope, 'cmd./status');
    });
    bot.command('rules', async (ctx) => {
      const scope = await scopeFor(ctx);
      if (!scope) return;
      const result = await cmdRulesCore(db, scope);
      await ctx.reply(result.text, keyboardExtra(result.buttons) as any);
      await audit(scope, 'cmd./rules');
    });
    bot.command('addrule', async (ctx) => {
      const scope = await scopeFor(ctx, true);
      if (!scope) return;
      await ctx.reply(await cmdAddRuleCore(db, scope, arg((ctx.message as { text?: string }).text)));
      await audit(scope, 'cmd./addrule');
    });
    bot.command('setrule', async (ctx) => {
      const scope = await scopeFor(ctx, true);
      if (!scope) return;
      await ctx.reply(await cmdSetRuleCore(db, scope, arg((ctx.message as { text?: string }).text)));
      await audit(scope, 'cmd./setrule');
    });
    bot.command('mute', async (ctx) => {
      const scope = await scopeFor(ctx, true);
      if (!scope) return;
      await ctx.reply(await cmdSetRuleMutedCore(db, scope, arg((ctx.message as { text?: string }).text), true));
      await audit(scope, 'cmd./mute');
    });
    bot.command('unmute', async (ctx) => {
      const scope = await scopeFor(ctx, true);
      if (!scope) return;
      await ctx.reply(await cmdSetRuleMutedCore(db, scope, arg((ctx.message as { text?: string }).text), false));
      await audit(scope, 'cmd./unmute');
    });
    bot.command('delrule', async (ctx) => {
      const scope = await scopeFor(ctx, true);
      if (!scope) return;
      await ctx.reply(await cmdDelRuleCore(db, scope, arg((ctx.message as { text?: string }).text)));
      await audit(scope, 'cmd./delrule');
    });
    bot.command('stats', async (ctx) => {
      const scope = await scopeFor(ctx);
      if (!scope) return;
      await ctx.reply(await cmdStatsCore(db, scope, arg((ctx.message as { text?: string }).text)));
      await audit(scope, 'cmd./stats');
    });
    bot.command('recent', async (ctx) => {
      const scope = await scopeFor(ctx);
      if (!scope) return;
      await ctx.reply(await cmdRecentCore(db, scope, arg((ctx.message as { text?: string }).text)));
      await audit(scope, 'cmd./recent');
    });
    bot.command('grant', async (ctx) => {
      const scope = await scopeFor(ctx, true);
      if (!scope) return;
      await ctx.reply(await cmdGrantCore(db, scope, arg((ctx.message as { text?: string }).text)));
      await audit(scope, 'cmd./grant');
    });
    bot.command('revoke', async (ctx) => {
      const scope = await scopeFor(ctx, true);
      if (!scope) return;
      await ctx.reply(await cmdRevokeCore(db, scope, arg((ctx.message as { text?: string }).text)));
      await audit(scope, 'cmd./revoke');
    });

    bot.action(/^sr:(\d+)(?::(\w+))?$/, async (ctx) => {
      const match = ctx.match as RegExpExecArray;
      const ruleId = Number(match[1]);
      const action = match[2]?.toLowerCase();
      const scope = await scopeFor(ctx, Boolean(action));
      if (!scope) return;
      try {
        if (action === 'mute' || action === 'unmute') {
          await cmdSetRuleMutedCore(db, scope, String(ruleId), action === 'mute');
          const card = await cmdRuleCardCore(db, scope, ruleId);
          await ctx.answerCbQuery(action === 'mute' ? '已静音' : '已恢复');
          await ctx.editMessageText(card.text, keyboardExtra(card.buttons) as any);
          await audit(scope, 'cmd.callback.' + action);
          return;
        }
        const card = await cmdRuleCardCore(db, scope, ruleId);
        await ctx.answerCbQuery();
        await ctx.editMessageText(card.text, keyboardExtra(card.buttons) as any);
        await audit(scope, 'cmd.callback.rule');
      } catch (err) {
        log.warn({ err: err instanceof Error ? err.message : String(err), botId: botRow.id }, 'telegram rule callback failed');
        await ctx.answerCbQuery('操作失败').catch(() => undefined);
      }
    });

    bot.on('channel_post', async (ctx: any) => {
      const text = ctx.channelPost?.text || '';
      const match = text.match(/^\/bind(?:@\w+)?\s+(.+)$/);
      if (match) await bindCurrentChat(ctx, match[1]);
    });

    bot.on('text', async (ctx) => {
      const text = (ctx.message as { text?: string }).text || '';
      if (text.startsWith('/')) return;
      if (ctx.chat?.type === 'private' && /^[A-Za-z2-9 -]{8,20}$/.test(text.trim())) await bindCurrentChat(ctx, text);
    });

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

  async function sendPushJob(job: Awaited<ReturnType<ChatDatabase['rules']['claimPushJobs']>>[number]): Promise<void> {
    const bot = botCache.get(job.channelConfigId);
    if (!bot) {
      await db.rules.markPushJobDead(job.id, 'bot not found or disabled');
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
      const result = await sendTelegramAlert(
        bot.botToken,
        job.targetChat,
        {
          matchedKeywords: alert.matchedKeywords || [],
          senderName: alert.senderName || '',
          content: alert.content || '',
          groupName: alert.groupName || '',
          messageTime: alert.messageTime ?? Math.floor(Date.now() / 1000),
        },
        bot.proxy,
        job.template || undefined,
        { botLabel: bot.label, target: job.targetChat, messageId: 'push-job-' + job.id },
        bot.apiRoot,
      );
      if (result.ok) {
        await db.rules.markPushJobSent(job.id);
        try {
          const metadata = await fetchTelegramChatMetadata(bot.botToken, job.targetChat, bot.proxy, bot.apiRoot);
          await db.targets.backfillTelegramTargetMetadata({
            channelConfigId: job.channelConfigId,
            chatId: job.targetChat,
            chatType: metadata.chatType,
            displayName: metadata.displayName,
            username: metadata.username,
          });
        } catch (metadataError) {
          log.warn({
            err: metadataError instanceof Error ? metadataError.message : String(metadataError),
            botId: bot.id,
            target: job.targetChat,
          }, 'telegram target metadata backfill failed');
        }
        return;
      }
      if (result.errorCode === 400 || result.errorCode === 401 || result.errorCode === 403) {
        await db.rules.markPushJobDead(job.id, result.description || 'telegram ' + result.errorCode);
        await db.activity.log({ kind: 'delivery', platform: 'telegram', channelConfigId: job.channelConfigId, chatId: job.targetChat, action: 'push.dead', detailJson: { jobId: job.id, errorCode: result.errorCode } });
        return;
      }
      const delay = retryDelaySec(job.attempts, result.errorCode);
      await db.rules.markPushJobFailed(job.id, result.description || 'telegram send failed', delay);
      await db.activity.log({ kind: 'delivery', platform: 'telegram', channelConfigId: job.channelConfigId, chatId: job.targetChat, action: 'push.failed', detailJson: { jobId: job.id, retryInSec: delay, errorCode: result.errorCode } });
    } catch (error) {
      const delay = retryDelaySec(job.attempts);
      await db.rules.markPushJobFailed(job.id, error instanceof Error ? error.message : String(error), delay);
      await db.activity.log({ kind: 'delivery', platform: 'telegram', channelConfigId: job.channelConfigId, chatId: job.targetChat, action: 'push.failed', detailJson: { jobId: job.id, retryInSec: delay } });
    }
  }

  async function sendLegacyJob(job: Awaited<ReturnType<ChatDatabase['telegram']['claimTelegramJobs']>>[number]): Promise<void> {
    const bot = botCache.get(job.botId);
    if (!bot) {
      await db.telegram.markTelegramJobDead(job.id, 'bot not found or disabled');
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
        { botLabel: bot.label, target: job.targetChat, messageId: 'job-' + job.id },
        bot.apiRoot,
      );
      if (result.ok) {
        await db.telegram.markTelegramJobSent(job.id);
        return;
      }
      if (result.errorCode === 400 || result.errorCode === 401 || result.errorCode === 403) {
        await db.telegram.markTelegramJobDead(job.id, result.description || 'telegram ' + result.errorCode);
        return;
      }
      await db.telegram.markTelegramJobFailed(job.id, result.description || 'telegram send failed', retryDelaySec(job.attempts, result.errorCode));
    } catch (error) {
      await db.telegram.markTelegramJobFailed(job.id, error instanceof Error ? error.message : String(error), retryDelaySec(job.attempts));
    }
  }

  async function runSendLoop(final = false): Promise<void> {
    if (sendLoopRunning || (shuttingDown && !final)) return;
    sendLoopRunning = true;
    try {
      await refreshBotCache();
      const pushJobs = await db.rules.claimPushJobs('telegram', 50);
      if (pushJobs.length > 0) log.info({ count: pushJobs.length }, 'telegram worker claimed push_jobs');
      for (const job of pushJobs) {
        if (shuttingDown && !final) break;
        await sendPushJob(job);
      }

      if (process.env.TELEGRAM_LEGACY_JOBS === '1') {
        const jobs = await db.telegram.claimTelegramJobs(50);
        if (jobs.length > 0) log.info({ count: jobs.length }, 'telegram worker claimed legacy telegram_jobs');
        for (const job of jobs) {
          if (shuttingDown && !final) break;
          await sendLegacyJob(job);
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
    while (sendLoopRunning) await new Promise((r) => setTimeout(r, 100));
    try {
      await runSendLoop(true);
    } catch {
      // ignore final drain errors
    }
    for (const [botId] of pollers) await stopPolling(botId);
    await db.close();
    process.exit(0);
  }

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}
