import { and, asc, desc, eq, sql, type SQL } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import {
  keywordAlerts,
  keywordHitDeliveries,
  keywordHits,
  messages,
} from '../schema.js';
import type * as schema from '../schema.js';
import { nowEpochSql } from '../shared.js';
import { escapeLikePattern, messageIdOrderExpr } from '../utils.js';

export class KeywordRepo {
  constructor(private db: NodePgDatabase<typeof schema>) {}

  async getEnabledKeywords(): Promise<string[]> {
    const rows = await this.db
      .select({ keyword: keywordAlerts.keyword })
      .from(keywordAlerts)
      .where(eq(keywordAlerts.enabled, 1))
      .execute();
    return rows.map((r) => r.keyword);
  }

  async recordKeywordHits(entries: Array<{
    accountId: string; groupId: string; messageId: string; keyword: string;
    messageTime?: number; senderUid?: string; senderName?: string;
  }>): Promise<Map<string, number>> {
    const hitIds = new Map<string, number>();
    if (entries.length === 0) return hitIds;

    const rows = await this.db
      .insert(keywordHits)
      .values(
        entries.map((entry) => ({
          accountId: entry.accountId,
          groupId: entry.groupId,
          messageId: entry.messageId,
          keyword: entry.keyword,
          messageTime: entry.messageTime ?? null,
          senderUid: entry.senderUid ?? null,
          senderName: entry.senderName ?? null,
          createdAt: nowEpochSql,
          updatedAt: nowEpochSql,
        })),
      )
      .onConflictDoUpdate({
        target: [keywordHits.accountId, keywordHits.groupId, keywordHits.messageId, keywordHits.keyword],
        set: {
          messageTime: sql`coalesce(excluded.message_time, ${keywordHits.messageTime})`,
          senderUid: sql`coalesce(excluded.sender_uid, ${keywordHits.senderUid})`,
          senderName: sql`coalesce(excluded.sender_name, ${keywordHits.senderName})`,
          updatedAt: nowEpochSql,
        },
      })
      .returning({ id: keywordHits.id, keyword: keywordHits.keyword, messageId: keywordHits.messageId })
      .execute();

    for (const row of rows) {
      hitIds.set(`${row.messageId}\0${row.keyword}`, Number(row.id));
    }
    return hitIds;
  }

  async upsertKeywordHitDelivery(entry: {
    hitId: number; botId: number; botLabel: string; source: string;
    targetCount: number; successCount: number; failureCount: number; lastError?: string;
  }): Promise<void> {
    await this.db
      .insert(keywordHitDeliveries)
      .values({
        hitId: entry.hitId,
        botId: entry.botId,
        botLabel: entry.botLabel,
        source: entry.source,
        targetCount: entry.targetCount,
        successCount: entry.successCount,
        failureCount: entry.failureCount,
        lastError: entry.lastError ?? null,
        createdAt: nowEpochSql,
        updatedAt: nowEpochSql,
      })
      .onConflictDoUpdate({
        target: [keywordHitDeliveries.hitId, keywordHitDeliveries.botId],
        set: {
          source: sql`excluded.source`,
          targetCount: sql`excluded.target_count`,
          successCount: sql`excluded.success_count`,
          failureCount: sql`excluded.failure_count`,
          lastError: sql`excluded.last_error`,
          updatedAt: nowEpochSql,
        },
      })
      .execute();
  }

  async listKeywordAlerts(): Promise<Array<{
    id: number; keyword: string; enabled: number; createdAt: number; updatedAt: number;
    hitCount: number; lastHitAt: number | null;
  }>> {
    return this.db
      .select({
        id: keywordAlerts.id,
        keyword: keywordAlerts.keyword,
        enabled: keywordAlerts.enabled,
        createdAt: keywordAlerts.createdAt,
        updatedAt: keywordAlerts.updatedAt,
        hitCount: sql<number>`count(${keywordHits.id})::int`,
        lastHitAt: sql<number | null>`max(${keywordHits.messageTime})`,
      })
      .from(keywordAlerts)
      .leftJoin(keywordHits, eq(keywordHits.keyword, keywordAlerts.keyword))
      .groupBy(
        keywordAlerts.id, keywordAlerts.keyword, keywordAlerts.enabled,
        keywordAlerts.createdAt, keywordAlerts.updatedAt,
      )
      .orderBy(asc(keywordAlerts.createdAt))
      .execute();
  }

  async getKeywordAlert(id: number): Promise<{ id: number; keyword: string } | null> {
    const rows = await this.db
      .select({ id: keywordAlerts.id, keyword: keywordAlerts.keyword })
      .from(keywordAlerts)
      .where(eq(keywordAlerts.id, id))
      .execute();
    return rows[0] ?? null;
  }

