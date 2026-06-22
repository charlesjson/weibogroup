import type { FastifyInstance } from 'fastify';
import { parseLimit, parseSafeInt } from '../services/common.js';
import type { ViewerContext } from '../context.js';

const uidParam = { type: 'string' as const };

export function registerUserRoutes(app: FastifyInstance, context: ViewerContext): void {
  app.get('/api/users', {
    schema: {
      querystring: {
        type: 'object',
        properties: {
          accountId: { type: 'string' }, groupId: { type: 'string' },
          limit: { type: 'string', pattern: '^\\d+$' },
          offset: { type: 'string', pattern: '^\\d+$' },
        },
      },
    },
  }, async (request) => {
    const { accountId, groupId, limit, offset } = (request.query || {}) as Record<string, string | undefined>;
    const opts = { accountId: accountId || undefined, groupId: groupId || undefined };
    const profiles = await context.db.users.listUserProfiles({
      ...opts, limit: parseLimit(limit, 200, 2000), offset: parseSafeInt(offset, 0),
    });
    const total = await context.db.users.countUserProfiles(opts);
    return { users: profiles, total };
  });

  app.get('/api/users/:uid', {
    schema: {
      params: { type: 'object', required: ['uid'], properties: { uid: uidParam } },
    },
  }, async (request, reply) => {
    const { uid } = request.params as Record<string, string>;
    const profile = await context.db.users.getUserProfile(decodeURIComponent(uid));
    if (!profile) return reply.code(404).send({ error: 'User not found' });
    return { user: profile };
  });
}
