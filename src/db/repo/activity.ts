import { and, desc, eq, gte, lte, sql, type SQL } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { activityLogs } from '../schema.js';
import type * as schema from '../schema.js';
import { nowEpochSql } from '../shared.js';

export class ActivityRepo {
  constructor(private db: NodePgDatabase<typeof schema>) {}

  async log(entry: {
    ownerUserId: string;
    kind: string;
    action: string;
    platform?: string;
    channelConfigId?: number;
    chatId?: string;
    userId?: string;
    detailJson?: Record<string, unknown>;
  }): Promise<void> {
    await this.db
      .insert(activityLogs)
      .values({
        ownerUserId: entry.ownerUserId,
        kind: entry.kind,
        action: entry.action,
        platform: entry.platform ?? '',
        channelConfigId: entry.channelConfigId ?? 0,
        chatId: entry.chatId ?? '',
        userId: entry.userId ?? '',
        detailJson: entry.detailJson ?? {},
        createdAt: nowEpochSql,
      })
      .execute();
  }

  async list(
    filters: {
      platform?: string;
      channelConfigId?: number;
      kind?: string;
      chatId?: string;
      from?: number;
      to?: number;
      limit?: number;
      ownerUserId?: string;
    } = {},
  ): Promise<Array<typeof activityLogs.$inferSelect>> {
    const where: SQL[] = [];
    if (filters.platform) where.push(eq(activityLogs.platform, filters.platform));
    if (filters.ownerUserId) where.push(eq(activityLogs.ownerUserId, filters.ownerUserId));
    if (filters.channelConfigId != null)
      where.push(eq(activityLogs.channelConfigId, filters.channelConfigId));
    if (filters.kind) where.push(eq(activityLogs.kind, filters.kind));
    if (filters.chatId) where.push(eq(activityLogs.chatId, filters.chatId));
    if (filters.from != null) where.push(gte(activityLogs.createdAt, filters.from));
    if (filters.to != null) where.push(lte(activityLogs.createdAt, filters.to));
    return this.db
      .select()
      .from(activityLogs)
      .where(where.length ? and(...where) : undefined)
      .orderBy(desc(activityLogs.createdAt), desc(activityLogs.id))
      .limit(filters.limit ?? 100)
      .execute();
  }

  async pruneOlderThan(epoch: number): Promise<void> {
    await this.db
      .delete(activityLogs)
      .where(sql`${activityLogs.createdAt} < ${epoch}`)
      .execute();
  }
}
