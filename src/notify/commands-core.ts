import type { ChatDatabase } from '../db/index.js';
import type { PermissionLevel } from '../db/repo/whitelist.js';
import { currentDayStartEpoch, formatZonedDateTime } from '../time.js';
import { canOwn, canRead, canWrite } from './auth.js';
import { isRuleMatchType, ruleKeywordsError, splitList } from './rule-intake.js';

export interface CommandScope {
  ownerUserId?: string;
  platform: string;
  channelConfigId: number;
  chatId: string;
  userId: string;
  userName?: string;
  actorLevel?: PermissionLevel;
  timeZone?: string;
}

export interface CommandButton {
  text: string;
  data: string;
}

export interface CommandKeyboard {
  text: string;
  buttons: CommandButton[][];
}

function requireRead(scope: CommandScope): string | undefined {
  return canRead(scope.actorLevel) ? undefined : '⛔ 本会话未验证，发送 /start 开始绑定';
}

function requireWrite(scope: CommandScope): string | undefined {
  return canWrite(scope.actorLevel) ? undefined : '⛔ 权限不足：需要 admin 权限';
}

function requireOwner(scope: CommandScope): string | undefined {
  return canOwn(scope.actorLevel) ? undefined : '⛔ 权限不足：需要 owner 权限';
}

function display(value: unknown): string {
  if (Array.isArray(value)) return value.length ? value.join('、') : '（空）';
  const text = String(value ?? '').trim();
  return text ? text : '（空）';
}

function compact(value: unknown, max = 64): string {
  const text = display(value).replace(/\s+/g, ' ');
  return text.length > max ? text.slice(0, max) + '…' : text;
}

export async function cmdHelpCore(scope: CommandScope): Promise<string> {
  const lines = [
    '这个 Bot 由系统托管。',
    '/start - 开始绑定',
    '/bind <授权码> - 绑定当前会话',
    '/status - 查看本会话状态',
  ];
  if (canRead(scope.actorLevel)) lines.push('/rules - 查看本会话规则', '/stats - 查看统计', '/recent - 最近推送');
  if (canWrite(scope.actorLevel)) lines.push('/addrule <关键词> - 新增规则', '/setrule <ID> <字段> <值> - 修改规则', '/mute <ID> / /unmute <ID> - 开关规则', '/delrule <ID> - 删除规则');
  if (canOwn(scope.actorLevel)) lines.push('/grant <userId> <level> - 授权用户', '/revoke <userId> - 撤销授权');
  return lines.join('\n');
}

export async function cmdStatusCore(db: ChatDatabase, scope: CommandScope): Promise<string> {
  const rules = await db.rules.listRulesForChat(scope);
  const enabled = rules.filter((rule) => rule.enabled === 1).length;
  const todayStart = currentDayStartEpoch(scope.timeZone);
  const pushes = await db.rules.countTodayPushesForChat({ ...scope, todayStart });
  return ['📊 状态', '本会话规则：' + enabled + '/' + rules.length + ' 启用', '今日推送：' + pushes].join('\n');
}

export async function cmdRulesCore(db: ChatDatabase, scope: CommandScope): Promise<CommandKeyboard> {
  const denied = requireRead(scope);
  if (denied) return { text: denied, buttons: [] };
  const rules = await db.rules.listRulesForChat(scope);
  if (rules.length === 0) return { text: '本会话暂无监控规则。用 /addrule <关键词> 添加。', buttons: [] };
  return {
    text: ['📮 监控规则：', ...rules.map((rule) => '#' + rule.id + ' ' + (rule.enabled ? '✅' : '🔇') + ' ' + (rule.name || display(rule.keywords)))].join('\n'),
    buttons: rules.map((rule) => [{ text: '#' + rule.id + ' ' + (rule.name || '未命名') + ' ' + (rule.enabled ? '✅' : '🔇'), data: 'sr:' + rule.id }]),
  };
}

export async function cmdRuleCardCore(db: ChatDatabase, scope: CommandScope, ruleId: number): Promise<CommandKeyboard> {
  const denied = requireRead(scope);
  if (denied) return { text: denied, buttons: [] };
  const rule = await db.rules.getRuleForChat({ ...scope, ruleId });
  if (!rule) return { text: '未找到本会话的规则 #' + ruleId, buttons: [] };
  return {
    text: [
      '📮 规则 #' + rule.id + ' ' + (rule.enabled ? '✅ 启用' : '🔇 静音'),
      '名称：' + display(rule.name),
      '关键词：' + compact(rule.keywords),
      '匹配：' + rule.matchType,
      '账号：' + compact(rule.sourceAccounts),
      '群组：' + compact(rule.sourceGroups),
      '发送者UID：' + compact(rule.sourceSenderUids),
      '发送者名：' + compact(rule.sourceSenderNames),
      '模板：' + compact(rule.template),
    ].join('\n'),
    buttons: [
      [{ text: rule.enabled ? '🔇 静音' : '🔔 恢复', data: 'sr:' + rule.id + ':' + (rule.enabled ? 'mute' : 'unmute') }],
      [
        { text: '✏️ keywords', data: 'sr:' + rule.id + ':keywords' },
        { text: '✏️ matchtype', data: 'sr:' + rule.id + ':matchtype' },
        { text: '✏️ name', data: 'sr:' + rule.id + ':name' },
      ],
      [
        { text: '✏️ accounts', data: 'sr:' + rule.id + ':accounts' },
        { text: '✏️ groups', data: 'sr:' + rule.id + ':groups' },
        { text: '✏️ template', data: 'sr:' + rule.id + ':template' },
      ],
    ],
  };
}

