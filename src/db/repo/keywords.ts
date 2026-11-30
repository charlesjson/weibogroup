import { and, eq, gte, inArray, lte, sql, type SQL } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { accounts, messages } from '../schema.js';
import type * as schema from '../schema.js';
import { messageTimeBucket, type TimeBucketPeriod } from '../time-bucket.js';
import { literalContentCondition } from '../text-search.js';

export class KeywordRepo {
  constructor(private db: NodePgDatabase<typeof schema>) {}

  async getKeywordTimeSeries(
    keyword: string,
    period: TimeBucketPeriod,
    accountId?: string,
    groupId?: string,
    timezone = 'UTC',
    ownerUserId?: string,
    range: { fromTs?: number; toTs?: number } = {},
  ): Promise<Array<{ label: string; count: number }>> {
    const bucket: SQL<string> = messageTimeBucket(period, timezone);
    const conditions: SQL[] = [eq(messages.isDeleted, 0), literalContentCondition(messages.content, keyword)];
    if (accountId) conditions.push(eq(messages.accountId, accountId));
    if (groupId) conditions.push(eq(messages.groupId, groupId));
    if (range.fromTs !== undefined) conditions.push(gte(messages.messageTime, range.fromTs));
    if (range.toTs !== undefined) conditions.push(lte(messages.messageTime, range.toTs));
    if (ownerUserId)
      conditions.push(
        inArray(
          messages.accountId,
          this.db
            .select({ accountId: accounts.accountId })
            .from(accounts)
            .where(eq(accounts.ownerUserId, ownerUserId)),
        ),
      );
    const rows: { label: string; count: number }[] = await this.db
      .select({ label: bucket, count: sql<number>`count(*)::int` })
      .from(messages)
      .where(and(...conditions))
      .groupBy(sql`1`)
      .orderBy(sql`1 ASC`)
      .execute();
    return rows
      .filter((row) => row.label !== null)
      .map((row) => ({ label: String(row.label), count: Number(row.count) }));
  }
}
