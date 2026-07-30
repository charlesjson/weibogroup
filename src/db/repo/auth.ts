import { randomUUID } from 'node:crypto';
import { and, eq, gt, inArray, isNull, lt, sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { appUsers, userSessions } from '../schema.js';
import type * as schema from '../schema.js';
import { nowEpochSql } from '../shared.js';
import { BOOTSTRAP_OWNER_ID } from '../ownership.js';
import { summarizeError } from '../../utils/error-summary.js';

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

export class RegistrationDisabledError extends Error {}
export class SetupAuthorizationRequiredError extends Error {}
export class UsernameTakenError extends Error {}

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
    const rows = await this.db
      .select({
        activeUsers: sql<number>`count(*) FILTER (WHERE ${appUsers.status} = 'active')::int`,
        setupRequired: sql<boolean>`bool_or(${appUsers.id} = ${BOOTSTRAP_OWNER_ID} AND ${appUsers.status} = 'pending')`,
      })
      .from(appUsers);
    const activeUsers = Number(rows[0]?.activeUsers ?? 0);
    return {
      setupRequired: activeUsers === 0 && Boolean(rows[0]?.setupRequired),
      activeUsers,
    };
  }

  async register(input: {
    username: string;
    passwordHash: string;
    setupAuthorized: boolean;
    registrationEnabled: boolean;
  }): Promise<AppUserRecord> {
    try {
      return await this.db.transaction(async (tx) => {
        await tx.execute(sql`SELECT id FROM app_users WHERE id = ${BOOTSTRAP_OWNER_ID} FOR UPDATE`);
        const statusRows = await tx.execute(sql<{
          setup_required: boolean;
          active_users: number;
        }>`
          SELECT
            bool_or(id = ${BOOTSTRAP_OWNER_ID} AND status = 'pending') AS setup_required,
            count(*) FILTER (WHERE status = 'active')::int AS active_users
          FROM app_users
        `);
        const status = statusRows.rows[0];
        const setupRequired = Boolean(status?.setup_required);
        const activeUsers = Number(status?.active_users ?? 0);
        if (setupRequired && activeUsers === 0) {
          if (!input.setupAuthorized) throw new SetupAuthorizationRequiredError('Setup authorization is required');
          const [row] = await tx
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
        const [row] = await tx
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
    } catch (error) {
      // Drizzle wraps node-postgres failures in DrizzleQueryError, so inspect
      // the cause chain rather than assuming the SQLSTATE is on the top level.
      if (summarizeError(error).code === '23505') {
        throw new UsernameTakenError('Username is already registered');
      }
      throw error;
    }
  }

  async findForLogin(username: string): Promise<AuthenticatedUser | undefined> {
    const [row] = await this.db
      .select()
      .from(appUsers)
      .where(and(eq(appUsers.username, username), eq(appUsers.status, 'active')))
      .limit(1);
    if (!row?.passwordHash) return undefined;
    return { ...publicUser(row), passwordHash: row.passwordHash };
  }

  async markLogin(userId: string): Promise<void> {
    await this.db.update(appUsers).set({ lastLoginAt: nowEpochSql, updatedAt: nowEpochSql }).where(eq(appUsers.id, userId));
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

  async resolveSession(tokenHash: string, nowEpoch: number): Promise<AppUserRecord | undefined> {
    const [row] = await this.db
      .select({ user: appUsers })
      .from(userSessions)
      .innerJoin(appUsers, eq(appUsers.id, userSessions.userId))
      .where(and(
        eq(userSessions.tokenHash, tokenHash),
        isNull(userSessions.revokedAt),
        gt(userSessions.expiresAt, nowEpoch),
        eq(appUsers.status, 'active'),
      ))
      .limit(1);
    if (!row) return undefined;
    // Viewer polling can resolve the same session many times per minute. Keep
    // last-seen useful without generating WAL on every read request.
    await this.db.update(userSessions).set({ lastSeenAt: nowEpoch }).where(and(
      eq(userSessions.tokenHash, tokenHash),
      lt(userSessions.lastSeenAt, nowEpoch - 60),
    ));
    return publicUser(row.user);
  }

  async activeSessionTokenHashes(tokenHashes: string[], nowEpoch: number): Promise<Set<string>> {
    const uniqueHashes = [...new Set(tokenHashes)];
    if (uniqueHashes.length === 0) return new Set();
    const rows = await this.db
      .select({ tokenHash: userSessions.tokenHash })
      .from(userSessions)
      .innerJoin(appUsers, eq(appUsers.id, userSessions.userId))
      .where(and(
        inArray(userSessions.tokenHash, uniqueHashes),
        isNull(userSessions.revokedAt),
        gt(userSessions.expiresAt, nowEpoch),
        eq(appUsers.status, 'active'),
      ));
    return new Set(rows.map((row) => row.tokenHash));
  }

  async revokeSession(tokenHash: string): Promise<void> {
    await this.db
      .update(userSessions)
      .set({ revokedAt: nowEpochSql })
      .where(and(eq(userSessions.tokenHash, tokenHash), isNull(userSessions.revokedAt)));
  }
}
