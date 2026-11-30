import { and, asc, eq, isNull } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { discordConfigs, notificationChannels } from '../schema.js';
import type * as schema from '../schema.js';
import type { SupportedLocale } from '../../i18n/locale.js';
import { nowEpochSql } from '../shared.js';
import {
  archiveNotificationChannel,
  registerNotificationChannel,
  updateNotificationChannel,
} from './channel-lifecycle.js';

export interface DiscordConfigInput {
  id?: number;
  ownerUserId: string;
  label?: string;
  botToken?: string;
  applicationId?: string;
  enabled?: boolean;
  proxyType?: string;
  proxyHost?: string;
  proxyPort?: number;
  proxyUsername?: string;
  proxyPassword?: string;
  apiBase?: string;
  defaultTarget?: string;
  remarks?: string;
  locale?: SupportedLocale;
}

export type DiscordConfigPublic = {
  id: number;
  ownerUserId: string;
  label: string;
  botToken: string;
  applicationId: string;
  enabled: number;
  proxyType: string;
  proxyHost: string;
  proxyPort: number;
  proxyUsername: string;
  apiBase: string;
  defaultTarget: string;
  remarks: string;
  locale: SupportedLocale;
  createdAt: number;
  updatedAt: number;
};

export type DiscordConfigSecret = DiscordConfigPublic & { proxyPassword: string };

export class DiscordRepo {
  constructor(private db: NodePgDatabase<typeof schema>) {}

  async listEnabledDiscordConfigs(): Promise<DiscordConfigSecret[]> {
    return this.db
      .select({
        id: discordConfigs.id,
        ownerUserId: discordConfigs.ownerUserId,
        label: discordConfigs.label,
        botToken: discordConfigs.botToken,
        applicationId: discordConfigs.applicationId,
        enabled: discordConfigs.enabled,
        proxyType: discordConfigs.proxyType,
        proxyHost: discordConfigs.proxyHost,
        proxyPort: discordConfigs.proxyPort,
        proxyUsername: discordConfigs.proxyUsername,
        proxyPassword: discordConfigs.proxyPassword,
        apiBase: discordConfigs.apiBase,
        defaultTarget: discordConfigs.defaultTarget,
        remarks: discordConfigs.remarks,
        locale: notificationChannels.locale,
        createdAt: discordConfigs.createdAt,
        updatedAt: discordConfigs.updatedAt,
      })
      .from(discordConfigs)
      .innerJoin(
        notificationChannels,
        and(
          eq(notificationChannels.platform, 'discord'),
          eq(notificationChannels.channelConfigId, discordConfigs.id),
          eq(notificationChannels.ownerUserId, discordConfigs.ownerUserId),
        ),
      )
      .where(
        and(
          eq(discordConfigs.enabled, 1),
          eq(notificationChannels.enabled, 1),
          isNull(notificationChannels.deletedAt),
        ),
      )
      .orderBy(asc(discordConfigs.createdAt))
      .execute();
  }

  async listDiscordConfigs(ownerUserId?: string): Promise<DiscordConfigPublic[]> {
    return this.db
      .select({
        id: discordConfigs.id,
        ownerUserId: discordConfigs.ownerUserId,
        label: discordConfigs.label,
        botToken: discordConfigs.botToken,
        applicationId: discordConfigs.applicationId,
        enabled: discordConfigs.enabled,
        proxyType: discordConfigs.proxyType,
        proxyHost: discordConfigs.proxyHost,
        proxyPort: discordConfigs.proxyPort,
        proxyUsername: discordConfigs.proxyUsername,
        apiBase: discordConfigs.apiBase,
        defaultTarget: discordConfigs.defaultTarget,
        remarks: discordConfigs.remarks,
        locale: notificationChannels.locale,
        createdAt: discordConfigs.createdAt,
        updatedAt: discordConfigs.updatedAt,
      })
      .from(discordConfigs)
      .innerJoin(
        notificationChannels,
        and(
          eq(notificationChannels.platform, 'discord'),
          eq(notificationChannels.channelConfigId, discordConfigs.id),
          eq(notificationChannels.ownerUserId, discordConfigs.ownerUserId),
        ),
      )
      .where(
        and(
          ownerUserId ? eq(discordConfigs.ownerUserId, ownerUserId) : undefined,
          isNull(notificationChannels.deletedAt),
        ),
      )
      .orderBy(asc(discordConfigs.createdAt))
      .execute();
  }

