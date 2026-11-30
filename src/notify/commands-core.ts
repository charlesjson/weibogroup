import type { ChatDatabase } from '../db/index.js';
import type { RuleDestination, RuleWithDestinations } from '../db/repo/rules.js';
import type { PermissionLevel } from '../db/repo/whitelist.js';
import type { SupportedLocale } from '../i18n/locale.js';
import { serverText, type ServerTextKey } from '../i18n/server.js';
import { currentDayStartEpoch, formatZonedDateTime } from '../time.js';
import { canOwn, canRead, canWrite } from './auth.js';
import {
  isRuleMatchType,
  REGEX_KEYWORD_MAX_LENGTH,
  ruleKeywordsErrorCode,
  splitList,
} from './rule-intake.js';

export interface CommandScope {
  ownerUserId: string;
  platform: string;
  channelConfigId: number;
  chatId: string;
  userId: string;
  userName?: string;
  actorLevel?: PermissionLevel;
  timeZone?: string;
  locale?: SupportedLocale;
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
  return canRead(scope.actorLevel) ? undefined : text(scope, 'command.requireRead');
}

function requireWrite(scope: CommandScope): string | undefined {
  return canWrite(scope.actorLevel) ? undefined : text(scope, 'command.requireWrite');
}

function requireOwner(scope: CommandScope): string | undefined {
  return canOwn(scope.actorLevel) ? undefined : text(scope, 'command.requireOwner');
}

function requireSharedRuleOwner(scope: CommandScope, destinationCount: number): string | undefined {
  if (destinationCount <= 1 || canOwn(scope.actorLevel)) return undefined;
  return text(scope, 'command.sharedRule.ownerOnly');
}

function destinationForScope(
  rule: Pick<RuleWithDestinations, 'destinations'>,
  scope: CommandScope,
): RuleDestination | undefined {
  return rule.destinations.find(
    (destination) =>
      destination.channelConfigId === scope.channelConfigId && destination.targetChat === scope.chatId,
  );
}

function commandCreator(scope: CommandScope): string {
  return scope.platform === 'telegram' ? 'tg:' + scope.userId : scope.platform + ':' + scope.userId;
}

async function ensureCommandTarget(db: ChatDatabase, scope: CommandScope): Promise<{ id: number }> {
  return db.targets.upsertTarget({
    ownerUserId: scope.ownerUserId,
    platform: scope.platform,
    channelConfigId: scope.channelConfigId,
    chatId: scope.chatId,
    source: 'bot',
    enabled: true,
  });
}

function text(scope: CommandScope, key: ServerTextKey, params?: Record<string, unknown>): string {
  return serverText(scope.locale, key, params);
}

function listSeparator(scope: CommandScope): string {
  return scope.locale === 'en' ? ', ' : '、';
}

function display(scope: CommandScope, value: unknown): string {
  if (Array.isArray(value))
    return value.length ? value.join(listSeparator(scope)) : text(scope, 'common.empty');
  const rendered: string = String(value ?? '').trim();
  return rendered || text(scope, 'common.empty');
}

function compact(scope: CommandScope, value: unknown, max = 64): string {
  const rendered: string = display(scope, value).replace(/\s+/g, ' ');
  return rendered.length > max ? rendered.slice(0, max) + '…' : rendered;
}

function regexKeywordError(scope: CommandScope, keywords: string[], matchType: string): string | undefined {
  const code: 'regexTooLong' | undefined = ruleKeywordsErrorCode(keywords, matchType);
  return code === 'regexTooLong'
    ? text(scope, 'command.setRule.regexTooLong', { max: REGEX_KEYWORD_MAX_LENGTH })
    : undefined;
}

function matchTypeLabel(scope: CommandScope, matchType: string): string {
  const key: Record<string, ServerTextKey> = {
    contains: 'command.match.contains',
    exact: 'command.match.exact',
    regex: 'command.match.regex',
  };
  return key[matchType] ? text(scope, key[matchType]) : matchType;
}

function permissionLabel(scope: CommandScope, level: string): string {
  const key: Record<string, ServerTextKey> = {
    viewer: 'command.level.viewer',
    admin: 'command.level.admin',
    owner: 'command.level.owner',
  };
  return key[level] ? text(scope, key[level]) : level;
}