export async function cmdAddRuleCore(db: ChatDatabase, scope: CommandScope, arg: string): Promise<string> {
  const denied = requireWrite(scope);
  if (denied) return denied;
  const keywords = splitList(arg);
  if (keywords.length === 0) return '用法：/addrule <关键词>';
  const target = await db.targets.upsertTarget({
    ownerUserId: scope.ownerUserId,
    platform: scope.platform,
    channelConfigId: scope.channelConfigId,
    chatId: scope.chatId,
    source: 'bot',
    enabled: true,
  });
  const rule = await db.rules.createRule({
    ownerUserId: scope.ownerUserId,
    platform: scope.platform,
    channelConfigId: scope.channelConfigId,
    targetId: target.id,
    name: keywords.join('、'),
    keywords,
    matchType: 'contains',
    createdBy: scope.platform === 'telegram' ? 'tg:' + scope.userId : scope.platform + ':' + scope.userId,
  });
  return '✅ 已添加规则 #' + rule.id + '：' + keywords.join('、');
}

const FIELD_MAP = {
  name: 'name',
  keywords: 'keywords',
  matchtype: 'matchType',
  accounts: 'sourceAccounts',
  groups: 'sourceGroups',
  senders: 'sourceSenderUids',
  sendernames: 'sourceSenderNames',
  template: 'template',
} as const;

type FieldName = keyof typeof FIELD_MAP;

export async function cmdSetRuleCore(db: ChatDatabase, scope: CommandScope, arg: string): Promise<string> {
  const denied = requireWrite(scope);
  if (denied) return denied;
  const match = arg.match(/^\s*(\d+)\s+(\S+)(?:\s+([\s\S]+))?\s*$/);
  const usage = '用法：/setrule <规则ID> <字段> <值>\n字段：' + Object.keys(FIELD_MAP).join(' / ');
  if (!match) return usage;
  const ruleId = Number(match[1]);
  const field = match[2].toLowerCase() as FieldName;
  if (!FIELD_MAP[field]) return '⚠️ 未知字段「' + match[2] + '」\n' + usage;
  if (match[3] == null || !match[3].trim()) return usage;
  const raw = match[3].trim();
  const value = raw === '-' ? '' : raw;
  const rule = await db.rules.getRuleForChat({ ...scope, ruleId });
  if (!rule) return '未找到本会话的规则 #' + ruleId;

  const patch: Record<string, unknown> = {};
  const column = FIELD_MAP[field];
  const previous = (rule as unknown as Record<string, unknown>)[column];
  if (column === 'keywords' || column === 'sourceAccounts' || column === 'sourceGroups' || column === 'sourceSenderUids' || column === 'sourceSenderNames') {
    patch[column] = splitList(value);
    if (column === 'keywords') {
      const error = ruleKeywordsError(patch[column] as string[], rule.matchType);
      if (error) return '⚠️ ' + error;
    }
  } else if (column === 'matchType') {
    if (!isRuleMatchType(value)) return '⚠️ matchtype 只能是 contains / exact / regex';
    const error = ruleKeywordsError(rule.keywords, value);
    if (error) return '⚠️ ' + error;
    patch[column] = value;
  } else {
    patch[column] = value;
  }
  await db.rules.updateRule(ruleId, patch, scope.ownerUserId);
  return ['✅ 已更新规则 #' + ruleId + ' 的 ' + field, '旧值：' + display(previous), '新值：' + display(patch[column])].join('\n');
}

export async function cmdSetRuleMutedCore(db: ChatDatabase, scope: CommandScope, arg: string, muted: boolean): Promise<string> {
  const denied = requireWrite(scope);
  if (denied) return denied;
  const ruleId = Number(arg.trim());
  if (!Number.isInteger(ruleId) || ruleId <= 0) return '用法：/' + (muted ? 'mute' : 'unmute') + ' <规则ID>（用 /rules 查看）';
  const rule = await db.rules.getRuleForChat({ ...scope, ruleId });
  if (!rule) return '未找到本会话的规则 #' + ruleId;
  await db.rules.updateRule(ruleId, { enabled: !muted }, scope.ownerUserId);
  return muted ? '🔇 已静音规则 #' + ruleId : '🔔 已恢复规则 #' + ruleId;
}

