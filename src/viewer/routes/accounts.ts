import type { FastifyInstance } from 'fastify';
import { rootLogger } from '../../logger.js';
import type { ViewerContext } from '../context.js';
import { accountSchema, apiErrorSchema } from './v1-schemas.js';
import { removeAccountProfileDirectory, UnsafeProfilePathError } from '../services/account-profile.js';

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

interface DeleteAccountQuery {
  deleteProfile?: '0' | '1';
}

export function registerAccountRoutes(app: FastifyInstance, context: ViewerContext): void {
  app.get<{ Querystring: { state?: 'active' | 'archived' | 'all' } }>('/api/admin/accounts', {
    schema: {
      hide: true,
      querystring: {
        type: 'object', additionalProperties: false,
        properties: { state: { type: 'string', enum: ['active', 'archived', 'all'], default: 'all' } },
      },
      response: {
        200: {
          type: 'object', additionalProperties: false, required: ['accounts'],
          properties: { accounts: { type: 'array', items: accountSchema } },
        },
      },
    },
  }, async (request) => ({
    accounts: (await context.db.accounts.listAccounts({ state: request.query.state ?? 'all' })).map((account) => ({
      ...account,
      enabled: account.enabled !== 0,
    })),
  }));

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
  }, async (request, reply) => {
    const { accountId, profileDir, label, enabled } = request.body;
    const existing = await context.db.accounts.getAccount(accountId);
    if (existing?.archivedAt != null) {
      return reply.code(409).send({
        code: 'ACCOUNT_ARCHIVED',
        error: 'Restore the archived account instead of creating another account with the same ID',
      });
    }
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
  }, async (request, reply) => {
    const { accountId } = request.params;
    const existing = await context.db.accounts.getAccount(accountId);
    if (!existing) return reply.code(404).send({ code: 'ACCOUNT_NOT_FOUND', error: 'Account not found' });
    if (existing.archivedAt != null) {
      return reply.code(409).send({ code: 'ACCOUNT_ARCHIVED', error: 'Restore the account before editing it' });
    }
    const body = request.body;
    await context.db.accounts.updateAccount(accountId, {
      label: body.label,
      profileDir: body.profileDir,
      enabled: body.enabled,
    });
    return { ok: true, account: await context.db.accounts.getAccount(accountId) };
  });

  app.post<{ Params: AccountParams }>('/api/admin/accounts/:accountId/archive', {
    schema: {
      hide: true,
      params: {
        type: 'object', additionalProperties: false, required: ['accountId'],
        properties: { accountId: accountIdParam },
      },
      response: {
        200: { type: 'object', additionalProperties: false, required: ['ok'], properties: { ok: { type: 'boolean' } } },
        404: apiErrorSchema,
      },
    },
  }, async (request, reply) => {
    const account = await context.db.accounts.archiveAccount(request.params.accountId);
    if (!account) return reply.code(404).send({ code: 'ACCOUNT_NOT_FOUND', error: 'Account not found' });
    rootLogger.info({ accountId: request.params.accountId }, 'account archived');
    return { ok: true };
  });

  app.post<{ Params: AccountParams }>('/api/admin/accounts/:accountId/restore', {
    schema: {
      hide: true,
      params: {
        type: 'object', additionalProperties: false, required: ['accountId'],
        properties: { accountId: accountIdParam },
      },
      response: {
        200: { type: 'object', additionalProperties: false, required: ['ok'], properties: { ok: { type: 'boolean' } } },
        404: apiErrorSchema,
      },
    },
  }, async (request, reply) => {
    const account = await context.db.accounts.restoreAccount(request.params.accountId);
    if (!account) return reply.code(404).send({ code: 'ACCOUNT_NOT_FOUND', error: 'Archived account not found' });
    rootLogger.info({ accountId: request.params.accountId }, 'account restored');
    return { ok: true };
  });

  app.delete<{ Params: AccountParams; Querystring: DeleteAccountQuery }>('/api/admin/accounts/:accountId', {
    schema: {
      hide: true,
      params: {
        type: 'object', additionalProperties: false, required: ['accountId'],
        properties: { accountId: accountIdParam },
      },
      querystring: {
        type: 'object', additionalProperties: false,
        properties: {
          deleteProfile: {
            type: 'string', enum: ['0', '1'], default: '1',
            description: 'Set to 0 only when a legacy profile path is intentionally managed outside profilesRootDir.',
          },
        },
      },
      response: {
        200: {
          type: 'object', additionalProperties: false, required: ['ok', 'profileRemoved', 'result'],
          properties: {
            ok: { type: 'boolean' }, profileRemoved: { type: 'boolean' },
            result: { type: 'object', additionalProperties: true },
          },
        },
        404: apiErrorSchema,
        409: apiErrorSchema,
      },
    },
  }, async (request, reply) => {
    const { accountId } = request.params;
    const account = await context.db.accounts.getAccount(accountId);
    if (!account) return reply.code(404).send({ code: 'ACCOUNT_NOT_FOUND', error: 'Account not found' });
    if (account.archivedAt == null) {
      return reply.code(409).send({ code: 'ACCOUNT_NOT_ARCHIVED', error: 'Archive the account before permanent deletion' });
    }
    const workerKey = typeof account.configId === 'string' && account.configId ? account.configId : accountId;
    const now = await context.db.groups.currentEpoch();
    const activeLease = (await context.db.accounts.listAccountLeases()).find((lease) => (
      (lease.leaseKey === workerKey || lease.leaseKey === accountId) && lease.expiresAt > now
    ));
    if (activeLease) {
      return reply.code(409).send({
        code: 'ACCOUNT_STILL_RUNNING',
        error: 'The collector is still draining this account; retry after its lease expires',
      });
    }

    let profileRemoved = false;
    if ((request.query.deleteProfile ?? '1') === '1') {
      try {
        profileRemoved = await removeAccountProfileDirectory(String(account.profileDir), context.config.profilesRootDir);
      } catch (error) {
        if (error instanceof UnsafeProfilePathError) {
          return reply.code(409).send({
            code: 'PROFILE_PATH_OUTSIDE_ROOT',
            error: 'The profile path is outside profilesRootDir; retry with deleteProfile=0 after cleaning it manually',
          });
        }
        throw error;
      }
    }
    const result = await context.db.accounts.purgeAccount(accountId);
    if (!result) return reply.code(404).send({ code: 'ACCOUNT_NOT_FOUND', error: 'Account not found' });
    rootLogger.info({ accountId, profileRemoved, deleted: result.deleted }, 'account permanently deleted');
    return { ok: true, profileRemoved, result };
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
