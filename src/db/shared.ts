import { sql } from 'drizzle-orm';

export const nowEpochSql = sql<number>`extract(epoch from now())::int`;
