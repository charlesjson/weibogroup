import type { FastifyInstance } from 'fastify';
import type { ViewerContext } from '../context.js';

const accountIdParam = { type: 'string' as const };
const groupIdParam = { type: 'string' as const };

export function registerAccountRoutes(app: FastifyInstance, context: ViewerContext): void {
  app.post<{ Body: { accountId: string; profileDir: string; label?: string; enabled?: boolean } }>('/api/admin/accounts', {
    schema: {
      body: {
        type: 'object', required: ['accountId', 'profileDir'],
        properties: {
          accountId: { type: 'string', minLength: 1 },
          profileDir: { type: 'string', minLength: 1 },
          label: { type: 'string' },
          enabled: { type: 'boolean' },
        },
      },
    },
  }, async (request) => {
    const { accountId, profileDir, label, enabled } = request.body;
    await context.db.accounts.upsertAccount({
      accountId,
      label: label || accountId,
      profileDir,
      enabled: enabled !== false,
    });
    return { ok: true, account: await context.db.accounts.getAccount(accountId) };
  });

  app.patch('/api/admin/accounts/:accountId', {
    schema: {
      params: {
        type: 'object', required: ['accountId'],
        properties: { accountId: accountIdParam },
      },
      body: {
        type: 'object',
        properties: {
          label: { type: 'string' },
          profileDir: { type: 'string', minLength: 1 },
          enabled: { type: 'boolean' },
        },
      },
    },
  }, async (request) => {
    const { accountId } = request.params as Record<string, string>;
    const body = request.body as { label?: string; profileDir?: string; enabled?: boolean };
    const id = decodeURIComponent(accountId);
    await context.db.accounts.updateAccount(id, {
      label: body.label,
      profileDir: body.profileDir,
      enabled: body.enabled,
    });
    return { ok: true, account: await context.db.accounts.getAccount(id) };
  });

  app.patch<{
    Params: { accountId: string; groupId: string };
    Body: { tracked: boolean };
  }>('/api/admin/accounts/:accountId/groups/:groupId', {
    schema: {
      params: {
        type: 'object', required: ['accountId', 'groupId'],
        properties: { accountId: accountIdParam, groupId: groupIdParam },
      },
      body: { type: 'object', required: ['tracked'], properties: { tracked: { type: 'boolean' } } },
    },
  }, async (request) => {
    const { accountId, groupId } = request.params;
    await context.db.groups.setGroupTracked(
      decodeURIComponent(accountId), decodeURIComponent(groupId), request.body.tracked,
    );
    return { ok: true };
  });

  app.patch('/api/admin/accounts/:accountId/groups/order', {
    schema: {
      params: {
        type: 'object', required: ['accountId'],
        properties: { accountId: accountIdParam },
      },
      body: {
        type: 'object',
        required: ['groupIds'],
        properties: {
          groupIds: { type: 'array', minItems: 1, items: { type: 'string', minLength: 1 } },
        },
      },
    },
  }, async (request) => {
    const { accountId } = request.params as Record<string, string>;
    const { groupIds } = request.body as { groupIds: string[] };
    await context.db.groups.setGroupOrder(decodeURIComponent(accountId), groupIds.map(String));
    return { ok: true };
  });

}
