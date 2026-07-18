import { sql, type SQL } from 'drizzle-orm';
import { messages } from './schema.js';

export const TIME_BUCKET_PERIODS = ['daily', 'weekly', 'monthly'] as const;
export type TimeBucketPeriod = (typeof TIME_BUCKET_PERIODS)[number];

/** Build the canonical application-timezone label used by message analytics. */
export function messageTimeBucket(
  period: TimeBucketPeriod,
  timezone: string,
): SQL<string> {
  if (period === 'daily') {
    return sql<string>`to_char(to_timestamp(${messages.messageTime}) AT TIME ZONE ${timezone}, 'YYYY-MM-DD')`;
  }
  if (period === 'weekly') {
    return sql<string>`to_char(to_timestamp(${messages.messageTime}) AT TIME ZONE ${timezone}, 'IYYY-"W"IW')`;
  }
  return sql<string>`to_char(to_timestamp(${messages.messageTime}) AT TIME ZONE ${timezone}, 'YYYY-MM')`;
}
