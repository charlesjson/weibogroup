import { and, asc, eq, gt, inArray, isNull, lt, or, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { accountOnboardingSessions, accounts } from '../schema.js';
import type * as schema from '../schema.js';
import { nowEpochSql } from '../shared.js';
import type { OnboardingMode, OnboardingSession, OnboardingStatus } from '../types.js';
import { AccountsRepo } from './accounts.js';
import type { StoredAccount } from '../types.js';
import type { QueryResult } from 'pg';

/** Statuses that are still in flight (a collector may still be driving them). */
const ACTIVE_STATUSES: OnboardingStatus[] = [
  'pending',
  'launching',
  'awaiting_scan',
  'awaiting_confirm',
  'awaiting_code',
  'awaiting_verification',
];
// PostgreSQL clock_timestamp() reflects real wall-clock time mid-transaction (unlike now()).
const clockTimestampEpochSql: SQL<number> = sql<number>`extract(epoch from clock_timestamp())`;

function mapRow(row: Record<string, unknown> | undefined): OnboardingSession | undefined {
  if (!row) return undefined;
  return {
    id: Number(row.id),
    targetAccountId: row.targetAccountId == null ? undefined : String(row.targetAccountId),
    targetUid: row.targetUid == null ? undefined : String(row.targetUid),
    ownerUserId: String(row.ownerUserId),
    label: String(row.label ?? ''),
    mode: String(row.mode ?? 'qr') as OnboardingMode,
    status: String(row.status ?? 'pending') as OnboardingStatus,
    phone: row.phone == null ? undefined : String(row.phone),
    codeInput: row.codeInput == null ? undefined : String(row.codeInput),
    codeRequestedAt: row.codeRequestedAt == null ? undefined : Number(row.codeRequestedAt),
    smsResendRequestedAt: row.smsResendRequestedAt == null ? undefined : Number(row.smsResendRequestedAt),
    qrImage: row.qrImage == null ? undefined : String(row.qrImage),
    qrExpiresAt: row.qrExpiresAt == null ? undefined : Number(row.qrExpiresAt),
    verificationImage: row.verificationImage == null ? undefined : String(row.verificationImage),
    verificationPrompt: row.verificationPrompt == null ? undefined : String(row.verificationPrompt),
    verificationInput: row.verificationInput == null ? undefined : String(row.verificationInput),
    verificationRequestedAt:
      row.verificationRequestedAt == null ? undefined : Number(row.verificationRequestedAt),
    accountId: row.accountId == null ? undefined : String(row.accountId),
    profileDir: row.profileDir == null ? undefined : String(row.profileDir),
    error: row.error == null ? undefined : String(row.error),
    claimedAt: row.claimedAt == null ? undefined : Number(row.claimedAt),
    createdAt: Number(row.createdAt ?? 0),
    updatedAt: Number(row.updatedAt ?? 0),
  };
}

const COLUMNS = {
  id: accountOnboardingSessions.id,
  targetAccountId: accountOnboardingSessions.targetAccountId,
  targetUid: accountOnboardingSessions.targetUid,
  ownerUserId: accountOnboardingSessions.ownerUserId,
  label: accountOnboardingSessions.label,
  mode: accountOnboardingSessions.mode,
  status: accountOnboardingSessions.status,
  phone: accountOnboardingSessions.phone,
  codeInput: accountOnboardingSessions.codeInput,
  codeRequestedAt: accountOnboardingSessions.codeRequestedAt,
  smsResendRequestedAt: accountOnboardingSessions.smsResendRequestedAt,
  qrImage: accountOnboardingSessions.qrImage,
  qrExpiresAt: accountOnboardingSessions.qrExpiresAt,
  verificationImage: accountOnboardingSessions.verificationImage,
  verificationPrompt: accountOnboardingSessions.verificationPrompt,
  verificationInput: accountOnboardingSessions.verificationInput,
  verificationRequestedAt: accountOnboardingSessions.verificationRequestedAt,
  accountId: accountOnboardingSessions.accountId,
  profileDir: accountOnboardingSessions.profileDir,
  error: accountOnboardingSessions.error,
  claimedAt: accountOnboardingSessions.claimedAt,
  createdAt: accountOnboardingSessions.createdAt,
  updatedAt: accountOnboardingSessions.updatedAt,
} as const;

export interface OnboardingUpdate {
  status?: OnboardingStatus;
  qrImage?: string | null;
  qrExpiresAt?: number | null;
  accountId?: string | null;
  profileDir?: string | null;
  error?: string | null;
  codeRequestedAt?: number | null;
  smsResendRequestedAt?: number | null;
  verificationImage?: string | null;
  verificationPrompt?: string | null;
  verificationInput?: string | null;
  verificationRequestedAt?: number | null;
  /** Clears the relayed code after the collector consumes it. */
  codeInput?: string | null;
}

export class OnboardingRepo {
  constructor(private db: NodePgDatabase<typeof schema>) {}

  async createSession(input: {
    ownerUserId: string;
    targetAccountId?: string;
    label?: string;
    mode: OnboardingMode;
    phone?: string;
  }): Promise<OnboardingSession> {
    return this.db.transaction(async (tx) => {
      // PostgreSQL transaction-scoped advisory lock serializes session creation per owner.
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtext(${`weibogroup:onboarding:${input.ownerUserId}`}))`,
      );
      let targetUid: string | undefined;
      if (input.targetAccountId !== undefined) {
        const [target] = await tx
          .select({ uid: accounts.uid, id: accounts.accountId })
          .from(accounts)
          .where(
            and(eq(accounts.accountId, input.targetAccountId), eq(accounts.ownerUserId, input.ownerUserId)),
          )
          .for('share');
        if (!target) throw new Error('TARGET_NOT_FOUND');
        targetUid = target.uid || target.id;
        if (!/^[1-9]\d*$/.test(targetUid)) throw new Error('TARGET_UID_UNKNOWN');
      }
      await tx
        .update(accountOnboardingSessions)
        .set({ status: 'canceled', qrImage: null, qrExpiresAt: null, updatedAt: nowEpochSql })
        .where(
          and(
            eq(accountOnboardingSessions.ownerUserId, input.ownerUserId),
            inArray(accountOnboardingSessions.status, ACTIVE_STATUSES),
          ),
        );
      const rows: (typeof accountOnboardingSessions.$inferSelect)[] = await tx
        .insert(accountOnboardingSessions)
        .values({
          ownerUserId: input.ownerUserId,
          targetAccountId: input.targetAccountId,
          targetUid,
          label: input.label ?? '',
          mode: input.mode,
          phone: input.phone ?? null,
          status: 'pending',
          createdAt: nowEpochSql,
          updatedAt: nowEpochSql,
        })
        .returning(COLUMNS);
      return mapRow(rows[0])!;
    });
  }

  async getSession(id: number, ownerUserId?: string): Promise<OnboardingSession | undefined> {
    const rows: (typeof accountOnboardingSessions.$inferSelect)[] = await this.db
      .select(COLUMNS)
      .from(accountOnboardingSessions)
      .where(
        and(
          eq(accountOnboardingSessions.id, id),
          ownerUserId ? eq(accountOnboardingSessions.ownerUserId, ownerUserId) : undefined,
        ),
      )
      .limit(1);
    return mapRow(rows[0]);
  }

  async listActiveSessions(): Promise<OnboardingSession[]> {
    const rows: (typeof accountOnboardingSessions.$inferSelect)[] = await this.db
      .select(COLUMNS)
      .from(accountOnboardingSessions)
      .where(inArray(accountOnboardingSessions.status, ACTIVE_STATUSES))
      .orderBy(asc(accountOnboardingSessions.createdAt));
    return rows.map((r) => mapRow(r)!);
  }

  /**
   * Atomically claim the oldest pending session for the collector. Uses a
   * conditional UPDATE so two collector loops can never drive the same login.
   */
  async claimNextPending(): Promise<OnboardingSession | undefined> {
    const pendingSession = alias(accountOnboardingSessions, 'pending_session');
    const nextPendingId = this.db
      .select({ id: pendingSession.id })
      .from(pendingSession)
      .where(eq(pendingSession.status, 'pending'))
      .orderBy(asc(pendingSession.createdAt))
      .limit(1)
      .for('update', { skipLocked: true });
    const rows: (typeof accountOnboardingSessions.$inferSelect)[] = await this.db
      .update(accountOnboardingSessions)
      .set({ status: 'launching', claimedAt: nowEpochSql, updatedAt: nowEpochSql })
      .where(inArray(accountOnboardingSessions.id, nextPendingId))
      .returning(COLUMNS);
    return mapRow(rows[0]);
  }

  async completeQr(id: number, account: StoredAccount, cookies: unknown[]): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      // PostgreSQL transaction-scoped advisory lock serializes a new attempt with the preceding commit.
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtext(${'weibogroup:onboarding:' + account.ownerUserId}))`,
      );
      const claimed = await tx
        .select({
          target: accountOnboardingSessions.targetAccountId,
          uid: accountOnboardingSessions.targetUid,
        })
        .from(accountOnboardingSessions)
        .where(
          and(
            eq(accountOnboardingSessions.id, id),
            eq(accountOnboardingSessions.ownerUserId, account.ownerUserId),
            inArray(accountOnboardingSessions.status, ['awaiting_scan', 'awaiting_confirm']),
            gt(accountOnboardingSessions.qrExpiresAt, clockTimestampEpochSql),
          ),
        )
        .for('update');
      if (!claimed.length) return false;
      const uid = account.uid;
      if (!uid || !/^[1-9]\d*$/.test(uid)) throw new Error('UID_MISMATCH');
      if (claimed[0].target != null && claimed[0].uid !== uid) throw new Error('UID_MISMATCH');
      // PostgreSQL transaction-scoped advisory lock serializes account binding per Weibo UID.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${'weibogroup:weibo-uid:' + uid}))`);
      const accountsRepo = new AccountsRepo(tx);
      const existing = await accountsRepo.accountForVerifiedUid(uid);
      if (!cookies.length) throw new Error('QR_UNAVAILABLE');
      let accountId = uid,
        profileDir = account.profileDir;
      if (claimed[0].target != null) {
        if (
          !existing ||
          existing.accountId !== claimed[0].target ||
          existing.ownerUserId !== account.ownerUserId
        )
          throw new Error('UID_MISMATCH');
        accountId = existing.accountId;
        profileDir = existing.profileDir;
        // Reauthentication changes credentials only. Generation fences late
        // cookie rotations and auth failures from a worker using the old jar.
        const replaced = await tx
          .update(accounts)
          .set({
            cookiesJson: JSON.stringify(cookies),
            sessionGeneration: sql`${accounts.sessionGeneration}+1`,
            sessionStatus: 'active',
            sessionCheckedAt: nowEpochSql,
            updatedAt: nowEpochSql,
          })
          .where(
            and(
              eq(accounts.accountId, accountId),
              eq(accounts.ownerUserId, account.ownerUserId),
              or(
                eq(accounts.uid, uid),
                and(or(isNull(accounts.uid), eq(accounts.uid, '')), eq(accounts.accountId, uid)),
              ),
            ),
          )
          .returning({ id: accounts.accountId });
        if (!replaced.length) throw new Error('UID_MISMATCH');
      } else {
        if (existing)
          throw new Error(existing.ownerUserId === account.ownerUserId ? 'USE_RESCAN' : 'UID_TAKEN');
        // Manual account creation takes this UID lease before installing its
        // configuration. Stage a new binding under the same transaction fence.
        const leaseOwner = 'qr-create:' + id;
        if (!(await accountsRepo.acquireAccountLease(uid, leaseOwner, 120))) throw new Error('ACCOUNT_BUSY');
        const inserted = await accountsRepo.insertNewAccount({
          ...account,
          accountId: uid,
          uid,
          profileDir,
          cookiesJson: cookies,
          sessionStatus: 'active',
        });
        if (!inserted) throw new Error('UID_TAKEN');
        await accountsRepo.releaseAccountLease(uid, leaseOwner);
      }
      const completed = await tx
        .update(accountOnboardingSessions)
        .set({
          status: 'success',
          accountId,
          profileDir,
          qrImage: null,
          qrExpiresAt: null,
          error: null,
          updatedAt: nowEpochSql,
        })
        .where(
          and(
            eq(accountOnboardingSessions.id, id),
            gt(accountOnboardingSessions.qrExpiresAt, clockTimestampEpochSql),
          ),
        )
        .returning({ id: accountOnboardingSessions.id });
      if (!completed.length) throw new Error('QR_EXPIRED');
      return true;
    });
  }

  async update(id: number, patch: OnboardingUpdate): Promise<void> {
    const set: Record<string, unknown> = { updatedAt: nowEpochSql };
    if (patch.status !== undefined) set.status = patch.status;
    if (patch.qrImage !== undefined) set.qrImage = patch.qrImage;
    if (patch.qrExpiresAt !== undefined) set.qrExpiresAt = patch.qrExpiresAt;
    if (patch.accountId !== undefined) set.accountId = patch.accountId;
    if (patch.profileDir !== undefined) set.profileDir = patch.profileDir;
    if (patch.error !== undefined) set.error = patch.error;
    if (patch.codeRequestedAt !== undefined) set.codeRequestedAt = patch.codeRequestedAt;
    if (patch.smsResendRequestedAt !== undefined) set.smsResendRequestedAt = patch.smsResendRequestedAt;
    if (patch.verificationImage !== undefined) set.verificationImage = patch.verificationImage;
    if (patch.verificationPrompt !== undefined) set.verificationPrompt = patch.verificationPrompt;
    if (patch.verificationInput !== undefined) set.verificationInput = patch.verificationInput;
    if (patch.verificationRequestedAt !== undefined)
      set.verificationRequestedAt = patch.verificationRequestedAt;
    if (patch.codeInput !== undefined) set.codeInput = patch.codeInput;
    await this.db
      .update(accountOnboardingSessions)
      .set(set)
      .where(
        and(eq(accountOnboardingSessions.id, id), inArray(accountOnboardingSessions.status, ACTIVE_STATUSES)),
      )
      .execute();
  }

  /** Viewer relays an SMS code into a session awaiting one. */
  async setCode(id: number, code: string, ownerUserId?: string): Promise<void> {
    await this.db
      .update(accountOnboardingSessions)
      .set({ codeInput: code, updatedAt: nowEpochSql })
      .where(
        and(
          eq(accountOnboardingSessions.id, id),
          ownerUserId ? eq(accountOnboardingSessions.ownerUserId, ownerUserId) : undefined,
        ),
      )
      .execute();
  }

  async requestSmsResend(id: number, ownerUserId?: string): Promise<OnboardingSession | undefined> {
    const rows: (typeof accountOnboardingSessions.$inferSelect)[] = await this.db
      .update(accountOnboardingSessions)
      .set({ smsResendRequestedAt: nowEpochSql, updatedAt: nowEpochSql })
      .where(
        and(
          eq(accountOnboardingSessions.id, id),
          ownerUserId ? eq(accountOnboardingSessions.ownerUserId, ownerUserId) : undefined,
          eq(accountOnboardingSessions.mode, 'sms'),
          eq(accountOnboardingSessions.status, 'awaiting_code'),
        ),
      )
      .returning(COLUMNS);
    return mapRow(rows[0]);
  }

  /** Viewer relays a click/drag action for an interactive Weibo verification challenge. */
  async setVerificationAction(
    id: number,
    actionJson: string,
    ownerUserId?: string,
  ): Promise<OnboardingSession | undefined> {
    const rows: (typeof accountOnboardingSessions.$inferSelect)[] = await this.db
      .update(accountOnboardingSessions)
      .set({ verificationInput: actionJson, updatedAt: nowEpochSql })
      .where(
        and(
          eq(accountOnboardingSessions.id, id),
          ownerUserId ? eq(accountOnboardingSessions.ownerUserId, ownerUserId) : undefined,
          eq(accountOnboardingSessions.status, 'awaiting_verification'),
        ),
      )
      .returning(COLUMNS);
    return mapRow(rows[0]);
  }

  async cancel(id: number, ownerUserId?: string): Promise<void> {
    await this.db
      .update(accountOnboardingSessions)
      .set({ status: 'canceled', qrImage: null, qrExpiresAt: null, updatedAt: nowEpochSql })
      .where(
        and(
          eq(accountOnboardingSessions.id, id),
          ownerUserId ? eq(accountOnboardingSessions.ownerUserId, ownerUserId) : undefined,
          inArray(accountOnboardingSessions.status, ACTIVE_STATUSES),
        ),
      )
      .execute();
  }

  /**
   * Expire sessions that have been in flight too long. Covers both abandoned
   * pending requests and claims left dangling by a crashed collector.
   */
  async expireStale(olderThanEpoch: number): Promise<number> {
    const result: QueryResult<never> = await this.db
      .update(accountOnboardingSessions)
      .set({
        status: 'expired',
        qrImage: null,
        qrExpiresAt: null,
        error: 'onboarding timed out',
        updatedAt: nowEpochSql,
      })
      .where(
        and(
          inArray(accountOnboardingSessions.status, ACTIVE_STATUSES),
          or(
            lt(accountOnboardingSessions.updatedAt, olderThanEpoch),
            lt(accountOnboardingSessions.createdAt, olderThanEpoch),
          ),
        ),
      )
      .execute();
    return Number(result.rowCount ?? 0);
  }

  /** Expire stale sessions relative to PostgreSQL's own clock (immune to host clock skew). */
  async expireStaleOlderThanSeconds(maxAgeSeconds: number): Promise<number> {
    const bounded: number = Math.max(1, Math.floor(maxAgeSeconds));
    const cutoff: SQL<number> = sql<number>`${nowEpochSql} - ${bounded}`;
    const result: QueryResult<never> = await this.db
      .update(accountOnboardingSessions)
      .set({
        status: 'expired',
        qrImage: null,
        qrExpiresAt: null,
        error: 'onboarding timed out',
        updatedAt: nowEpochSql,
      })
      .where(
        and(
          inArray(accountOnboardingSessions.status, ACTIVE_STATUSES),
          or(
            lt(accountOnboardingSessions.updatedAt, cutoff),
            lt(accountOnboardingSessions.createdAt, cutoff),
          ),
        ),
      )
      .execute();
    return Number(result.rowCount ?? 0);
  }
}
