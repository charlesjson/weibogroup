import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { dirname, resolve } from 'node:path';
import { rootLogger } from '../../logger.js';
import type { ViewerContext } from '../context.js';
import { apiErrorSchema, managedAccountSchema } from './v1-schemas.js';
import {
  discardStagedAccountProfiles,
  discardStagedProfileDirectory,
  restoreStagedProfileDirectory,
  stageAccountProfileDirectory,
  type StagedProfileDirectory,
  UnsafeProfilePathError,
} from '../../services/account-profile.js';
import { requirePrincipal } from '../user-auth.js';
import { summarizeError } from '../../utils/error-summary.js';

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

const ACCOUNT_MUTATION_LEASE_TTL_SECONDS = 300;

async function profilePathError(
  context: ViewerContext,
  profileDir: string,
  accountId: string,
): Promise<{ error?: { code: string; error: string }; canonicalPath?: string }> {
  const root = resolve(context.config.profilesRootDir);
  const target = resolve(profileDir);
  // New path assignments are always one canonical directory directly under
  // profilesRootDir. This turns overlap into exact equality, which the unique
  // database index can enforce even across concurrent users.
  if (target === root || dirname(target) !== root) {
    return { error: { code: 'PROFILE_PATH_OUTSIDE_ROOT', error: 'profileDir must be a direct child of profilesRootDir' } };
  }
  const allAccounts = await context.db.accounts.listAccounts({ state: 'all' });
  for (const account of allAccounts) {
    if (account.accountId === accountId) continue;
    const other = resolve(account.profileDir);
    if (target === other || other.startsWith(`${target}/`) || target.startsWith(`${other}/`)) {
      return { error: { code: 'PROFILE_PATH_CONFLICT', error: 'profileDir overlaps another Weibo account profile' } };
    }
  }
  return { canonicalPath: target };
}