  async getDiscordConfigById(id: number, ownerUserId?: string): Promise<DiscordConfigSecret | undefined> {
    const rows: DiscordConfigSecret[] = await this.db
      .select({
        id: discordConfigs.id,
        ownerUserId: discordConfigs.ownerUserId,
        label: discordConfigs.label,
        botToken: discordConfigs.botToken,
        applicationId: discordConfigs.applicationId,
        enabled: discordConfigs.enabled,
        proxyType: discordConfigs.proxyType,
        proxyHost: discordConfigs.proxyHost,
        proxyPort: discordConfigs.proxyPort,
        proxyUsername: discordConfigs.proxyUsername,
        proxyPassword: discordConfigs.proxyPassword,
        apiBase: discordConfigs.apiBase,
        defaultTarget: discordConfigs.defaultTarget,
        remarks: discordConfigs.remarks,
        locale: notificationChannels.locale,
        createdAt: discordConfigs.createdAt,
        updatedAt: discordConfigs.updatedAt,
      })
      .from(discordConfigs)
      .innerJoin(
        notificationChannels,
        and(
          eq(notificationChannels.platform, 'discord'),
          eq(notificationChannels.channelConfigId, discordConfigs.id),
          eq(notificationChannels.ownerUserId, discordConfigs.ownerUserId),
        ),
      )
      .where(
        and(
          eq(discordConfigs.id, id),
          ownerUserId ? eq(discordConfigs.ownerUserId, ownerUserId) : undefined,
          isNull(notificationChannels.deletedAt),
        ),
      )
      .limit(1)
      .execute();
    return rows[0];
  }

  async upsertDiscordConfig(config: DiscordConfigInput & { id: number }): Promise<{ id: number } | undefined>;
  async upsertDiscordConfig(config: DiscordConfigInput & { id?: undefined }): Promise<{ id: number }>;
  async upsertDiscordConfig(config: DiscordConfigInput): Promise<{ id: number } | undefined> {
    const now: typeof nowEpochSql = nowEpochSql;
    if (config.id != null) {
      return this.db.transaction(async (tx) => {
        if (
          !(await updateNotificationChannel(tx, {
            platform: 'discord',
            channelConfigId: config.id!,
            ownerUserId: config.ownerUserId,
            enabled: config.enabled,
            locale: config.locale,
          }))
        )
          return undefined;
        const update: Record<string, unknown> = { updatedAt: now };
        if (config.label !== undefined) update.label = config.label;
        if (config.botToken !== undefined && config.botToken) update.botToken = config.botToken;
        if (config.applicationId !== undefined) update.applicationId = config.applicationId;
        if (config.enabled !== undefined) update.enabled = config.enabled ? 1 : 0;
        if (config.proxyType !== undefined) update.proxyType = config.proxyType;
        if (config.proxyHost !== undefined) update.proxyHost = config.proxyHost;
        if (config.proxyPort !== undefined) update.proxyPort = config.proxyPort;
        if (config.proxyUsername !== undefined) update.proxyUsername = config.proxyUsername;
        if (config.proxyPassword !== undefined) update.proxyPassword = config.proxyPassword;
        if (config.apiBase !== undefined) update.apiBase = config.apiBase;
        if (config.defaultTarget !== undefined) update.defaultTarget = config.defaultTarget;
        if (config.remarks !== undefined) update.remarks = config.remarks;
        const [updated]: { id: number }[] = await tx
          .update(discordConfigs)
          .set(update)
          .where(and(eq(discordConfigs.id, config.id!), eq(discordConfigs.ownerUserId, config.ownerUserId)))
          .returning({ id: discordConfigs.id });
        if (!updated) throw new Error('notification channel detail is missing');
        return updated;
      });
    }

    return this.db.transaction(async (tx) => {
      const [row]: { id: number }[] = await tx
        .insert(discordConfigs)
        .values({
          ownerUserId: config.ownerUserId,
          label: config.label ?? 'Discord',
          botToken: config.botToken || '',
          applicationId: config.applicationId || '',
          enabled: config.enabled === false ? 0 : 1,
          proxyType: config.proxyType || '',
          proxyHost: config.proxyHost || '',
          proxyPort: config.proxyPort || 0,
          proxyUsername: config.proxyUsername || '',
          proxyPassword: config.proxyPassword || '',
          apiBase: config.apiBase || '',
          defaultTarget: config.defaultTarget || '',
          remarks: config.remarks || '',
          createdAt: now,
          updatedAt: now,
        })
        .returning({ id: discordConfigs.id });
      await registerNotificationChannel(tx, {
        platform: 'discord',
        channelConfigId: row.id,
        ownerUserId: config.ownerUserId,
        enabled: config.enabled !== false,
        locale: config.locale,
      });
      return row;
    });
  }

  async deleteDiscordConfig(id: number, ownerUserId: string): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const archived: boolean = await archiveNotificationChannel(tx, {
        platform: 'discord',
        channelConfigId: id,
        ownerUserId,
      });
      if (!archived) return false;
      await tx
        .delete(discordConfigs)
        .where(and(eq(discordConfigs.id, id), eq(discordConfigs.ownerUserId, ownerUserId)));
      return true;
    });
  }
}
