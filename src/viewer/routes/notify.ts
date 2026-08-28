import type { FastifyInstance, FastifyReply } from 'fastify';
import { registerContractRoute } from '../contracts/common.js';
import type { TargetPatch } from '../../db/repo/targets.js';
import { RuleSourceAccountScopeError, RuleTargetScopeError } from '../../db/repo/rules.js';
import { isPermissionLevel, type GrantPatch } from '../../db/repo/whitelist.js';
import { issueAuthCode, maskAuthCode } from '../../notify/auth.js';
import { buildOverview, successRate } from '../../notify/stats.js';
import type { IngestSource } from '../../notify/ingest-sources.js';
import {
  normalizeRuleDraft,
  normalizeRuleDestinations,
  parseRuleDraft,
  parseRulePatch,
  splitList,
  type RuleDestinationDraft,
  type RuleMatchType,
} from '../../notify/rule-intake.js';
import { resolveTargets } from '../../services/telegram/targets.js';
import { fetchTelegramChatMetadata, validateTelegramBotToken } from '../../services/telegram-notifier.js';
import { toProxyConfig } from '../../services/telegram/proxy.js';
import { DiscordProvider } from '../../services/discord/provider.js';
import { resolveDiscordTargets } from '../../services/discord/targets.js';
import type { ViewerContext } from '../context.js';
import { requirePrincipal } from '../user-auth.js';
import { isWorkerHeartbeatOnline } from '../services/crawler-health.js';
import {
  batchRulesContract,
  createAuthCodeContract,
  createChannelContract,
  createRuleContract,
  createTargetContract,
  createWhitelistGrantContract,
  deleteAuthCodeContract,
  deleteChannelContract,
  deleteRuleContract,
  deleteTargetContract,
  deleteWhitelistGrantContract,
  getNotifyOverviewContract,
  getNotifyStatsByChatContract,
  getNotifyStatsByKeywordContract,
  getNotifyStatsByRuleContract,
  getWhitelistOverviewContract,
  importRulesContract,
  listActivityLogsContract,
  listAuthCodesContract,
  listChannelsContract,
  listPushJobsContract,
  listRuleHitsContract,
  listRulesContract,
  listTargetsContract,
  listWhitelistContract,
  parseTargetsContract,
  testChannelContract,
  updateChannelContract,
  updateRuleContract,
  updateTargetContract,
  updateWhitelistGrantContract,
  type ActivityLogListQuery,
  type AuthCodeBody,
  type BooleanQueryValue,
  type ChannelBody,
  type ChannelListQuery,
  type ChannelParams,
  type ChannelPatchBody,
  type ChannelTestParams,
  type GrantBody,
  type GrantPatchBody,
  type NotifyStatsQuery,
  type NumericIdParams,
  type PushJobListQuery,
  type RuleBatchBody,
  type RuleHitsQuery,
  type RuleImportBody,
  type RuleImportRowInput,
  type RuleListQuery,
  type RuleWriteBody,
  type TargetBody,
  type TargetListQuery,
  type TargetParseBody,
  type TargetPatchBody,
  type WhitelistListQuery,
} from '../contracts/notify.js';

interface NotifyStatsFilters {
  ownerUserId?: string;
  from?: number;
  to?: number;
  platform?: string;
  channelConfigId?: number;
  chatId?: string;
}

interface RuleDestinationWriteFields {
  targetId?: number;
  targetIds?: number[];
  destinations?: RuleDestinationDraft[];
}

function notifyStatsFilters(query: NotifyStatsQuery, ownerUserId?: string): NotifyStatsFilters {
  return {
    ownerUserId,
    from: query.from,
    to: query.to,
    platform: query.platform,
    channelConfigId: query.channelId,
    chatId: query.chatId,
  };
}

function invalidNotifyStatsRange(query: NotifyStatsQuery): boolean {
  return query.from !== undefined && query.to !== undefined && query.from > query.to;
}

function boolQuery(value: BooleanQueryValue | undefined): boolean | undefined {
  if (value === undefined) return undefined;
  return value === '1' || value === 'true';
}

function ruleDestinationWriteFields(body: RuleWriteBody): RuleDestinationWriteFields {
  return {
    targetId: body.targetId === undefined ? undefined : Number(body.targetId),
    targetIds: body.targetIds?.map(Number),
    destinations: normalizeRuleDestinations(body.destinations),
  };
}

