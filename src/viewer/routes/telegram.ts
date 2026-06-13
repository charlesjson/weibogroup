import type { FastifyInstance } from 'fastify';
import { validateTelegramBotToken, type ProxyConfig } from '../../services/telegram-notifier.js';
import type { ViewerContext } from '../context.js';

const idParam = { type: 'string' as const, pattern: '^\\d+$' as const };

function toProxyConfig(
  proxyType: string, proxyHost: string, proxyPort: number,
  proxyUsername: string, proxyPassword: string,
): ProxyConfig | undefined {
  if ((proxyType !== 'http' && proxyType !== 'socks5') || !proxyHost || !proxyPort) return undefined;
  return { type: proxyType as ProxyConfig['type'], host: proxyHost, port: proxyPort, username: proxyUsername || undefined, password: proxyPassword || undefined };
}

export function registerTelegramRoutes(app: FastifyInstance, context: ViewerContext): void {
  // Bots
  app.get('/api/admin/telegram-bots', async () => {
    const bots = await context.db.listTelegramBots();
    return {
      bots: bots.map((b) => ({
        id: b.id, label: b.label,
        botToken: `${b.botToken.slice(0, 8)}...${b.botToken.slice(-4)}`,
        chatId: b.chatId, enabled: b.enabled,
        proxyType: b.proxyType, proxyHost: b.proxyHost, proxyPort: b.proxyPort,
        proxyUsername: b.proxyUsername,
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
          chatId: { type: 'string' },
          proxyType: { type: 'string', enum: ['', 'http', 'socks5'] },
          proxyHost: { type: 'string' }, proxyPort: { type: 'string' },
          proxyUsername: { type: 'string' }, proxyPassword: { type: 'string' },
        },
      },
    },
  }, async (request) => {
    const body = request.body as Record<string, string>;
    const result = await context.db.upsertTelegramBot({
      label: body.label, botToken: body.botToken, chatId: body.chatId || '',
      proxyType: body.proxyType, proxyHost: body.proxyHost,
      proxyPort: body.proxyPort ? Number(body.proxyPort) : undefined,
      proxyUsername: body.proxyUsername, proxyPassword: body.proxyPassword,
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
          enabled: { type: 'boolean' },
          proxyType: { type: 'string', enum: ['', 'http', 'socks5'] },
          proxyHost: { type: 'string' }, proxyPort: { type: 'string' },
          proxyUsername: { type: 'string' }, proxyPassword: { type: 'string' },
        },
      },
    },
  }, async (request) => {
    const id = Number((request.params as Record<string, string>).id);
    const body = request.body as Record<string, unknown>;
    await context.db.upsertTelegramBot({
      id, label: String(body.label || 'Bot'), botToken: String(body.botToken || ''),
      chatId: String(body.chatId || ''),
      enabled: body.enabled !== undefined ? Boolean(body.enabled) : undefined,
      proxyType: body.proxyType !== undefined ? String(body.proxyType) : undefined,
      proxyHost: body.proxyHost !== undefined ? String(body.proxyHost) : undefined,
      proxyPort: body.proxyPort !== undefined ? Number(body.proxyPort) : undefined,
      proxyUsername: body.proxyUsername !== undefined ? String(body.proxyUsername) : undefined,
      proxyPassword: body.proxyPassword !== undefined ? String(body.proxyPassword) : undefined,
    });
    if (body.enabled === false) await context.db.cancelBotTelegramJobs(id);
    return { ok: true };
  });

  app.delete('/api/admin/telegram-bots/:id', {
    schema: { params: { type: 'object', required: ['id'], properties: { id: idParam } } },
  }, async (request) => {
    const id = Number((request.params as Record<string, string>).id);
    await context.db.deleteTelegramBot(id);
    return { ok: true };
  });

  app.post('/api/admin/telegram-bots/:id/test', {
    schema: { params: { type: 'object', required: ['id'], properties: { id: idParam } } },
  }, async (request, reply) => {
    const id = Number((request.params as Record<string, string>).id);
    const bot = await context.db.getTelegramBotById(id);
    if (!bot) return reply.code(404).send({ error: 'Bot 不存在' });
    const proxy = toProxyConfig(bot.proxyType, bot.proxyHost, bot.proxyPort, bot.proxyUsername, bot.proxyPassword);
    const result = await validateTelegramBotToken(bot.botToken, proxy);
    if (result.ok) return { ok: true, botUsername: result.botUsername, botName: result.botName };
    return { ok: false, reason: result.reason, error: result.error };
  });

  // Routes
  app.get('/api/admin/telegram-routes', async () => {
    return { routes: await context.db.listTelegramRoutes() };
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
    const result = await context.db.createTelegramRoute({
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
    await context.db.updateTelegramRoute({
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
    await context.db.deleteTelegramRoute(id);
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
    return { jobs: await context.db.listRecentTelegramJobs(limit) };
  });
}
