import { and, asc, eq } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { telegramBots } from '../schema.js';
import type * as schema from '../schema.js';
import { nowEpochSql } from '../shared.js';
import { ownerOrBootstrap } from '../ownership.js';

export class TelegramRepo {
  constructor(private db: NodePgDatabase<typeof schema>) {}

  async listEnabledTelegramBots(): Promise<Array<{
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
  }>> {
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
      })
      .from(telegramBots)
      .where(eq(telegramBots.enabled, 1))
      .execute();
  }

  async listTelegramBots(ownerUserId?: string): Promise<Array<{
    id: number;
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
    createdAt: number;
    updatedAt: number;
  }>> {
    return this.db
      .select({
        id: telegramBots.id,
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
        createdAt: telegramBots.createdAt,
        updatedAt: telegramBots.updatedAt,
      })
      .from(telegramBots)
      .where(ownerUserId ? eq(telegramBots.ownerUserId, ownerUserId) : undefined)
      .orderBy(asc(telegramBots.createdAt))
      .execute();
  }

  async upsertTelegramBot(bot: {
    id?: number;
    ownerUserId?: string;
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
  }): Promise<{ id: number }> {
    if (bot.id != null) {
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
      await this.db.update(telegramBots).set(update).where(and(
        eq(telegramBots.id, bot.id),
        bot.ownerUserId ? eq(telegramBots.ownerUserId, bot.ownerUserId) : undefined,
      )).execute();
      return { id: bot.id };
    }
    const [row] = await this.db
      .insert(telegramBots)
      .values({
        ownerUserId: ownerOrBootstrap(bot.ownerUserId),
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
      .returning({ id: telegramBots.id })
      .execute();
    return row;
  }

  async getTelegramBotById(id: number, ownerUserId?: string): Promise<{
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
    createdAt: number;
    updatedAt: number;
  } | undefined> {
    const rows = await this.db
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
        createdAt: telegramBots.createdAt,
        updatedAt: telegramBots.updatedAt,
      })
      .from(telegramBots)
      .where(and(eq(telegramBots.id, id), ownerUserId ? eq(telegramBots.ownerUserId, ownerUserId) : undefined))
      .execute();
    return rows[0];
  }

  async deleteTelegramBot(id: number, ownerUserId?: string): Promise<void> {
    await this.db.delete(telegramBots).where(and(
      eq(telegramBots.id, id), ownerUserId ? eq(telegramBots.ownerUserId, ownerUserId) : undefined,
    )).execute();
  }

  async setTelegramBotEnabled(id: number, enabled: boolean, ownerUserId?: string): Promise<void> {
    await this.db
      .update(telegramBots)
      .set({ enabled: enabled ? 1 : 0, updatedAt: nowEpochSql })
      .where(and(eq(telegramBots.id, id), ownerUserId ? eq(telegramBots.ownerUserId, ownerUserId) : undefined))
      .execute();
  }
}
