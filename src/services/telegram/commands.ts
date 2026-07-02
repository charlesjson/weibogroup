import type { Telegraf } from 'telegraf';
import type { ChatDatabase } from '../../db/index.js';
import type { Logger } from '../../logger.js';

/** Parse a comma/space/newline separated chat-id allowlist into a set of strings. */
export function parseAdminChatIds(raw: string | null | undefined): Set<string> {
  return new Set(
    String(raw ?? '')
      .split(/[\s,]+/)
      .map((s) => s.trim())
      .filter(Boolean),
  );
}

export function isAdminChat(chatId: string | number | undefined, allowlist: Set<string>): boolean {
  return chatId != null && allowlist.has(String(chatId));
}

// ── Command implementations (pure of Telegraf, so they're unit-testable) ───────

export async function cmdStatus(db: ChatDatabase, botId: number): Promise<string> {
  const keywords = await db.keywords.getEnabledKeywords();
  const routes = await db.telegram.listTelegramRoutesForBot(botId);
  const enabledRoutes = routes.filter((r) => r.enabled === 1).length;
  return [
    '📊 状态',
    `启用关键词：${keywords.length}`,
    `推送规则：${enabledRoutes}/${routes.length} 启用`,
  ].join('\n');
}

export async function cmdKeywords(db: ChatDatabase): Promise<string> {
  const rows = await db.keywords.listKeywordAlerts();
  if (rows.length === 0) return '暂无关键词。用 /addkeyword <词> 添加。';
  return ['🔑 关键词：', ...rows.map((r) => `${r.enabled ? '✅' : '⛔'} ${r.keyword}（命中 ${r.hitCount}）`)].join('\n');
}

export async function cmdAddKeyword(db: ChatDatabase, arg: string): Promise<string> {
  const keyword = arg.trim();
  if (!keyword) return '用法：/addkeyword <关键词>';
  try {
    await db.keywords.addKeywordAlert(keyword);
    return `✅ 已添加关键词「${keyword}」`;
  } catch (err) {
    return `⚠️ ${err instanceof Error ? err.message : String(err)}`;
  }
}

export async function cmdDelKeyword(db: ChatDatabase, arg: string): Promise<string> {
  const keyword = arg.trim();
  if (!keyword) return '用法：/delkeyword <关键词>';
  const removed = await db.keywords.deleteKeywordByText(keyword);
  return removed ? `🗑️ 已删除关键词「${keyword}」` : `未找到关键词「${keyword}」`;
}

export async function cmdRoutes(db: ChatDatabase, botId: number): Promise<string> {
  const routes = await db.telegram.listTelegramRoutesForBot(botId);
  if (routes.length === 0) return '该 Bot 暂无推送规则。';
  return ['📮 推送规则：', ...routes.map((r) => `#${r.id} ${r.enabled ? '✅' : '🔇'} ${r.label || '(未命名)'}`)].join('\n');
}

export async function cmdSetRouteMuted(db: ChatDatabase, botId: number, arg: string, muted: boolean): Promise<string> {
  const id = Number(arg.trim());
  if (!Number.isInteger(id) || id <= 0) return `用法：/${muted ? 'mute' : 'unmute'} <规则ID>（用 /routes 查看）`;
  const routes = await db.telegram.listTelegramRoutesForBot(botId);
  const route = routes.find((r) => r.id === id);
  if (!route) return `未找到属于该 Bot 的规则 #${id}`;
  await db.telegram.setTelegramRouteEnabled(id, !muted);
  return muted ? `🔇 已静音规则 #${id}` : `🔔 已恢复规则 #${id}`;
}

const SET_ROUTE_FIELDS = {
  label: 'label',
  targets: 'targetChats',
  keywords: 'keywords',
  template: 'messageTemplate',
  accounts: 'filterAccounts',
  groups: 'filterGroups',
  senders: 'filterSenderUids',
  sendernames: 'filterSenderNames',
} as const;

type SetRouteField = keyof typeof SET_ROUTE_FIELDS;
type SetRouteColumn = typeof SET_ROUTE_FIELDS[SetRouteField];

const SET_ROUTE_FIELD_LIST = Object.keys(SET_ROUTE_FIELDS).join(' / ');
const SET_ROUTE_USAGE = `用法：/setroute <规则ID> <字段> <值>\n字段：${SET_ROUTE_FIELD_LIST}`;

function displayRouteValue(value: string): string {
  return value.trim() ? value : '（空）';
}

