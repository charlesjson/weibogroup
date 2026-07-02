import type { FastifyInstance } from 'fastify';
import type { ViewerContext } from '../context.js';

const idParam = { type: 'string' as const, pattern: '^\\d+$' as const };

export function registerKeywordRoutes(app: FastifyInstance, context: ViewerContext): void {
  app.get('/api/admin/keyword-alerts', async () => {
    return { keywords: await context.db.keywords.listKeywordAlerts() };
  });

  app.post('/api/admin/keyword-alerts', {
    schema: {
      body: { type: 'object', required: ['keyword'], properties: { keyword: { type: 'string', minLength: 1 } } },
    },
  }, async (request, reply) => {
    const { keyword } = request.body as Record<string, string>;
    try {
      const result = await context.db.keywords.addKeywordAlert(keyword.trim());
      return { ok: true, keyword: result };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return reply.code(409).send({ error: message });
    }
  });

  app.get('/api/admin/keyword-alerts/:id/hits', {
    schema: {
      params: { type: 'object', required: ['id'], properties: { id: idParam } },
      querystring: { type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: 50 } } },
    },
  }, async (request, reply) => {
    const id = Number((request.params as Record<string, string>).id);
    const limit = Number((request.query as Record<string, unknown>).limit ?? 10);
    const alert = await context.db.keywords.getKeywordAlert(id);
    if (!alert) return reply.code(404).send({ error: '关键词不存在' });
    return { hits: await context.db.keywords.listRecentKeywordHits(alert.keyword, limit) };
  });

  app.delete('/api/admin/keyword-alerts/:id', {
    schema: { params: { type: 'object', required: ['id'], properties: { id: idParam } } },
  }, async (request) => {
    const id = Number((request.params as Record<string, string>).id);
    await context.db.keywords.deleteKeywordAlert(id);
    return { ok: true };
  });

  app.patch('/api/admin/keyword-alerts/:id', {
    schema: {
      params: { type: 'object', required: ['id'], properties: { id: idParam } },
      body: { type: 'object', required: ['enabled'], properties: { enabled: { type: 'boolean' } } },
    },
  }, async (request) => {
    const id = Number((request.params as Record<string, string>).id);
    const { enabled } = request.body as Record<string, unknown>;
    await context.db.keywords.setKeywordEnabled(id, Boolean(enabled));
    return { ok: true };
  });
}