function pushStatusLabel(scope: CommandScope, status: string): string {
  const key: Record<string, ServerTextKey> = {
    sent: 'command.recent.sent',
    failed: 'command.recent.failed',
    dead: 'command.recent.dead',
    queued: 'command.recent.queued',
    sending: 'command.recent.sending',
    cancelled: 'command.recent.cancelled',
  };
  return key[status] ? text(scope, key[status]) : status;
}

function fieldLabel(scope: CommandScope, field: string): string {
  const key: Record<string, ServerTextKey> = {
    name: 'command.field.name',
    keywords: 'command.field.keywords',
    matchtype: 'command.field.matchType',
    accounts: 'command.field.accounts',
    groups: 'command.field.groups',
    senders: 'command.field.senders',
    sendernames: 'command.field.senderNames',
    template: 'command.field.template',
  };
  return key[field] ? text(scope, key[field]) : field;
}

export async function cmdHelpCore(scope: CommandScope): Promise<string> {
  const lines: string[] = [
    text(scope, 'command.help.managed'),
    text(scope, 'command.help.start'),
    text(scope, 'command.help.bind'),
    text(scope, 'command.help.status'),
  ];
  if (canRead(scope.actorLevel))
    lines.push(
      text(scope, 'command.help.rules'),
      text(scope, 'command.help.stats'),
      text(scope, 'command.help.recent'),
      text(scope, 'command.help.groups'),
      text(scope, 'command.help.useGroup'),
      text(scope, 'command.help.ask'),
      text(scope, 'command.help.daily'),
      text(scope, 'command.help.prompts'),
    );
  if (canWrite(scope.actorLevel))
    lines.push(
      text(scope, 'command.help.addRule'),
      text(scope, 'command.help.watchUser'),
      text(scope, 'command.help.setRule'),
      text(scope, 'command.help.toggleRule'),
      text(scope, 'command.help.usePrompt'),
    );
  if (canOwn(scope.actorLevel))
    lines.push(
      text(scope, 'command.help.deleteRule'),
      text(scope, 'command.help.grant'),
      text(scope, 'command.help.revoke'),
    );
  return lines.join('\n');
}

export async function cmdStatusCore(db: ChatDatabase, scope: CommandScope): Promise<string> {
  const rules: RuleWithDestinations[] = await db.rules.listRulesForChat(scope);
  const enabled: number = rules.filter((rule) => rule.enabled === 1).length;
  const todayStart: number = currentDayStartEpoch(scope.timeZone);
  const pushes: number = await db.rules.countTodayPushesForChat({ ...scope, todayStart });
  return [
    text(scope, 'command.status.title'),
    text(scope, 'command.status.rules', { enabled, total: rules.length }),
    text(scope, 'command.status.pushes', { count: pushes }),
  ].join('\n');
}

export async function cmdRulesCore(db: ChatDatabase, scope: CommandScope): Promise<CommandKeyboard> {
  const denied: string | undefined = requireRead(scope);
  if (denied) return { text: denied, buttons: [] };
  const rules: RuleWithDestinations[] = await db.rules.listRulesForChat(scope);
  if (rules.length === 0) return { text: text(scope, 'command.rules.empty'), buttons: [] };
  return {
    text: [
      text(scope, 'command.rules.title'),
      ...rules.map(
        (rule) =>
          '#' +
          rule.id +
          ' ' +
          (rule.enabled ? '✅' : '🔇') +
          ' ' +
          (rule.name || display(scope, rule.keywords)),
      ),
    ].join('\n'),
    buttons: rules.map((rule) => [
      {
        text:
          '#' +
          rule.id +
          ' ' +
          (rule.name || text(scope, 'command.rules.unnamed')) +
          ' ' +
          (rule.enabled ? '✅' : '🔇'),
        data: 'sr:' + rule.id,
      },
    ]),
  };
}

