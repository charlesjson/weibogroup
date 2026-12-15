import {
  and,
  asc,
  eq,
  exists,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  ne,
  notExists,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import {
  accounts,
  aiAnalysisJobs,
  aiJobPublications,
  groups,
  notificationChannels,
  pushTargets,
  telegramAiScopes,
  aiPromptProfiles,
  telegramBots,
} from '../schema.js';
import type * as schema from '../schema.js';
import { nowEpochSql } from '../shared.js';
import { lockNotificationChannel } from './channel-lifecycle.js';

export interface TelegramAiScope {
  ownerUserId: string;
  channelConfigId: number;
  telegramChatId: string;
  accountId: string;
  groupId: string;
  promptProfileId?: string | null;
}

export type AiJobPublication = typeof aiJobPublications.$inferSelect;

/** Persistence seam for Telegram AI scope and answer/summary publication. */
export class AiPublicationsRepo {
  constructor(private readonly db: NodePgDatabase<typeof schema>) {}

  private activeChannelSubquery() {
    return this.db
      .select({ channelConfigId: notificationChannels.channelConfigId })
      .from(notificationChannels)
      .where(
        and(
          eq(notificationChannels.platform, aiJobPublications.platform),
          eq(notificationChannels.channelConfigId, aiJobPublications.channelConfigId),
          eq(notificationChannels.ownerUserId, aiJobPublications.ownerUserId),
          eq(notificationChannels.enabled, 1),
          isNull(notificationChannels.deletedAt),
        ),
      );
  }

  async getTelegramScope(
    ownerUserId: string,
    channelConfigId: number,
    telegramChatId: string,
  ): Promise<TelegramAiScope | undefined> {
    const rows: (typeof telegramAiScopes.$inferSelect)[] = await this.db
      .select()
      .from(telegramAiScopes)
      .where(
        and(
          eq(telegramAiScopes.ownerUserId, ownerUserId),
          eq(telegramAiScopes.channelConfigId, channelConfigId),
          eq(telegramAiScopes.telegramChatId, telegramChatId),
        ),
      )
      .limit(1);
    return rows[0];
  }

  async setTelegramScope(input: TelegramAiScope): Promise<TelegramAiScope | undefined> {
    return this.db.transaction(async (tx): Promise<TelegramAiScope | undefined> => {
      await lockNotificationChannel(tx, 'telegram', input.channelConfigId);
      const [ownedGroup, activeBot, profile]: [{ accountId: string }[], { id: number }[], {}[]] =
        await Promise.all([
          tx
            .select({ accountId: groups.accountId })
            .from(groups)
            .innerJoin(accounts, eq(accounts.accountId, groups.accountId))
            .where(
              and(
                eq(accounts.ownerUserId, input.ownerUserId),
                eq(groups.accountId, input.accountId),
                eq(groups.groupId, input.groupId),
              ),
            )
            .limit(1),
          tx
            .select({ id: telegramBots.id })
            .from(telegramBots)
            .innerJoin(
              notificationChannels,
              and(
                eq(notificationChannels.platform, 'telegram'),
                eq(notificationChannels.channelConfigId, telegramBots.id),
                eq(notificationChannels.ownerUserId, telegramBots.ownerUserId),
              ),
            )
            .where(
              and(
                eq(telegramBots.id, input.channelConfigId),
                eq(telegramBots.ownerUserId, input.ownerUserId),
                eq(telegramBots.enabled, 1),
                eq(notificationChannels.enabled, 1),
                isNull(notificationChannels.deletedAt),
              ),
            )
            .limit(1),
          input.promptProfileId
            ? tx
                .select({ id: aiPromptProfiles.id })
                .from(aiPromptProfiles)
                .where(
                  and(
                    eq(aiPromptProfiles.id, input.promptProfileId),
                    eq(aiPromptProfiles.ownerUserId, input.ownerUserId),
                  ),
                )
                .limit(1)
            : Promise.resolve([{}]),
        ]);
      if (!ownedGroup[0] || !activeBot[0] || (input.promptProfileId && !profile[0])) return undefined;
      const rows: (typeof telegramAiScopes.$inferSelect)[] = await tx
        .insert(telegramAiScopes)
        .values({
          ...input,
          createdAt: nowEpochSql,
          updatedAt: nowEpochSql,
        })
        .onConflictDoUpdate({
          target: [telegramAiScopes.channelConfigId, telegramAiScopes.telegramChatId],
          set: {
            ownerUserId: input.ownerUserId,
            accountId: input.accountId,
            groupId: input.groupId,
            promptProfileId: input.promptProfileId ?? null,
            updatedAt: nowEpochSql,
          },
        })
        .returning();
      return rows[0];
    });
  }

  async subscribe(input: {
    jobId: string;
    ownerUserId: string;
    channelConfigId: number;
    targetChat: string;
    replyToMessageId?: string;
  }): Promise<AiJobPublication | undefined> {
    return this.db.transaction(async (tx): Promise<AiJobPublication | undefined> => {
      await lockNotificationChannel(tx, 'telegram', input.channelConfigId);
      const [job, bot]: [{ id: string }[], { id: number }[]] = await Promise.all([
        tx
          .select({ id: aiAnalysisJobs.id })
          .from(aiAnalysisJobs)
          .where(and(eq(aiAnalysisJobs.id, input.jobId), eq(aiAnalysisJobs.ownerUserId, input.ownerUserId)))
          .limit(1),
        tx
          .select({ id: telegramBots.id })
          .from(telegramBots)
          .innerJoin(
            notificationChannels,
            and(
              eq(notificationChannels.platform, 'telegram'),
              eq(notificationChannels.channelConfigId, telegramBots.id),
              eq(notificationChannels.ownerUserId, telegramBots.ownerUserId),
            ),
          )
          .where(
            and(
              eq(telegramBots.id, input.channelConfigId),
              eq(telegramBots.ownerUserId, input.ownerUserId),
              eq(telegramBots.enabled, 1),
              eq(notificationChannels.enabled, 1),
              isNull(notificationChannels.deletedAt),
            ),
          )
          .limit(1),
      ]);
      if (!job[0] || !bot[0]) return undefined;
      const rows: (typeof aiJobPublications.$inferSelect)[] = await tx
        .insert(aiJobPublications)
        .values({
          ...input,
          platform: 'telegram',
          replyToMessageId: input.replyToMessageId ?? null,
          status: 'queued',
          createdAt: nowEpochSql,
          updatedAt: nowEpochSql,
        })
        .onConflictDoNothing({
          target: [
            aiJobPublications.jobId,
            aiJobPublications.platform,
            aiJobPublications.channelConfigId,
            aiJobPublications.targetChat,
          ],
        })
        .returning();
      return rows[0];
    });
  }

  async subscribeOwnerTelegramInboxes(jobId: string, ownerUserId: string): Promise<number> {
    const inboxes: { channelConfigId: number; targetChat: string }[] = await this.db
      .select({
        channelConfigId: telegramBots.id,
        targetChat: telegramBots.defaultTarget,
      })
      .from(telegramBots)
      .innerJoin(
        notificationChannels,
        and(
          eq(notificationChannels.platform, 'telegram'),
          eq(notificationChannels.channelConfigId, telegramBots.id),
          eq(notificationChannels.ownerUserId, telegramBots.ownerUserId),
        ),
      )
      .innerJoin(
        pushTargets,
        and(
          eq(pushTargets.platform, 'telegram'),
          eq(pushTargets.channelConfigId, telegramBots.id),
          eq(pushTargets.ownerUserId, telegramBots.ownerUserId),
          eq(pushTargets.chatId, telegramBots.defaultTarget),
        ),
      )
      .where(
        and(
          eq(telegramBots.ownerUserId, ownerUserId),
          eq(telegramBots.enabled, 1),
          eq(notificationChannels.enabled, 1),
          isNull(notificationChannels.deletedAt),
          ne(telegramBots.defaultTarget, ''),
          eq(pushTargets.enabled, 1),
          eq(pushTargets.chatType, 'user'),
        ),
      );
    const inserted: Awaited<ReturnType<typeof this.subscribe>>[] = await Promise.all(
      inboxes.map((inbox) =>
        this.subscribe({
          jobId,
          ownerUserId,
          channelConfigId: inbox.channelConfigId,
          targetChat: inbox.targetChat,
        }),
      ),
    );
    return inserted.filter(Boolean).length;
  }

  async claimReady(platform: 'telegram', limit: number): Promise<AiJobPublication[]> {
    const safeLimit: number = Math.max(1, Math.min(Math.floor(limit), 100));
    const staleEpoch: SQL<number> = sql<number>`${nowEpochSql} - 900`;
    // A process may die after crossing the delivery fence. If the Bot was
    // removed or disabled meanwhile, retire the abandoned send instead of
    // reclaiming it with stale credentials.
    await this.db
      .update(aiJobPublications)
      .set({
        status: 'dead',
        claimToken: null,
        claimedAt: null,
        lastError: 'Telegram bot unavailable after delivery timeout',
        updatedAt: nowEpochSql,
      })
      .where(
        and(
          eq(aiJobPublications.platform, platform),
          eq(aiJobPublications.status, 'delivering'),
          isNotNull(aiJobPublications.claimedAt),
          lte(aiJobPublications.claimedAt, staleEpoch),
          notExists(this.activeChannelSubquery()),
        ),
      );
    const publication = alias(aiJobPublications, 'publication');
    const readyPublicationIds = this.db
      .select({ id: publication.id })
      .from(publication)
      .innerJoin(aiAnalysisJobs, eq(aiAnalysisJobs.id, publication.jobId))
      .innerJoin(
        notificationChannels,
        and(
          eq(notificationChannels.platform, publication.platform),
          eq(notificationChannels.channelConfigId, publication.channelConfigId),
          eq(notificationChannels.ownerUserId, publication.ownerUserId),
        ),
      )
      .where(
        and(
          eq(publication.platform, platform),
          eq(aiAnalysisJobs.ownerUserId, publication.ownerUserId),
          inArray(aiAnalysisJobs.status, ['succeeded', 'failed']),
          eq(notificationChannels.enabled, 1),
          isNull(notificationChannels.deletedAt),
          or(
            and(
              inArray(publication.status, ['queued', 'failed']),
              or(isNull(publication.nextRetryAt), lte(publication.nextRetryAt, nowEpochSql)),
            ),
            and(
              inArray(publication.status, ['sending', 'delivering']),
              lte(publication.claimedAt, staleEpoch),
            ),
          ),
        ),
      )
      .orderBy(asc(publication.createdAt), asc(publication.id))
      .limit(safeLimit)
      .for('update', { of: publication, skipLocked: true });
    return this.db
      .update(aiJobPublications)
      .set({
        status: 'sending',
        attempts: sql`${aiJobPublications.attempts} + 1`,
        // PostgreSQL per-row random claim token expression avoids cross-row collisions in a multi-row UPDATE.
        claimToken: sql`md5(random()::text || clock_timestamp()::text || ${aiJobPublications.id}::text)`,
        claimedAt: nowEpochSql,
        updatedAt: nowEpochSql,
      })
      .where(inArray(aiJobPublications.id, readyPublicationIds))
      .returning();
  }

  /** Cross the short channel fence immediately before external Telegram I/O. */
  async beginDelivery(input: {
    id: number;
    ownerUserId: string;
    channelConfigId: number;
    claimToken: string;
  }): Promise<boolean> {
    await lockNotificationChannel(this.db, 'telegram', input.channelConfigId);
    const rows: { id: number }[] = await this.db
      .update(aiJobPublications)
      .set({
        status: 'delivering',
        updatedAt: nowEpochSql,
      })
      .where(
        and(
          eq(aiJobPublications.id, input.id),
          eq(aiJobPublications.platform, 'telegram'),
          eq(aiJobPublications.ownerUserId, input.ownerUserId),
          eq(aiJobPublications.channelConfigId, input.channelConfigId),
          eq(aiJobPublications.status, 'sending'),
          eq(aiJobPublications.claimToken, input.claimToken),
          exists(this.activeChannelSubquery()),
        ),
      )
      .returning({ id: aiJobPublications.id });
    return rows.length > 0;
  }

  async markSent(id: number, claimToken: string): Promise<boolean> {
    const rows: { id: number }[] = await this.db
      .update(aiJobPublications)
      .set({
        status: 'sent',
        sentAt: nowEpochSql,
        claimToken: null,
        claimedAt: null,
        nextRetryAt: null,
        lastError: null,
        updatedAt: nowEpochSql,
      })
      .where(
        and(
          eq(aiJobPublications.id, id),
          eq(aiJobPublications.status, 'delivering'),
          eq(aiJobPublications.claimToken, claimToken),
        ),
      )
      .returning({ id: aiJobPublications.id });
    return rows.length > 0;
  }

  /** Persist progress after each acknowledged Telegram chunk. */
  async markChunkSent(id: number, claimToken: string, nextChunkIndex: number): Promise<boolean> {
    if (!Number.isSafeInteger(nextChunkIndex) || nextChunkIndex < 1) return false;
    const rows: { id: number }[] = await this.db
      .update(aiJobPublications)
      .set({
        nextChunkIndex,
        updatedAt: nowEpochSql,
      })
      .where(
        and(
          eq(aiJobPublications.id, id),
          eq(aiJobPublications.status, 'delivering'),
          eq(aiJobPublications.claimToken, claimToken),
          lt(aiJobPublications.nextChunkIndex, nextChunkIndex),
        ),
      )
      .returning({ id: aiJobPublications.id });
    return rows.length > 0;
  }

  async markFailed(id: number, claimToken: string, error: string, permanent: boolean): Promise<boolean> {
    const rows: { id: number }[] = await this.db
      .update(aiJobPublications)
      .set({
        status: permanent ? 'dead' : 'failed',
        claimToken: null,
        claimedAt: null,
        nextRetryAt: permanent ? null : sql`${nowEpochSql} + 30`,
        lastError: error.slice(0, 500),
        updatedAt: nowEpochSql,
      })
      .where(
        and(
          eq(aiJobPublications.id, id),
          inArray(aiJobPublications.status, ['sending', 'delivering']),
          eq(aiJobPublications.claimToken, claimToken),
        ),
      )
      .returning({ id: aiJobPublications.id });
    return rows.length > 0;
  }

  async cancelForChannels(channelConfigIds: number[]): Promise<void> {
    if (channelConfigIds.length === 0) return;
    await this.db
      .update(aiJobPublications)
      .set({
        status: 'dead',
        lastError: 'Telegram bot unavailable',
        updatedAt: nowEpochSql,
        claimToken: null,
        claimedAt: null,
      })
      .where(
        and(
          inArray(aiJobPublications.channelConfigId, channelConfigIds),
          inArray(aiJobPublications.status, ['queued', 'sending', 'failed']),
        ),
      );
  }
}
