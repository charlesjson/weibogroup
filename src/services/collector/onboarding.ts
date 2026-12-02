import { hostname } from 'node:os';
import { resolve } from 'node:path';
import type { AppConfig } from '../../config.js';
import type { ChatDatabase } from '../../db/index.js';
import type { OnboardingSession } from '../../db/types.js';
import { childLogger } from '../../logger.js';
import { GoSession } from '../../weibo/go-session.js';
import { WeiboApiError } from '../../weibo/api.js';
import { sleepInterruptibly } from '../../utils/navigation.js';

const ACCOUNT_LEASE_TTL_SECONDS = Number(process.env.ACCOUNT_LEASE_TTL_SEC || 120);
export type OnAccountReady = (accountId: string) => void | Promise<void>;

export async function acquireLoginLease(
  db: ChatDatabase,
  uid: string,
  sessionId: number,
): Promise<{ leaseKey: string; owner: string; release(): Promise<void> }> {
  const existingAccount: Record<string, unknown> | undefined = await db.accounts.getAccount(uid);
  const leaseKey: string = String(existingAccount?.configId || uid);
  const owner: string = `${hostname()}#${process.pid}:onboarding:${sessionId}`;
  const acquired: boolean = await db.accounts.acquireAccountLease(leaseKey, owner, ACCOUNT_LEASE_TTL_SECONDS);
  if (!acquired) {
    throw new Error(
      `A collector worker currently holds the account lease. Disable collection temporarily and scan again.`,
    );
  }

  return {
    leaseKey,
    owner,
    release: () => db.accounts.releaseAccountLease(leaseKey, owner),
  };
}

async function driveQr(db: ChatDatabase, config: AppConfig, task: OnboardingSession, stop: () => boolean) {
  if (task.mode !== 'qr') throw new Error('QR_REQUIRED');
  const session = new GoSession();
  try {
    const initial = await session.startQr();
    if (initial.state !== 'awaiting_scan' || !initial.image) throw new Error('QR_UNAVAILABLE');
    const deadline = Date.now() + 90_000;
    await db.onboarding.update(task.id, {
      status: 'awaiting_scan',
      qrImage: initial.image,
      qrExpiresAt: Math.floor(deadline / 1000),
    });
    while (Date.now() < deadline && (await sleepInterruptibly(2200, stop))) {
      const active = await db.onboarding.getSession(task.id, task.ownerUserId);
      if (!active || !['awaiting_scan', 'awaiting_confirm'].includes(active.status)) return;
      const result = await session.checkQr();
      if (stop() || Date.now() >= deadline || result.state === 'expired') break;
      if (result.state === 'confirmed') {
        const profile = result.primary.profile!;
        const uid = String(profile.id);
        const existing = await db.accounts.accountForVerifiedUid(uid);
        if (existing && existing.ownerUserId !== task.ownerUserId) throw new Error('UID_TAKEN');
        const accountId = existing?.accountId ?? uid;
        const lease = await acquireLoginLease(db, accountId, task.id);
        try {
          const saved = await db.onboarding.completeQr(
            task.id,
            {
              accountId,
              uid,
              ownerUserId: task.ownerUserId,
              label: task.label || profile.screen_name || uid,
              profileDir: existing?.profileDir ?? resolve(config.profilesRootDir, uid),
              screenName: profile.screen_name || profile.name,
              avatarUrl: profile.profileImageUrl,
              rawJson: result.primary,
            },
            result.cookies,
          );
          if (saved) return accountId;
          await db.onboarding.update(task.id, { status: 'expired', qrImage: null });
          return;
        } finally {
          await lease.release();
        }
      }
      if (result.state !== active.status)
        await db.onboarding.update(task.id, { status: result.state, qrImage: null });
    }
    await db.onboarding.update(task.id, { status: 'expired', qrImage: null });
  } finally {
    await session.close();
  }
}

export async function runOnboardingLoop(
  db: ChatDatabase,
  config: AppConfig,
  onReady: OnAccountReady,
  stop: () => boolean,
) {
  const log = childLogger({ module: 'onboarding' });
  while (!stop()) {
    try {
      await db.onboarding.expireStaleOlderThanSeconds(240);
      const task = await db.onboarding.claimNextPending();
      if (task) {
        let id: string | undefined;
        try {
          id = await driveQr(db, config, task, stop);
        } catch (err) {
          // DB/HTTP exceptions may contain parameters; expose only bounded reasons.
          const reason =
            err instanceof WeiboApiError && err.code === 'risk-control'
              ? 'MANUAL_VERIFICATION'
              : err instanceof Error && err.message === 'UID_TAKEN'
                ? 'UID_TAKEN'
                : err instanceof Error && err.message.includes('currently holds')
                  ? 'ACCOUNT_BUSY'
                  : 'QR_UNAVAILABLE';
          await db.onboarding.update(task.id, { status: 'failed', qrImage: null, error: reason });
          log.warn(
            { id: task.id, reason, api: err instanceof WeiboApiError ? err.code : undefined },
            'QR login failed',
          );
        }
        if (id) await onReady(id);
      }
    } catch {
      log.warn('Onboarding database operation failed');
    }
    await sleepInterruptibly(2000, stop);
  }
}
