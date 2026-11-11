import { Context, Telegraf } from 'telegraf';
import { loadConfig } from '../config.js';
import { ChatDatabase } from '../db/index.js';
import { rootLogger } from '../logger.js';
import { canRead, canWrite, getPermission, normalizeAuthCode } from '../notify/auth.js';
import { botLocale, botText, type BotLocale, type BotTextKey } from '../notify/bot-i18n.js';
import { createPushJobPump, type AlertDeliveryAdapter } from '../notify/delivery.js';
import {
  cmdAddRuleCore,
  cmdAddSenderRuleCore,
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
import { matchesAdminOverride, parseAdminOverride } from './telegram/admin-override.js';
import { createAgent, toProxyConfig } from './telegram/proxy.js';
import { databaseLogTarget } from '../utils/connection-string.js';
import { SemanticSearchService } from '../semantic-search/service.js';
import { MarketDataService } from '../market-data/service.js';
import { createAuthRateLimiter } from '../auth/rate-limiter.js';
import { ConversationAnalysisRuntime } from '../ai-analysis/ai-analysis-runtime.js';
import { createAiPublicationPump } from './ai-publication-service.js';
import { TelegramAiCommandService } from './telegram/ai-commands.js';
import { createCommandRegistrar, createPollerSupervisor, type PollerConfig, type PollerState } from './telegram/poller-supervisor.js';

interface BotCacheEntry {
  id: number;
  ownerUserId: string;
  label: string;
  botToken: string;
  fingerprint: string;
  proxy?: ProxyConfig;
  apiRoot?: string;
  locale: BotLocale;
}

interface RunningPoller {
  bot: Telegraf;
  botToken: string;
  fingerprint: string;
}

interface StartingPoller {
  botToken: string;
  fingerprint: string;
}

interface InlineKeyboardExtra {
  reply_markup: {
    inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
  };
}

type EnabledTelegramBotRow = Awaited<ReturnType<ChatDatabase['telegram']['listEnabledTelegramBots']>>[number];

interface TelegramCommandDefinition {
  command: string;
  description: string;
}

const POLLER_START_TIMEOUT_MS = 15_000;

type SettledWithin<T> =
  | { status: 'fulfilled'; value: T }
  | { status: 'rejected'; reason: unknown }
  | { status: 'timeout' };

export async function settleWithin<T>(promise: Promise<T>, timeoutMs: number): Promise<SettledWithin<T>> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<SettledWithin<T>>((resolve) => {
    timer = setTimeout(() => resolve({ status: 'timeout' }), timeoutMs);
  });
  const settled = promise.then<SettledWithin<T>, SettledWithin<T>>(
    (value) => ({ status: 'fulfilled', value }),
    (reason: unknown) => ({ status: 'rejected', reason }),
  );
  const result = await Promise.race([settled, timeout]);
  if (timer) clearTimeout(timer);
  return result;
}

function commandDefinitions(locale: BotLocale): TelegramCommandDefinition[] {
  return [
    { command: 'start', description: botText(locale, 'bot.command.start') },
    { command: 'bind', description: botText(locale, 'bot.command.bind') },
    { command: 'status', description: botText(locale, 'bot.command.status') },
    { command: 'rules', description: botText(locale, 'bot.command.rules') },
    { command: 'addrule', description: botText(locale, 'bot.command.addRule') },
    { command: 'watchuser', description: botText(locale, 'bot.command.watchUser') },
    { command: 'setrule', description: botText(locale, 'bot.command.setRule') },
    { command: 'mute', description: botText(locale, 'bot.command.mute') },
    { command: 'unmute', description: botText(locale, 'bot.command.unmute') },
    { command: 'delrule', description: botText(locale, 'bot.command.deleteRule') },
    { command: 'stats', description: botText(locale, 'bot.command.stats') },
    { command: 'recent', description: botText(locale, 'bot.command.recent') },
    { command: 'groups', description: botText(locale, 'bot.command.groups') },
    { command: 'usegroup', description: botText(locale, 'bot.command.useGroup') },
    { command: 'ask', description: botText(locale, 'bot.command.ask') },
    { command: 'daily', description: botText(locale, 'bot.command.daily') },
    { command: 'prompts', description: botText(locale, 'bot.command.prompts') },
    { command: 'useprompt', description: botText(locale, 'bot.command.usePrompt') },
    { command: 'grant', description: botText(locale, 'bot.command.grant') },
    { command: 'revoke', description: botText(locale, 'bot.command.revoke') },
    { command: 'help', description: botText(locale, 'bot.command.help') },
  ];
}

