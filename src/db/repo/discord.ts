import { and, asc, eq } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { discordConfigs } from '../schema.js';
import type * as schema from '../schema.js';
import { nowEpochSql } from '../shared.js';
import { ownerOrBootstrap } from '../ownership.js';

export interface DiscordConfigInput {
  id?: number;
  ownerUserId?: string;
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
  createdAt: number;
  updatedAt: number;
};

export type DiscordConfigSecret = DiscordConfigPublic & { proxyPassword: string };

export class DiscordRepo {
  constructor(private db: NodePgDatabase<typeof schema>) {}

  async listEnabledDiscordConfigs(): Promise<DiscordConfigSecret[]> {
    return this.db
      .select()
      .from(discordConfigs)
      .where(eq(discordConfigs.enabled, 1))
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
        createdAt: discordConfigs.createdAt,
        updatedAt: discordConfigs.updatedAt,
      })
      .from(discordConfigs)
      .where(ownerUserId ? eq(discordConfigs.ownerUserId, ownerUserId) : undefined)
      .orderBy(asc(discordConfigs.createdAt))
      .execute();
  }

  async getDiscordConfigById(id: number, ownerUserId?: string): Promise<DiscordConfigSecret | undefined> {
    const rows = await this.db.select().from(discordConfigs).where(and(
      eq(discordConfigs.id, id), ownerUserId ? eq(discordConfigs.ownerUserId, ownerUserId) : undefined,
    )).limit(1).execute();
    return rows[0];
  }

  async upsertDiscordConfig(config: DiscordConfigInput): Promise<{ id: number }> {
    const now = nowEpochSql;
    if (config.id != null) {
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
      await this.db.update(discordConfigs).set(update).where(and(
        eq(discordConfigs.id, config.id),
        config.ownerUserId ? eq(discordConfigs.ownerUserId, config.ownerUserId) : undefined,
      )).execute();
      return { id: config.id };
    }

    const [row] = await this.db
      .insert(discordConfigs)
      .values({
        ownerUserId: ownerOrBootstrap(config.ownerUserId),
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
      .returning({ id: discordConfigs.id })
      .execute();
    return row;
  }

  async deleteDiscordConfig(id: number, ownerUserId?: string): Promise<void> {
    await this.db.delete(discordConfigs).where(and(
      eq(discordConfigs.id, id), ownerUserId ? eq(discordConfigs.ownerUserId, ownerUserId) : undefined,
    )).execute();
  }
}
