import type { FastifyInstance } from 'fastify';
import type { ViewerContext } from '../context.js';
import { parseLimit, parseSafeInt, withActiveFlag } from '../services/common.js';

const accountIdParam = { type: 'string' as const };
const groupIdParam = { type: 'string' as const };
const accountIdQS = { type: 'string' as const, minLength: 1 };
const groupIdQS = { type: 'string' as const, minLength: 1 };

export function registerAccountRoutes(app: FastifyInstance, context: ViewerContext): void {
  // Accounts
  app.get('/api/accounts', async () => ({ accounts: await context.db.accounts.listAccounts() }));

  app.post('/api/admin/accounts', {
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
    const { accountId, profileDir, label, enabled } = request.body as Record<string, unknown>;
    await context.db.accounts.upsertAccount({
      accountId: String(accountId),
      label: String(label || accountId),
      profileDir: String(profileDir),
      enabled: enabled !== false,
    });
    return { ok: true, account: await context.db.accounts.getAccount(String(accountId)) };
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

  // Groups
  app.get('/api/accounts/:accountId/groups', {
    schema: { params: { type: 'object', required: ['accountId'], properties: { accountId: accountIdParam } } },
  }, async (request) => {
    const { accountId } = request.params as Record<string, string>;
    return { groups: withActiveFlag(context, await context.db.groups.listGroups(decodeURIComponent(accountId))) };
  });

  app.patch('/api/admin/accounts/:accountId/groups/:groupId', {
    schema: {
      params: {
        type: 'object', required: ['accountId', 'groupId'],
        properties: { accountId: accountIdParam, groupId: groupIdParam },
      },
      body: { type: 'object', required: ['tracked'], properties: { tracked: { type: 'boolean' } } },
    },
  }, async (request) => {
    const { accountId, groupId } = request.params as Record<string, string>;
    const { tracked } = request.body as Record<string, unknown>;
    await context.db.groups.setGroupTracked(decodeURIComponent(accountId), decodeURIComponent(groupId), Boolean(tracked));
    return { ok: true };
  });

  app.get('/api/groups', {
    schema: {
      querystring: {
        type: 'object', properties: { accountId: { type: 'string' } },
      },
    },
  }, async (request) => {
    const { accountId } = (request.query || {}) as Record<string, string | undefined>;
    return { groups: withActiveFlag(context, await context.db.groups.listGroups(accountId || undefined)) };
  });

  // Members
  app.get('/api/accounts/:accountId/groups/:groupId/members', {
    schema: {
      params: {
        type: 'object', required: ['accountId', 'groupId'],
        properties: { accountId: accountIdParam, groupId: groupIdParam },
      },
      querystring: {
        type: 'object',
        properties: {
          limit: { type: 'string', pattern: '^\\d+$' },
          offset: { type: 'string', pattern: '^\\d+$' },
        },
      },
    },
  }, async (request) => {
    const { accountId, groupId } = request.params as Record<string, string>;
    const { limit, offset } = (request.query || {}) as Record<string, string | undefined>;
    const aid = decodeURIComponent(accountId);
    const gid = decodeURIComponent(groupId);
    const profiles = await context.db.users.listUserProfiles({
      accountId: aid, groupId: gid,
      limit: parseLimit(limit, 200, 2000),
      offset: parseSafeInt(offset, 0),
    });
    const total = await context.db.users.getGroupMemberCount(aid, gid);
    return { members: profiles, total };
  });
}