export async function cmdRuleCardCore(
  db: ChatDatabase,
  scope: CommandScope,
  ruleId: number,
): Promise<CommandKeyboard> {
  const denied: string | undefined = requireRead(scope);
  if (denied) return { text: denied, buttons: [] };
  const rule: RuleWithDestinations | undefined = await db.rules.getRuleForChat({ ...scope, ruleId });
  if (!rule) return { text: text(scope, 'command.rule.notFound', { id: ruleId }), buttons: [] };
  const destination: RuleDestination | undefined = destinationForScope(rule, scope);
  return {
    text: [
      '📮 #' + rule.id + ' ' + text(scope, rule.enabled ? 'command.rule.enabled' : 'command.rule.muted'),
      text(scope, 'command.rule.name', { value: display(scope, rule.name) }),
      text(scope, 'command.rule.keywords', { value: compact(scope, rule.keywords) }),
      text(scope, 'command.rule.match', { value: matchTypeLabel(scope, rule.matchType) }),
      text(scope, 'command.rule.accounts', { value: compact(scope, rule.sourceAccounts) }),
      text(scope, 'command.rule.groups', { value: compact(scope, rule.sourceGroups) }),
      text(scope, 'command.rule.senderUids', { value: compact(scope, rule.sourceSenderUids) }),
      text(scope, 'command.rule.senderNames', { value: compact(scope, rule.sourceSenderNames) }),
      text(scope, 'command.rule.destinations', { count: rule.destinations.length }),
      text(scope, 'command.rule.template', { value: compact(scope, destination?.template) }),
    ].join('\n'),
    buttons: [
      [
        {
          text: text(scope, rule.enabled ? 'command.rule.actionMute' : 'command.rule.actionUnmute'),
          data: 'sr:' + rule.id + ':' + (rule.enabled ? 'mute' : 'unmute'),
        },
      ],
      [
        { text: text(scope, 'command.rule.editKeywords'), data: 'sr:' + rule.id + ':keywords' },
        { text: text(scope, 'command.rule.editMatchType'), data: 'sr:' + rule.id + ':matchtype' },
        { text: text(scope, 'command.rule.editName'), data: 'sr:' + rule.id + ':name' },
      ],
      [
        { text: text(scope, 'command.rule.editAccounts'), data: 'sr:' + rule.id + ':accounts' },
        { text: text(scope, 'command.rule.editGroups'), data: 'sr:' + rule.id + ':groups' },
        { text: text(scope, 'command.rule.editTemplate'), data: 'sr:' + rule.id + ':template' },
      ],
    ],
  };
}

export async function cmdAddRuleCore(db: ChatDatabase, scope: CommandScope, arg: string): Promise<string> {
  const denied: string | undefined = requireWrite(scope);
  if (denied) return denied;
  const keywords: string[] = splitList(arg);
  if (keywords.length === 0) return text(scope, 'command.addRule.usage');
  const target: Awaited<ReturnType<typeof ensureCommandTarget>> = await ensureCommandTarget(db, scope);
  const rule: Awaited<ReturnType<typeof db.rules.createRule>> = await db.rules.createRule({
    ownerUserId: scope.ownerUserId,
    platform: scope.platform,
    channelConfigId: scope.channelConfigId,
    targetId: target.id,
    name: keywords.join(listSeparator(scope)),
    keywords,
    matchType: 'contains',
    createdBy: commandCreator(scope),
  });
  return text(scope, 'command.addRule.success', {
    id: rule.id,
    keywords: keywords.join(listSeparator(scope)),
  });
}

