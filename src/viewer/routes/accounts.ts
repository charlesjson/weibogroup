import type { FastifyInstance } from 'fastify';
import type { ViewerContext } from '../context.js';

const accountIdParam = { type: 'string' as const };
const groupIdParam = { type: 'string' as const };

interface AccountParams {
  accountId: string;
}

interface UpdateAccountBody {
  label?: string;
  profileDir?: string;
  enabled?: boolean;
}

interface GroupOrderBody {
  groupIds: string[];
}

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

  app.patch<{ Params: AccountParams; Body: UpdateAccountBody }>('/api/admin/accounts/:accountId', {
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
    const { accountId } = request.params;
    const body = request.body;
    await context.db.accounts.updateAccount(accountId, {
      label: body.label,
      profileDir: body.profileDir,
      enabled: body.enabled,
    });
    return { ok: true, account: await context.db.accounts.getAccount(accountId) };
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
      accountId, groupId, request.body.tracked,
    );
    return { ok: true };
  });

  app.patch<{ Params: AccountParams; Body: GroupOrderBody }>('/api/admin/accounts/:accountId/groups/order', {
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
    const { accountId } = request.params;
    const { groupIds } = request.body;
    await context.db.groups.setGroupOrder(accountId, groupIds);
    return { ok: true };
  });

}
