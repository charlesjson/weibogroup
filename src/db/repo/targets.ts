import { and, asc, eq, sql, type SQL } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { pushTargets } from '../schema.js';
import type * as schema from '../schema.js';
import { nowEpochSql } from '../shared.js';

export interface TargetInput {
  ownerUserId: string;
  platform: string;
  channelConfigId: number;
  chatId: string;
  chatType?: string;
  displayName?: string;
  username?: string;
  source?: string;
  enabled?: boolean;
}

export type TargetPatch = Partial<Omit<TargetInput, 'platform' | 'channelConfigId' | 'chatId'>> & {
  chatId?: string;
};

export class TargetsRepo {
  constructor(private db: NodePgDatabase<typeof schema>) {}

  async upsertTarget(input: TargetInput): Promise<{ id: number }> {
    const [row] = await this.db
      .insert(pushTargets)
      .values({
        ownerUserId: input.ownerUserId,
        platform: input.platform,
        channelConfigId: input.channelConfigId,
        chatId: input.chatId,
        chatType: input.chatType ?? '',
        displayName: input.displayName ?? '',
        username: input.username ?? '',
        source: input.source ?? 'manual',
        enabled: input.enabled === false ? 0 : 1,
        createdAt: nowEpochSql,
        updatedAt: nowEpochSql,
      })
      .onConflictDoUpdate({
        target: [pushTargets.platform, pushTargets.channelConfigId, pushTargets.chatId],
        set: {
          chatType: sql`coalesce(nullif(excluded.chat_type, ''), ${pushTargets.chatType})`,
          displayName: sql`coalesce(nullif(excluded.display_name, ''), ${pushTargets.displayName})`,
          username: sql`coalesce(nullif(excluded.username, ''), ${pushTargets.username})`,
          source: sql`case when ${pushTargets.source} = 'bot' then ${pushTargets.source} else excluded.source end`,
          enabled: sql`excluded.enabled`,
          updatedAt: nowEpochSql,
        },
        ...(input.ownerUserId ? { setWhere: eq(pushTargets.ownerUserId, input.ownerUserId) } : {}),
      })
      .returning({ id: pushTargets.id })
      .execute();
    if (!row) throw new Error('push target belongs to another user');
    return row;
  }

  async listTargets(filters: {
    limit?: number;
    offset?: number;
    platform?: string;
    channelConfigId?: number;
    enabled?: boolean;
    q?: string;
    ownerUserId?: string;
  } = {}): Promise<Array<typeof pushTargets.$inferSelect>> {
    const where: SQL[] = [];
    if (filters.platform) where.push(eq(pushTargets.platform, filters.platform));
    if (filters.ownerUserId) where.push(eq(pushTargets.ownerUserId, filters.ownerUserId));
    if (filters.channelConfigId != null) where.push(eq(pushTargets.channelConfigId, filters.channelConfigId));
    if (filters.enabled != null) where.push(eq(pushTargets.enabled, filters.enabled ? 1 : 0));
    if (filters.q?.trim()) {
      const q = `%${filters.q.trim()}%`;
      where.push(sql`(${pushTargets.chatId} ilike ${q} or ${pushTargets.displayName} ilike ${q} or ${pushTargets.username} ilike ${q})`);
    }
    return this.db
      .select()
      .from(pushTargets)
      .where(where.length ? and(...where) : undefined)
      .orderBy(asc(pushTargets.platform), asc(pushTargets.channelConfigId), asc(pushTargets.chatId))
      .limit(filters.limit ?? 2_147_483_647)
      .offset(filters.offset ?? 0)
      .execute();
  }

  async getTarget(id: number, ownerUserId?: string): Promise<typeof pushTargets.$inferSelect | undefined> {
    const rows = await this.db.select().from(pushTargets).where(and(
      eq(pushTargets.id, id), ownerUserId ? eq(pushTargets.ownerUserId, ownerUserId) : undefined,
    )).limit(1).execute();
    return rows[0];
  }

  async updateTarget(id: number, patch: TargetPatch, ownerUserId: string): Promise<boolean> {
    const update: Record<string, unknown> = { updatedAt: nowEpochSql };
    if (patch.chatId !== undefined) update.chatId = patch.chatId;
    if (patch.chatType !== undefined) update.chatType = patch.chatType;
    if (patch.displayName !== undefined) update.displayName = patch.displayName;
    if (patch.username !== undefined) update.username = patch.username;
    if (patch.source !== undefined) update.source = patch.source;
    if (patch.enabled !== undefined) update.enabled = patch.enabled ? 1 : 0;
    const rows = await this.db.update(pushTargets).set(update).where(and(
      eq(pushTargets.id, id), eq(pushTargets.ownerUserId, ownerUserId),
    )).returning({ id: pushTargets.id });
    return rows.length > 0;
  }

  async deleteTarget(id: number, ownerUserId: string): Promise<boolean> {
    const rows = await this.db.delete(pushTargets).where(and(
      eq(pushTargets.id, id), eq(pushTargets.ownerUserId, ownerUserId),
    )).returning({ id: pushTargets.id });
    return rows.length > 0;
  }

  async backfillTelegramTargetMetadata(input: {
    channelConfigId: number;
    chatId: string;
    chatType?: string;
    displayName?: string;
    username?: string;
  }): Promise<void> {
    await this.db
      .update(pushTargets)
      .set({
        chatType: input.chatType ?? '',
        displayName: input.displayName ?? '',
        username: input.username ?? '',
        updatedAt: nowEpochSql,
      })
      .where(and(
        eq(pushTargets.platform, 'telegram'),
        eq(pushTargets.channelConfigId, input.channelConfigId),
        eq(pushTargets.chatId, input.chatId),
      ))
      .execute();
  }

  async backfillDiscordTargetMetadata(input: {
    channelConfigId: number;
    chatId: string;
    chatType?: string;
    displayName?: string;
    username?: string;
  }): Promise<void> {
    await this.db
      .update(pushTargets)
      .set({
        chatType: input.chatType ?? '',
        displayName: input.displayName ?? '',
        username: input.username ?? '',
        updatedAt: nowEpochSql,
      })
      .where(and(
        eq(pushTargets.platform, 'discord'),
        eq(pushTargets.channelConfigId, input.channelConfigId),
        eq(pushTargets.chatId, input.chatId),
      ))
      .execute();
  }
}
