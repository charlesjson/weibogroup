import type { FastifyInstance } from 'fastify';
import { issueAuthCode, maskAuthCode } from '../../notify/auth.js';
import { buildOverview, successRate } from '../../notify/stats.js';
import { normalizeIngestSources, type IngestSource } from '../../notify/ingest-sources.js';
import { resolveTargets } from '../../services/telegram/targets.js';
import { validateTelegramBotToken } from '../../services/telegram-notifier.js';
import { toProxyConfig } from '../../services/telegram/proxy.js';
import { DiscordProvider } from '../../services/discord/provider.js';
import { resolveDiscordTargets } from '../../services/discord/targets.js';
import type { ViewerContext } from '../context.js';

const idParam = { type: 'string' as const, pattern: '^\\d+$' as const };

// Body schema for rule writes: ajv rejects malformed payloads with a 400 and
// coerces numerics before the handler runs, instead of hand-cast `Number()`
// noise producing NaN inserts. keywords/source* stay unschema'd because they
// accept both arrays and comma/newline-separated strings (normalizeStringArray).
const ruleBodyProperties = {
  platform: { type: 'string', enum: ['telegram', 'discord'] },
  channelConfigId: { type: 'number' },
  channelId: { type: 'number' },
  targetId: { type: 'number' },
  name: { type: 'string' },
  matchType: { type: 'string', enum: ['contains', 'exact', 'regex'] },
  template: { type: 'string' },
  pushStrategy: { type: 'object' },
  enabled: { type: 'boolean' },
} as const;

const createRuleBodySchema = { type: 'object', required: ['targetId'], properties: ruleBodyProperties } as const;
const updateRuleBodySchema = { type: 'object', properties: ruleBodyProperties } as const;

function boolQuery(value: unknown): boolean | undefined {
  if (value === undefined) return undefined;
  if (value === '1' || value === 'true' || value === true) return true;
  if (value === '0' || value === 'false' || value === false) return false;
  return undefined;
}

function intQuery(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function normalizeStringArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((item) => String(item).trim()).filter(Boolean);
  if (typeof value === 'string') return value.split(/[\n,]/).map((item) => item.trim()).filter(Boolean);
  return [];
}

interface RuleImportRowInput {
  platform?: unknown;
  channelConfigId?: unknown;
  channelId?: unknown;
  targetId?: unknown;
  chatId?: unknown;
  name?: unknown;
  keywords?: unknown;
  matchType?: unknown;
  sourceAccounts?: unknown;
  sourceGroups?: unknown;
  sourceSenderUids?: unknown;
  sourceSenderNames?: unknown;
  ingestSources?: unknown;
  template?: unknown;
  pushStrategy?: unknown;
  enabled?: unknown;
}

