import { and, asc, eq, inArray, isNull } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { aiJobPublications, notificationChannels, telegramAiScopes, telegramBots } from '../schema.js';
import type * as schema from '../schema.js';
import type { SupportedLocale } from '../../i18n/locale.js';
import { nowEpochSql } from '../shared.js';
import {
  archiveNotificationChannel,
  registerNotificationChannel,
  updateNotificationChannel,
} from './channel-lifecycle.js';

export interface TelegramBotInput {
  id?: number;
  ownerUserId: string;
  label?: string;
  botToken?: string;
  enabled?: boolean;
  proxyType?: string;
  proxyHost?: string;
  proxyPort?: number;
  proxyUsername?: string;
  proxyPassword?: string;
  apiRoot?: string;
  defaultTarget?: string;
  remarks?: string;
  locale?: SupportedLocale;
}

export class TelegramRepo {
  constructor(private db: NodePgDatabase<typeof schema>) {}

  async listEnabledTelegramBots(): Promise<
    Array<{
      id: number;
      ownerUserId: string;
      label: string;
      botToken: string;
      enabled: number;
      proxyType: string;
      proxyHost: string;
      proxyPort: number;
      proxyUsername: string;
      proxyPassword: string;
      apiRoot: string;
      defaultTarget: string;
      remarks: string;
      locale: SupportedLocale;
    }>
  > {
    return this.db
      .select({
        id: telegramBots.id,
        ownerUserId: telegramBots.ownerUserId,
        label: telegramBots.label,
        botToken: telegramBots.botToken,
        enabled: telegramBots.enabled,
        proxyType: telegramBots.proxyType,
        proxyHost: telegramBots.proxyHost,
        proxyPort: telegramBots.proxyPort,
        proxyUsername: telegramBots.proxyUsername,
        proxyPassword: telegramBots.proxyPassword,
        apiRoot: telegramBots.apiRoot,
        defaultTarget: telegramBots.defaultTarget,
        remarks: telegramBots.remarks,
        locale: notificationChannels.locale,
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
      .where(
        and(
          eq(telegramBots.enabled, 1),
          eq(notificationChannels.enabled, 1),
          isNull(notificationChannels.deletedAt),
        ),
      )
      .execute();
  }

  async listTelegramBots(ownerUserId?: string): Promise<
    Array<{
      id: number;
      ownerUserId: string;
      label: string;
      botToken: string;
      enabled: number;
      proxyType: string;
      proxyHost: string;
      proxyPort: number;
      proxyUsername: string;
      apiRoot: string;
      defaultTarget: string;
      remarks: string;
      locale: SupportedLocale;
      createdAt: number;
      updatedAt: number;
    }>
  > {
    return this.db
      .select({
        id: telegramBots.id,
        ownerUserId: telegramBots.ownerUserId,
        label: telegramBots.label,
        botToken: telegramBots.botToken,
        enabled: telegramBots.enabled,
        proxyType: telegramBots.proxyType,
        proxyHost: telegramBots.proxyHost,
        proxyPort: telegramBots.proxyPort,
        proxyUsername: telegramBots.proxyUsername,
        apiRoot: telegramBots.apiRoot,
        defaultTarget: telegramBots.defaultTarget,
        remarks: telegramBots.remarks,
        locale: notificationChannels.locale,
        createdAt: telegramBots.createdAt,
        updatedAt: telegramBots.updatedAt,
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
      .where(
        and(
          ownerUserId ? eq(telegramBots.ownerUserId, ownerUserId) : undefined,
          isNull(notificationChannels.deletedAt),
        ),
      )
      .orderBy(asc(telegramBots.createdAt))
      .execute();
  }

  async upsertTelegramBot(bot: TelegramBotInput & { id: number }): Promise<{ id: number } | undefined>;
  async upsertTelegramBot(bot: TelegramBotInput & { id?: undefined }): Promise<{ id: number }>;
  async upsertTelegramBot(bot: TelegramBotInput): Promise<{ id: number } | undefined> {
    if (bot.id != null) {
      return this.db.transaction(async (tx) => {
        if (
          !(await updateNotificationChannel(tx, {
            platform: 'telegram',
            channelConfigId: bot.id!,
            ownerUserId: bot.ownerUserId,
            enabled: bot.enabled,
            locale: bot.locale,
          }))
        )
          return undefined;
        if (bot.enabled === false) {
          // Work that has not crossed the delivery fence can resume if the Bot
          // is enabled again. `delivering` rows already own the right to finish.
          await tx
            .update(aiJobPublications)
            .set({
              status: 'queued',
              claimToken: null,
              claimedAt: null,
              updatedAt: nowEpochSql,
            })
            .where(
              and(
                eq(aiJobPublications.channelConfigId, bot.id!),
                eq(aiJobPublications.ownerUserId, bot.ownerUserId),
                eq(aiJobPublications.status, 'sending'),
              ),
            );
        }
        const update: Record<string, unknown> = { updatedAt: nowEpochSql };
        if (bot.label !== undefined) update.label = bot.label;
        if (bot.botToken) update.botToken = bot.botToken;
        if (bot.enabled !== undefined) update.enabled = bot.enabled ? 1 : 0;
        if (bot.proxyType !== undefined) update.proxyType = bot.proxyType;
        if (bot.proxyHost !== undefined) update.proxyHost = bot.proxyHost;
        if (bot.proxyPort !== undefined) update.proxyPort = bot.proxyPort;
        if (bot.proxyUsername !== undefined) update.proxyUsername = bot.proxyUsername;
        if (bot.proxyPassword !== undefined) update.proxyPassword = bot.proxyPassword;
        if (bot.apiRoot !== undefined) update.apiRoot = bot.apiRoot;
        if (bot.defaultTarget !== undefined) update.defaultTarget = bot.defaultTarget;
        if (bot.remarks !== undefined) update.remarks = bot.remarks;
        const [updated]: { id: number }[] = await tx
          .update(telegramBots)
          .set(update)
          .where(and(eq(telegramBots.id, bot.id!), eq(telegramBots.ownerUserId, bot.ownerUserId)))
          .returning({ id: telegramBots.id });
        if (!updated) throw new Error('notification channel detail is missing');
        return updated;
      });
    }
    return this.db.transaction(async (tx) => {
      const [row]: { id: number }[] = await tx
        .insert(telegramBots)
        .values({
          ownerUserId: bot.ownerUserId,
          label: bot.label ?? 'Bot',
          botToken: bot.botToken || '',
          enabled: bot.enabled === false ? 0 : 1,
          proxyType: bot.proxyType || '',
          proxyHost: bot.proxyHost || '',
          proxyPort: bot.proxyPort || 0,
          proxyUsername: bot.proxyUsername || '',
          proxyPassword: bot.proxyPassword || '',
          apiRoot: bot.apiRoot || '',
          defaultTarget: bot.defaultTarget || '',
          remarks: bot.remarks || '',
          createdAt: nowEpochSql,
          updatedAt: nowEpochSql,
        })
        .returning({ id: telegramBots.id });
      await registerNotificationChannel(tx, {
        platform: 'telegram',
        channelConfigId: row.id,
        ownerUserId: bot.ownerUserId,
        enabled: bot.enabled !== false,
        locale: bot.locale,
      });
      return row;
    });
  }

  async getTelegramBotById(
    id: number,
    ownerUserId?: string,
  ): Promise<
    | {
        id: number;
        ownerUserId: string;
        label: string;
        botToken: string;
        enabled: number;
        proxyType: string;
        proxyHost: string;
        proxyPort: number;
        proxyUsername: string;
        proxyPassword: string;
        apiRoot: string;
        defaultTarget: string;
        remarks: string;
        locale: SupportedLocale;
        createdAt: number;
        updatedAt: number;
      }
    | undefined
  > {
    const rows: NonNullable<Awaited<ReturnType<typeof this.getTelegramBotById>>>[] = await this.db
      .select({
        id: telegramBots.id,
        ownerUserId: telegramBots.ownerUserId,
        label: telegramBots.label,
        botToken: telegramBots.botToken,
        enabled: telegramBots.enabled,
        proxyType: telegramBots.proxyType,
        proxyHost: telegramBots.proxyHost,
        proxyPort: telegramBots.proxyPort,
        proxyUsername: telegramBots.proxyUsername,
        proxyPassword: telegramBots.proxyPassword,
        apiRoot: telegramBots.apiRoot,
        defaultTarget: telegramBots.defaultTarget,
        remarks: telegramBots.remarks,
        locale: notificationChannels.locale,
        createdAt: telegramBots.createdAt,
        updatedAt: telegramBots.updatedAt,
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
      .where(
        and(
          eq(telegramBots.id, id),
          ownerUserId ? eq(telegramBots.ownerUserId, ownerUserId) : undefined,
          isNull(notificationChannels.deletedAt),
        ),
      )
      .execute();
    return rows[0];
  }

  async deleteTelegramBot(id: number, ownerUserId: string): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const archived: boolean = await archiveNotificationChannel(tx, {
        platform: 'telegram',
        channelConfigId: id,
        ownerUserId,
      });
      if (!archived) return false;
      await tx
        .delete(telegramAiScopes)
        .where(and(eq(telegramAiScopes.channelConfigId, id), eq(telegramAiScopes.ownerUserId, ownerUserId)));
      await tx
        .update(aiJobPublications)
        .set({
          status: 'dead',
          lastError: 'Telegram bot deleted',
          claimToken: null,
          claimedAt: null,
          updatedAt: nowEpochSql,
        })
        .where(
          and(
            eq(aiJobPublications.channelConfigId, id),
            eq(aiJobPublications.ownerUserId, ownerUserId),
            inArray(aiJobPublications.status, ['queued', 'sending', 'failed']),
          ),
        );
      await tx
        .delete(telegramBots)
        .where(and(eq(telegramBots.id, id), eq(telegramBots.ownerUserId, ownerUserId)));
      return true;
    });
  }

  async setTelegramBotEnabled(id: number, enabled: boolean, ownerUserId?: string): Promise<void> {
    await this.db
      .update(telegramBots)
      .set({ enabled: enabled ? 1 : 0, updatedAt: nowEpochSql })
      .where(
        and(eq(telegramBots.id, id), ownerUserId ? eq(telegramBots.ownerUserId, ownerUserId) : undefined),
      )
      .execute();
  }

  /** First owner-level private bind becomes the explicit administrator inbox. */
  async setDefaultTargetIfEmpty(id: number, ownerUserId: string, chatId: string): Promise<boolean> {
    const rows: { id: number }[] = await this.db
      .update(telegramBots)
      .set({
        defaultTarget: chatId,
        updatedAt: nowEpochSql,
      })
      .where(
        and(
          eq(telegramBots.id, id),
          eq(telegramBots.ownerUserId, ownerUserId),
          eq(telegramBots.defaultTarget, ''),
        ),
      )
      .returning({ id: telegramBots.id });
    return rows.length > 0;
  }
}
