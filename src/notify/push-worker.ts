import type { ChatDatabase } from '../db/index.js';

export interface PushDeliveryResult {
  ok: boolean;
  errorCode?: number;
  description?: string;
  /** Force dead-letter regardless of errorCode (e.g. channel config gone, unparseable payload). */
  permanent?: boolean;
}

export function retryDelaySec(attempts: number, errorCode?: number): number {
  if (errorCode === 429) return Math.min(30 * Math.max(1, attempts + 1), 300);
  return Math.min(5 * Math.pow(2, attempts), 300);
}

export function isPermanentDeliveryError(errorCode?: number): boolean {
  return errorCode === 400 || errorCode === 401 || errorCode === 403 || errorCode === 404;
}

export async function applyPushDeliveryResult(
  db: Pick<ChatDatabase, 'rules' | 'activity'>,
  input: {
    ownerUserId: string;
    platform: string;
    channelConfigId: number;
    chatId: string;
    jobId: number;
    claimToken: string;
    attempts: number;
    result: PushDeliveryResult;
    permanent?: boolean;
  },
): Promise<boolean> {
  if (input.result.ok) {
    return db.rules.markPushJobSent(input.jobId, input.claimToken);
  }
  if (input.permanent ?? input.result.permanent ?? isPermanentDeliveryError(input.result.errorCode)) {
    const applied: boolean = await db.rules.markPushJobDead(
      input.jobId,
      input.claimToken,
      input.result.description || input.platform + ' ' + (input.result.errorCode || 'permanent failure'),
    );
    if (!applied) return false;
    await db.activity.log({
      ownerUserId: input.ownerUserId,
      kind: 'delivery',
      platform: input.platform,
      channelConfigId: input.channelConfigId,
      chatId: input.chatId,
      action: 'push.dead',
      detailJson: { jobId: input.jobId, errorCode: input.result.errorCode },
    });
    return true;
  }
  const delay: number = retryDelaySec(input.attempts, input.result.errorCode);
  const applied: boolean = await db.rules.markPushJobFailed(
    input.jobId,
    input.claimToken,
    input.result.description || input.platform + ' send failed',
    delay,
  );
  if (!applied) return false;
  await db.activity.log({
    ownerUserId: input.ownerUserId,
    kind: 'delivery',
    platform: input.platform,
    channelConfigId: input.channelConfigId,
    chatId: input.chatId,
    action: 'push.failed',
    detailJson: { jobId: input.jobId, retryInSec: delay, errorCode: input.result.errorCode },
  });
  return true;
}
