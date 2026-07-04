import { and, asc, eq, sql, type SQL } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { messages } from '../schema.js';
import type * as schema from '../schema.js';

export class KeywordRepo {
  constructor(private db: NodePgDatabase<typeof schema>) {}

  async getKeywordTimeSeries(
    keyword: string,
    period: 'daily' | 'weekly' | 'monthly',
    accountId?: string,
    groupId?: string,
  ): Promise<Array<{ label: string; count: number }>> {
    const bucket = period === 'daily'
      ? sql<string>`to_char(to_timestamp(${messages.messageTime}), 'YYYY-MM-DD')`
      : period === 'weekly'
        ? sql<string>`to_char(to_timestamp(${messages.messageTime}), 'IYYY-"W"IW')`
        : sql<string>`to_char(to_timestamp(${messages.messageTime}), 'YYYY-MM')`;
    const pattern = `%${keyword.replace(/[%_\\]/g, '\\$&')}%`;
    const conditions: SQL[] = [
      eq(messages.isDeleted, 0),
      sql`${messages.content} LIKE ${pattern} ESCAPE '\\'`,
    ];
    if (accountId) conditions.push(eq(messages.accountId, accountId));
    if (groupId) conditions.push(eq(messages.groupId, groupId));
    const rows = await this.db
      .select({ label: bucket, count: sql<number>`count(*)` })
      .from(messages)
      .where(and(...conditions))
      .groupBy(bucket)
      .orderBy(asc(bucket))
      .execute();
    return rows
      .filter((row) => row.label !== null)
      .map((row) => ({ label: String(row.label), count: Number(row.count) }));
  }
}