/** Create a sender-only rule, or a sender AND keyword rule, for this chat. */
export async function cmdAddSenderRuleCore(
  db: ChatDatabase,
  scope: CommandScope,
  arg: string,
): Promise<string> {
  const denied: string | undefined = requireWrite(scope);
  if (denied) return denied;
  const match: RegExpMatchArray | null = arg.trim().match(/^(\d+)(?:\s+([\s\S]+))?$/);
  if (!match) return text(scope, 'command.watchUser.usage');
  const senderUid: string = match[1];
  const keywords: string[] = splitList(match[2] || '');
  const target: Awaited<ReturnType<typeof ensureCommandTarget>> = await ensureCommandTarget(db, scope);
  const rule: Awaited<ReturnType<typeof db.rules.createRule>> = await db.rules.createRule({
    ownerUserId: scope.ownerUserId,
    platform: scope.platform,
    channelConfigId: scope.channelConfigId,
    targetId: target.id,
    name: keywords.length > 0 ? senderUid + ' · ' + keywords.join(listSeparator(scope)) : senderUid,
    keywords,
    sourceSenderUids: [senderUid],
    matchType: 'contains',
    createdBy: commandCreator(scope),
  });
  return text(scope, 'command.watchUser.success', {
    id: rule.id,
    uid: senderUid,
    keywords: keywords.length > 0 ? ' · ' + keywords.join(listSeparator(scope)) : '',
  });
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
  const denied: string | undefined = requireWrite(scope);
  if (denied) return denied;
  const match: RegExpMatchArray | null = arg.match(/^\s*(\d+)\s+(\S+)(?:\s+([\s\S]+))?\s*$/);
  const usage: string = text(scope, 'command.setRule.usage', { fields: Object.keys(FIELD_MAP).join(' / ') });
  if (!match) return usage;
  const ruleId: number = Number(match[1]);
  const field = match[2].toLowerCase() as FieldName;
  if (!FIELD_MAP[field]) return text(scope, 'command.setRule.unknownField', { field: match[2], usage });
  if (match[3] == null || !match[3].trim()) return usage;
  const raw: string = match[3].trim();
  const value: string = raw === '-' ? '' : raw;
  const rule: RuleWithDestinations | undefined = await db.rules.getRuleForChat({ ...scope, ruleId });
  if (!rule) return text(scope, 'command.rule.notFound', { id: ruleId });
  const column:
    | 'name'
    | 'template'
    | 'keywords'
    | 'matchType'
    | 'sourceAccounts'
    | 'sourceGroups'
    | 'sourceSenderUids'
    | 'sourceSenderNames' = FIELD_MAP[field];
  const sharedDenied: string | undefined =
    column === 'template' ? undefined : requireSharedRuleOwner(scope, rule.destinations.length);
  if (sharedDenied) return sharedDenied;

  const patch: Record<string, unknown> = {};
  const currentDestination: RuleDestination | undefined = destinationForScope(rule, scope);
  const previous: unknown =
    column === 'template'
      ? currentDestination?.template
      : (rule as unknown as Record<string, unknown>)[column];
  if (
    column === 'keywords' ||
    column === 'sourceAccounts' ||
    column === 'sourceGroups' ||
    column === 'sourceSenderUids' ||
    column === 'sourceSenderNames'
  ) {
    patch[column] = splitList(value);
    if (column === 'keywords') {
      const error: string | undefined = regexKeywordError(scope, patch[column] as string[], rule.matchType);
      if (error) return error;
    }
  } else if (column === 'matchType') {
    if (!isRuleMatchType(value)) return text(scope, 'command.setRule.invalidMatchType');
    const error: string | undefined = regexKeywordError(scope, rule.keywords, value);
    if (error) return error;
    patch[column] = value;
  } else {
    patch[column] = value;
  }
  if (column === 'template') {
    patch.destinations = rule.destinations.map((destination) => ({
      targetId: destination.targetId,
      template: destination.id === currentDestination?.id ? value : destination.template,
      pushStrategy: destination.pushStrategy,
      enabled: destination.enabled === 1,
    }));
    delete patch.template;
  }
  await db.rules.updateRule(ruleId, patch, scope.ownerUserId);
  return [
    text(scope, 'command.setRule.updated', { id: ruleId, field: fieldLabel(scope, field) }),
    text(scope, 'command.setRule.oldValue', { value: display(scope, previous) }),
    text(scope, 'command.setRule.newValue', { value: display(scope, value) }),
  ].join('\n');
}

export async function cmdSetRuleMutedCore(
  db: ChatDatabase,
  scope: CommandScope,
  arg: string,
  muted: boolean,
): Promise<string> {
  const denied: string | undefined = requireWrite(scope);
  if (denied) return denied;
  const ruleId: number = Number(arg.trim());
  if (!Number.isInteger(ruleId) || ruleId <= 0)
    return text(scope, 'command.toggle.usage', { command: muted ? 'mute' : 'unmute' });
  const rule: RuleWithDestinations | undefined = await db.rules.getRuleForChat({ ...scope, ruleId });
  if (!rule) return text(scope, 'command.rule.notFound', { id: ruleId });
  const sharedDenied: string | undefined = requireSharedRuleOwner(scope, rule.destinations.length);
  if (sharedDenied) return sharedDenied;
  await db.rules.updateRule(ruleId, { enabled: !muted }, scope.ownerUserId);
  return text(scope, muted ? 'command.toggle.muted' : 'command.toggle.unmuted', { id: ruleId });
}

export async function cmdDelRuleCore(db: ChatDatabase, scope: CommandScope, arg: string): Promise<string> {
  const denied: string | undefined = requireOwner(scope);
  if (denied) return denied;
  const ruleId: number = Number(arg.trim());
  if (!Number.isInteger(ruleId) || ruleId <= 0) return text(scope, 'command.delete.usage');
  const rule: RuleWithDestinations | undefined = await db.rules.getRuleForChat({ ...scope, ruleId });
  if (!rule) return text(scope, 'command.rule.notFound', { id: ruleId });
  await db.rules.deleteRule(ruleId, scope.ownerUserId);
  return text(scope, 'command.delete.success', { id: ruleId });
}

