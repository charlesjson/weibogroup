import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { registerContractRoute } from '../contracts/common.js';
import { dirname, resolve } from 'node:path';
import { rootLogger } from '../../logger.js';
import type { ViewerContext } from '../context.js';
import {
  archiveManagedAccountContract,
  createManagedAccountContract,
  deleteManagedAccountContract,
  listManagedAccountsContract,
  restoreManagedAccountContract,
  updateAccountOrderContract,
  updateGroupOrderContract,
  updateGroupTrackingContract,
  updateManagedAccountContract,
  type AccountGroupParams,
  type AccountListQuery,
  type AccountOrderBody,
  type AccountParams,
  type CreateAccountBody,
  type DeleteAccountQuery,
  type GroupOrderBody,
  type GroupTrackingBody,
  type UpdateAccountBody,
} from '../contracts/accounts.js';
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

const ACCOUNT_MUTATION_LEASE_TTL_SECONDS = 300 satisfies number;

async function profilePathError(
  context: ViewerContext,
  profileDir: string,
  accountId: string,
): Promise<{ error?: { code: string; error: string }; canonicalPath?: string }> {
  const root: string = resolve(context.config.profilesRootDir);
  const target: string = resolve(profileDir);
  // New path assignments are always one canonical directory directly under
  // profilesRootDir. This turns overlap into exact equality, which the unique
  // database index can enforce even across concurrent users.
  if (target === root || dirname(target) !== root) {
    return {
      error: {
        code: 'PROFILE_PATH_OUTSIDE_ROOT',
        error: 'profileDir must be a direct child of profilesRootDir',
      },
    };
  }
  const allAccounts: Awaited<ReturnType<typeof context.db.accounts.listAccounts>> =
    await context.db.accounts.listAccounts({ state: 'all' });
  for (const account of allAccounts) {
    if (account.accountId === accountId) continue;
    const other: string = resolve(account.profileDir);
    if (target === other || other.startsWith(`${target}/`) || target.startsWith(`${other}/`)) {
      return {
        error: { code: 'PROFILE_PATH_CONFLICT', error: 'profileDir overlaps another Weibo account profile' },
      };
    }
  }
  return { canonicalPath: target };
}

function isProfilePathConflict(error: unknown): boolean {
  const summary: ReturnType<typeof summarizeError> = summarizeError(error);
  return summary.code === '23505' && summary.constraint === 'uq_accounts_profile_dir';
}