  /** Most recent hits for one keyword, with the matched message's text for context. */
  async listRecentKeywordHits(keyword: string, limit = 10): Promise<Array<{
    accountId: string; groupId: string; messageId: string;
    messageTime: number | null; senderName: string | null; content: string | null;
  }>> {
    return this.db
      .select({
        accountId: keywordHits.accountId,
        groupId: keywordHits.groupId,
        messageId: keywordHits.messageId,
        messageTime: keywordHits.messageTime,
        senderName: keywordHits.senderName,
        content: messages.content,
      })
      .from(keywordHits)
      .leftJoin(messages, and(
        eq(messages.accountId, keywordHits.accountId),
        eq(messages.groupId, keywordHits.groupId),
        eq(messages.messageId, keywordHits.messageId),
      ))
      .where(eq(keywordHits.keyword, keyword))
      .orderBy(desc(keywordHits.messageTime))
      .limit(limit)
      .execute();
  }

  async addKeywordAlert(keyword: string): Promise<{ id: number; keyword: string }> {
    const existing = await this.db
      .select({ id: keywordAlerts.id })
      .from(keywordAlerts)
      .where(eq(keywordAlerts.keyword, keyword))
      .execute();
    if (existing.length > 0) {
      throw new Error(`关键词 "${keyword}" 已存在`);
    }
    const result = await this.db
      .insert(keywordAlerts)
      .values({ keyword, enabled: 1, createdAt: nowEpochSql, updatedAt: nowEpochSql })
      .returning({ id: keywordAlerts.id, keyword: keywordAlerts.keyword })
      .execute();
    return result[0];
  }

  async deleteKeywordAlert(id: number): Promise<void> {
    await this.db.delete(keywordAlerts).where(eq(keywordAlerts.id, id)).execute();
  }

  /** Delete by keyword text (Telegram /delkeyword). Returns true if a row was removed. */
  async deleteKeywordByText(keyword: string): Promise<boolean> {
    const result = await this.db
      .delete(keywordAlerts)
      .where(eq(keywordAlerts.keyword, keyword))
      .execute();
    return Number(result.rowCount ?? 0) > 0;
  }

  async setKeywordEnabled(id: number, enabled: boolean): Promise<void> {
    await this.db
      .update(keywordAlerts)
      .set({ enabled: enabled ? 1 : 0, updatedAt: nowEpochSql })
      .where(eq(keywordAlerts.id, id))
      .execute();
  }

  async getKeywordTimeSeries(
    keyword: string,
    period: 'daily' | 'weekly' | 'monthly',
    accountId?: string,
    groupId?: string,
  ): Promise<Array<{ label: string; count: number }>> {
    const bucket = period === 'daily'
      ? sql<string>`to_char(to_timestamp(${keywordHits.messageTime}), 'YYYY-MM-DD')`
      : period === 'weekly'
        ? sql<string>`to_char(to_timestamp(${keywordHits.messageTime}), 'IYYY-"W"IW')`
        : sql<string>`to_char(to_timestamp(${keywordHits.messageTime}), 'YYYY-MM')`;
    const cnt = sql<number>`count(*)`;
    const conditions: (SQL<unknown> | undefined)[] = [
      eq(keywordHits.keyword, keyword),
    ];
    if (accountId) conditions.push(eq(keywordHits.accountId, accountId));
    if (groupId) conditions.push(eq(keywordHits.groupId, groupId));
    const rows = await this.db
      .select({ label: bucket, count: cnt })
      .from(keywordHits)
      .where(and(...conditions))
      .groupBy(bucket)
      .orderBy(asc(bucket))
      .execute();
    const mapped = rows
      .filter((row) => row.label !== null)
      .map((row) => ({ label: String(row.label), count: Number(row.count) }));
    if (mapped.length > 0) return mapped;

    // Fallback: search messages directly
    const fallbackBucket = period === 'daily'
      ? sql<string>`to_char(to_timestamp(${messages.messageTime}), 'YYYY-MM-DD')`
      : period === 'weekly'
        ? sql<string>`to_char(to_timestamp(${messages.messageTime}), 'IYYY-"W"IW')`
        : sql<string>`to_char(to_timestamp(${messages.messageTime}), 'YYYY-MM')`;
    const pattern = `%${keyword.replace(/[%_\\]/g, '\\$&')}%`;
    const fallbackConditions: (SQL<unknown> | undefined)[] = [
      eq(messages.isDeleted, 0),
      sql`${messages.content} LIKE ${pattern} ESCAPE '\\'`,
    ];
    if (accountId) fallbackConditions.push(eq(messages.accountId, accountId));
    if (groupId) fallbackConditions.push(eq(messages.groupId, groupId));
    const fallbackRows = await this.db
      .select({ label: fallbackBucket, count: cnt })
      .from(messages)
      .where(and(...fallbackConditions))
      .groupBy(fallbackBucket)
      .orderBy(asc(fallbackBucket))
      .execute();
    return fallbackRows
      .filter((row) => row.label !== null)
      .map((row) => ({ label: String(row.label), count: Number(row.count) }));
  }
}