export async function cmdDelRuleCore(db: ChatDatabase, scope: CommandScope, arg: string): Promise<string> {
  const denied = requireWrite(scope);
  if (denied) return denied;
  const ruleId = Number(arg.trim());
  if (!Number.isInteger(ruleId) || ruleId <= 0) return '用法：/delrule <规则ID>';
  const rule = await db.rules.getRuleForChat({ ...scope, ruleId });
  if (!rule) return '未找到本会话的规则 #' + ruleId;
  const actorCreatedBy = scope.platform === 'telegram' ? 'tg:' + scope.userId : scope.platform + ':' + scope.userId;
  if (!canOwn(scope.actorLevel) && rule.createdBy !== actorCreatedBy) {
    return '⛔ 权限不足：只有 owner 可以删除他人创建的规则';
  }
  await db.rules.deleteRule(ruleId, scope.ownerUserId);
  return '🗑️ 已删除规则 #' + ruleId;
}

export async function cmdStatsCore(db: ChatDatabase, scope: CommandScope, arg = ''): Promise<string> {
  const denied = requireRead(scope);
  if (denied) return denied;
  const days = Math.min(30, Math.max(1, Number((arg.match(/\d+/)?.[0]) || '7')));
  const since = Math.floor(Date.now() / 1000) - days * 24 * 60 * 60;
  const rows = await db.rules.listRulesForChat(scope);
  const pushes = (await db.rules.listRecentPushJobs({ ownerUserId: scope.ownerUserId, platform: scope.platform, channelConfigId: scope.channelConfigId, limit: 500 }))
    .filter((job) => job.targetChat === scope.chatId && job.createdAt >= since);
  const sent = pushes.filter((job) => job.status === 'sent').length;
  const failed = pushes.filter((job) => job.status === 'failed' || job.status === 'dead').length;
  const hits = rows.reduce((sum, row) => sum + Number(row.hitCount || 0), 0);
  return [
    '📈 统计（近 ' + days + ' 天）',
    '规则：' + rows.length,
    '命中：' + hits,
    '推送：' + pushes.length + '（成功 ' + sent + '，失败 ' + failed + '）',
  ].join('\n');
}

export async function cmdRecentCore(db: ChatDatabase, scope: CommandScope, arg: string): Promise<string> {
  const denied = requireRead(scope);
  if (denied) return denied;
  const limit = Math.min(10, Math.max(1, Number(arg.trim() || '5')));
  const rows = (await db.rules.listRecentPushJobs({ ownerUserId: scope.ownerUserId, platform: scope.platform, channelConfigId: scope.channelConfigId, limit: 50 }))
    .filter((row) => row.targetChat === scope.chatId)
    .slice(0, limit);
  if (rows.length === 0) return '暂无最近推送。';
  return ['🕘 最近推送：', ...rows.map((row) => '#' + row.id + ' ' + row.status + ' ' + formatZonedDateTime(row.createdAt, scope.timeZone))].join('\n');
}

export async function cmdGrantCore(db: ChatDatabase, scope: CommandScope, arg: string): Promise<string> {
  const denied = requireOwner(scope);
  if (denied) return denied;
  const match = arg.trim().match(/^(\S+)\s+(owner|admin|viewer)$/i);
  if (!match) return '用法：/grant <userId> <owner|admin|viewer>';
  const userId = match[1].replace(/^<@!?(\d+)>$/, '$1').trim();
  const level = match[2].toLowerCase() as PermissionLevel;
  if (!userId) return '用法：/grant <userId> <owner|admin|viewer>';
  const grant = await db.whitelist.upsertGrant({
    ownerUserId: scope.ownerUserId,
    platform: scope.platform,
    channelConfigId: scope.channelConfigId,
    chatId: scope.chatId,
    userId,
    userName: userId,
    level,
    source: 'bot',
    enabled: true,
    verifiedAt: Math.floor(Date.now() / 1000),
  });
  return '✅ 已授权 ' + userId + ' 为 ' + level + '（#' + grant.id + '）';
}

export async function cmdRevokeCore(db: ChatDatabase, scope: CommandScope, arg: string): Promise<string> {
  const denied = requireOwner(scope);
  if (denied) return denied;
  const userId = arg.trim().replace(/^<@!?(\d+)>$/, '$1');
  if (!userId) return '用法：/revoke <userId>';
  const grants = await db.whitelist.listGrants({
    ownerUserId: scope.ownerUserId,
    platform: scope.platform,
    channelConfigId: scope.channelConfigId,
    chatId: scope.chatId,
  });
  const grant = grants.find((row) => row.userId === userId);
  if (!grant) return '未找到本会话内用户 ' + userId + ' 的授权';
  await db.whitelist.updateGrant(grant.id, { enabled: false }, scope.ownerUserId);
  return '✅ 已撤销 ' + userId + ' 的授权';
}
