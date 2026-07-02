import type { FastifyInstance } from 'fastify';
import { validateTelegramBotToken } from '../../services/telegram-notifier.js';
import { toProxyConfig } from '../../services/telegram/proxy.js';
import type { ViewerContext } from '../context.js';

const idParam = { type: 'string' as const, pattern: '^\\d+$' as const };

export function registerTelegramRoutes(app: FastifyInstance, context: ViewerContext): void {
  // Bots
  app.get('/api/admin/telegram-bots', async () => {
    const bots = await context.db.telegram.listTelegramBots();
    return {
      bots: bots.map((b) => ({
        id: b.id, label: b.label,
        botToken: `${b.botToken.slice(0, 8)}...${b.botToken.slice(-4)}`,
        chatId: b.chatId, adminChatIds: b.adminChatIds, enabled: b.enabled,
        proxyType: b.proxyType, proxyHost: b.proxyHost, proxyPort: b.proxyPort,
        proxyUsername: b.proxyUsername,
        apiRoot: b.apiRoot, defaultTarget: b.defaultTarget, remarks: b.remarks,
        createdAt: b.createdAt, updatedAt: b.updatedAt,
      })),
    };
  });

  app.post('/api/admin/telegram-bots', {
    schema: {
      body: {
        type: 'object', required: ['label', 'botToken'],
        properties: {
          label: { type: 'string', minLength: 1 },
          botToken: { type: 'string', minLength: 1 },
          chatId: { type: 'string' }, adminChatIds: { type: 'string' },
          proxyType: { type: 'string', enum: ['', 'http', 'socks5'] },
          proxyHost: { type: 'string' }, proxyPort: { type: 'string' },
          proxyUsername: { type: 'string' }, proxyPassword: { type: 'string' },
          apiRoot: { type: 'string' }, defaultTarget: { type: 'string' }, remarks: { type: 'string' },
        },
      },
    },
  }, async (request) => {
    const body = request.body as Record<string, string>;
    const result = await context.db.telegram.upsertTelegramBot({
      label: body.label, botToken: body.botToken, chatId: body.chatId || '',
      adminChatIds: body.adminChatIds || '',
      proxyType: body.proxyType, proxyHost: body.proxyHost,
      proxyPort: body.proxyPort ? Number(body.proxyPort) : undefined,
      proxyUsername: body.proxyUsername, proxyPassword: body.proxyPassword,
      apiRoot: body.apiRoot, defaultTarget: body.defaultTarget, remarks: body.remarks,
    });
    return { ok: true, id: result.id };
  });

  app.patch('/api/admin/telegram-bots/:id', {
    schema: {
      params: { type: 'object', required: ['id'], properties: { id: idParam } },
      body: {
        type: 'object',
        properties: {
          label: { type: 'string' }, botToken: { type: 'string' }, chatId: { type: 'string' },
          adminChatIds: { type: 'string' },
          enabled: { type: 'boolean' },
          proxyType: { type: 'string', enum: ['', 'http', 'socks5'] },
          proxyHost: { type: 'string' }, proxyPort: { type: 'string' },
          proxyUsername: { type: 'string' }, proxyPassword: { type: 'string' },
          apiRoot: { type: 'string' }, defaultTarget: { type: 'string' }, remarks: { type: 'string' },
        },
      },
    },
  }, async (request) => {
    const id = Number((request.params as Record<string, string>).id);
    const body = request.body as Record<string, unknown>;
    await context.db.telegram.upsertTelegramBot({
      id, label: String(body.label || 'Bot'), botToken: String(body.botToken || ''),
      // Only touch chatId when the client actually sent it, so partial PATCHes
      // (enable toggle, allowlist save) don't wipe the stored default chat id.
      chatId: body.chatId !== undefined ? String(body.chatId) : undefined,
      adminChatIds: body.adminChatIds !== undefined ? String(body.adminChatIds) : undefined,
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
    if (body.enabled === false) {
      await context.db.telegram.cancelBotTelegramJobs(id);
      await context.db.rules.cancelPushJobs('telegram', id);
    }
    return { ok: true };
  });

  app.delete('/api/admin/telegram-bots/:id', {
    schema: { params: { type: 'object', required: ['id'], properties: { id: idParam } } },
  }, async (request) => {
    const id = Number((request.params as Record<string, string>).id);
    await context.db.telegram.deleteTelegramBot(id);
    return { ok: true };
  });

  app.post('/api/admin/telegram-bots/:id/test', {
    schema: { params: { type: 'object', required: ['id'], properties: { id: idParam } } },
  }, async (request, reply) => {
    const id = Number((request.params as Record<string, string>).id);
    const bot = await context.db.telegram.getTelegramBotById(id);
    if (!bot) return reply.code(404).send({ error: 'Bot 不存在' });
    const proxy = toProxyConfig(bot.proxyType, bot.proxyHost, bot.proxyPort, bot.proxyUsername, bot.proxyPassword);
    const result = await validateTelegramBotToken(bot.botToken, proxy, bot.apiRoot || undefined);
    if (result.ok) return { ok: true, botUsername: result.botUsername, botName: result.botName };
    return { ok: false, reason: result.reason, error: result.error };
  });

  // Routes
  app.get('/api/admin/telegram-routes', async () => {
    return { routes: await context.db.telegram.listTelegramRoutes() };
  });

  app.post('/api/admin/telegram-routes', {
    schema: {
      body: {
        type: 'object', required: ['botId', 'label', 'targetChats'],
        properties: {
          botId: { type: 'number' },
          label: { type: 'string', minLength: 1 },
          targetChats: { type: 'string' },
          keywords: { type: 'string' }, messageTemplate: { type: 'string' },
          enabled: { type: 'boolean' },
          filterAccounts: { type: 'string' }, filterGroups: { type: 'string' },
          filterSenderUids: { type: 'string' }, filterSenderNames: { type: 'string' },
        },
      },
    },
  }, async (request, reply) => {
    const body = request.body as Record<string, unknown>;
    const targetChats = String(body.targetChats || '').trim();
    if (!targetChats) {
      return reply.code(400).send({ error: '请至少配置一个推送目标群组或频道' });
    }
    const result = await context.db.telegram.createTelegramRoute({
      botId: Number(body.botId), label: String(body.label || ''), targetChats,
      keywords: body.keywords !== undefined ? String(body.keywords) : '',
      messageTemplate: body.messageTemplate !== undefined ? String(body.messageTemplate) : '',
      enabled: body.enabled !== undefined ? Boolean(body.enabled) : true,
      filterAccounts: body.filterAccounts !== undefined ? String(body.filterAccounts) : '',
      filterGroups: body.filterGroups !== undefined ? String(body.filterGroups) : '',
      filterSenderUids: body.filterSenderUids !== undefined ? String(body.filterSenderUids) : '',
      filterSenderNames: body.filterSenderNames !== undefined ? String(body.filterSenderNames) : '',
    });
    return { ok: true, id: result.id };
  });

  app.patch('/api/admin/telegram-routes/:id', {
    schema: {
      params: { type: 'object', required: ['id'], properties: { id: idParam } },
      body: {
        type: 'object',
        properties: {
          botId: { type: 'number' },
          label: { type: 'string' }, targetChats: { type: 'string' },
          keywords: { type: 'string' }, messageTemplate: { type: 'string' },
          enabled: { type: 'boolean' },
          filterAccounts: { type: 'string' }, filterGroups: { type: 'string' },
          filterSenderUids: { type: 'string' }, filterSenderNames: { type: 'string' },
        },
      },
    },
  }, async (request, reply) => {
    const id = Number((request.params as Record<string, string>).id);
    const body = request.body as Record<string, unknown>;
    if (body.targetChats !== undefined && !String(body.targetChats).trim()) {
      return reply.code(400).send({ error: '请至少配置一个推送目标群组或频道' });
    }
    await context.db.telegram.updateTelegramRoute({
      id,
      botId: body.botId !== undefined ? Number(body.botId) : undefined,
      label: body.label !== undefined ? String(body.label) : undefined,
      targetChats: body.targetChats !== undefined ? String(body.targetChats).trim() : undefined,
      keywords: body.keywords !== undefined ? String(body.keywords) : undefined,
      messageTemplate: body.messageTemplate !== undefined ? String(body.messageTemplate) : undefined,
      enabled: body.enabled !== undefined ? Boolean(body.enabled) : undefined,
      filterAccounts: body.filterAccounts !== undefined ? String(body.filterAccounts) : undefined,
      filterGroups: body.filterGroups !== undefined ? String(body.filterGroups) : undefined,
      filterSenderUids: body.filterSenderUids !== undefined ? String(body.filterSenderUids) : undefined,
      filterSenderNames: body.filterSenderNames !== undefined ? String(body.filterSenderNames) : undefined,
    });
    return { ok: true };
  });

  app.delete('/api/admin/telegram-routes/:id', {
    schema: { params: { type: 'object', required: ['id'], properties: { id: idParam } } },
  }, async (request) => {
    const id = Number((request.params as Record<string, string>).id);
    await context.db.telegram.deleteTelegramRoute(id);
    return { ok: true };
  });

  // Jobs
  app.get('/api/admin/telegram-jobs', {
    schema: {
      querystring: {
        type: 'object',
        properties: { limit: { type: 'string', pattern: '^\\d+$' } },
      },
    },
  }, async (request) => {
    const limit = Math.min(100, Math.max(1, Number((request.query as Record<string, string> | undefined)?.limit || '30')));
    return { jobs: await context.db.telegram.listRecentTelegramJobs(limit) };
  });
}
