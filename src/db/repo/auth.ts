import { randomUUID } from 'node:crypto';
import { and, eq, gt, inArray, isNotNull, isNull, lt, ne, or, sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { appUsers, externalIdentities, securityAuditEvents, userSessions } from '../schema.js';
import type * as schema from '../schema.js';
import { nowEpochSql } from '../shared.js';
import { BOOTSTRAP_OWNER_ID } from '../ownership.js';
import { summarizeError } from '../../utils/error-summary.js';
import { rootLogger } from '../../logger.js';
import { isValidUsername, normalizeUsername } from '../../auth/password.js';
import type { QueryResult } from 'pg';

export { BOOTSTRAP_OWNER_ID } from '../ownership.js';

export type AppUserRole = 'admin' | 'user';
export type AppUserStatus = 'pending' | 'active' | 'disabled';

export interface AppUserRecord {
  id: string;
  username: string;
  role: AppUserRole;
  status: AppUserStatus;
  lastLoginAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface AuthenticatedUser extends AppUserRecord {
  passwordHash: string;
}

export interface ManagedAppUserRecord extends AppUserRecord {
  accountCount: number;
  apiTokenCount: number;
  ruleCount: number;
  activeSessionCount: number;
}

export interface SecurityAuditRecord {
  id: number;
  actorUserId: string | null;
  targetUserId: string | null;
  actorUsername: string | null;
  targetUsername: string | null;
  action: string;
  outcome: 'success' | 'failure';
  ipAddress: string | null;
  userAgent: string | null;
  detailJson: Record<string, unknown>;
  createdAt: number;
}

export class RegistrationDisabledError extends Error {}
export class UsernameTakenError extends Error {}
export class ManagedUserNotFoundError extends Error {}
export class SelfUserManagementError extends Error {}
export class AdministratorRequiredError extends Error {}
export class LastAdministratorError extends Error {}
export class PlatformAdministratorRequiredError extends Error {}
export class ExternalIdentityConflictError extends Error {}

// Serializes administrator mutations that can change who is allowed to manage
// users. Row locks alone are insufficient when two administrators target each
// other concurrently because each transaction would otherwise validate a
// stale actor role before either update commits.
const ADMIN_MANAGEMENT_LOCK_KEY = 20_260_731 satisfies number;

function isUsernameConflict(error: unknown): boolean {
  return summarizeError(error).code === '23505';
}

function publicUser(row: typeof appUsers.$inferSelect): AppUserRecord {
  return {
    id: row.id,
    username: row.username,
    role: row.role as AppUserRole,
    status: row.status as AppUserStatus,
    lastLoginAt: row.lastLoginAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export class AuthRepo {
  constructor(private db: NodePgDatabase<typeof schema>) {}

  async registrationStatus(): Promise<{ setupRequired: boolean; activeUsers: number }> {
    const rows: { activeUsers: number; setupRequired: boolean }[] = await this.db
      .select({
        activeUsers: sql<number>`count(*) FILTER (WHERE ${appUsers.status} = 'active')::int`,
        setupRequired: sql<boolean>`bool_or(${appUsers.id} = ${BOOTSTRAP_OWNER_ID} AND ${appUsers.status} = 'pending')`,
      })
      .from(appUsers);
    const activeUsers: number = Number(rows[0]?.activeUsers ?? 0);
    return {
      setupRequired: activeUsers === 0 && Boolean(rows[0]?.setupRequired),
      activeUsers,
    };
  }

  async register(input: {
    username: string;
    passwordHash: string;
    registrationEnabled: boolean;
  }): Promise<AppUserRecord> {
    try {
      return await this.db.transaction(async (tx) => {
        await tx.execute(sql`SELECT id FROM app_users WHERE id = ${BOOTSTRAP_OWNER_ID} FOR UPDATE`);
        const statusRows: QueryResult<Record<string, unknown>> = await tx.execute(sql<{
          setup_required: boolean;
          active_users: number;
        }>`
          SELECT
            bool_or(id = ${BOOTSTRAP_OWNER_ID} AND status = 'pending') AS setup_required,
            count(*) FILTER (WHERE status = 'active')::int AS active_users
          FROM app_users
        `);
        const status: Record<string, unknown> = statusRows.rows[0];
        const setupRequired: boolean = Boolean(status?.setup_required);
        const activeUsers: number = Number(status?.active_users ?? 0);
        if (setupRequired && activeUsers === 0) {
          const [row]: (typeof appUsers.$inferSelect)[] = await tx
            .update(appUsers)
            .set({
              username: input.username,
              passwordHash: input.passwordHash,
              status: 'active',
              role: 'admin',
              updatedAt: nowEpochSql,
            })
            .where(and(eq(appUsers.id, BOOTSTRAP_OWNER_ID), eq(appUsers.status, 'pending')))
            .returning();
          if (!row) throw new Error('Bootstrap owner was activated concurrently');
          return publicUser(row);
        }
        if (!input.registrationEnabled) throw new RegistrationDisabledError('Registration is disabled');
        const [row]: (typeof appUsers.$inferSelect)[] = await tx
          .insert(appUsers)
          .values({
            id: randomUUID(),
            username: input.username,
            passwordHash: input.passwordHash,
            role: 'user',
            status: 'active',
            createdAt: nowEpochSql,
            updatedAt: nowEpochSql,
          })
          .returning();
        if (!row) throw new Error('User insert returned no row');
        return publicUser(row);
      });
    } catch (error: unknown) {
      // Drizzle wraps node-postgres failures in DrizzleQueryError, so inspect
      // the cause chain rather than assuming the SQLSTATE is on the top level.
      if (isUsernameConflict(error)) {
        throw new UsernameTakenError('Username is already registered');
      }
      throw error;
    }
  }

  async findForLogin(username: string): Promise<AuthenticatedUser | undefined> {
    const [row]: (typeof appUsers.$inferSelect)[] = await this.db
      .select()
      .from(appUsers)
      .where(and(eq(appUsers.username, username), eq(appUsers.status, 'active')))
      .limit(1);
    if (!row?.passwordHash) return undefined;
    return { ...publicUser(row), passwordHash: row.passwordHash };
  }

  async findCredentialsById(userId: string): Promise<AuthenticatedUser | undefined> {
    const [row]: (typeof appUsers.$inferSelect)[] = await this.db
      .select()
      .from(appUsers)
      .where(and(eq(appUsers.id, userId), eq(appUsers.status, 'active')))
      .limit(1);
    if (!row?.passwordHash) return undefined;
    return { ...publicUser(row), passwordHash: row.passwordHash };
  }

  async externalIdentityUserId(issuer: string, subject: string): Promise<string | undefined> {
    const [row]: { userId: string }[] = await this.db
      .select({ userId: externalIdentities.userId })
      .from(externalIdentities)
      .where(and(eq(externalIdentities.issuer, issuer), eq(externalIdentities.subject, subject)))
      .limit(1);
    return row?.userId;
  }

  async linkExternalIdentity(input: {
    issuer: string;
    subject: string;
    userId: string;
    expectedPasswordHash: string;
  }): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const [user]: (typeof appUsers.$inferSelect)[] = await tx
        .select()
        .from(appUsers)
        .where(eq(appUsers.id, input.userId))
        .for('update');
      if (user?.status !== 'active' || user.passwordHash !== input.expectedPasswordHash) return false;
      await tx
        .insert(externalIdentities)
        .values({ issuer: input.issuer, subject: input.subject, userId: user.id, createdAt: nowEpochSql })
        .onConflictDoNothing();
      const [identity]: (typeof externalIdentities.$inferSelect)[] = await tx
        .select()
        .from(externalIdentities)
        .where(
          and(eq(externalIdentities.issuer, input.issuer), eq(externalIdentities.subject, input.subject)),
        );
      if (identity.userId !== user.id) throw new ExternalIdentityConflictError('Identity is already linked');
      return true;
    });
  }

  async provisionExternalUser(input: {
    issuer: string;
    subject: string;
    platformAdministrator: boolean;
    passwordHash: string;
    registrationEnabled: boolean;
    username?: string;
  }): Promise<AppUserRecord> {
    return this.db.transaction(async (tx) => {
      // Share the bootstrap lock with local registration. Identity creation
      // and account activation commit together, including the first admin.
      await tx.execute(sql`SELECT id FROM app_users WHERE id = ${BOOTSTRAP_OWNER_ID} FOR UPDATE`);
      const [existing]: {
        user: {
          id: string;
          username: string;
          passwordHash: string | null;
          role: string;
          status: string;
          lastLoginAt: number | null;
          createdAt: number;
          updatedAt: number;
        };
      }[] = await tx
        .select({ user: appUsers })
        .from(externalIdentities)
        .innerJoin(appUsers, eq(externalIdentities.userId, appUsers.id))
        .where(
          and(eq(externalIdentities.issuer, input.issuer), eq(externalIdentities.subject, input.subject)),
        );
      if (existing) return publicUser(existing.user);
      const rows: QueryResult<Record<string, unknown>> = await tx.execute(sql<{
        pending: boolean;
        active: number;
      }>`SELECT
        bool_or(id = ${BOOTSTRAP_OWNER_ID} AND status = 'pending') AS pending,
        count(*) FILTER (WHERE status = 'active')::int AS active FROM app_users`);
      const bootstrap: boolean = Boolean(rows.rows[0]?.pending) && Number(rows.rows[0]?.active ?? 0) === 0;
      if (bootstrap && !input.platformAdministrator) throw new PlatformAdministratorRequiredError();
      if (!bootstrap && !input.registrationEnabled) throw new RegistrationDisabledError();
      // Prefer an unused platform username; a collision receives a new name
      // instead of linking to that password account. Issuer+subject is identity.
      const preferred: string = normalizeUsername(input.username || '');
      const nameInUse: true | { id: string } = isValidUsername(preferred)
        ? (
            await tx
              .select({ id: appUsers.id })
              .from(appUsers)
              .where(eq(appUsers.username, preferred))
              .limit(1)
          )[0]
        : true;
      const username: string = !nameInUse ? preferred : `lc.${randomUUID().replaceAll('-', '').slice(0, 24)}`;
      const [user]: (typeof appUsers.$inferSelect)[] = bootstrap
        ? await tx
            .update(appUsers)
            .set({
              username,
              passwordHash: input.passwordHash,
              role: 'admin',
              status: 'active',
              updatedAt: nowEpochSql,
            })
            .where(eq(appUsers.id, BOOTSTRAP_OWNER_ID))
            .returning()
        : await tx
            .insert(appUsers)
            .values({
              id: randomUUID(),
              username,
              passwordHash: input.passwordHash,
              role: 'user',
              status: 'active',
              createdAt: nowEpochSql,
              updatedAt: nowEpochSql,
            })
            .returning();
      await tx
        .insert(externalIdentities)
        .values({ issuer: input.issuer, subject: input.subject, userId: user.id, createdAt: nowEpochSql });
      return publicUser(user);
    });
  }

  async createSession(input: {
    userId: string;
    tokenHash: string;
    expiresAt: number;
    userAgent?: string;
  }): Promise<void> {
    await this.db.insert(userSessions).values({
      userId: input.userId,
      tokenHash: input.tokenHash,
      expiresAt: input.expiresAt,
      lastSeenAt: nowEpochSql,
      userAgent: input.userAgent ?? null,
      createdAt: nowEpochSql,
    });
  }

  async createLoginSession(input: {
    userId: string;
    expectedPasswordHash: string;
    tokenHash: string;
    expiresAt: number;
    userAgent?: string;
  }): Promise<AppUserRecord | undefined> {
    return this.db.transaction(async (tx) => {
      const [row]: (typeof appUsers.$inferSelect)[] = await tx
        .select()
        .from(appUsers)
        .where(eq(appUsers.id, input.userId))
        .limit(1)
        .for('update');
      if (row?.status !== 'active' || row.passwordHash !== input.expectedPasswordHash) return undefined;
      await tx.insert(userSessions).values({
        userId: row.id,
        tokenHash: input.tokenHash,
        expiresAt: input.expiresAt,
        lastSeenAt: nowEpochSql,
        userAgent: input.userAgent ?? null,
        createdAt: nowEpochSql,
      });
      await tx
        .update(appUsers)
        .set({
          lastLoginAt: nowEpochSql,
          updatedAt: nowEpochSql,
        })
        .where(eq(appUsers.id, row.id));
      return publicUser(row);
    });
  }

  async lookupSession(tokenHash: string, nowEpoch: number): Promise<AppUserRecord | undefined> {
    const [row]: {
      user: {
        id: string;
        username: string;
        passwordHash: string | null;
        role: string;
        status: string;
        lastLoginAt: number | null;
        createdAt: number;
        updatedAt: number;
      };
    }[] = await this.db
      .select({ user: appUsers })
      .from(userSessions)
      .innerJoin(appUsers, eq(appUsers.id, userSessions.userId))
      .where(
        and(
          eq(userSessions.tokenHash, tokenHash),
          isNull(userSessions.revokedAt),
          gt(userSessions.expiresAt, nowEpoch),
          eq(appUsers.status, 'active'),
        ),
      )
      .limit(1);
    return row ? publicUser(row.user) : undefined;
  }

  async resolveSession(tokenHash: string, nowEpoch: number): Promise<AppUserRecord | undefined> {
    const user = await this.lookupSession(tokenHash, nowEpoch);
    if (!user) return undefined;
    // Viewer polling can resolve the same session many times per minute. Keep
    // last-seen useful without generating WAL on every read request.
    await this.db
      .update(userSessions)
      .set({ lastSeenAt: nowEpoch })
      .where(and(eq(userSessions.tokenHash, tokenHash), lt(userSessions.lastSeenAt, nowEpoch - 60)));
    return user;
  }

  async activeSessionTokenHashes(tokenHashes: string[], nowEpoch: number): Promise<Set<string>> {
    const uniqueHashes: string[] = [...new Set(tokenHashes)];
    if (uniqueHashes.length === 0) return new Set();
    const rows: { tokenHash: string }[] = await this.db
      .select({ tokenHash: userSessions.tokenHash })
      .from(userSessions)
      .innerJoin(appUsers, eq(appUsers.id, userSessions.userId))
      .where(
        and(
          inArray(userSessions.tokenHash, uniqueHashes),
          isNull(userSessions.revokedAt),
          gt(userSessions.expiresAt, nowEpoch),
          eq(appUsers.status, 'active'),
        ),
      );
    return new Set(rows.map((row) => row.tokenHash));
  }

  async revokeSession(tokenHash: string): Promise<void> {
    await this.db
      .update(userSessions)
      .set({ revokedAt: nowEpochSql })
      .where(and(eq(userSessions.tokenHash, tokenHash), isNull(userSessions.revokedAt)));
  }

  async changeOwnPassword(input: {
    userId: string;
    expectedPasswordHash: string;
    newPasswordHash: string;
    currentSessionTokenHash: string;
  }): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const [updated]: { id: string }[] = await tx
        .update(appUsers)
        .set({
          passwordHash: input.newPasswordHash,
          updatedAt: nowEpochSql,
        })
        .where(
          and(
            eq(appUsers.id, input.userId),
            eq(appUsers.status, 'active'),
            eq(appUsers.passwordHash, input.expectedPasswordHash),
          ),
        )
        .returning({ id: appUsers.id });
      if (!updated) return false;
      await tx
        .update(userSessions)
        .set({ revokedAt: nowEpochSql })
        .where(
          and(
            eq(userSessions.userId, input.userId),
            ne(userSessions.tokenHash, input.currentSessionTokenHash),
            isNull(userSessions.revokedAt),
          ),
        );
      return true;
    });
  }

  async pruneSessions(cutoffEpoch: number): Promise<number> {
    const result: QueryResult<never> = await this.db
      .delete(userSessions)
      .where(
        or(
          lt(userSessions.expiresAt, cutoffEpoch),
          and(isNotNull(userSessions.revokedAt), lt(userSessions.revokedAt, cutoffEpoch)),
        ),
      );
    return Number(result.rowCount ?? 0);
  }

  async recordSecurityEvent(input: {
    actorUserId?: string;
    targetUserId?: string;
    action: string;
    outcome?: 'success' | 'failure';
    ipAddress?: string;
    userAgent?: string;
    detailJson?: Record<string, unknown>;
  }): Promise<void> {
    try {
      await this.db.insert(securityAuditEvents).values({
        actorUserId: input.actorUserId ?? null,
        targetUserId: input.targetUserId ?? null,
        action: input.action,
        outcome: input.outcome ?? 'success',
        ipAddress: input.ipAddress ?? null,
        userAgent: input.userAgent ?? null,
        detailJson: input.detailJson ?? {},
        createdAt: nowEpochSql,
      });
    } catch (error: unknown) {
      // Authentication and user-management state changes must not be reported
      // as failed merely because their append-only audit side effect failed.
      rootLogger.warn(
        {
          err: summarizeError(error),
          action: input.action,
        },
        'security audit event write failed',
      );
    }
  }

  async listSecurityEvents(limit = 200): Promise<SecurityAuditRecord[]> {
    const result: QueryResult<Record<string, unknown>> = await this.db.execute(sql<{
      id: number;
      actorUserId: string | null;
      targetUserId: string | null;
      actorUsername: string | null;
      targetUsername: string | null;
      action: string;
      outcome: 'success' | 'failure';
      ipAddress: string | null;
      userAgent: string | null;
      detailJson: Record<string, unknown>;
      createdAt: number;
    }>`
      SELECT
        e.id,
        e.actor_user_id AS "actorUserId",
        e.target_user_id AS "targetUserId",
        actor.username AS "actorUsername",
        target.username AS "targetUsername",
        e.action,
        e.outcome,
        e.ip_address AS "ipAddress",
        e.user_agent AS "userAgent",
        e.detail_json AS "detailJson",
        e.created_at AS "createdAt"
      FROM security_audit_events e
      LEFT JOIN app_users actor ON actor.id = e.actor_user_id
      LEFT JOIN app_users target ON target.id = e.target_user_id
      ORDER BY e.created_at DESC, e.id DESC
      LIMIT ${Math.max(1, Math.min(Math.floor(limit), 500))}
    `);
    const rows = result.rows as unknown as Array<{
      id: number;
      actorUserId: string | null;
      targetUserId: string | null;
      actorUsername: string | null;
      targetUsername: string | null;
      action: string;
      outcome: 'success' | 'failure';
      ipAddress: string | null;
      userAgent: string | null;
      detailJson: Record<string, unknown> | null;
      createdAt: number;
    }>;
    return rows.map((row) => ({
      ...row,
      id: Number(row.id),
      createdAt: Number(row.createdAt),
      detailJson: row.detailJson ?? {},
    }));
  }

  async listManagedUsers(nowEpoch: number): Promise<ManagedAppUserRecord[]> {
    const result: QueryResult<Record<string, unknown>> = await this.db.execute(sql<{
      id: string;
      username: string;
      role: string;
      status: string;
      lastLoginAt: number | null;
      createdAt: number;
      updatedAt: number;
      accountCount: number;
      apiTokenCount: number;
      ruleCount: number;
      activeSessionCount: number;
    }>`
      SELECT
        u.id,
        u.username,
        u.role,
        u.status,
        u.last_login_at AS "lastLoginAt",
        u.created_at AS "createdAt",
        u.updated_at AS "updatedAt",
        (SELECT count(*)::int FROM accounts a WHERE a.owner_user_id = u.id) AS "accountCount",
        (SELECT count(*)::int FROM api_tokens t WHERE t.owner_user_id = u.id) AS "apiTokenCount",
        (SELECT count(*)::int FROM monitor_rules r WHERE r.owner_user_id = u.id) AS "ruleCount",
        (
          SELECT count(*)::int FROM user_sessions s
          WHERE s.user_id = u.id AND s.revoked_at IS NULL AND s.expires_at > ${nowEpoch}
        ) AS "activeSessionCount"
      FROM app_users u
      ORDER BY u.created_at, u.id
    `);
    return result.rows.map((row) => ({
      id: String(row.id),
      username: String(row.username),
      role: row.role as AppUserRole,
      status: row.status as AppUserStatus,
      lastLoginAt: row.lastLoginAt == null ? null : Number(row.lastLoginAt),
      createdAt: Number(row.createdAt),
      updatedAt: Number(row.updatedAt),
      accountCount: Number(row.accountCount ?? 0),
      apiTokenCount: Number(row.apiTokenCount ?? 0),
      ruleCount: Number(row.ruleCount ?? 0),
      activeSessionCount: Number(row.activeSessionCount ?? 0),
    }));
  }

  async createManagedUser(input: {
    actorUserId: string;
    username: string;
    passwordHash: string;
    role: AppUserRole;
  }): Promise<AppUserRecord> {
    try {
      return await this.db.transaction(async (tx) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(${ADMIN_MANAGEMENT_LOCK_KEY})`);
        const [actor]: { role: string; status: string }[] = await tx
          .select({ role: appUsers.role, status: appUsers.status })
          .from(appUsers)
          .where(eq(appUsers.id, input.actorUserId))
          .limit(1)
          .for('update');
        if (actor?.role !== 'admin' || actor.status !== 'active') {
          throw new AdministratorRequiredError('Active administrator role is required');
        }
        const [row]: (typeof appUsers.$inferSelect)[] = await tx
          .insert(appUsers)
          .values({
            id: randomUUID(),
            username: input.username,
            passwordHash: input.passwordHash,
            role: input.role,
            status: 'active',
            createdAt: nowEpochSql,
            updatedAt: nowEpochSql,
          })
          .returning();
        if (!row) throw new Error('Managed user insert returned no row');
        return publicUser(row);
      });
    } catch (error: unknown) {
      if (isUsernameConflict(error)) throw new UsernameTakenError('Username is already registered');
      throw error;
    }
  }

  async updateManagedUser(
    userId: string,
    actorUserId: string,
    patch: { username?: string; role?: AppUserRole; status?: 'active' | 'disabled' },
  ): Promise<AppUserRecord> {
    if (userId === actorUserId) {
      throw new SelfUserManagementError('Administrators cannot mutate themselves through user management');
    }
    try {
      return await this.db.transaction(async (tx) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(${ADMIN_MANAGEMENT_LOCK_KEY})`);
        const [actor]: { role: string; status: string }[] = await tx
          .select({ role: appUsers.role, status: appUsers.status })
          .from(appUsers)
          .where(eq(appUsers.id, actorUserId))
          .limit(1)
          .for('update');
        if (actor?.role !== 'admin' || actor.status !== 'active') {
          throw new AdministratorRequiredError('Active administrator role is required');
        }
        const [existing]: (typeof appUsers.$inferSelect)[] = await tx
          .select()
          .from(appUsers)
          .where(eq(appUsers.id, userId))
          .limit(1)
          .for('update');
        if (!existing) throw new ManagedUserNotFoundError('Managed user not found');
        const removesActiveAdministrator: boolean =
          existing.role === 'admin' &&
          existing.status === 'active' &&
          (patch.role === 'user' || patch.status === 'disabled');
        if (removesActiveAdministrator) {
          const [remaining]: { count: number }[] = await tx
            .select({ count: sql<number>`count(*)::int` })
            .from(appUsers)
            .where(and(eq(appUsers.role, 'admin'), eq(appUsers.status, 'active'), ne(appUsers.id, userId)));
          if (Number(remaining?.count ?? 0) === 0) {
            throw new LastAdministratorError('At least one active administrator must remain');
          }
        }
        const [updated]: (typeof appUsers.$inferSelect)[] = await tx
          .update(appUsers)
          .set({
            ...(patch.username !== undefined ? { username: patch.username } : {}),
            ...(patch.role !== undefined ? { role: patch.role } : {}),
            ...(patch.status !== undefined ? { status: patch.status } : {}),
            updatedAt: nowEpochSql,
          })
          .where(eq(appUsers.id, userId))
          .returning();
        if (!updated) throw new ManagedUserNotFoundError('Managed user not found');
        if (patch.status === 'disabled') {
          await tx
            .update(userSessions)
            .set({ revokedAt: nowEpochSql })
            .where(and(eq(userSessions.userId, userId), isNull(userSessions.revokedAt)));
        }
        return publicUser(updated);
      });
    } catch (error: unknown) {
      if (isUsernameConflict(error)) throw new UsernameTakenError('Username is already registered');
      throw error;
    }
  }

  async resetManagedUserPassword(userId: string, actorUserId: string, passwordHash: string): Promise<void> {
    if (userId === actorUserId) {
      throw new SelfUserManagementError(
        'Administrators cannot reset their own password through user management',
      );
    }
    await this.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${ADMIN_MANAGEMENT_LOCK_KEY})`);
      const [actor]: { role: string; status: string }[] = await tx
        .select({ role: appUsers.role, status: appUsers.status })
        .from(appUsers)
        .where(eq(appUsers.id, actorUserId))
        .limit(1)
        .for('update');
      if (actor?.role !== 'admin' || actor.status !== 'active') {
        throw new AdministratorRequiredError('Active administrator role is required');
      }
      const [updated]: { id: string }[] = await tx
        .update(appUsers)
        .set({ passwordHash, updatedAt: nowEpochSql })
        .where(eq(appUsers.id, userId))
        .returning({ id: appUsers.id });
      if (!updated) throw new ManagedUserNotFoundError('Managed user not found');
      await tx
        .update(userSessions)
        .set({ revokedAt: nowEpochSql })
        .where(and(eq(userSessions.userId, userId), isNull(userSessions.revokedAt)));
    });
  }

  async revokeManagedUserSessions(userId: string, actorUserId: string): Promise<void> {
    if (userId === actorUserId) {
      throw new SelfUserManagementError(
        'Administrators cannot revoke their own sessions through user management',
      );
    }
    await this.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(${ADMIN_MANAGEMENT_LOCK_KEY})`);
      const [actor]: { role: string; status: string }[] = await tx
        .select({ role: appUsers.role, status: appUsers.status })
        .from(appUsers)
        .where(eq(appUsers.id, actorUserId))
        .limit(1)
        .for('update');
      if (actor?.role !== 'admin' || actor.status !== 'active') {
        throw new AdministratorRequiredError('Active administrator role is required');
      }
      const [existing]: { id: string }[] = await tx
        .select({ id: appUsers.id })
        .from(appUsers)
        .where(eq(appUsers.id, userId))
        .limit(1);
      if (!existing) throw new ManagedUserNotFoundError('Managed user not found');
      await tx
        .update(userSessions)
        .set({ revokedAt: nowEpochSql })
        .where(and(eq(userSessions.userId, userId), isNull(userSessions.revokedAt)));
    });
  }
}
