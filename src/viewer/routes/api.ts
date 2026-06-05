import type { FastifyInstance } from 'fastify';
import type { GroupUpdateEvent } from '../../event-bus.js';
import { parseLimit, withActiveFlag } from '../services/common.js';
import { fetchOlderGroupMessages, proxyAsset, sendGroupTextMessage } from '../services/weibo-client.js';
import type { ViewerContext } from '../context.js';

export async function registerApiRoutes(
  app: FastifyInstance,
  context: ViewerContext,
  broadcast: (payload: GroupUpdateEvent | { type: 'ready' }) => void,
): Promise<void> {
  app.get('/api/accounts', async () => ({ accounts: context.db.listAccounts() }));

  app.post<{ Body: { accountId?: string; label?: string; profileDir?: string; enabled?: boolean } }>('/api/admin/accounts', async (request, reply) => {
    const body = request.body || {};
    if (!body.accountId || !body.profileDir) return reply.code(400).send({ error: 'accountId and profileDir are required' });
    context.db.upsertAccount({
      accountId: body.accountId,
      label: body.label || body.accountId,
      profileDir: body.profileDir,
      enabled: body.enabled !== false,
    });
    return { ok: true, account: context.db.getAccount(body.accountId) };
  });

  app.get<{ Params: { accountId: string } }>('/api/accounts/:accountId/groups', async (request) => ({
    groups: withActiveFlag(context, context.db.listGroups(decodeURIComponent(request.params.accountId))),
  }));

  app.patch<{ Params: { accountId: string; groupId: string }; Body: { tracked?: boolean } }>(
    '/api/admin/accounts/:accountId/groups/:groupId',
    async (request) => {
      context.db.setGroupTracked(decodeURIComponent(request.params.accountId), decodeURIComponent(request.params.groupId), Boolean(request.body?.tracked));
      return { ok: true };
    },
  );

  app.get<{ Querystring: { accountId?: string } }>('/api/groups', async (request) => ({
    groups: withActiveFlag(context, context.db.listGroups(request.query.accountId || undefined)),
  }));

  app.get<{ Querystring: { accountId?: string; groupId?: string; q?: string; limit?: string } }>('/api/messages', async (request) => ({
    messages: context.db.listMessages({
      accountId: request.query.accountId || undefined,
      groupId: request.query.groupId || undefined,
      search: request.query.q || undefined,
      limit: parseLimit(request.query.limit),
    }),
  }));

  app.get<{ Querystring: { accountId?: string; groupId?: string; q?: string; limit?: string } }>('/api/message-search', async (request) => ({
    messages: context.db.listMessages({
      accountId: request.query.accountId || undefined,
      groupId: request.query.groupId || undefined,
      search: request.query.q || undefined,
      limit: parseLimit(request.query.limit, 12, 20),
    }).map((message) => ({
      accountId: message.accountId,
      groupId: message.groupId,
      groupName: message.groupName,
      messageId: message.messageId,
      messageTime: message.messageTime,
      senderUid: message.senderUid,
      senderName: message.senderName,
      content: message.content,
      mediaType: message.mediaType,
    })),
  }));

  app.get<{ Querystring: { accountId?: string; groupId?: string; messageId?: string; before?: string; after?: string } }>(
    '/api/message-context',
    async (request, reply) => {
      const { accountId = '', groupId = '', messageId = '' } = request.query;
      if (!accountId || !groupId || !messageId) return reply.code(400).send({ error: 'accountId, groupId and messageId are required' });
      return {
        messages: context.db.messageContext({
          accountId,
          groupId,
          messageId,
          before: Number(request.query.before || 30),
          after: Number(request.query.after || 30),
        }),
        targetMessageId: messageId,
      };
    },
  );

  app.post<{ Body: { accountId?: string; groupId?: string; content?: string } }>('/api/messages/send', async (request, reply) => {
    const accountId = request.body?.accountId?.trim();
    const groupId = request.body?.groupId?.trim();
    const content = request.body?.content?.trim();
    if (!accountId || !groupId || !content) return reply.code(400).send({ error: 'accountId, groupId and content are required' });
    const event = await sendGroupTextMessage(context, accountId, groupId, content);
    broadcast(event);
    return { ok: true, event };
  });

  app.post<{ Body: { accountId?: string; groupId?: string; count?: number } }>('/api/messages/history-more', async (request, reply) => {
    const accountId = request.body?.accountId?.trim();
    const groupId = request.body?.groupId?.trim();
    if (!accountId || !groupId) return reply.code(400).send({ error: 'accountId and groupId are required' });
    return {
      ok: true,
      ...(await fetchOlderGroupMessages(context, accountId, groupId, parseLimit(request.body?.count, 20, 100))),
    };
  });

  app.get<{ Querystring: { accountId?: string; url?: string } }>('/api/assets/proxy', async (request, reply) => {
    const accountId = request.query.accountId;
    const assetUrl = request.query.url;
    if (!accountId || !assetUrl) return reply.code(400).send({ error: 'accountId and url are required' });
    try {
      const proxied = await proxyAsset(context, accountId, assetUrl);
      for (const [name, value] of Object.entries(proxied.headers)) reply.header(name, value);
      return reply.code(proxied.status).send(proxied.body);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const status = /not found/i.test(message) ? 404 : /required|allowed|cookies/i.test(message) ? 400 : 500;
      return reply.code(status).send({ error: message });
    }
  });

  app.delete<{ Querystring: { accountId?: string; groupId?: string } }>('/api/admin/messages', async (request, reply) => {
    const accountId = request.query.accountId;
    if (!accountId) return reply.code(400).send({ error: 'accountId is required' });
    return { ok: true, deleted: context.db.deleteMessages(accountId, request.query.groupId || undefined) };
  });
}
