import { sql, type SQL, type SQLWrapper } from 'drizzle-orm';

export function messageIdOrderExpr(value: SQLWrapper | string): SQL<unknown> {
  const normalizedNumeric: SQL<unknown> = sql`coalesce(nullif(ltrim(${value}::text, '0'), ''), '0')`;
  return sql`CASE
    WHEN ${value}::text <> '' AND translate(${value}::text, '0123456789', '') = ''
    THEN '0:' || lpad(length(${normalizedNumeric})::text, 10, '0') || ':' || ${normalizedNumeric}
    ELSE '1:' || ${value}::text
  END`;
}