interface RuleImportValidation {
  index: number;
  ok: boolean;
  platform: string;
  channelConfigId: number;
  chatId: string;
  targetId?: number;
  name: string;
  keywords: string[];
  matchType: RuleMatchType;
  sourceAccounts: string[];
  sourceGroups: string[];
  sourceSenderUids: string[];
  sourceSenderNames: string[];
  ingestSources: IngestSource[];
  template: string;
  pushStrategy: Record<string, unknown>;
  enabled: boolean;
  error?: string;
}

async function validateImportRows(
  context: ViewerContext,
  rows: RuleImportRowInput[],
  ownerUserId: string,
): Promise<RuleImportValidation[]> {
  const results: RuleImportValidation[] = [];
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index] || {};
    const platform = String(row.platform || 'telegram');
    const channelConfigId = Number(row.channelConfigId ?? row.channelId ?? 0);
    const requestedTargetId = Number(row.targetId ?? 0);
    const chatId = String(row.chatId || '').trim();
    // Field validation is the intake module's job; this function only owns row
    // addressing (platform / channel / target resolution). Invalid rows still
    // render a lenient draft so the preview table has values to show.
    const parsed = parseRuleDraft(row as Record<string, unknown>, { requireKeywords: true });
    const draft = parsed.ok ? parsed.value : normalizeRuleDraft(row as Record<string, unknown>);
    const result: RuleImportValidation = {
      index,
      ok: false,
      platform,
      channelConfigId,
      chatId,
      targetId: requestedTargetId > 0 ? requestedTargetId : undefined,
      name: draft.name,
      keywords: draft.keywords,
      matchType: draft.matchType,
      sourceAccounts: draft.sourceAccounts,
      sourceGroups: draft.sourceGroups,
      sourceSenderUids: draft.sourceSenderUids,
      sourceSenderNames: draft.sourceSenderNames,
      ingestSources: draft.ingestSources,
      template: draft.template,
      pushStrategy: draft.pushStrategy,
      enabled: draft.enabled,
      error: undefined as string | undefined,
    };
    if (!['telegram', 'discord'].includes(platform)) result.error = '不支持的平台';
    else if (!Number.isInteger(channelConfigId) || channelConfigId <= 0) result.error = '缺少 channelConfigId';
    else if (!requestedTargetId && !chatId) result.error = '缺少 targetId 或 chatId';
    else if (!parsed.ok) result.error = parsed.error;
    if (!result.error && result.targetId) {
      const target = await context.db.targets.getTarget(result.targetId, ownerUserId);
      if (!target || target.platform !== platform || target.channelConfigId !== channelConfigId) {
        result.error = '推送目标不属于指定的平台和渠道';
      }
    }
    if (!result.error && !result.targetId) {
      const targets = await context.db.targets.listTargets({ ownerUserId, platform, channelConfigId, q: chatId });
      const target = targets.find((entry) => entry.chatId === chatId);
      if (!target) result.error = '未找到匹配的推送目标';
      else result.targetId = target.id;
    }
    result.ok = !result.error;
    results.push(result);
  }
  return results;
}

async function hasOwnedChannel(
  context: ViewerContext,
  ownerUserId: string,
  platform: string,
  channelConfigId: number,
): Promise<boolean> {
  if (platform === 'telegram') {
    return Boolean(await context.db.telegram.getTelegramBotById(channelConfigId, ownerUserId));
  }
  if (platform === 'discord') {
    return Boolean(await context.db.discord.getDiscordConfigById(channelConfigId, ownerUserId));
  }
  return false;
}

function maskSecret(value: string): string {
  if (!value) return '';
  if (value.length <= 12) return value.slice(0, 2) + '...' + value.slice(-2);
  return value.slice(0, 8) + '...' + value.slice(-4);
}

async function runRuleWrite<T>(
  reply: FastifyReply,
  action: () => Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false; response: FastifyReply }> {
  try {
    return { ok: true, value: await action() };
  } catch (error) {
    if (error instanceof RuleTargetScopeError) {
      return {
        ok: false,
        response: reply.code(400).send({ ok: false, error: '推送目标不属于指定的平台和渠道' }),
      };
    }
    if (error instanceof RuleSourceAccountScopeError) {
      return {
        ok: false,
        response: reply.code(400).send({ ok: false, error: '来源微博账户不属于当前用户' }),
      };
    }
    throw error;
  }
}