async function validateImportRows(context: ViewerContext, rows: RuleImportRowInput[]): Promise<Array<{
  index: number;
  ok: boolean;
  platform: string;
  channelConfigId: number;
  chatId: string;
  targetId?: number;
  name: string;
  keywords: string[];
  matchType: string;
  sourceAccounts: string[];
  sourceGroups: string[];
  sourceSenderUids: string[];
  sourceSenderNames: string[];
  ingestSources: IngestSource[];
  template: string;
  pushStrategy: Record<string, unknown>;
  enabled: boolean;
  error?: string;
}>> {
  const results: Array<{
    index: number;
    ok: boolean;
    platform: string;
    channelConfigId: number;
    chatId: string;
    targetId?: number;
    name: string;
    keywords: string[];
    matchType: string;
    sourceAccounts: string[];
    sourceGroups: string[];
    sourceSenderUids: string[];
    sourceSenderNames: string[];
    ingestSources: IngestSource[];
    template: string;
    pushStrategy: Record<string, unknown>;
    enabled: boolean;
    error?: string;
  }> = [];
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index] || {};
    const platform = String(row.platform || 'telegram');
    const channelConfigId = Number(row.channelConfigId ?? row.channelId ?? 0);
    const requestedTargetId = Number(row.targetId ?? 0);
    const chatId = String(row.chatId || '').trim();
    const keywords = normalizeStringArray(row.keywords);
    const matchType = String(row.matchType || 'contains');
    const result = {
      index,
      ok: false,
      platform,
      channelConfigId,
      chatId,
      targetId: requestedTargetId > 0 ? requestedTargetId : undefined,
      name: String(row.name || '').trim(),
      keywords,
      matchType,
      sourceAccounts: normalizeStringArray(row.sourceAccounts),
      sourceGroups: normalizeStringArray(row.sourceGroups),
      sourceSenderUids: normalizeStringArray(row.sourceSenderUids),
      sourceSenderNames: normalizeStringArray(row.sourceSenderNames),
      ingestSources: normalizeIngestSources(row.ingestSources),
      template: String(row.template || ''),
      pushStrategy: typeof row.pushStrategy === 'object' && row.pushStrategy ? row.pushStrategy as Record<string, unknown> : {},
      enabled: row.enabled !== false && row.enabled !== 0 && row.enabled !== '0',
      error: undefined as string | undefined,
    };
    if (!['telegram', 'discord'].includes(platform)) result.error = '不支持的平台';
    else if (!Number.isInteger(channelConfigId) || channelConfigId <= 0) result.error = '缺少 channelConfigId';
    else if (!requestedTargetId && !chatId) result.error = '缺少 targetId 或 chatId';
    else if (keywords.length === 0) result.error = '至少需要一个关键词';
    else if (!['contains', 'exact', 'regex'].includes(matchType)) result.error = 'matchType 只能是 contains / exact / regex';
    else if (result.ingestSources.length === 0) result.error = '至少需要选择一个消息来源';
    if (!result.error && !result.targetId) {
      const targets = await context.db.targets.listTargets({ platform, channelConfigId, q: chatId });
      const target = targets.find((entry) => entry.chatId === chatId);
      if (!target) result.error = '未找到匹配的推送目标';
      else result.targetId = target.id;
    }
    result.ok = !result.error;
    results.push(result);
  }
  return results;
}

function maskSecret(value: string): string {
  if (!value) return '';
  if (value.length <= 12) return value.slice(0, 2) + '...' + value.slice(-2);
  return value.slice(0, 8) + '...' + value.slice(-4);
}

