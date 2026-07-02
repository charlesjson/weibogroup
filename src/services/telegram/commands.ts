import type { Telegraf } from 'telegraf';
import type { ChatDatabase } from '../../db/index.js';
import type { Logger } from '../../logger.js';

/**
 * A parsed command allowlist. Entries may be numeric chat/user ids or Telegram
 * @usernames; usernames are matched case-insensitively and without the `@`.
 */
export interface AdminAllowlist {
  ids: Set<string>;
  usernames: Set<string>;
}

/** Parse a comma/space/newline separated allowlist of chat ids and @usernames. */
export function parseAdminAllowlist(raw: string | null | undefined): AdminAllowlist {
  const ids = new Set<string>();
  const usernames = new Set<string>();
  for (const token of String(raw ?? '').split(/[\s,]+/)) {
    const entry = token.trim();
    if (!entry) continue;
    if (/^-?\d+$/.test(entry)) ids.add(entry);
    else usernames.add(entry.replace(/^@/, '').toLowerCase());
  }
  return { ids, usernames };
}

/**
 * A sender is an admin when the chat id, the sender's user id, or the sender's
 * @username is on the allowlist. Username matching makes "add @someone" work
 * the way people expect — Telegram updates carry the numeric id, not the handle.
 */
export function isAdminSender(
  sender: { chatId?: string | number; userId?: string | number; username?: string | null },
  allowlist: AdminAllowlist,
): boolean {
  if (sender.chatId != null && allowlist.ids.has(String(sender.chatId))) return true;
  if (sender.userId != null && allowlist.ids.has(String(sender.userId))) return true;
  const username = sender.username?.replace(/^@/, '').toLowerCase();
  return Boolean(username && allowlist.usernames.has(username));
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
type TelegramRouteCommandRow = Awaited<ReturnType<ChatDatabase['telegram']['listTelegramRoutesForBot']>>[number];

export interface CommandButton {
  text: string;
  data: string;
}

export interface CommandKeyboard {
  text: string;
  buttons: CommandButton[][];
}

const SET_ROUTE_FIELD_LIST = Object.keys(SET_ROUTE_FIELDS).join(' / ');
const SET_ROUTE_USAGE = `用法：/setroute <规则ID> <字段> <值>\n字段：${SET_ROUTE_FIELD_LIST}`;
const EDIT_PROMPT_RE = /^回复此消息以设置 #(\d+) (\w+)$/;

function displayRouteValue(value: string): string {
  return value.trim() ? value : '（空）';
}

function compactRouteValue(value: string, maxLength = 64): string {
  const displayed = displayRouteValue(value).replace(/\s+/g, ' ');
  return displayed.length > maxLength ? `${displayed.slice(0, maxLength)}…` : displayed;
}

function getSetRouteColumn(field: string): SetRouteColumn | undefined {
  return SET_ROUTE_FIELDS[field.toLowerCase() as SetRouteField];
}

function routeFieldValue(route: TelegramRouteCommandRow, field: SetRouteField): string {
  return String(route[SET_ROUTE_FIELDS[field]] ?? '');
}

export async function cmdSetRoute(db: ChatDatabase, botId: number, arg: string): Promise<string> {
  const match = arg.match(/^\s*(\d+)\s+(\S+)(?:\s+([\s\S]+))?\s*$/);
  if (!match) return SET_ROUTE_USAGE;

  const id = Number(match[1]);
  if (!Number.isInteger(id) || id <= 0) return SET_ROUTE_USAGE;

  const field = match[2].toLowerCase();
  const column = getSetRouteColumn(field);
  if (!column) return `⚠️ 未知字段「${match[2]}」\n${SET_ROUTE_USAGE}`;
  if (match[3] == null || !match[3].trim()) return SET_ROUTE_USAGE;

  const rawValue = match[3].trim();
  const value = rawValue === '-' ? '' : rawValue;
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

export async function cmdRoutesKeyboard(db: ChatDatabase, botId: number): Promise<CommandKeyboard> {
  const routes = await db.telegram.listTelegramRoutesForBot(botId);
  if (routes.length === 0) return { text: '该 Bot 暂无推送规则。', buttons: [] };
  return {
    text: ['📮 推送规则：', ...routes.map((r) => `#${r.id} ${r.enabled ? '✅' : '🔇'} ${r.label || '(未命名)'}`)].join('\n'),
    buttons: routes.map((r) => [{
      text: `#${r.id} ${r.label || '(未命名)'} ${r.enabled ? '✅' : '🔇'}`,
      data: `sr:${r.id}`,
    }]),
  };
}

export async function cmdRouteCard(db: ChatDatabase, botId: number, routeId: number): Promise<CommandKeyboard> {
  const routes = await db.telegram.listTelegramRoutesForBot(botId);
  const route = routes.find((r) => r.id === routeId);
  if (!route) return { text: `未找到属于该 Bot 的规则 #${routeId}`, buttons: [] };

  const fields = Object.keys(SET_ROUTE_FIELDS) as SetRouteField[];
  const fieldLines = fields.map((field) => `${field}：${compactRouteValue(routeFieldValue(route, field))}`);
  return {
    text: [
      `📮 规则 #${route.id} ${route.enabled ? '✅ 启用' : '🔇 静音'}`,
      `名称：${displayRouteValue(route.label)}`,
      '',
      ...fieldLines,
    ].join('\n'),
    buttons: [
      [{ text: route.enabled ? '🔇 静音' : '🔔 恢复', data: `sr:${route.id}:${route.enabled ? 'mute' : 'unmute'}` }],
      [
        { text: '✏️ keywords', data: `sr:${route.id}:keywords` },
        { text: '✏️ targets', data: `sr:${route.id}:targets` },
        { text: '✏️ label', data: `sr:${route.id}:label` },
      ],
      [
        { text: '✏️ template', data: `sr:${route.id}:template` },
        { text: '✏️ accounts', data: `sr:${route.id}:accounts` },
        { text: '✏️ groups', data: `sr:${route.id}:groups` },
      ],
      [
        { text: '✏️ senders', data: `sr:${route.id}:senders` },
        { text: '✏️ sendernames', data: `sr:${route.id}:sendernames` },
      ],
    ],
  };
}

export function buildEditPrompt(routeId: number, field: string, currentValue: string): string {
  return [
    `回复此消息以设置 #${routeId} ${field}`,
    `（当前：${compactRouteValue(currentValue)}；发送 - 清空）`,
  ].join('\n');
}

export function parseEditPrompt(text: string | undefined): { routeId: number; field: string } | undefined {
  const firstLine = String(text ?? '').split('\n')[0]?.trim();
  const match = firstLine.match(EDIT_PROMPT_RE);
  if (!match) return undefined;
  const field = match[2].toLowerCase();
  if (!getSetRouteColumn(field)) return undefined;
  return { routeId: Number(match[1]), field };
}

const HELP = [
  '本 Bot 支持通过命令管理推送配置（需在管理白名单内）：',
  '/status - 查看状态（所有人可用）',
  '/chatid - 查看本会话的 chat id 与用户名（所有人可用）',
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
  { command: 'chatid', description: '查看 chat id / 用户名' },
  { command: 'keywords', description: '列出关键词' },
  { command: 'addkeyword', description: '添加关键词' },
  { command: 'delkeyword', description: '删除关键词' },
  { command: 'routes', description: '列出推送规则' },
  { command: 'mute', description: '静音规则' },
  { command: 'unmute', description: '恢复规则' },
  { command: 'setroute', description: '修改推送规则字段' },
  { command: 'help', description: '查看帮助' },
];

/** Human-readable identity line used by /chatid and the permission-denied reply. */
export function describeSender(ctx: { chat?: { id: number }; from?: { id: number; username?: string } }): string {
  const parts = [`chat id：${ctx.chat?.id ?? '未知'}`];
  if (ctx.from?.id != null && ctx.from.id !== ctx.chat?.id) parts.push(`用户 ID：${ctx.from.id}`);
  if (ctx.from?.username) parts.push(`用户名：@${ctx.from.username}`);
  return parts.join('\n');
}

function inlineKeyboard(buttons: CommandButton[][]): { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> } {
  return {
    inline_keyboard: buttons.map((row) => row.map((button) => ({ text: button.text, callback_data: button.data }))),
  };
}

function keyboardExtra(buttons: CommandButton[][]): Record<string, unknown> | undefined {
  return buttons.length ? { reply_markup: inlineKeyboard(buttons) } : undefined;
}

/**
 * Wire config commands onto a Telegraf bot. Write commands are gated by the
 * per-bot allowlist (chat ids / user ids / @usernames); /status, /chatid and
 * /help are open.
 */
export function registerAdminCommands(bot: Telegraf, opts: {
  db: ChatDatabase; botId: number; allowlist: AdminAllowlist; log: Logger;
}): void {
  const { db, botId, allowlist, log } = opts;

  const arg = (text: string | undefined): string => (text ?? '').replace(/^\/\w+(@\w+)?\s*/, '');
  const isCtxAdmin = (ctx: { chat?: { id: number }; from?: { id: number; username?: string } }): boolean =>
    isAdminSender({ chatId: ctx.chat?.id, userId: ctx.from?.id, username: ctx.from?.username }, allowlist);

  // Guard write commands behind the allowlist.
  async function admin(
    ctx: { chat?: { id: number }; from?: { id: number; username?: string }; reply: (t: string) => Promise<unknown> },
    run: () => Promise<string>,
  ): Promise<void> {
    if (!isCtxAdmin(ctx)) {
      await ctx.reply([
        '⛔ 无权限：此会话不在管理白名单内。',
        describeSender(ctx),
        '将上面的 chat id 或 @用户名 加入 Bot 的命令白名单即可（管理后台 → Telegram 配置）。',
      ].join('\n'));
      return;
    }
    try {
      await ctx.reply(await run());
    } catch (err) {
      log.warn({ err: err instanceof Error ? err.message : String(err), botId }, 'telegram command failed');
      await ctx.reply('命令执行失败。');
    }
  }

  async function adminKeyboard(
    ctx: { chat?: { id: number }; from?: { id: number; username?: string }; reply: (t: string, extra?: any) => Promise<unknown> },
    run: () => Promise<CommandKeyboard>,
  ): Promise<void> {
    if (!isCtxAdmin(ctx)) {
      await ctx.reply([
        '⛔ 无权限：此会话不在管理白名单内。',
        describeSender(ctx),
        '将上面的 chat id 或 @用户名 加入 Bot 的命令白名单即可（管理后台 → Telegram 配置）。',
      ].join('\n'));
      return;
    }
    try {
      const result = await run();
      await ctx.reply(result.text, keyboardExtra(result.buttons) as any);
    } catch (err) {
      log.warn({ err: err instanceof Error ? err.message : String(err), botId }, 'telegram command failed');
      await ctx.reply('命令执行失败。');
    }
  }

  bot.help((ctx) => ctx.reply(HELP));
  bot.command('status', (ctx) => cmdStatus(db, botId).then((t) => ctx.reply(t)).catch(() => ctx.reply('状态获取失败。')));
  bot.command('chatid', (ctx) => ctx.reply(describeSender(ctx)));
  bot.command('keywords', (ctx) => admin(ctx, () => cmdKeywords(db)));
  bot.command('addkeyword', (ctx) => admin(ctx, () => cmdAddKeyword(db, arg((ctx.message as { text?: string }).text))));
  bot.command('delkeyword', (ctx) => admin(ctx, () => cmdDelKeyword(db, arg((ctx.message as { text?: string }).text))));
  bot.command('routes', (ctx) => adminKeyboard(ctx, () => cmdRoutesKeyboard(db, botId)));
  bot.command('mute', (ctx) => admin(ctx, () => cmdSetRouteMuted(db, botId, arg((ctx.message as { text?: string }).text), true)));
  bot.command('unmute', (ctx) => admin(ctx, () => cmdSetRouteMuted(db, botId, arg((ctx.message as { text?: string }).text), false)));
  bot.command('setroute', (ctx) => admin(ctx, () => cmdSetRoute(db, botId, arg((ctx.message as { text?: string }).text))));

  bot.action(/^sr:(\d+)(?::(\w+))?$/, async (ctx) => {
    if (!isCtxAdmin(ctx)) {
      await ctx.answerCbQuery('⛔ 无权限');
      return;
    }

    const match = ctx.match as RegExpExecArray;
    const routeId = Number(match[1]);
    const action = match[2]?.toLowerCase();
    try {
      if (!action) {
        const card = await cmdRouteCard(db, botId, routeId);
        await ctx.answerCbQuery();
        await ctx.editMessageText(card.text, keyboardExtra(card.buttons) as any);
        return;
      }

      if (action === 'mute' || action === 'unmute') {
        await cmdSetRouteMuted(db, botId, String(routeId), action === 'mute');
        const card = await cmdRouteCard(db, botId, routeId);
        await ctx.answerCbQuery(action === 'mute' ? '已静音' : '已恢复');
        await ctx.editMessageText(card.text, keyboardExtra(card.buttons) as any);
        return;
      }

      const field = action as SetRouteField;
      const column = getSetRouteColumn(field);
      if (!column) {
        await ctx.answerCbQuery('未知字段');
        return;
      }
      const routes = await db.telegram.listTelegramRoutesForBot(botId);
      const route = routes.find((r) => r.id === routeId);
      if (!route) {
        await ctx.answerCbQuery('未找到');
        return;
      }
      await ctx.answerCbQuery();
      await ctx.reply(buildEditPrompt(routeId, field, String(route[column] ?? '')), {
        reply_markup: { force_reply: true, selective: true },
      } as any);
    } catch (err) {
      log.warn({ err: err instanceof Error ? err.message : String(err), botId }, 'telegram route callback failed');
      await ctx.answerCbQuery('操作失败').catch(() => undefined);
    }
  });

  bot.on('text', (ctx) => {
    const message = ctx.message as { text?: string; reply_to_message?: { text?: string } };
    const parsed = parseEditPrompt(message.reply_to_message?.text);
    if (!parsed) return Promise.resolve();
    return admin(ctx, () => cmdSetRoute(db, botId, `${parsed.routeId} ${parsed.field} ${message.text ?? ''}`));
  });
}