export function registerNotifyRoutes(app: FastifyInstance, context: ViewerContext): void {
  registerContractRoute<{ Querystring: ChannelListQuery }>(app, listChannelsContract, {}, async (request, reply) => {
    const platform = request.query.platform ?? 'telegram';
    const ownerUserId = requirePrincipal(request).userId;
    if (platform === 'discord') {
      const configs = await context.db.discord.listDiscordConfigs(ownerUserId);
      return {
        channels: configs.map((c) => ({
          id: c.id,
          platform: 'discord',
          label: c.label,
          botToken: maskSecret(c.botToken),
          applicationId: c.applicationId,
          enabled: c.enabled,
          proxyType: c.proxyType,
          proxyHost: c.proxyHost,
          proxyPort: c.proxyPort,
          proxyUsername: c.proxyUsername,
          apiBase: c.apiBase,
          defaultTarget: c.defaultTarget,
          remarks: c.remarks,
          locale: c.locale,
          createdAt: c.createdAt,
          updatedAt: c.updatedAt,
        })),
      };
    }
    if (platform !== 'telegram') return { channels: [] };
    const [bots, now] = await Promise.all([
      context.db.telegram.listTelegramBots(ownerUserId),
      context.db.groups.currentEpoch(),
    ]);
    const channels = await Promise.all(bots.map(async (b) => {
      const heartbeat = await context.db.heartbeats.getHeartbeat(`telegram-bot:${b.id}`);
      const pollingStatus = b.enabled === 1
        && heartbeat
        && heartbeat.owner === b.ownerUserId
        && isWorkerHeartbeatOnline(heartbeat.lastBeatAt, now)
        ? {
          sessionStatus: heartbeat.sessionStatus,
          breakerState: heartbeat.breakerState,
          lastPollOkAt: heartbeat.lastPollOkAt ?? null,
          counters: heartbeat.countersJson ?? null,
        }
        : null;
      return {
        id: b.id,
        platform: 'telegram',
        label: b.label,
        botToken: maskSecret(b.botToken),
        enabled: b.enabled,
        proxyType: b.proxyType,
        proxyHost: b.proxyHost,
        proxyPort: b.proxyPort,
        proxyUsername: b.proxyUsername,
        apiRoot: b.apiRoot,
        defaultTarget: b.defaultTarget,
        remarks: b.remarks,
        locale: b.locale,
        createdAt: b.createdAt,
        updatedAt: b.updatedAt,
        pollingStatus,
      };
    }));
    return {
      channels,
    };
  });

  registerContractRoute<{ Body: ChannelBody }>(app, createChannelContract, {}, async (request, reply) => {
    const body = request.body;
    const ownerUserId = requirePrincipal(request).userId;
    const platform = body.platform ?? 'telegram';
    if (platform === 'discord') {
      const result = await context.db.discord.upsertDiscordConfig({
        ownerUserId,
        label: body.label || 'Discord',
        botToken: body.botToken || '',
        applicationId: body.applicationId || '',
        enabled: body.enabled ?? true,
        proxyType: body.proxyType,
        proxyHost: body.proxyHost,
        proxyPort: body.proxyPort,
        proxyUsername: body.proxyUsername,
        proxyPassword: body.proxyPassword,
        apiBase: body.apiBase,
        defaultTarget: body.defaultTarget,
        remarks: body.remarks,
        locale: body.locale,
      });
      if (!result) return { ok: false, error: '渠道创建失败' };
      await context.db.activity.log({ ownerUserId, kind: 'config', platform: 'discord', channelConfigId: result.id, action: 'channel.create' });
      return { ok: true, id: result.id };
    }
    if (platform !== 'telegram') return { ok: false, error: '不支持的平台' };
    const result = await context.db.telegram.upsertTelegramBot({
      ownerUserId,
      label: body.label || 'Bot',
      botToken: body.botToken || '',
      enabled: body.enabled ?? true,
      proxyType: body.proxyType,
      proxyHost: body.proxyHost,
      proxyPort: body.proxyPort,
      proxyUsername: body.proxyUsername,
      proxyPassword: body.proxyPassword,
      apiRoot: body.apiRoot,
      defaultTarget: body.defaultTarget,
      remarks: body.remarks,
      locale: body.locale,
    });
    if (!result) return { ok: false, error: '渠道创建失败' };
    await context.db.activity.log({ ownerUserId, kind: 'config', platform: 'telegram', channelConfigId: result.id, action: 'channel.create' });
    return { ok: true, id: result.id };
  });

  registerContractRoute<{ Params: ChannelParams; Body: ChannelPatchBody }>(app, updateChannelContract, {}, async (request, reply) => {
    const params = request.params;
    const body = request.body;
    const id = Number.parseInt(params.id, 10);
    const ownerUserId = requirePrincipal(request).userId;
    if (params.platform === 'discord') {
      const updated = await context.db.discord.upsertDiscordConfig({
        id,
        ownerUserId,
        label: body.label,
        botToken: body.botToken,
        applicationId: body.applicationId,
        enabled: body.enabled,
        proxyType: body.proxyType,
        proxyHost: body.proxyHost,
        proxyPort: body.proxyPort,
        proxyUsername: body.proxyUsername,
        proxyPassword: body.proxyPassword,
        apiBase: body.apiBase,
        defaultTarget: body.defaultTarget,
        remarks: body.remarks,
        locale: body.locale,
      });
      if (!updated) return reply.code(404).send({ code: 'CHANNEL_NOT_FOUND', error: 'Discord 配置不存在' });
      if (body.enabled === false) await context.db.rules.cancelPushJobs('discord', id, ownerUserId);
      await context.db.activity.log({ ownerUserId, kind: 'config', platform: 'discord', channelConfigId: id, action: 'channel.update' });
      return { ok: true };
    }
    if (params.platform !== 'telegram') return { ok: false, error: '不支持的平台' };
    const updated = await context.db.telegram.upsertTelegramBot({
      id,
      ownerUserId,
      label: body.label,
      botToken: body.botToken,
      enabled: body.enabled,
      proxyType: body.proxyType,
      proxyHost: body.proxyHost,
      proxyPort: body.proxyPort,
      proxyUsername: body.proxyUsername,
      proxyPassword: body.proxyPassword,
      apiRoot: body.apiRoot,
      defaultTarget: body.defaultTarget,
      remarks: body.remarks,
      locale: body.locale,
    });
    if (!updated) return reply.code(404).send({ code: 'CHANNEL_NOT_FOUND', error: 'Telegram 配置不存在' });
    if (body.enabled === false) await context.db.rules.cancelPushJobs('telegram', id, ownerUserId);
    await context.db.activity.log({ ownerUserId, kind: 'config', platform: 'telegram', channelConfigId: id, action: 'channel.update' });
    return { ok: true };
  });

  registerContractRoute<{ Params: ChannelParams }>(app, deleteChannelContract, {}, async (request, reply) => {
    const params = request.params;
    const ownerUserId = requirePrincipal(request).userId;
    const deleted = params.platform === 'telegram'
      ? await context.db.telegram.deleteTelegramBot(Number(params.id), ownerUserId)
      : await context.db.discord.deleteDiscordConfig(Number(params.id), ownerUserId);
    if (!deleted) return reply.code(404).send({ code: 'CHANNEL_NOT_FOUND', error: '渠道不存在' });
    return { ok: true };
  });

  registerContractRoute<{ Params: ChannelTestParams }>(app, testChannelContract, {}, async (request, reply) => {
    const params = request.params;
    const ownerUserId = requirePrincipal(request).userId;
    if (params.platform === 'discord') {
      const config = await context.db.discord.getDiscordConfigById(Number(params.id), ownerUserId);
      if (!config) return reply.code(404).send({ error: 'Discord 配置不存在' });
      const provider = new DiscordProvider(context.db, {
        id: config.id,
        ownerUserId,
        label: config.label,
        botToken: config.botToken,
        applicationId: config.applicationId,
        proxy: toProxyConfig(config.proxyType, config.proxyHost, config.proxyPort, config.proxyUsername, config.proxyPassword),
        apiBase: config.apiBase,
        defaultTarget: config.defaultTarget,
        timeZone: context.config.timezone,
        locale: config.locale,
      });
      const result = await provider.validateCredentials();
      return result.ok ? { ok: true } : { ok: false, reason: 'network', error: result.error };
    }
    if (params.platform !== 'telegram') return reply.code(400).send({ error: 'Phase 1 仅支持 Telegram' });
    const bot = await context.db.telegram.getTelegramBotById(Number(params.id), ownerUserId);
    if (!bot) return reply.code(404).send({ error: 'Bot 不存在' });
    const proxy = toProxyConfig(bot.proxyType, bot.proxyHost, bot.proxyPort, bot.proxyUsername, bot.proxyPassword);
    const result = await validateTelegramBotToken(bot.botToken, proxy, bot.apiRoot || undefined);
    if (result.ok) return { ok: true, botUsername: result.botUsername, botName: result.botName };
    return { ok: false, reason: result.reason, error: result.error };
  });

  registerContractRoute<{ Querystring: TargetListQuery }>(app, listTargetsContract, {}, async (request, reply) => {
    const query = request.query;
    return { targets: await context.db.targets.listTargets({
      ownerUserId: requirePrincipal(request).userId,
      platform: query.platform,
      channelConfigId: query.channelId,
      enabled: boolQuery(query.enabled),
      q: query.q,
    }) };
  });

  registerContractRoute<{ Body: TargetBody }>(app, createTargetContract, {}, async (request, reply) => {
    const body = request.body;
    const channelConfigId = body.channelConfigId ?? body.channelId!;
    const platform = body.platform ?? 'telegram';
    const ownerUserId = requirePrincipal(request).userId;
    if (!await hasOwnedChannel(context, ownerUserId, platform, channelConfigId)) {
      return reply.code(404).send({ ok: false, error: '渠道不存在' });
    }
    let resolvedMetadata: { chatType: string; displayName: string; username: string } | undefined;
    if (platform === 'telegram' && (!body.chatType || !body.displayName)) {
      const bot = await context.db.telegram.getTelegramBotById(channelConfigId, ownerUserId);
      if (bot) {
        resolvedMetadata = await fetchTelegramChatMetadata(
          bot.botToken,
          body.chatId!,
          toProxyConfig(bot.proxyType, bot.proxyHost, bot.proxyPort, bot.proxyUsername, bot.proxyPassword),
          bot.apiRoot || undefined,
        ).catch(() => undefined);
      }
    }
    const result = await context.db.targets.upsertTarget({
      ownerUserId,
      platform,
      channelConfigId,
      chatId: body.chatId!,
      chatType: body.chatType || resolvedMetadata?.chatType,
      displayName: body.displayName || resolvedMetadata?.displayName,
      username: body.username || resolvedMetadata?.username,
      source: body.source ?? 'manual',
      enabled: body.enabled ?? true,
    });
    await context.db.activity.log({ ownerUserId, kind: 'config', platform, channelConfigId, chatId: body.chatId!, action: 'target.upsert' });
    return { ok: true, id: result.id };
  });

  registerContractRoute<{ Params: NumericIdParams; Body: TargetPatchBody }>(app, updateTargetContract, {}, async (request, reply) => {
    const body = request.body;
    const patch: TargetPatch = {
      chatId: body.chatId,
      chatType: body.chatType,
      displayName: body.displayName,
      username: body.username,
      source: body.source,
      enabled: body.enabled,
    };
    const updated = await context.db.targets.updateTarget(
      Number.parseInt(request.params.id, 10), patch, requirePrincipal(request).userId,
    );
    if (!updated) return reply.code(404).send({ code: 'TARGET_NOT_FOUND', error: '推送目标不存在' });
    return { ok: true };
  });

  registerContractRoute<{ Params: NumericIdParams }>(app, deleteTargetContract, {}, async (request, reply) => {
    const deleted = await context.db.targets.deleteTarget(
      Number(request.params.id), requirePrincipal(request).userId,
    );
    if (!deleted) return reply.code(404).send({ code: 'TARGET_NOT_FOUND', error: '推送目标不存在' });
    return { ok: true };
  });

  registerContractRoute<{ Body: TargetParseBody }>(app, parseTargetsContract, {}, async (request) => {
    const body = request.body;
    if (String(body.platform || 'telegram') === 'discord') return resolveDiscordTargets(splitList(body.lines));
    const lines = splitList(body.lines);
    return resolveTargets(lines);
  });

  registerContractRoute<{ Querystring: WhitelistListQuery }>(app, listWhitelistContract, {}, async (request) => {
    const query = request.query;
    return { grants: await context.db.whitelist.listGrants({
      ownerUserId: requirePrincipal(request).userId,
      platform: query.platform,
      channelConfigId: query.channelId,
      chatId: query.chatId,
      level: query.level,
      enabled: boolQuery(query.enabled),
    }) };
  });

  registerContractRoute<{ Body: GrantBody }>(app, createWhitelistGrantContract, {}, async (request, reply) => {
    const body = request.body;
    if (body.level !== undefined && !isPermissionLevel(body.level)) {
      return reply.code(400).send({ ok: false, error: '无效的权限级别' });
    }
    const ownerUserId = requirePrincipal(request).userId;
    const platform = body.platform ?? 'telegram';
    const channelConfigId = body.channelConfigId ?? body.channelId!;
    if (!await hasOwnedChannel(context, ownerUserId, platform, channelConfigId)) {
      return reply.code(404).send({ ok: false, error: '渠道不存在' });
    }
    const result = await context.db.whitelist.upsertGrant({
      ownerUserId,
      platform,
      channelConfigId,
      chatId: body.chatId!,
      chatType: body.chatType,
      displayName: body.displayName,
      userId: body.userId ?? '',
      userName: body.userName ?? '',
      level: isPermissionLevel(body.level) ? body.level : undefined,
      source: 'backend',
      enabled: body.enabled ?? true,
      verifiedAt: Math.floor(Date.now() / 1000),
    });
    return { ok: true, id: result.id };
  });

  registerContractRoute<{ Params: NumericIdParams; Body: GrantPatchBody }>(app, updateWhitelistGrantContract, {}, async (request, reply) => {
    const body = request.body;
    if (body.level !== undefined && !isPermissionLevel(body.level)) {
      return reply.code(400).send({ ok: false, error: '无效的权限级别' });
    }
    const patch: GrantPatch = {
      level: isPermissionLevel(body.level) ? body.level : undefined,
      enabled: body.enabled,
      chatType: body.chatType,
      displayName: body.displayName,
      userName: body.userName,
    };
    const updated = await context.db.whitelist.updateGrant(
      Number.parseInt(request.params.id, 10), patch, requirePrincipal(request).userId,
    );
    if (!updated) return reply.code(404).send({ code: 'GRANT_NOT_FOUND', error: '白名单不存在' });
    return { ok: true };
  });

  registerContractRoute<{ Params: NumericIdParams }>(app, deleteWhitelistGrantContract, {}, async (request, reply) => {
    const deleted = await context.db.whitelist.deleteGrant(
      Number(request.params.id), requirePrincipal(request).userId,
    );
    if (!deleted) return reply.code(404).send({ code: 'GRANT_NOT_FOUND', error: '白名单不存在' });
    return { ok: true };
  });

  registerContractRoute<{ Params: NumericIdParams }>(app, getWhitelistOverviewContract, {}, async (request, reply) => {
    const ownerUserId = requirePrincipal(request).userId;
    const grant = await context.db.whitelist.getGrant(Number(request.params.id), ownerUserId);
    if (!grant) return reply.code(404).send({ error: '白名单不存在' });
    const rules = await context.db.rules.listRulesForChat({ ownerUserId, platform: grant.platform, channelConfigId: grant.channelConfigId, chatId: grant.chatId });
    const pushes = await context.db.rules.listRecentPushJobs({ ownerUserId, platform: grant.platform, channelConfigId: grant.channelConfigId, limit: 20 });
    const logs = await context.db.activity.list({ ownerUserId, chatId: grant.chatId, limit: 20 });
    return { grant, rules, pushes: pushes.filter((job) => job.targetChat === grant.chatId), logs };
  });

  registerContractRoute(app, listAuthCodesContract, {}, async (request) => {
    const codes = await context.db.whitelist.listAuthCodes(50, requirePrincipal(request).userId);
    return { codes: codes.map((code) => ({ ...code, code: maskAuthCode(code.code) })) };
  });

  registerContractRoute<{ Body: AuthCodeBody }>(app, createAuthCodeContract, {}, async (request, reply) => {
    const body = request.body;
    if (body.level !== undefined && !isPermissionLevel(body.level)) {
      return reply.code(400).send({ ok: false, error: '无效的权限级别' });
    }
    const ownerUserId = requirePrincipal(request).userId;
    const result = await issueAuthCode(context.db, {
      ownerUserId,
      level: isPermissionLevel(body.level) ? body.level : undefined,
      note: body.note !== undefined ? String(body.note) : '',
      maxUses: body.maxUses !== undefined ? Number(body.maxUses) : 1,
      expiresAt: body.expiresAt !== undefined ? Number(body.expiresAt) : undefined,
      createdBy: 'admin',
    });
    await context.db.activity.log({ ownerUserId, kind: 'auth', action: 'auth.code.create', detailJson: { level: result.level, authCodeId: result.id } });
    return { ok: true, ...result };
  });

  registerContractRoute<{ Params: NumericIdParams }>(app, deleteAuthCodeContract, {}, async (request, reply) => {
    const revoked = await context.db.whitelist.revokeAuthCode(
      Number(request.params.id), requirePrincipal(request).userId,
    );
    if (!revoked) return reply.code(404).send({ code: 'AUTH_CODE_NOT_FOUND', error: '授权码不存在' });
    return { ok: true };
  });

  registerContractRoute<{ Querystring: RuleListQuery }>(app, listRulesContract, {}, async (request) => {
    const query = request.query;
    return { rules: await context.db.rules.listRules({
      ownerUserId: requirePrincipal(request).userId,
      platform: query.platform,
      channelConfigId: query.channelId,
      targetId: query.targetId,
      enabled: boolQuery(query.enabled),
      q: query.q,
      limit: query.limit ?? 200,
    }) };
  });

  registerContractRoute<{ Body: RuleWriteBody }>(app, createRuleContract, {}, async (request, reply) => {
    const body = request.body;
    const parsed = parseRuleDraft(body);
    if (!parsed.ok) return reply.code(400).send({ ok: false, error: parsed.error });
    const ownerUserId = requirePrincipal(request).userId;
    const write = await runRuleWrite(reply, () => context.db.rules.createRule({
        ownerUserId,
        platform: String(body.platform || 'telegram'),
        channelConfigId: body.channelConfigId !== undefined || body.channelId !== undefined
          ? Number(body.channelConfigId ?? body.channelId)
          : undefined,
        ...ruleDestinationWriteFields(body),
        ...parsed.value,
        createdBy: 'admin',
      }));
    if (!write.ok) return write.response;
    return { ok: true, id: write.value.id };
  });

  registerContractRoute<{ Params: NumericIdParams; Body: RuleWriteBody }>(app, updateRuleContract, {}, async (request, reply) => {
    const body = request.body;
    const parsed = parseRulePatch(body);
    if (!parsed.ok) return reply.code(400).send({ ok: false, error: parsed.error });
    const write = await runRuleWrite(reply, () => context.db.rules.updateRule(
      Number(request.params.id),
      {
        ...ruleDestinationWriteFields(body),
        ...parsed.value,
      },
      requirePrincipal(request).userId,
    ));
    if (!write.ok) return write.response;
    if (!write.value) return reply.code(404).send({ code: 'RULE_NOT_FOUND', error: '监控规则不存在' });
    return { ok: true };
  });

  registerContractRoute<{ Params: NumericIdParams }>(app, deleteRuleContract, {}, async (request, reply) => {
    const deleted = await context.db.rules.deleteRule(
      Number(request.params.id), requirePrincipal(request).userId,
    );
    if (!deleted) return reply.code(404).send({ code: 'RULE_NOT_FOUND', error: '监控规则不存在' });
    return { ok: true };
  });

  registerContractRoute<{ Body: RuleBatchBody }>(app, batchRulesContract, {}, async (request) => {
    const body = request.body;
    const ownerUserId = requirePrincipal(request).userId;
    for (const id of body.ids || []) {
      if (body.action === 'delete') await context.db.rules.deleteRule(Number(id), ownerUserId);
      else if (body.action === 'enable') await context.db.rules.updateRule(Number(id), { enabled: true }, ownerUserId);
      else if (body.action === 'disable') await context.db.rules.updateRule(Number(id), { enabled: false }, ownerUserId);
    }
    return { ok: true };
  });

  registerContractRoute<{ Body: RuleImportBody }>(app, importRulesContract, {}, async (request, reply) => {
    const body = request.body;
    const rows = Array.isArray(body.rows) ? body.rows : [];
    const ownerUserId = requirePrincipal(request).userId;
    const results = await validateImportRows(context, rows, ownerUserId);
    if (body.apply) {
      const invalid = results.find((row) => !row.ok || !row.targetId);
      if (invalid) return reply.code(400).send({ ok: false, error: '导入预检失败', results });
      const write = await runRuleWrite(reply, async () => {
        for (const row of results) {
          await context.db.rules.createRule({
            ownerUserId,
            platform: row.platform,
            channelConfigId: row.channelConfigId,
            targetId: row.targetId!,
            name: row.name,
            keywords: row.keywords,
            matchType: row.matchType,
            sourceAccounts: row.sourceAccounts,
            sourceGroups: row.sourceGroups,
            sourceSenderUids: row.sourceSenderUids,
            sourceSenderNames: row.sourceSenderNames,
            ingestSources: row.ingestSources,
            template: row.template,
            pushStrategy: row.pushStrategy,
            enabled: row.enabled,
            createdBy: 'admin',
          });
        }
      });
      if (!write.ok) return write.response;
    }
    return { ok: true, applied: Boolean(body.apply), results };
  });
  registerContractRoute<{ Params: NumericIdParams; Querystring: RuleHitsQuery }>(app, listRuleHitsContract, {}, async (request) => {
    const ruleId = Number.parseInt(request.params.id, 10);
    const limit = request.query.limit ?? 20;
    return {
      hits: await context.db.rules.listRuleHitsForAdmin(ruleId, limit, requirePrincipal(request).userId),
      ruleId,
    };
  });

  registerContractRoute<{ Querystring: NotifyStatsQuery }>(app, getNotifyOverviewContract, {}, async (request, reply) => {
    if (invalidNotifyStatsRange(request.query)) {
      return reply.code(400).send({ code: 'INVALID_RANGE', error: 'from must be earlier than or equal to to' });
    }
    const filters = notifyStatsFilters(request.query, requirePrincipal(request).userId);
    const [chats, rules, keywords, failures] = await Promise.all([
      context.db.rules.listChatStats(filters),
      context.db.rules.listRuleStats(filters),
      context.db.rules.listKeywordStats(filters),
      context.db.rules.listRecentPushFailures({ ...filters, limit: 20 }),
    ]);
    return { ...buildOverview({ chats, rules, keywords }), failures };
  });

  registerContractRoute<{ Querystring: NotifyStatsQuery }>(app, getNotifyStatsByChatContract, {}, async (request, reply) => {
    if (invalidNotifyStatsRange(request.query)) {
      return reply.code(400).send({ code: 'INVALID_RANGE', error: 'from must be earlier than or equal to to' });
    }
    const rows = await context.db.rules.listChatStats(notifyStatsFilters(
      request.query, requirePrincipal(request).userId,
    ));
    return { buckets: rows.map((row) => ({ ...row, successRate: successRate(row) })) };
  });

  registerContractRoute<{ Querystring: NotifyStatsQuery }>(app, getNotifyStatsByRuleContract, {}, async (request, reply) => {
    if (invalidNotifyStatsRange(request.query)) {
      return reply.code(400).send({ code: 'INVALID_RANGE', error: 'from must be earlier than or equal to to' });
    }
    const rows = await context.db.rules.listRuleStats(notifyStatsFilters(
      request.query, requirePrincipal(request).userId,
    ));
    return { buckets: rows.map((row) => ({ ...row, successRate: successRate(row) })) };
  });

  registerContractRoute<{ Querystring: NotifyStatsQuery }>(app, getNotifyStatsByKeywordContract, {}, async (request, reply) => {
    if (invalidNotifyStatsRange(request.query)) {
      return reply.code(400).send({ code: 'INVALID_RANGE', error: 'from must be earlier than or equal to to' });
    }
    const rows = await context.db.rules.listKeywordStats(notifyStatsFilters(
      request.query, requirePrincipal(request).userId,
    ));
    return { buckets: rows.map((row) => ({ ...row, successRate: successRate(row) })) };
  });

  registerContractRoute<{ Querystring: PushJobListQuery }>(app, listPushJobsContract, {}, async (request) => {
    const query = request.query;
    return { jobs: await context.db.rules.listRecentPushJobs({
      ownerUserId: requirePrincipal(request).userId,
      platform: query.platform,
      channelConfigId: query.channelId,
      status: query.status,
      limit: query.limit ?? 50,
    }) };
  });

  registerContractRoute<{ Querystring: ActivityLogListQuery }>(app, listActivityLogsContract, {}, async (request, reply) => {
    const query = request.query;
    if (query.from !== undefined && query.to !== undefined && query.from > query.to) {
      return reply.code(400).send({ code: 'INVALID_RANGE', error: 'from must be earlier than or equal to to' });
    }
    return { logs: await context.db.activity.list({
      ownerUserId: requirePrincipal(request).userId,
      platform: query.platform,
      channelConfigId: query.channelId,
      kind: query.kind,
      chatId: query.chatId,
      from: query.from,
      to: query.to,
      limit: query.limit ?? 100,
    }) };
  });
}
