import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import {
  monitorRules,
  monitorRuleDestinations,
  notificationChannels,
  pushJobs,
  pushTargets,
  whitelistGrants,
} from '../schema.js';
import type * as schema from '../schema.js';
import type { SupportedLocale } from '../../i18n/locale.js';
import { nowEpochSql } from '../shared.js';

export type NotificationPlatform = 'telegram' | 'discord';

/**
 * Serialize channel enable/delete changes with the short delivery-start
 * transaction. Once a job reaches `delivering`, its external request owns the
 * right to finish without keeping this lock or a database connection open.
 */
export async function lockNotificationChannel(
  db: NodePgDatabase<typeof schema>,
  platform: string,
  channelConfigId: number,
): Promise<void> {
  await db.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${platform}), ${channelConfigId})`);
}

export async function registerNotificationChannel(
  db: NodePgDatabase<typeof schema>,
  input: {
    platform: NotificationPlatform;
    channelConfigId: number;
    ownerUserId: string;
    enabled: boolean;
    locale?: SupportedLocale;
  },
): Promise<void> {
  await db.insert(notificationChannels).values({
    platform: input.platform,
    channelConfigId: input.channelConfigId,
    ownerUserId: input.ownerUserId,
    enabled: input.enabled ? 1 : 0,
    locale: input.locale ?? 'zh-CN',
    deletedAt: null,
    createdAt: nowEpochSql,
    updatedAt: nowEpochSql,
  });
}

export async function updateNotificationChannel(
  db: NodePgDatabase<typeof schema>,
  input: {
    platform: NotificationPlatform;
    channelConfigId: number;
    ownerUserId: string;
    enabled?: boolean;
    locale?: SupportedLocale;
  },
): Promise<boolean> {
  await lockNotificationChannel(db, input.platform, input.channelConfigId);
  const [row]: { channelConfigId: number }[] = await db
    .update(notificationChannels)
    .set({
      ...(input.enabled === undefined ? {} : { enabled: input.enabled ? 1 : 0 }),
      ...(input.locale === undefined ? {} : { locale: input.locale }),
      updatedAt: nowEpochSql,
    })
    .where(
      and(
        eq(notificationChannels.platform, input.platform),
        eq(notificationChannels.channelConfigId, input.channelConfigId),
        eq(notificationChannels.ownerUserId, input.ownerUserId),
        isNull(notificationChannels.deletedAt),
      ),
    )
    .returning({ channelConfigId: notificationChannels.channelConfigId });
  if (row && input.enabled === false) {
    // Return claimed work that has not started external I/O to the queue.
    // `delivering` jobs already crossed the fence and are allowed to finish.
    await db
      .update(pushJobs)
      .set({
        status: 'queued',
        claimedAt: null,
        claimToken: null,
        updatedAt: nowEpochSql,
      })
      .where(
        and(
          eq(pushJobs.platform, input.platform),
          eq(pushJobs.channelConfigId, input.channelConfigId),
          eq(pushJobs.ownerUserId, input.ownerUserId),
          eq(pushJobs.status, 'sending'),
        ),
      );
  }
  return Boolean(row);
}

/**
 * Archive one delivery channel and remove its live configuration graph.
 * Historical sent/dead jobs and activity rows remain attributable to the
 * archived parent channel, while runnable jobs are cancelled atomically.
 */
export async function archiveNotificationChannel(
  db: NodePgDatabase<typeof schema>,
  input: {
    platform: NotificationPlatform;
    channelConfigId: number;
    ownerUserId: string;
  },
): Promise<boolean> {
  await lockNotificationChannel(db, input.platform, input.channelConfigId);
  const [archived]: { channelConfigId: number }[] = await db
    .update(notificationChannels)
    .set({
      enabled: 0,
      deletedAt: nowEpochSql,
      updatedAt: nowEpochSql,
    })
    .where(
      and(
        eq(notificationChannels.platform, input.platform),
        eq(notificationChannels.channelConfigId, input.channelConfigId),
        eq(notificationChannels.ownerUserId, input.ownerUserId),
        isNull(notificationChannels.deletedAt),
      ),
    )
    .returning({ channelConfigId: notificationChannels.channelConfigId });
  if (!archived) return false;

  await db
    .update(pushJobs)
    .set({
      status: 'cancelled',
      lastError: 'notification channel deleted',
      claimedAt: null,
      claimToken: null,
      updatedAt: nowEpochSql,
    })
    .where(
      and(
        eq(pushJobs.platform, input.platform),
        eq(pushJobs.channelConfigId, input.channelConfigId),
        eq(pushJobs.ownerUserId, input.ownerUserId),
        inArray(pushJobs.status, ['queued', 'sending', 'failed']),
      ),
    );

  // Targets own the delivery routes, not the monitor conditions. Deleting one
  // Bot therefore removes only its routes; a rule shared by another Bot stays
  // live. Rules left with no destinations are removed after the cascade.
  await db
    .delete(pushTargets)
    .where(
      and(
        eq(pushTargets.platform, input.platform),
        eq(pushTargets.channelConfigId, input.channelConfigId),
        eq(pushTargets.ownerUserId, input.ownerUserId),
      ),
    );
  await db.delete(monitorRules).where(
    and(
      eq(monitorRules.platform, input.platform),
      eq(monitorRules.ownerUserId, input.ownerUserId),
      sql`not exists (
      select 1 from ${monitorRuleDestinations} destination
      where destination.rule_id = ${monitorRules.id}
    )`,
    ),
  );
  await db
    .delete(whitelistGrants)
    .where(
      and(
        eq(whitelistGrants.platform, input.platform),
        eq(whitelistGrants.channelConfigId, input.channelConfigId),
        eq(whitelistGrants.ownerUserId, input.ownerUserId),
      ),
    );
  return true;
}