function isProfilePathConflict(error: unknown): boolean {
  const summary = summarizeError(error);
  return summary.code === '23505' && summary.constraint === 'uq_accounts_profile_dir';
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
          properties: { accounts: { type: 'array', items: managedAccountSchema } },
        },
      },
    },
  }, async (request) => ({
    accounts: (await context.db.accounts.listAccounts({
      state: request.query.state ?? 'all',
      ownerUserId: requirePrincipal(request).userId,
    })).map((account) => ({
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
    const ownerUserId = requirePrincipal(request).userId;
    const existing = await context.db.accounts.getAccount(accountId);
    if (existing?.ownerUserId === ownerUserId && existing.archivedAt != null) {
      return reply.code(409).send({
        code: 'ACCOUNT_ARCHIVED',
        error: 'Restore the archived account instead of creating another account with the same ID',
      });
    }
    if (existing) {
      return reply.code(409).send({
        code: 'ACCOUNT_ALREADY_OWNED',
        error: 'This Weibo account already belongs to another user',
      });
    }

    // Onboarding swaps the browser profile under a lease keyed by the eventual
    // Weibo UID. Manual creation must use the same key so the two paths cannot
    // install or claim one UID concurrently.
    const createLeaseOwner = `viewer-create:${randomUUID()}`;
    if (!await context.db.accounts.acquireAccountLease(
      accountId, createLeaseOwner, ACCOUNT_MUTATION_LEASE_TTL_SECONDS,
    )) {
      return reply.code(409).send({
        code: 'ACCOUNT_BUSY',
        error: 'This Weibo account is currently being added by another operation',
      });
    }
    try {
      // Re-check after acquiring the lease: another creator may have committed
      // between the optimistic read above and our lease acquisition.
      const claimed = await context.db.accounts.getAccount(accountId);
      if (claimed?.ownerUserId === ownerUserId && claimed.archivedAt != null) {
        return reply.code(409).send({
          code: 'ACCOUNT_ARCHIVED',
          error: 'Restore the archived account instead of creating another account with the same ID',
        });
      }
      if (claimed) {
        return reply.code(409).send({
          code: 'ACCOUNT_ALREADY_OWNED',
          error: 'This Weibo account already belongs to another user',
        });
      }

      const pathCheck = await profilePathError(context, profileDir, accountId);
      if (pathCheck.error) return reply.code(409).send(pathCheck.error);
      const canonicalProfileDir = pathCheck.canonicalPath!;
      // A committed purge can leave only its hidden tombstone if the viewer
      // crashes before cleanup. Since this creator now owns the UID lease and
      // no account row exists, remove that old owner's profile before claim.
      await discardStagedAccountProfiles(canonicalProfileDir, context.config.profilesRootDir);
      let saved: boolean;
      try {
        saved = await context.db.accounts.upsertAccount({
          accountId,
          ownerUserId,
          label: label || accountId,
          profileDir: canonicalProfileDir,
          enabled: enabled !== false,
        });
      } catch (error) {
        if (isProfilePathConflict(error)) {
          return reply.code(409).send({
            code: 'PROFILE_PATH_CONFLICT', error: 'profileDir is already assigned to another account',
          });
        }
        throw error;
      }
      if (!saved) {
        return reply.code(409).send({
          code: 'ACCOUNT_ALREADY_OWNED',
          error: 'This Weibo account already belongs to another user',
        });
      }
      return { ok: true, account: await context.db.accounts.getAccount(accountId, ownerUserId) };
    } finally {
      await context.db.accounts.releaseAccountLease(accountId, createLeaseOwner).catch(() => undefined);
    }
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
    const ownerUserId = requirePrincipal(request).userId;
    const existing = await context.db.accounts.getAccount(accountId, ownerUserId);
    if (!existing) return reply.code(404).send({ code: 'ACCOUNT_NOT_FOUND', error: 'Account not found' });
    if (existing.archivedAt != null) {
      return reply.code(409).send({ code: 'ACCOUNT_ARCHIVED', error: 'Restore the account before editing it' });
    }
    const body = request.body;
    let canonicalProfileDir: string | undefined;
    if (body.profileDir !== undefined) {
      const pathCheck = await profilePathError(context, body.profileDir, accountId);
      if (pathCheck.error) return reply.code(409).send(pathCheck.error);
      canonicalProfileDir = pathCheck.canonicalPath;
    }
    try {
      await context.db.accounts.updateAccount(accountId, {
        label: body.label,
        profileDir: canonicalProfileDir,
        enabled: body.enabled,
      }, ownerUserId);
    } catch (error) {
      if (isProfilePathConflict(error)) {
        return reply.code(409).send({
          code: 'PROFILE_PATH_CONFLICT', error: 'profileDir is already assigned to another account',
        });
      }
      throw error;
    }
    return { ok: true, account: await context.db.accounts.getAccount(accountId, ownerUserId) };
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
    const account = await context.db.accounts.archiveAccount(
      request.params.accountId, requirePrincipal(request).userId,
    );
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
    const account = await context.db.accounts.restoreAccount(
      request.params.accountId, requirePrincipal(request).userId,
    );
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
    const ownerUserId = requirePrincipal(request).userId;
    const account = await context.db.accounts.getAccount(accountId, ownerUserId);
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

    const purgeLeaseOwner = `viewer-purge:${randomUUID()}`;
    if (!await context.db.accounts.acquireAccountLease(
      workerKey, purgeLeaseOwner, ACCOUNT_MUTATION_LEASE_TTL_SECONDS,
    )) {
      return reply.code(409).send({
        code: 'ACCOUNT_STILL_RUNNING',
        error: 'The account became active; retry after its lease expires',
      });
    }

    let stagedProfile: StagedProfileDirectory | undefined;
    let purgeCommitted = false;
    try {
      const result = await context.db.accounts.purgeAccount(accountId, ownerUserId, async (claimed) => {
        if ((request.query.deleteProfile ?? '1') === '1') {
          stagedProfile = await stageAccountProfileDirectory(
            String(claimed.profileDir), context.config.profilesRootDir,
          );
        }
      });
      if (!result) return reply.code(404).send({ code: 'ACCOUNT_NOT_FOUND', error: 'Account not found' });
      purgeCommitted = true;
      if (stagedProfile) {
        await discardStagedProfileDirectory(stagedProfile).catch((error: unknown) => {
          rootLogger.warn({ accountId, err: error instanceof Error ? error.message : String(error) }, 'staged profile cleanup failed');
        });
      }
      const profileRemoved = Boolean(stagedProfile);
      rootLogger.info({ accountId, profileRemoved, deleted: result.deleted }, 'account permanently deleted');
      return { ok: true, profileRemoved, result };
    } catch (error) {
      if (error instanceof UnsafeProfilePathError) {
        return reply.code(409).send({
          code: 'PROFILE_PATH_OUTSIDE_ROOT',
          error: 'The profile path is outside profilesRootDir; retry with deleteProfile=0 after cleaning it manually',
        });
      }
      throw error;
    } finally {
      if (stagedProfile && !purgeCommitted) {
        await restoreStagedProfileDirectory(stagedProfile).catch((error: unknown) => {
          rootLogger.error({ accountId, err: error instanceof Error ? error.message : String(error) }, 'staged profile restore failed');
        });
      }
      await context.db.accounts.releaseAccountLease(workerKey, purgeLeaseOwner).catch(() => undefined);
    }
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
  }, async (request, reply) => {
    const { accountId, groupId } = request.params;
    const ownerUserId = requirePrincipal(request).userId;
    await context.db.groups.setGroupTracked(
      accountId, groupId, request.body.tracked, ownerUserId,
    );
    if (!await context.db.groups.getGroup(accountId, groupId, ownerUserId)) {
      return reply.code(404).send({ code: 'GROUP_NOT_FOUND', error: 'Group not found' });
    }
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
  }, async (request, reply) => {
    const { accountId } = request.params;
    const { groupIds } = request.body;
    const ownerUserId = requirePrincipal(request).userId;
    if (!await context.db.accounts.getAccount(accountId, ownerUserId)) {
      return reply.code(404).send({ code: 'ACCOUNT_NOT_FOUND', error: 'Account not found' });
    }
    await context.db.groups.setGroupOrder(accountId, groupIds, ownerUserId);
    return { ok: true };
  });

}