export function registerAccountRoutes(app: FastifyInstance, context: ViewerContext): void {
  registerContractRoute<{ Querystring: AccountListQuery }>(
    app,
    listManagedAccountsContract,
    {},
    async (request) => ({
      accounts: (
        await context.db.accounts.listAccounts({
          state: request.query.state ?? 'all',
          ownerUserId: requirePrincipal(request).userId,
        })
      ).map((account) => ({
        ...account,
        enabled: account.enabled !== 0,
      })),
    }),
  );

  registerContractRoute<{ Body: CreateAccountBody }>(
    app,
    createManagedAccountContract,
    {},
    async (request, reply) => {
      const { accountId, profileDir, label, enabled }: CreateAccountBody = request.body;
      const ownerUserId: string = requirePrincipal(request).userId;
      const existing: Record<string, unknown> | undefined = await context.db.accounts.getAccount(accountId);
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

      if (await context.db.accounts.accountForVerifiedUid(accountId))
        return reply.code(409).send({
          code: 'ACCOUNT_ALREADY_OWNED',
          error: 'This Weibo identity is already bound',
        });

      // Onboarding swaps the browser profile under a lease keyed by the eventual
      // Weibo UID. Manual creation must use the same key so the two paths cannot
      // install or claim one UID concurrently.
      const createLeaseOwner: string = `viewer-create:${randomUUID()}`;
      if (
        !(await context.db.accounts.acquireAccountLease(
          accountId,
          createLeaseOwner,
          ACCOUNT_MUTATION_LEASE_TTL_SECONDS,
        ))
      ) {
        return reply.code(409).send({
          code: 'ACCOUNT_BUSY',
          error: 'This Weibo account is currently being added by another operation',
        });
      }
      try {
        // Re-check after acquiring the lease: another creator may have committed
        // between the optimistic read above and our lease acquisition.
        const claimed: Record<string, unknown> | undefined = await context.db.accounts.getAccount(accountId);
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

        const pathCheck: Awaited<ReturnType<typeof profilePathError>> = await profilePathError(
          context,
          profileDir,
          accountId,
        );
        if (pathCheck.error) return reply.code(409).send(pathCheck.error);
        const canonicalProfileDir: string = pathCheck.canonicalPath!;
        // A committed purge can leave only its hidden tombstone if the viewer
        // crashes before cleanup. Since this creator now owns the UID lease and
        // no account row exists, remove that old owner's profile before claim.
        await discardStagedAccountProfiles(canonicalProfileDir, context.config.profilesRootDir);
        let saved: boolean;
        try {
          saved = await context.db.accounts.insertNewAccount({
            accountId,
            ownerUserId,
            label: label || accountId,
            profileDir: canonicalProfileDir,
            enabled: enabled !== false,
          });
        } catch (error: unknown) {
          if (isProfilePathConflict(error)) {
            return reply.code(409).send({
              code: 'PROFILE_PATH_CONFLICT',
              error: 'profileDir is already assigned to another account',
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
    },
  );

  registerContractRoute<{ Params: AccountParams; Body: UpdateAccountBody }>(
    app,
    updateManagedAccountContract,
    {},
    async (request, reply) => {
      const { accountId }: AccountParams = request.params;
      const ownerUserId: string = requirePrincipal(request).userId;
      const existing: Record<string, unknown> | undefined = await context.db.accounts.getAccount(
        accountId,
        ownerUserId,
      );
      if (!existing) return reply.code(404).send({ code: 'ACCOUNT_NOT_FOUND', error: 'Account not found' });
      if (existing.archivedAt != null) {
        return reply
          .code(409)
          .send({ code: 'ACCOUNT_ARCHIVED', error: 'Restore the account before editing it' });
      }
      const body: UpdateAccountBody = request.body;
      let canonicalProfileDir: string | undefined;
      if (body.profileDir !== undefined) {
        const pathCheck: Awaited<ReturnType<typeof profilePathError>> = await profilePathError(
          context,
          body.profileDir,
          accountId,
        );
        if (pathCheck.error) return reply.code(409).send(pathCheck.error);
        canonicalProfileDir = pathCheck.canonicalPath;
      }
      try {
        await context.db.accounts.updateAccount(
          accountId,
          {
            label: body.label,
            profileDir: canonicalProfileDir,
            enabled: body.enabled,
          },
          ownerUserId,
        );
      } catch (error: unknown) {
        if (isProfilePathConflict(error)) {
          return reply.code(409).send({
            code: 'PROFILE_PATH_CONFLICT',
            error: 'profileDir is already assigned to another account',
          });
        }
        throw error;
      }
      return { ok: true, account: await context.db.accounts.getAccount(accountId, ownerUserId) };
    },
  );

  registerContractRoute<{ Params: AccountParams }>(
    app,
    archiveManagedAccountContract,
    {},
    async (request, reply) => {
      const account: Record<string, unknown> | undefined = await context.db.accounts.archiveAccount(
        request.params.accountId,
        requirePrincipal(request).userId,
      );
      if (!account) return reply.code(404).send({ code: 'ACCOUNT_NOT_FOUND', error: 'Account not found' });
      rootLogger.info({ accountId: request.params.accountId }, 'account archived');
      return { ok: true };
    },
  );

  registerContractRoute<{ Params: AccountParams }>(
    app,
    restoreManagedAccountContract,
    {},
    async (request, reply) => {
      const account: Record<string, unknown> | undefined = await context.db.accounts.restoreAccount(
        request.params.accountId,
        requirePrincipal(request).userId,
      );
      if (!account)
        return reply.code(404).send({ code: 'ACCOUNT_NOT_FOUND', error: 'Archived account not found' });
      rootLogger.info({ accountId: request.params.accountId }, 'account restored');
      return { ok: true };
    },
  );

  registerContractRoute<{ Params: AccountParams; Querystring: DeleteAccountQuery }>(
    app,
    deleteManagedAccountContract,
    {},
    async (request, reply) => {
      const { accountId }: AccountParams = request.params;
      const ownerUserId: string = requirePrincipal(request).userId;
      const account: Record<string, unknown> | undefined = await context.db.accounts.getAccount(
        accountId,
        ownerUserId,
      );
      if (!account) return reply.code(404).send({ code: 'ACCOUNT_NOT_FOUND', error: 'Account not found' });
      if (account.archivedAt == null) {
        return reply
          .code(409)
          .send({ code: 'ACCOUNT_NOT_ARCHIVED', error: 'Archive the account before permanent deletion' });
      }
      const workerKey: string =
        typeof account.configId === 'string' && account.configId ? account.configId : accountId;
      const now: number = await context.db.groups.currentEpoch();
      const activeLease:
        | { leaseKey: string; owner: string; expiresAt: number; acquiredAt: number; updatedAt: number }
        | undefined = (await context.db.accounts.listAccountLeases()).find(
        (lease) => (lease.leaseKey === workerKey || lease.leaseKey === accountId) && lease.expiresAt > now,
      );
      if (activeLease) {
        return reply.code(409).send({
          code: 'ACCOUNT_STILL_RUNNING',
          error: 'The collector is still draining this account; retry after its lease expires',
        });
      }

      const purgeLeaseOwner: string = `viewer-purge:${randomUUID()}`;
      if (
        !(await context.db.accounts.acquireAccountLease(
          workerKey,
          purgeLeaseOwner,
          ACCOUNT_MUTATION_LEASE_TTL_SECONDS,
        ))
      ) {
        return reply.code(409).send({
          code: 'ACCOUNT_STILL_RUNNING',
          error: 'The account became active; retry after its lease expires',
        });
      }

      let stagedProfile: StagedProfileDirectory | undefined;
      let purgeCommitted: boolean = false;
      try {
        const result: Awaited<ReturnType<typeof context.db.accounts.purgeAccount>> =
          await context.db.accounts.purgeAccount(accountId, ownerUserId, async (claimed) => {
            if ((request.query.deleteProfile ?? '1') === '1') {
              stagedProfile = await stageAccountProfileDirectory(
                String(claimed.profileDir),
                context.config.profilesRootDir,
              );
            }
          });
        if (!result) return reply.code(404).send({ code: 'ACCOUNT_NOT_FOUND', error: 'Account not found' });
        purgeCommitted = true;
        if (stagedProfile) {
          await discardStagedProfileDirectory(stagedProfile).catch((error: unknown) => {
            rootLogger.warn(
              { accountId, err: error instanceof Error ? error.message : String(error) },
              'staged profile cleanup failed',
            );
          });
        }
        const profileRemoved: boolean = Boolean(stagedProfile);
        rootLogger.info(
          { accountId, profileRemoved, deleted: result.deleted },
          'account permanently deleted',
        );
        return { ok: true, profileRemoved, result };
      } catch (error: unknown) {
        if (error instanceof UnsafeProfilePathError) {
          return reply.code(409).send({
            code: 'PROFILE_PATH_OUTSIDE_ROOT',
            error:
              'The profile path is outside profilesRootDir; retry with deleteProfile=0 after cleaning it manually',
          });
        }
        throw error;
      } finally {
        if (stagedProfile && !purgeCommitted) {
          await restoreStagedProfileDirectory(stagedProfile).catch((error: unknown) => {
            rootLogger.error(
              { accountId, err: error instanceof Error ? error.message : String(error) },
              'staged profile restore failed',
            );
          });
        }
        await context.db.accounts.releaseAccountLease(workerKey, purgeLeaseOwner).catch(() => undefined);
      }
    },
  );

  registerContractRoute<{ Params: AccountGroupParams; Body: GroupTrackingBody }>(
    app,
    updateGroupTrackingContract,
    {},
    async (request, reply) => {
      const { accountId, groupId }: AccountGroupParams = request.params;
      const ownerUserId: string = requirePrincipal(request).userId;
      await context.db.groups.setGroupTracked(accountId, groupId, request.body.tracked, ownerUserId);
      if (!(await context.db.groups.getGroup(accountId, groupId, ownerUserId))) {
        return reply.code(404).send({ code: 'GROUP_NOT_FOUND', error: 'Group not found' });
      }
      if (request.body.tracked) {
        // Mirror runStartupCollectionPass so newly-tracked groups do not have
        // to wait for a collector restart to get initial history & member sync.
        if (
          context.config.historyScrollPages > 0 &&
          !(await context.db.groups.hasCompletedInitialBackfillJob(accountId, groupId))
        ) {
          await context.db.groups
            .enqueueInitialBackfillJob(accountId, groupId, {
              requestCount: context.config.queryCount,
              requestedPages: context.config.historyScrollPages,
            })
            .catch(() => undefined);
        }
        await context.db.groups.enqueueProfileSyncJob(accountId, groupId).catch(() => undefined);
      }
      return { ok: true };
    },
  );

  registerContractRoute<{ Params: AccountParams; Body: GroupOrderBody }>(
    app,
    updateGroupOrderContract,
    {},
    async (request, reply) => {
      const { accountId }: AccountParams = request.params;
      const { groupIds }: GroupOrderBody = request.body;
      const ownerUserId: string = requirePrincipal(request).userId;
      if (!(await context.db.accounts.getAccount(accountId, ownerUserId))) {
        return reply.code(404).send({ code: 'ACCOUNT_NOT_FOUND', error: 'Account not found' });
      }
      await context.db.groups.setGroupOrder(accountId, groupIds, ownerUserId);
      return { ok: true };
    },
  );

  registerContractRoute<{ Body: AccountOrderBody }>(
    app,
    updateAccountOrderContract,
    {},
    async (request, reply) => {
      const saved: boolean = await context.db.accounts.setAccountOrder(
        request.body.accountIds,
        requirePrincipal(request).userId,
      );
      if (!saved) {
        return reply.code(409).send({
          code: 'ACCOUNT_ORDER_STALE',
          error: 'The account list changed; reload it before saving a new order',
        });
      }
      return { ok: true };
    },
  );
}