export async function cmdStatsCore(db: ChatDatabase, scope: CommandScope, arg = ''): Promise<string> {
  const denied: string | undefined = requireRead(scope);
  if (denied) return denied;
  const days: number = Math.min(30, Math.max(1, Number(arg.match(/\d+/)?.[0] || '7')));
  const since: number = Math.floor(Date.now() / 1000) - days * 24 * 60 * 60;
  const rows: RuleWithDestinations[] = await db.rules.listRulesForChat(scope);
  const pushes: Awaited<ReturnType<typeof db.rules.listRecentPushJobs>> = (
    await db.rules.listRecentPushJobs({
      ownerUserId: scope.ownerUserId,
      platform: scope.platform,
      channelConfigId: scope.channelConfigId,
      limit: 500,
    })
  ).filter((job) => job.targetChat === scope.chatId && job.createdAt >= since);
  const sent: number = pushes.filter((job) => job.status === 'sent').length;
  const failed: number = pushes.filter((job) => job.status === 'failed' || job.status === 'dead').length;
  const hits: number = rows.reduce((sum, row) => sum + Number(row.hitCount || 0), 0);
  return [
    text(scope, 'command.stats.title', { days }),
    text(scope, 'command.stats.rules', { count: rows.length }),
    text(scope, 'command.stats.hits', { count: hits }),
    text(scope, 'command.stats.pushes', { total: pushes.length, sent, failed }),
  ].join('\n');
}

export async function cmdRecentCore(db: ChatDatabase, scope: CommandScope, arg: string): Promise<string> {
  const denied: string | undefined = requireRead(scope);
  if (denied) return denied;
  const limit: number = Math.min(10, Math.max(1, Number(arg.trim() || '5')));
  const rows: Awaited<ReturnType<typeof db.rules.listRecentPushJobs>> = (
    await db.rules.listRecentPushJobs({
      ownerUserId: scope.ownerUserId,
      platform: scope.platform,
      channelConfigId: scope.channelConfigId,
      limit: 50,
    })
  )
    .filter((row) => row.targetChat === scope.chatId)
    .slice(0, limit);
  if (rows.length === 0) return text(scope, 'command.recent.empty');
  return [
    text(scope, 'command.recent.title'),
    ...rows.map(
      (row) =>
        '#' +
        row.id +
        ' ' +
        pushStatusLabel(scope, row.status) +
        ' ' +
        formatZonedDateTime(row.createdAt, scope.timeZone),
    ),
  ].join('\n');
}

export async function cmdGrantCore(db: ChatDatabase, scope: CommandScope, arg: string): Promise<string> {
  const denied: string | undefined = requireOwner(scope);
  if (denied) return denied;
  const match: RegExpMatchArray | null = arg.trim().match(/^(\S+)\s+(owner|admin|viewer)$/i);
  if (!match) return text(scope, 'command.grant.usage');
  const userId: string = match[1].replace(/^<@!?(\d+)>$/, '$1').trim();
  const level = match[2].toLowerCase() as PermissionLevel;
  if (!userId) return text(scope, 'command.grant.usage');
  const grant: Awaited<ReturnType<typeof db.whitelist.upsertGrant>> = await db.whitelist.upsertGrant({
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
  return text(scope, 'command.grant.success', { userId, level: permissionLabel(scope, level), id: grant.id });
}

export async function cmdRevokeCore(db: ChatDatabase, scope: CommandScope, arg: string): Promise<string> {
  const denied: string | undefined = requireOwner(scope);
  if (denied) return denied;
  const userId: string = arg.trim().replace(/^<@!?(\d+)>$/, '$1');
  if (!userId) return text(scope, 'command.revoke.usage');
  const grants: Awaited<ReturnType<typeof db.whitelist.listGrants>> = await db.whitelist.listGrants({
    ownerUserId: scope.ownerUserId,
    platform: scope.platform,
    channelConfigId: scope.channelConfigId,
    chatId: scope.chatId,
  });
  const grant: (typeof grants)[number] | undefined = grants.find((row) => row.userId === userId);
  if (!grant) return text(scope, 'command.revoke.notFound', { userId });
  await db.whitelist.updateGrant(grant.id, { enabled: false }, scope.ownerUserId);
  return text(scope, 'command.revoke.success', { userId });
}