export async function startTelegramWorker(): Promise<void> {
  const config = loadConfig();
  const db = await ChatDatabase.open(config.databaseUrl);
  const semanticSearch = new SemanticSearchService(db, config.semanticSearch);
  const marketData = new MarketDataService({
    getConfig: async () => (await db.marketDataSettings.ensure(config.marketData)).config,
  });
  const authRateLimiter = await createAuthRateLimiter(config.redisUrl, config.redisConnectTimeoutMs);
  const aiContext = { config, db, semanticSearch, marketData, authRateLimiter };
  const aiRuntime = new ConversationAnalysisRuntime(aiContext);
  aiRuntime.start();
  const aiCommands = new TelegramAiCommandService(db, config, aiContext, aiRuntime);
  const log = rootLogger.child({ component: 'telegram-worker' });
  log.info({ db: databaseLogTarget(config.databaseUrl) }, 'telegram worker starting');
  const pollers = new Map<number, RunningPoller>();
  // Launching a bot is asynchronous. Reserve ids/tokens while launch is in
  // progress, but only treat the poller as running after launch succeeds.
  const startingPollers = new Map<number, StartingPoller>();
  const startingTokenOwners = new Map<string, number>();
  const tokenOwners = new Map<string, number>();
  const commandRegistrar = createCommandRegistrar();
  const pollerStableTimers = new Map<number, NodeJS.Timeout>();
  let enabledBotRows = new Map<number, EnabledTelegramBotRow>();
  const pollerSupervisor = createPollerSupervisor({
    start: async (config: PollerConfig): Promise<void> => {
      const botRow = enabledBotRows.get(config.id);
      if (!botRow) throw new Error('telegram bot is disabled');
      await startPolling(botRow);
    },
    stop: stopPolling,
  });
  let botCache = new Map<number, BotCacheEntry>();
  let shuttingDown = false;

  async function writePollerHeartbeat(botId: number, state?: PollerState): Promise<void> {
    const bot = botCache.get(botId);
    if (!bot) return;
    const current = state ?? pollerSupervisor.getState(botId);
    if (!current) return;
    await db.heartbeats.upsertHeartbeat({
      workerKey: `telegram-bot:${botId}`,
      owner: bot.ownerUserId,
      sessionStatus: current.state === 'degraded' ? 'degraded' : current.state === 'active' ? 'active' : 'unknown',
      breakerState: current.state === 'degraded' ? 'open' : 'closed',
      touchLastPollOkAt: current.state === 'active',
      countersJson: {
        state: current.state,
        consecutiveFailures: current.consecutiveFailures,
        nextRetryAt: current.nextRetryAt,
        lastError: current.lastError,
        commands: ['default', 'en', 'zh'].map((locale) => {
          const localeCommands = locale === 'default' ? commandDefinitions(bot.locale) : commandDefinitions(locale === 'zh' ? 'zh-CN' : 'en');
          return { locale, ...commandRegistrar.state({ botToken: bot.botToken, locale, commands: localeCommands }) };
        }),
      },
    });
  }

  function botFingerprint(bot: EnabledTelegramBotRow): string {
    return JSON.stringify({
      botToken: bot.botToken,
      proxyType: bot.proxyType || '',
      proxyHost: bot.proxyHost || '',
      proxyPort: bot.proxyPort || 0,
      proxyUsername: bot.proxyUsername || '',
      proxyPassword: bot.proxyPassword || '',
      apiRoot: bot.apiRoot || '',
      locale: bot.locale,
    });
  }

  async function refreshBotCache(): Promise<EnabledTelegramBotRow[]> {
    const bots = await db.telegram.listEnabledTelegramBots();
    const next = new Map<number, BotCacheEntry>();
    for (const bot of bots) {
      next.set(bot.id, {
        id: bot.id,
        ownerUserId: bot.ownerUserId,
        label: bot.label,
        botToken: bot.botToken,
        fingerprint: botFingerprint(bot),
        proxy: toProxyConfig(bot.proxyType, bot.proxyHost, bot.proxyPort, bot.proxyUsername, bot.proxyPassword),
        apiRoot: bot.apiRoot || undefined,
        locale: bot.locale,
      });
    }
    botCache = next;
    enabledBotRows = new Map(bots.map((bot) => [bot.id, bot]));
    return bots;
  }

  async function startPolling(botRow: EnabledTelegramBotRow): Promise<void> {
    const fingerprint = botFingerprint(botRow);
    const tokenOwner = tokenOwners.get(botRow.botToken) ?? startingTokenOwners.get(botRow.botToken);
    if (tokenOwner != null) {
      log.warn({ botId: botRow.id, ownerBotId: tokenOwner, label: botRow.label }, 'duplicate bot token detected; command polling only started once for this token');
      throw new Error(`duplicate bot token owned by bot ${tokenOwner}`);
    }
    if (startingPollers.has(botRow.id)) throw new Error('telegram poller is already starting');

    const proxy = toProxyConfig(botRow.proxyType, botRow.proxyHost, botRow.proxyPort, botRow.proxyUsername, botRow.proxyPassword);
    const telegrafOpts: Partial<Telegraf.Options<Context>> = {};
    if (proxy || botRow.apiRoot) {
      telegrafOpts.telegram = {
        ...(proxy ? { agent: createAgent(proxy) } : {}),
        ...(botRow.apiRoot ? { apiRoot: botRow.apiRoot } : {}),
      };
    }
    const bot: Telegraf<Context> = new Telegraf<Context>(botRow.botToken, telegrafOpts);
    const emergencyAllowlist = parseAdminOverride(process.env.TELEGRAM_ADMIN_OVERRIDE || '');
    startingPollers.set(botRow.id, { botToken: botRow.botToken, fingerprint });
    startingTokenOwners.set(botRow.botToken, botRow.id);

    // Command metadata is best-effort control-plane work. A stalled
    // setMyCommands request must never prevent getMe/launch or poller health.
    void ensureCommands(botRow, bot.telegram).catch((error: unknown) => {
      log.warn({ err: error, botId: botRow.id }, 'failed to register telegram bot commands');
    });

    const arg = (text: string | undefined): string => (text ?? '').replace(/^\/\w+(@\w+)?\s*/, '');
    const text = (ctx: Context, key: BotTextKey, params?: Record<string, unknown>): string => {
      return botText(botLocale(ctx.from?.language_code), key, params);
    };
    const keyboardExtra = (buttons: CommandKeyboard['buttons']): InlineKeyboardExtra | undefined => {
      if (!buttons.length) return undefined;
      return {
        reply_markup: {
          inline_keyboard: buttons.map((row) => row.map((button) => ({ text: button.text, callback_data: button.data }))),
        },
      };
    };
    const chatType = (ctx: Context): string => telegramBindingChatType(ctx.chat);
    const displayName = (ctx: Context): string => telegramBindingDisplayName(ctx.chat);

    async function scopeFor(ctx: Context, write = false): Promise<CommandScope | undefined> {
      if (!ctx.chat?.id) {
        if (ctx.reply) await ctx.reply(text(ctx, 'telegram.missingChat'));
        return undefined;
      }
      const chatId = String(ctx.chat.id);
      const userId = ctx.from?.id != null ? String(ctx.from.id) : '';
      let actorLevel = await getPermission(db, {
        ownerUserId: botRow.ownerUserId,
        platform: 'telegram',
        channelConfigId: botRow.id,
        chatId,
        userId,
        write,
      });
      if (!actorLevel && matchesAdminOverride({ chatId, userId, username: ctx.from?.username }, emergencyAllowlist)) {
        actorLevel = 'owner';
      }
      return {
        ownerUserId: botRow.ownerUserId,
        platform: 'telegram',
        channelConfigId: botRow.id,
        chatId,
        userId,
        userName: ctx.from?.username || '',
        actorLevel,
        timeZone: config.timezone,
        locale: botLocale(ctx.from?.language_code),
      };
    }

    async function audit(scope: CommandScope | undefined, action: string): Promise<void> {
      if (!scope) return;
      await db.activity.log({
        ownerUserId: botRow.ownerUserId,
        kind: 'command',
        platform: scope.platform,
        channelConfigId: scope.channelConfigId,
        chatId: scope.chatId,
        userId: scope.userId,
        action,
      });
    }

    async function upsertCurrentTarget(ctx: Context): Promise<void> {
      if (!ctx.chat?.id) return;
      const username: string = 'username' in ctx.chat && ctx.chat.username ? '@' + ctx.chat.username : '';
      await db.targets.upsertTarget({
        ownerUserId: botRow.ownerUserId,
        platform: 'telegram',
        channelConfigId: botRow.id,
        chatId: String(ctx.chat.id),
        chatType: chatType(ctx),
        displayName: displayName(ctx),
        username,
        source: 'bot',
      });
    }

    async function bindCurrentChat(ctx: Context, rawCode: string): Promise<void> {
      const code = normalizeAuthCode(rawCode);
      if (!code) {
        await ctx.reply(text(ctx, 'telegram.bind.usage'));
        return;
      }
      if (ctx.chat?.type === 'group' || ctx.chat?.type === 'supergroup' || ctx.chat?.type === 'channel') {
        await ctx.deleteMessage().catch(() => undefined);
      }
      const result = await bindTelegramChat({
        db,
        botId: botRow.id,
        ownerUserId: botRow.ownerUserId,
        rawCode: code,
        chat: ctx.chat,
        actor: ctx.from,
      });
      if (!result.ok) {
        await ctx.reply(text(ctx, 'telegram.bind.invalid'));
        return;
      }
      if (ctx.chat?.type === 'private' && result.level === 'owner') {
        await db.telegram.setDefaultTargetIfEmpty(botRow.id, botRow.ownerUserId, String(ctx.chat.id));
      }
      if (ctx.chat?.type === 'private') await ctx.reply(text(ctx, 'telegram.bind.successPrivate', { level: result.level }));
      else if (ctx.chat?.type === 'channel') await ctx.reply(text(ctx, 'telegram.bind.successChannel'));
      else {
        await ctx.reply(text(ctx, 'telegram.bind.successGroup', {
          actor: ctx.from?.username ? '@' + ctx.from.username : String(ctx.from?.id || botText(botLocale(ctx.from?.language_code), 'common.unknown')),
          level: result.level,
        }));
      }
    }

    bot.start(async (ctx) => {
      await upsertCurrentTarget(ctx);
      await ctx.reply(text(ctx, 'telegram.bind.startPrompt'));
    });

    bot.help(async (ctx) => {
      const scope = await scopeFor(ctx);
      const fallback: CommandScope = {
        ownerUserId: botRow.ownerUserId,
        platform: 'telegram',
        channelConfigId: botRow.id,
        chatId: String(ctx.chat?.id || ''),
        userId: String(ctx.from?.id || ''),
        locale: botLocale(ctx.from?.language_code),
      };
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
      await ctx.reply(result.text, keyboardExtra(result.buttons));
      await audit(scope, 'cmd./rules');
    });
    bot.command('addrule', async (ctx) => {
      const scope = await scopeFor(ctx, true);
      if (!scope) return;
      await ctx.reply(await cmdAddRuleCore(db, scope, arg((ctx.message as { text?: string }).text)));
      await audit(scope, 'cmd./addrule');
    });
    bot.command('watchuser', async (ctx) => {
      const scope = await scopeFor(ctx, true);
      if (!scope) return;
      await ctx.reply(await cmdAddSenderRuleCore(db, scope, arg((ctx.message as { text?: string }).text)));
      await audit(scope, 'cmd./watchuser');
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
    bot.command('groups', async (ctx) => {
      const scope = await scopeFor(ctx);
      if (!scope || !canRead(scope.actorLevel)) {
        if (scope) await ctx.reply(text(ctx, 'command.requireRead'));
        return;
      }
      await ctx.reply(await aiCommands.groups(scope));
      await audit(scope, 'cmd./groups');
    });
    bot.command('usegroup', async (ctx) => {
      const scope = await scopeFor(ctx);
      if (!scope || !canRead(scope.actorLevel)) {
        if (scope) await ctx.reply(text(ctx, 'command.requireRead'));
        return;
      }
      await ctx.reply(await aiCommands.useGroup(scope, arg((ctx.message as { text?: string }).text)));
      await audit(scope, 'cmd./usegroup');
    });

    async function submitAiCommand(ctx: Context, kind: 'ask' | 'summary'): Promise<void> {
      const scope = await scopeFor(ctx);
      if (!scope || !canRead(scope.actorLevel)) {
        if (scope) await ctx.reply(text(ctx, 'command.requireRead'));
        return;
      }
      const raw = arg((ctx.message as { text?: string }).text).trim();
      const messageId = 'message' in ctx.update && ctx.message?.message_id != null
        ? String(ctx.message.message_id)
        : undefined;
      await ctx.reply(kind === 'ask'
        ? await aiCommands.ask(scope, raw, messageId)
        : await aiCommands.daily(scope, raw, messageId));
      await audit(scope, `cmd./${kind === 'ask' ? 'ask' : 'daily'}`);
    }

    bot.command('ask', (ctx) => submitAiCommand(ctx, 'ask'));
    bot.command('daily', (ctx) => submitAiCommand(ctx, 'summary'));
    bot.command('prompts', async (ctx) => {
      const scope = await scopeFor(ctx);
      if (!scope || !canRead(scope.actorLevel)) return;
      await ctx.reply(await aiCommands.profiles(scope));
      await audit(scope, 'cmd./prompts');
    });
    bot.command('useprompt', async (ctx) => {
      const scope = await scopeFor(ctx, true);
      if (!scope || !canWrite(scope.actorLevel)) {
        if (scope) await ctx.reply(text(ctx, 'command.requireWrite'));
        return;
      }
      await ctx.reply(await aiCommands.usePrompt(scope, arg((ctx.message as { text?: string }).text)));
      await audit(scope, 'cmd./useprompt');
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
          await ctx.answerCbQuery(botText(scope.locale, action === 'mute' ? 'command.callback.muted' : 'command.callback.unmuted'));
          await ctx.editMessageText(card.text, keyboardExtra(card.buttons));
          await audit(scope, 'cmd.callback.' + action);
          return;
        }
        const card = await cmdRuleCardCore(db, scope, ruleId);
        await ctx.answerCbQuery();
        await ctx.editMessageText(card.text, keyboardExtra(card.buttons));
        await audit(scope, 'cmd.callback.rule');
      } catch (err) {
        log.warn({ err: err instanceof Error ? err.message : String(err), botId: botRow.id }, 'telegram rule callback failed');
        await ctx.answerCbQuery(botText(botLocale(ctx.from?.language_code), 'command.callback.failed')).catch(() => undefined);
      }
    });

    bot.on('channel_post', async (ctx) => {
      const postText: string = 'text' in ctx.channelPost ? ctx.channelPost.text : '';
      const match = postText.match(/^\/bind(?:@\w+)?\s+(.+)$/);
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

    try {
      // Telegraf's launch promise remains pending for the lifetime of long
      // polling. Bound the actual startup probe instead of awaiting launch.
      const probe = await settleWithin(bot.telegram.getMe(), POLLER_START_TIMEOUT_MS);
      if (probe.status === 'timeout') {
        log.error({ botId: botRow.id, label: botRow.label, timeoutMs: POLLER_START_TIMEOUT_MS }, 'telegram worker poller startup probe timed out');
        throw new Error('telegram poller startup probe timed out');
      }
      if (probe.status === 'rejected') throw probe.reason;
      bot.botInfo = probe.value;
      const current = botCache.get(botRow.id);
      const owner = tokenOwners.get(botRow.botToken);
      if (shuttingDown || !current || current.fingerprint !== fingerprint || (owner != null && owner !== botRow.id)) {
        bot.stop('config-changed');
        log.info({ botId: botRow.id, label: botRow.label }, 'telegram worker poller start discarded after config changed');
        throw new Error('telegram poller configuration changed while starting');
      }
      const launchPromise = bot.launch({ dropPendingUpdates: true });
      pollers.set(botRow.id, { bot, botToken: botRow.botToken, fingerprint });
      tokenOwners.set(botRow.botToken, botRow.id);
      const stableTimer = setTimeout(() => {
        pollerStableTimers.delete(botRow.id);
        pollerSupervisor.markStable(botRow.id);
        void writePollerHeartbeat(botRow.id).catch(() => undefined);
      }, 30_000);
      pollerStableTimers.set(botRow.id, stableTimer);
      launchPromise.catch((error: unknown) => {
        const stableTimer = pollerStableTimers.get(botRow.id);
        if (stableTimer) clearTimeout(stableTimer);
        pollerStableTimers.delete(botRow.id);
        const running = pollers.get(botRow.id);
        if (running?.bot === bot) {
          pollers.delete(botRow.id);
          if (tokenOwners.get(botRow.botToken) === botRow.id) tokenOwners.delete(botRow.botToken);
        }
        pollerSupervisor.stopped(botRow.id, error, fingerprint);
        void writePollerHeartbeat(botRow.id).catch((heartbeatError: unknown) => {
          log.warn({ err: heartbeatError, botId: botRow.id }, 'failed to write telegram poller crash heartbeat');
        });
        if (!shuttingDown) log.error({ err: error, botId: botRow.id, label: botRow.label }, 'telegram worker poller stopped unexpectedly');
      });
      log.info({ botId: botRow.id, label: botRow.label }, 'telegram worker poller started');
    } catch (error) {
      log.error({ err: error, botId: botRow.id, label: botRow.label }, 'telegram worker poller failed to start');
      throw error;
    } finally {
      startingPollers.delete(botRow.id);
      if (startingTokenOwners.get(botRow.botToken) === botRow.id) startingTokenOwners.delete(botRow.botToken);
    }
  }

  async function ensureCommands(botRow: EnabledTelegramBotRow, telegram: Telegraf<Context>['telegram']): Promise<Awaited<ReturnType<typeof commandRegistrar.register>>[]> {
    const results = await Promise.all([
      commandRegistrar.register({ botId: botRow.id, botToken: botRow.botToken, locale: 'default', commands: commandDefinitions(botRow.locale), register: async (signal) => { await telegram.callApi('setMyCommands', { commands: commandDefinitions(botRow.locale) }, { signal }); } }),
      commandRegistrar.register({ botId: botRow.id, botToken: botRow.botToken, locale: 'en', commands: commandDefinitions('en'), register: async (signal) => { await telegram.callApi('setMyCommands', { commands: commandDefinitions('en'), language_code: 'en' }, { signal }); } }),
      commandRegistrar.register({ botId: botRow.id, botToken: botRow.botToken, locale: 'zh', commands: commandDefinitions('zh-CN'), register: async (signal) => { await telegram.callApi('setMyCommands', { commands: commandDefinitions('zh-CN'), language_code: 'zh' }, { signal }); } }),
    ]);
    results.forEach((result, index) => {
      if (result.error) log.warn({ botId: botRow.id, locale: ['default', 'en', 'zh'][index], err: result.error, retryAt: result.retryAt }, 'telegram bot command registration deferred');
    });
    return results;
  }

  async function stopPolling(botId: number): Promise<void> {
    const stableTimer = pollerStableTimers.get(botId);
    if (stableTimer) clearTimeout(stableTimer);
    pollerStableTimers.delete(botId);
    const entry = pollers.get(botId);
    if (!entry) return;
    if (tokenOwners.get(entry.botToken) === botId) tokenOwners.delete(entry.botToken);
    try {
      entry.bot.stop('shutdown');
    } catch {
      // ignore stop errors
    }
    pollers.delete(botId);
  }

  async function refreshPollers(): Promise<void> {
    const bots = await refreshBotCache();
    bots.forEach((botRow) => {
      const running = pollers.get(botRow.id);
      if (!running) return;
      void ensureCommands(botRow, running.bot.telegram).catch((error: unknown) => {
        log.warn({ err: error, botId: botRow.id }, 'failed to refresh telegram bot commands');
      });
    });
    const configs: PollerConfig[] = bots.map((bot) => ({ id: bot.id, fingerprint: botFingerprint(bot) }));
    await pollerSupervisor.refresh(configs);
    await Promise.all(pollerSupervisor.states().map(async (state) => {
      try {
        await writePollerHeartbeat(state.id, state);
      } catch (error) {
        log.warn({ err: error, botId: state.id }, 'failed to write telegram poller heartbeat');
      }
    }));
  }

  const deliveryAdapter: AlertDeliveryAdapter = {
    platform: 'telegram',
    async send(job, alert) {
      const bot = botCache.get(job.channelConfigId);
      if (!bot) return { ok: false, permanent: true, description: 'bot not found or disabled' };
      return sendTelegramAlert(
        bot.botToken,
        job.targetChat,
        alert,
        bot.proxy,
        job.template || undefined,
        { botLabel: bot.label, target: job.targetChat, messageId: 'push-job-' + job.id },
        bot.apiRoot,
        config.timezone,
        bot.locale,
      );
    },
    async onSent(job) {
      const bot = botCache.get(job.channelConfigId);
      if (!bot) return;
      const metadata = await fetchTelegramChatMetadata(bot.botToken, job.targetChat, bot.proxy, bot.apiRoot);
      await db.targets.backfillTargetMetadata({
      platform: 'telegram',
        channelConfigId: job.channelConfigId,
        chatId: job.targetChat,
        chatType: metadata.chatType,
        displayName: metadata.displayName,
        username: metadata.username,
      });
    },
  };

  const pump = createPushJobPump({
    db,
    adapter: deliveryAdapter,
    refresh: refreshBotCache,
    isShuttingDown: () => shuttingDown,
    log,
  });
  const publicationPump = createAiPublicationPump({
    db,
    publicBaseUrl: config.publicBaseUrl,
    getTelegramBot: async (channelConfigId) => {
      const cached = botCache.get(channelConfigId);
      if (cached) return cached;
      await refreshBotCache();
      return botCache.get(channelConfigId);
    },
    log,
  });

  // Command polling depends on Telegram getMe/getUpdates and can be slow or
  // unavailable. It must not block the durable outbound push queue.
  await refreshBotCache();
  refreshPollers().catch((error: unknown) => {
    log.error({ err: error instanceof Error ? error.message : String(error) }, 'telegram worker failed initial poller refresh');
  });
  const pollerRefreshLoop = setInterval(() => {
    refreshPollers().catch((error: unknown) => {
      log.error({ err: error instanceof Error ? error.message : String(error) }, 'telegram worker failed to refresh bot pollers');
    });
  }, 10_000);

  const sendLoop = setInterval(() => {
    pump.run().catch((error: unknown) => {
      log.error({ err: error instanceof Error ? error.message : String(error) }, 'telegram worker send loop failed');
    });
    publicationPump.run().catch((error: unknown) => {
      log.error({ err: error instanceof Error ? error.message : String(error) }, 'AI publication send loop failed');
    });
  }, 2_000);

  await pump.run();
  await publicationPump.run();

  async function shutdown(signal: string): Promise<void> {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(sendLoop);
    clearInterval(pollerRefreshLoop);
    log.info({ signal }, 'telegram worker shutting down');
    while (pump.isRunning()) await new Promise((r) => setTimeout(r, 100));
    while (publicationPump.isRunning()) await new Promise((r) => setTimeout(r, 100));
    try {
      await pump.run(true);
    } catch {
      // ignore final drain errors
    }
    for (const [botId] of pollers) await stopPolling(botId);
    await aiRuntime.close();
    await semanticSearch.close();
    await authRateLimiter.close();
    await db.close();
    process.exit(0);
  }

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}