export async function cmdSetRoute(db: ChatDatabase, botId: number, arg: string): Promise<string> {
  const match = arg.match(/^\s*(\d+)\s+(\S+)(?:\s+([\s\S]*))?$/);
  if (!match) return SET_ROUTE_USAGE;

  const id = Number(match[1]);
  if (!Number.isInteger(id) || id <= 0) return SET_ROUTE_USAGE;

  const field = match[2].toLowerCase();
  if (!(field in SET_ROUTE_FIELDS)) return `⚠️ 未知字段「${match[2]}」\n${SET_ROUTE_USAGE}`;

  const column = SET_ROUTE_FIELDS[field as SetRouteField] as SetRouteColumn;
  const value = (match[3] ?? '').trim();
  const routes = await db.telegram.listTelegramRoutesForBot(botId);
  const route = routes.find((r) => r.id === id);
  if (!route) return `未找到属于该 Bot 的规则 #${id}`;

  const previous = String(route[column] ?? '');
  await db.telegram.updateTelegramRoute({ id, [column]: value, commandManaged: true });
  return [
    `✅ 已更新规则 #${id} 的 ${field}`,
    `旧值：${displayRouteValue(previous)}`,
    `新值：${displayRouteValue(value)}`,
  ].join('\n');
}

const HELP = [
  '本 Bot 支持通过命令管理推送配置（需在管理白名单内）：',
  '/status - 查看状态（所有人可用）',
  '/keywords - 列出关键词',
  '/addkeyword <词> - 添加关键词',
  '/delkeyword <词> - 删除关键词',
  '/routes - 列出推送规则',
  '/mute <规则ID> - 静音规则',
  '/unmute <规则ID> - 恢复规则',
  '/setroute <规则ID> <字段> <值> - 修改推送规则字段',
].join('\n');

export const COMMAND_DEFS = [
  { command: 'status', description: '查看状态' },
  { command: 'keywords', description: '列出关键词' },
  { command: 'addkeyword', description: '添加关键词' },
  { command: 'delkeyword', description: '删除关键词' },
  { command: 'routes', description: '列出推送规则' },
  { command: 'mute', description: '静音规则' },
  { command: 'unmute', description: '恢复规则' },
  { command: 'setroute', description: '修改推送规则字段' },
  { command: 'help', description: '查看帮助' },
];

/**
 * Wire config commands onto a Telegraf bot. Write commands are gated by the
 * per-bot admin chat-id allowlist; /status and /help are open.
 */
export function registerAdminCommands(bot: Telegraf, opts: {
  db: ChatDatabase; botId: number; adminChatIds: Set<string>; log: Logger;
}): void {
  const { db, botId, adminChatIds, log } = opts;

  const arg = (text: string | undefined): string => (text ?? '').replace(/^\/\w+(@\w+)?\s*/, '');

  // Guard write commands behind the allowlist.
  async function admin(ctx: { chat?: { id: number }; reply: (t: string) => Promise<unknown> }, run: () => Promise<string>): Promise<void> {
    if (!isAdminChat(ctx.chat?.id, adminChatIds)) {
      await ctx.reply('⛔ 无权限：此会话不在管理白名单内。');
      return;
    }
    try {
      await ctx.reply(await run());
    } catch (err) {
      log.warn({ err: err instanceof Error ? err.message : String(err), botId }, 'telegram command failed');
      await ctx.reply('命令执行失败。');
    }
  }

  bot.help((ctx) => ctx.reply(HELP));
  bot.command('status', (ctx) => cmdStatus(db, botId).then((t) => ctx.reply(t)).catch(() => ctx.reply('状态获取失败。')));
  bot.command('keywords', (ctx) => admin(ctx, () => cmdKeywords(db)));
  bot.command('addkeyword', (ctx) => admin(ctx, () => cmdAddKeyword(db, arg((ctx.message as { text?: string }).text))));
  bot.command('delkeyword', (ctx) => admin(ctx, () => cmdDelKeyword(db, arg((ctx.message as { text?: string }).text))));
  bot.command('routes', (ctx) => admin(ctx, () => cmdRoutes(db, botId)));
  bot.command('mute', (ctx) => admin(ctx, () => cmdSetRouteMuted(db, botId, arg((ctx.message as { text?: string }).text), true)));
  bot.command('unmute', (ctx) => admin(ctx, () => cmdSetRouteMuted(db, botId, arg((ctx.message as { text?: string }).text), false)));
  bot.command('setroute', (ctx) => admin(ctx, () => cmdSetRoute(db, botId, arg((ctx.message as { text?: string }).text))));
}