export function registerNotifyRoutes(app: FastifyInstance, context: ViewerContext): void {
  app.get('/api/admin/channels', async (request) => {
    const platform = String(((request.query || {}) as Record<string, unknown>).platform || 'telegram');
    if (platform === 'discord') {
      const configs = await context.db.discord.listDiscordConfigs();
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
          createdAt: c.createdAt,
          updatedAt: c.updatedAt,
        })),
      };
    }
    if (platform !== 'telegram') return { channels: [] };
    const bots = await context.db.telegram.listTelegramBots();
    return {
      channels: bots.map((b) => ({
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
        createdAt: b.createdAt,
        updatedAt: b.updatedAt,
      })),
    };
  });

  app.post('/api/admin/channels', async (request) => {
    const body = request.body as Record<string, unknown>;
    const platform = String(body.platform || 'telegram');
    if (platform === 'discord') {
      const result = await context.db.discord.upsertDiscordConfig({
        label: String(body.label || 'Discord'),
        botToken: String(body.botToken || ''),
        applicationId: String(body.applicationId || ''),
        enabled: body.enabled !== false,
        proxyType: body.proxyType !== undefined ? String(body.proxyType) : undefined,
        proxyHost: body.proxyHost !== undefined ? String(body.proxyHost) : undefined,
        proxyPort: body.proxyPort !== undefined ? Number(body.proxyPort) : undefined,
        proxyUsername: body.proxyUsername !== undefined ? String(body.proxyUsername) : undefined,
        proxyPassword: body.proxyPassword !== undefined ? String(body.proxyPassword) : undefined,
        apiBase: body.apiBase !== undefined ? String(body.apiBase) : undefined,
        defaultTarget: body.defaultTarget !== undefined ? String(body.defaultTarget) : undefined,
        remarks: body.remarks !== undefined ? String(body.remarks) : undefined,
      });
      await context.db.activity.log({ kind: 'config', platform: 'discord', channelConfigId: result.id, action: 'channel.create' });
      return { ok: true, id: result.id };
    }
    if (platform !== 'telegram') return { ok: false, error: '不支持的平台' };
    const result = await context.db.telegram.upsertTelegramBot({
      label: String(body.label || 'Bot'),
      botToken: String(body.botToken || ''),
      enabled: body.enabled !== false,
      proxyType: body.proxyType !== undefined ? String(body.proxyType) : undefined,
      proxyHost: body.proxyHost !== undefined ? String(body.proxyHost) : undefined,
      proxyPort: body.proxyPort !== undefined ? Number(body.proxyPort) : undefined,
      proxyUsername: body.proxyUsername !== undefined ? String(body.proxyUsername) : undefined,
      proxyPassword: body.proxyPassword !== undefined ? String(body.proxyPassword) : undefined,
      apiRoot: body.apiRoot !== undefined ? String(body.apiRoot) : undefined,
      defaultTarget: body.defaultTarget !== undefined ? String(body.defaultTarget) : undefined,
      remarks: body.remarks !== undefined ? String(body.remarks) : undefined,
    });
    await context.db.activity.log({ kind: 'config', platform: 'telegram', channelConfigId: result.id, action: 'channel.create' });
    return { ok: true, id: result.id };
  });

  app.patch('/api/admin/channels/:platform/:id', { schema: { params: { type: 'object', required: ['platform', 'id'], properties: { platform: { type: 'string' }, id: idParam } } } }, async (request) => {
    const params = request.params as Record<string, string>;
    const body = request.body as Record<string, unknown>;
    const id = Number(params.id);
    if (params.platform === 'discord') {
      await context.db.discord.upsertDiscordConfig({
        id,
        label: body.label !== undefined ? String(body.label) : 'Discord',
        botToken: body.botToken !== undefined ? String(body.botToken) : undefined,
        applicationId: body.applicationId !== undefined ? String(body.applicationId) : undefined,
        enabled: body.enabled !== undefined ? Boolean(body.enabled) : undefined,
        proxyType: body.proxyType !== undefined ? String(body.proxyType) : undefined,
        proxyHost: body.proxyHost !== undefined ? String(body.proxyHost) : undefined,
        proxyPort: body.proxyPort !== undefined ? Number(body.proxyPort) : undefined,
        proxyUsername: body.proxyUsername !== undefined ? String(body.proxyUsername) : undefined,
        proxyPassword: body.proxyPassword !== undefined ? String(body.proxyPassword) : undefined,
        apiBase: body.apiBase !== undefined ? String(body.apiBase) : undefined,
        defaultTarget: body.defaultTarget !== undefined ? String(body.defaultTarget) : undefined,
        remarks: body.remarks !== undefined ? String(body.remarks) : undefined,
      });
      if (body.enabled === false) await context.db.rules.cancelPushJobs('discord', id);
      await context.db.activity.log({ kind: 'config', platform: 'discord', channelConfigId: id, action: 'channel.update' });
      return { ok: true };
    }
    if (params.platform !== 'telegram') return { ok: false, error: '不支持的平台' };
    await context.db.telegram.upsertTelegramBot({
      id,
      label: body.label !== undefined ? String(body.label) : 'Bot',
      botToken: body.botToken !== undefined ? String(body.botToken) : '',
      enabled: body.enabled !== undefined ? Boolean(body.enabled) : undefined,
      proxyType: body.proxyType !== undefined ? String(body.proxyType) : undefined,
      proxyHost: body.proxyHost !== undefined ? String(body.proxyHost) : undefined,
      proxyPort: body.proxyPort !== undefined ? Number(body.proxyPort) : undefined,
      proxyUsername: body.proxyUsername !== undefined ? String(body.proxyUsername) : undefined,
      proxyPassword: body.proxyPassword !== undefined ? String(body.proxyPassword) : undefined,
      apiRoot: body.apiRoot !== undefined ? String(body.apiRoot) : undefined,
      defaultTarget: body.defaultTarget !== undefined ? String(body.defaultTarget) : undefined,
      remarks: body.remarks !== undefined ? String(body.remarks) : undefined,
    });
    if (body.enabled === false) await context.db.rules.cancelPushJobs('telegram', id);
    await context.db.activity.log({ kind: 'config', platform: 'telegram', channelConfigId: id, action: 'channel.update' });
    return { ok: true };
  });

  app.delete('/api/admin/channels/:platform/:id', { schema: { params: { type: 'object', required: ['platform', 'id'], properties: { platform: { type: 'string' }, id: idParam } } } }, async (request) => {
    const params = request.params as Record<string, string>;
    if (params.platform === 'telegram') await context.db.telegram.deleteTelegramBot(Number(params.id));
    else if (params.platform === 'discord') await context.db.discord.deleteDiscordConfig(Number(params.id));
    return { ok: true };
  });

  app.post('/api/admin/channels/:platform/:id/test', { schema: { params: { type: 'object', required: ['platform', 'id'], properties: { platform: { type: 'string' }, id: idParam } } } }, async (request, reply) => {
    const params = request.params as Record<string, string>;
    if (params.platform === 'discord') {
      const config = await context.db.discord.getDiscordConfigById(Number(params.id));
      if (!config) return reply.code(404).send({ error: 'Discord 配置不存在' });
      const provider = new DiscordProvider(context.db, {
        id: config.id,
        label: config.label,
        botToken: config.botToken,
        applicationId: config.applicationId,
        proxy: toProxyConfig(config.proxyType, config.proxyHost, config.proxyPort, config.proxyUsername, config.proxyPassword),
        apiBase: config.apiBase,
        defaultTarget: config.defaultTarget,
      });
      const result = await provider.validateCredentials();
      return result.ok ? { ok: true } : { ok: false, reason: 'network', error: result.error };
    }
    if (params.platform !== 'telegram') return reply.code(400).send({ error: 'Phase 1 仅支持 Telegram' });
    const bot = await context.db.telegram.getTelegramBotById(Number(params.id));
    if (!bot) return reply.code(404).send({ error: 'Bot 不存在' });
    const proxy = toProxyConfig(bot.proxyType, bot.proxyHost, bot.proxyPort, bot.proxyUsername, bot.proxyPassword);
    const result = await validateTelegramBotToken(bot.botToken, proxy, bot.apiRoot || undefined);
    if (result.ok) return { ok: true, botUsername: result.botUsername, botName: result.botName };
    return { ok: false, reason: result.reason, error: result.error };
  });

  app.get('/api/admin/targets', async (request) => {
    const q = (request.query || {}) as Record<string, unknown>;
    return { targets: await context.db.targets.listTargets({ platform: q.platform ? String(q.platform) : undefined, channelConfigId: q.channelId ? Number(q.channelId) : undefined, enabled: boolQuery(q.enabled), q: q.q ? String(q.q) : undefined }) };
  });

  app.post('/api/admin/targets', async (request) => {
    const body = request.body as Record<string, unknown>;
    const result = await context.db.targets.upsertTarget({
      platform: String(body.platform || 'telegram'),
      channelConfigId: Number(body.channelConfigId ?? body.channelId),
      chatId: String(body.chatId || ''),
      chatType: body.chatType !== undefined ? String(body.chatType) : undefined,
      displayName: body.displayName !== undefined ? String(body.displayName) : undefined,
      username: body.username !== undefined ? String(body.username) : undefined,
      source: body.source !== undefined ? String(body.source) : 'manual',
      enabled: body.enabled !== false,
    });
    await context.db.activity.log({ kind: 'config', platform: String(body.platform || 'telegram'), channelConfigId: Number(body.channelConfigId ?? body.channelId), chatId: String(body.chatId || ''), action: 'target.upsert' });
    return { ok: true, id: result.id };
  });

  app.patch('/api/admin/targets/:id', { schema: { params: { type: 'object', required: ['id'], properties: { id: idParam } } } }, async (request) => {
    await context.db.targets.updateTarget(Number((request.params as Record<string, string>).id), request.body as any);
    return { ok: true };
  });

  app.delete('/api/admin/targets/:id', { schema: { params: { type: 'object', required: ['id'], properties: { id: idParam } } } }, async (request) => {
    await context.db.targets.deleteTarget(Number((request.params as Record<string, string>).id));
    return { ok: true };
  });

  app.post('/api/admin/targets/parse', async (request) => {
    const body = request.body as Record<string, unknown>;
    if (String(body.platform || 'telegram') === 'discord') return resolveDiscordTargets(normalizeStringArray(body.lines));
    const lines = normalizeStringArray((request.body as Record<string, unknown>).lines);
    return resolveTargets(lines);
  });

  app.get('/api/admin/whitelist', async (request) => {
    const q = (request.query || {}) as Record<string, unknown>;
    return { grants: await context.db.whitelist.listGrants({ platform: q.platform ? String(q.platform) : undefined, channelConfigId: q.channelId ? Number(q.channelId) : undefined, chatId: q.chatId ? String(q.chatId) : undefined, level: q.level ? String(q.level) : undefined }) };
  });

  app.post('/api/admin/whitelist', async (request) => {
    const body = request.body as Record<string, unknown>;
    const result = await context.db.whitelist.upsertGrant({
      platform: String(body.platform || 'telegram'),
      channelConfigId: Number(body.channelConfigId ?? body.channelId),
      chatId: String(body.chatId || ''),
      chatType: body.chatType !== undefined ? String(body.chatType) : undefined,
      displayName: body.displayName !== undefined ? String(body.displayName) : undefined,
      userId: body.userId !== undefined ? String(body.userId) : '',
      userName: body.userName !== undefined ? String(body.userName) : '',
      level: body.level as any,
      source: 'backend',
      enabled: body.enabled !== false,
      verifiedAt: Math.floor(Date.now() / 1000),
    });
    return { ok: true, id: result.id };
  });

  app.patch('/api/admin/whitelist/:id', { schema: { params: { type: 'object', required: ['id'], properties: { id: idParam } } } }, async (request) => {
    await context.db.whitelist.updateGrant(Number((request.params as Record<string, string>).id), request.body as any);
    return { ok: true };
  });

  app.delete('/api/admin/whitelist/:id', { schema: { params: { type: 'object', required: ['id'], properties: { id: idParam } } } }, async (request) => {
    await context.db.whitelist.deleteGrant(Number((request.params as Record<string, string>).id));
    return { ok: true };
  });

  app.get('/api/admin/whitelist/:id/overview', { schema: { params: { type: 'object', required: ['id'], properties: { id: idParam } } } }, async (request, reply) => {
    const grant = await context.db.whitelist.getGrant(Number((request.params as Record<string, string>).id));
    if (!grant) return reply.code(404).send({ error: '白名单不存在' });
    const rules = await context.db.rules.listRulesForChat({ platform: grant.platform, channelConfigId: grant.channelConfigId, chatId: grant.chatId });
    const pushes = await context.db.rules.listRecentPushJobs({ platform: grant.platform, channelConfigId: grant.channelConfigId, limit: 20 });
    const logs = await context.db.activity.list({ chatId: grant.chatId, limit: 20 });
    return { grant, rules, pushes: pushes.filter((job) => job.targetChat === grant.chatId), logs };
  });

  app.get('/api/admin/auth-codes', async () => {
    const codes = await context.db.whitelist.listAuthCodes();
    return { codes: codes.map((code) => ({ ...code, code: maskAuthCode(code.code) })) };
  });

  app.post('/api/admin/auth-codes', async (request) => {
    const body = request.body as Record<string, unknown>;
    const result = await issueAuthCode(context.db, {
      level: body.level as any,
      note: body.note !== undefined ? String(body.note) : '',
      maxUses: body.maxUses !== undefined ? Number(body.maxUses) : 1,
      expiresAt: body.expiresAt !== undefined ? Number(body.expiresAt) : undefined,
      createdBy: 'admin',
    });
    await context.db.activity.log({ kind: 'auth', action: 'auth.code.create', detailJson: { level: result.level, authCodeId: result.id } });
    return { ok: true, ...result };
  });

  app.delete('/api/admin/auth-codes/:id', { schema: { params: { type: 'object', required: ['id'], properties: { id: idParam } } } }, async (request) => {
    await context.db.whitelist.revokeAuthCode(Number((request.params as Record<string, string>).id));
    return { ok: true };
  });

  app.get('/api/admin/rules', async (request) => {
    const q = (request.query || {}) as Record<string, unknown>;
    return { rules: await context.db.rules.listRules({ platform: q.platform ? String(q.platform) : undefined, channelConfigId: q.channelId ? Number(q.channelId) : undefined, targetId: q.targetId ? Number(q.targetId) : undefined, enabled: boolQuery(q.enabled), q: q.q ? String(q.q) : undefined, limit: q.limit ? Number(q.limit) : 200 }) };
  });

  app.post('/api/admin/rules', { schema: { body: createRuleBodySchema } }, async (request) => {
    const body = request.body as Record<string, unknown>;
    const result = await context.db.rules.createRule({
      platform: String(body.platform || 'telegram'),
      channelConfigId: Number(body.channelConfigId ?? body.channelId),
      targetId: Number(body.targetId),
      name: body.name !== undefined ? String(body.name) : '',
      keywords: normalizeStringArray(body.keywords),
      matchType: body.matchType as any,
      sourceAccounts: normalizeStringArray(body.sourceAccounts),
      sourceGroups: normalizeStringArray(body.sourceGroups),
      sourceSenderUids: normalizeStringArray(body.sourceSenderUids),
      sourceSenderNames: normalizeStringArray(body.sourceSenderNames),
      ingestSources: normalizeIngestSources(body.ingestSources),
      template: body.template !== undefined ? String(body.template) : '',
      pushStrategy: typeof body.pushStrategy === 'object' && body.pushStrategy ? body.pushStrategy as Record<string, unknown> : {},
      enabled: body.enabled !== false,
      createdBy: 'admin',
    });
    return { ok: true, id: result.id };
  });

  app.patch('/api/admin/rules/:id', { schema: { params: { type: 'object', required: ['id'], properties: { id: idParam } }, body: updateRuleBodySchema } }, async (request) => {
    const body = request.body as Record<string, unknown>;
    await context.db.rules.updateRule(Number((request.params as Record<string, string>).id), {
      targetId: body.targetId !== undefined ? Number(body.targetId) : undefined,
      name: body.name !== undefined ? String(body.name) : undefined,
      keywords: body.keywords !== undefined ? normalizeStringArray(body.keywords) : undefined,
      matchType: body.matchType as any,
      sourceAccounts: body.sourceAccounts !== undefined ? normalizeStringArray(body.sourceAccounts) : undefined,
      sourceGroups: body.sourceGroups !== undefined ? normalizeStringArray(body.sourceGroups) : undefined,
      sourceSenderUids: body.sourceSenderUids !== undefined ? normalizeStringArray(body.sourceSenderUids) : undefined,
      sourceSenderNames: body.sourceSenderNames !== undefined ? normalizeStringArray(body.sourceSenderNames) : undefined,
      ingestSources: body.ingestSources !== undefined ? normalizeIngestSources(body.ingestSources, []) : undefined,
      template: body.template !== undefined ? String(body.template) : undefined,
      pushStrategy: typeof body.pushStrategy === 'object' && body.pushStrategy ? body.pushStrategy as Record<string, unknown> : undefined,
      enabled: body.enabled !== undefined ? Boolean(body.enabled) : undefined,
    });
    return { ok: true };
  });

  app.delete('/api/admin/rules/:id', { schema: { params: { type: 'object', required: ['id'], properties: { id: idParam } } } }, async (request) => {
    await context.db.rules.deleteRule(Number((request.params as Record<string, string>).id));
    return { ok: true };
  });

  app.post('/api/admin/rules/batch', async (request) => {
    const body = request.body as { action?: string; ids?: number[] };
    for (const id of body.ids || []) {
      if (body.action === 'delete') await context.db.rules.deleteRule(Number(id));
      else if (body.action === 'enable') await context.db.rules.updateRule(Number(id), { enabled: true });
      else if (body.action === 'disable') await context.db.rules.updateRule(Number(id), { enabled: false });
    }
    return { ok: true };
  });

  app.post('/api/admin/rules/import', async (request, reply) => {
    const body = request.body as { rows?: RuleImportRowInput[]; apply?: boolean };
    const rows = Array.isArray(body.rows) ? body.rows : [];
    const results = await validateImportRows(context, rows);
    if (body.apply) {
      const invalid = results.find((row) => !row.ok || !row.targetId);
      if (invalid) return reply.code(400).send({ ok: false, error: '导入预检失败', results });
      for (const row of results) {
        await context.db.rules.createRule({
          platform: row.platform,
          channelConfigId: row.channelConfigId,
          targetId: row.targetId!,
          name: row.name,
          keywords: row.keywords,
          matchType: row.matchType as any,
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
    }
    return { ok: true, applied: Boolean(body.apply), results };
  });
  app.get('/api/admin/rules/:id/hits', async (request) => {
    const q = (request.query || {}) as Record<string, unknown>;
    const limit = Math.min(100, Math.max(1, Number(q.limit || 20)));
    return {
      hits: await context.db.rules.listRuleHitsForAdmin(Number((request.params as Record<string, string>).id), limit),
      ruleId: Number((request.params as Record<string, string>).id),
    };
  });

  app.get('/api/admin/stats/overview', async (request) => {
    const q = (request.query || {}) as Record<string, unknown>;
    const filters = {
      from: intQuery(q.from),
      to: intQuery(q.to),
      platform: q.platform ? String(q.platform) : undefined,
      channelConfigId: intQuery(q.channelId),
      chatId: q.chatId ? String(q.chatId) : undefined,
    };
    const [chats, rules, keywords, failures] = await Promise.all([
      context.db.rules.listChatStats(filters),
      context.db.rules.listRuleStats(filters),
      context.db.rules.listKeywordStats(filters),
      context.db.rules.listRecentPushFailures({ ...filters, limit: 20 }),
    ]);
    return { ...buildOverview({ chats, rules, keywords }), failures };
  });

  app.get('/api/admin/stats/by-chat', async (request) => {
    const q = (request.query || {}) as Record<string, unknown>;
    const rows = await context.db.rules.listChatStats({
      from: intQuery(q.from),
      to: intQuery(q.to),
      platform: q.platform ? String(q.platform) : undefined,
      channelConfigId: intQuery(q.channelId),
      chatId: q.chatId ? String(q.chatId) : undefined,
    });
    return { buckets: rows.map((row) => ({ ...row, successRate: successRate(row) })) };
  });

  app.get('/api/admin/stats/by-rule', async (request) => {
    const q = (request.query || {}) as Record<string, unknown>;
    const rows = await context.db.rules.listRuleStats({
      from: intQuery(q.from),
      to: intQuery(q.to),
      platform: q.platform ? String(q.platform) : undefined,
      channelConfigId: intQuery(q.channelId),
      chatId: q.chatId ? String(q.chatId) : undefined,
    });
    return { buckets: rows.map((row) => ({ ...row, successRate: successRate(row) })) };
  });

  app.get('/api/admin/stats/by-keyword', async (request) => {
    const q = (request.query || {}) as Record<string, unknown>;
    const rows = await context.db.rules.listKeywordStats({
      from: intQuery(q.from),
      to: intQuery(q.to),
      platform: q.platform ? String(q.platform) : undefined,
      channelConfigId: intQuery(q.channelId),
      chatId: q.chatId ? String(q.chatId) : undefined,
    });
    return { buckets: rows.map((row) => ({ ...row, successRate: successRate(row) })) };
  });

  app.get('/api/admin/push-jobs', async (request) => {
    const q = (request.query || {}) as Record<string, unknown>;
    return { jobs: await context.db.rules.listRecentPushJobs({ platform: q.platform ? String(q.platform) : undefined, channelConfigId: q.channelId ? Number(q.channelId) : undefined, status: q.status ? String(q.status) : undefined, limit: q.limit ? Number(q.limit) : 50 }) };
  });

  app.get('/api/admin/activity-logs', async (request) => {
    const q = (request.query || {}) as Record<string, unknown>;
    return { logs: await context.db.activity.list({ kind: q.kind ? String(q.kind) : undefined, chatId: q.chatId ? String(q.chatId) : undefined, from: q.from ? Number(q.from) : undefined, to: q.to ? Number(q.to) : undefined, limit: q.limit ? Number(q.limit) : 100 }) };
  });
}
