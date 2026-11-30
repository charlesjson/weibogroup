import { sql, type SQL } from 'drizzle-orm';

export const nowEpochSql: SQL<number> = sql<number>`extract(epoch from now())::int`;
