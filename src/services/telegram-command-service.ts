import { Telegraf } from 'telegraf';
import { SocksProxyAgent } from 'socks-proxy-agent';
import { HttpsProxyAgent } from 'https-proxy-agent';
import type { Agent } from 'node:https';
import type { Logger } from '../logger.js';
import type { ChatDatabase } from '../db/index.js';

// ── helpers ──────────────────────────────────────────────────────────────────

function parseDelimitedList(value: string): string[] {
  return value
    .split(/[\n,]/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function createAgent(proxy: {
  type: string;
  host: string;
  port: number;
  username?: string;
  password?: string;
}): Agent {
  const auth =
    proxy.username && proxy.password
      ? `${encodeURIComponent(proxy.username)}:${encodeURIComponent(proxy.password)}@`
      : proxy.username
        ? `${encodeURIComponent(proxy.username)}@`
        : '';

  if (proxy.type === 'socks5') {
    return new SocksProxyAgent(`socks5://${auth}${proxy.host}:${proxy.port}`);
  }
  return new HttpsProxyAgent(`http://${auth}${proxy.host}:${proxy.port}`);
}

// ── Bot row fields needed by the command service ─────────────────────────────
// Both listEnabledTelegramBots and getTelegramBotById satisfy this shape.

interface BotFields {
  id: number;
  label: string;
  botToken: string;
  keywords: string;
  proxyType: string;
  proxyHost: string;
  proxyPort: number;
  proxyUsername: string;
  proxyPassword: string;
  enabled?: number; // absent from listEnabled* but present on getById
}

// ── Command service ──────────────────────────────────────────────────────────

export class TelegramCommandService {
  private db: ChatDatabase;
  private log: Logger;
  private pollers: Map<number, Telegraf> = new Map();

  constructor(db: ChatDatabase, log: Logger) {
    this.db = db;
    this.log = log;
  }

  // ── lifecycle ────────────────────────────────────────────────────────────

  async start(): Promise<void> {
    const bots = await this.db.listEnabledTelegramBots();
    this.log.info({ count: bots.length }, 'starting telegram command pollers');
    for (const bot of bots) {
      try {
        this.startPolling(bot as BotFields);
      } catch (err) {
        this.log.error(
          { err, botId: bot.id, label: bot.label },
          'failed to start bot poller',
        );
      }
    }
  }

  async stop(): Promise<void> {
    this.log.info('stopping all telegram command pollers');
    for (const [id] of this.pollers) {
      await this.stopBot(id);
    }
  }

  // ── hot-reload entry points (called by admin API) ────────────────────────

  async reloadBot(botId: number): Promise<void> {
    await this.stopBot(botId);

    const bot = await this.db.getTelegramBotById(botId);
    if (!bot || !bot.enabled) return;

    try {
      this.startPolling(bot as BotFields);
    } catch (err) {
      this.log.error(
        { err, botId, label: bot.label },
        'failed to reload bot poller',
      );
    }
  }

  async stopBot(botId: number): Promise<void> {
    const existing = this.pollers.get(botId);
    if (!existing) return;
    try {
      existing.stop('config-changed');
    } catch (err) {
      this.log.warn({ err, botId }, 'error stopping bot poller');
    }
    this.pollers.delete(botId);
  }

  // ── internal ─────────────────────────────────────────────────────────────

  private startPolling(botRow: BotFields): void {
    const { id: botId, botToken, label } = botRow;

    // Build optional proxy agent
    const proxy =
      (botRow.proxyType === 'http' || botRow.proxyType === 'socks5') &&
      botRow.proxyHost &&
      botRow.proxyPort > 0
        ? {
            type: botRow.proxyType,
            host: botRow.proxyHost,
            port: botRow.proxyPort,
            username: botRow.proxyUsername || undefined,
            password: botRow.proxyPassword || undefined,
          }
        : undefined;

    const telegrafOpts: Record<string, unknown> = {};
    if (proxy) {
      telegrafOpts.telegram = { agent: createAgent(proxy) };
    }

    const bot = new Telegraf(botToken, telegrafOpts as any);
    const db = this.db;
    const log = this.log;

    // ── register commands in Telegram menu ──────────────────────────────
    bot.telegram
      .setMyCommands([
        { command: 'add', description: '添加关键词' },
        { command: 'del', description: '删除关键词' },
        { command: 'list', description: '查看关键词列表' },
        { command: 'help', description: '查看帮助' },
      ])
      .catch((err) =>
        log.warn({ err, botId, label }, 'setMyCommands failed'),
      );

    // ── /start ──────────────────────────────────────────────────────────
    bot.start(async (ctx) => {
      await ctx.reply(
        '👋 欢迎使用微博监控机器人！\n\n' +
          '可用命令：\n' +
          '/add <关键词> — 添加监控关键词\n' +
          '/del <关键词> — 删除监控关键词\n' +
          '/list — 查看当前关键词\n' +
          '/help — 查看帮助',
      );
    });

    // ── /help ───────────────────────────────────────────────────────────
    bot.help(async (ctx) => {
      await ctx.reply(
        '可用命令：\n' +
          '/add <关键词> — 添加监控关键词\n' +
          '/del <关键词> — 删除监控关键词\n' +
          '/list — 查看当前关键词列表\n' +
          '/help — 查看帮助\n\n' +
          '关键词不区分英文大小写。',
      );
    });

    // ── /list ───────────────────────────────────────────────────────────
    bot.command('list', async (ctx) => {
      try {
        const row = await db.getTelegramBotById(botId);
        if (!row) {
          await ctx.reply('机器人配置不存在。');
          return;
        }
        const keywords = parseDelimitedList(row.keywords);
        if (keywords.length === 0) {
          await ctx.reply('当前没有监控关键词。使用 /add <关键词> 添加。');
        } else {
          const list = keywords.map((k, i) => `${i + 1}. ${k}`).join('\n');
          await ctx.reply(`当前监控关键词（${keywords.length} 个）：\n${list}`);
        }
      } catch (err) {
        log.error({ err, botId }, '/list error');
        await ctx.reply('查询关键词失败，请稍后再试。');
      }
    });

    // ── /add ────────────────────────────────────────────────────────────
    bot.command('add', async (ctx) => {
      try {
        const raw = (ctx.message as any)?.text || '';
        const arg = raw.replace(/^\/add(?:@\w+)?\s*/, '').trim();
        if (!arg) {
          await ctx.reply('用法：/add <关键词>\n例如：/add 苹果');
          return;
        }
        const row = await db.getTelegramBotById(botId);
        if (!row) {
          await ctx.reply('机器人配置不存在。');
          return;
        }
        const keywords = parseDelimitedList(row.keywords);
        // Case-insensitive dup check (matches the alert matching behaviour)
        if (keywords.some((k) => k.toLowerCase() === arg.toLowerCase())) {
          await ctx.reply(`关键词「${arg}」已存在。`);
          return;
        }
        keywords.push(arg);
        await db.upsertTelegramBot({
          id: botId,
          label: row.label,
          botToken: row.botToken,
          chatId: row.chatId,
          keywords: keywords.join('\n'),
        });
        log.info({ botId, keyword: arg, label: row.label }, 'keyword added via telegram');
        await ctx.reply(`✅ 已添加关键词「${arg}」。`);
      } catch (err) {
        log.error({ err, botId }, '/add error');
        await ctx.reply('添加关键词失败，请稍后再试。');
      }
    });

    // ── /del ────────────────────────────────────────────────────────────
    bot.command('del', async (ctx) => {
      try {
        const raw = (ctx.message as any)?.text || '';
        const arg = raw.replace(/^\/del(?:@\w+)?\s*/, '').trim();
        if (!arg) {
          await ctx.reply('用法：/del <关键词>\n例如：/del 苹果');
          return;
        }
        const row = await db.getTelegramBotById(botId);
        if (!row) {
          await ctx.reply('机器人配置不存在。');
          return;
        }
        const keywords = parseDelimitedList(row.keywords);
        // Case-insensitive match for deletion
        const idx = keywords.findIndex((k) => k.toLowerCase() === arg.toLowerCase());
        if (idx === -1) {
          await ctx.reply(`关键词「${arg}」不存在。`);
          return;
        }
        const removed = keywords[idx];
        keywords.splice(idx, 1);
        await db.upsertTelegramBot({
          id: botId,
          label: row.label,
          botToken: row.botToken,
          chatId: row.chatId,
          keywords: keywords.join('\n'),
        });
        log.info({ botId, keyword: removed, label: row.label }, 'keyword removed via telegram');
        await ctx.reply(`✅ 已删除关键词「${removed}」。`);
      } catch (err) {
        log.error({ err, botId }, '/del error');
        await ctx.reply('删除关键词失败，请稍后再试。');
      }
    });

    // ── global error handler ────────────────────────────────────────────
    bot.catch((err, ctx) => {
      log.error(
        { err, botId, updateType: ctx.updateType },
        'telegraf command error',
      );
    });

    // ── launch polling ──────────────────────────────────────────────────
    bot
      .launch({ dropPendingUpdates: true }, () => {
        log.info({ botId, label }, 'bot poller started');
      })
      .catch((err) => {
        log.error({ err, botId, label }, 'bot launch failed');
      });

    this.pollers.set(botId, bot);
  }
}
