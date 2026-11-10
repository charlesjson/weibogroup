import { and, sql, type SQL } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';

/** Exact content-only substring search, with a short-literal GIN prefilter. */
export function literalContentCondition(column: AnyPgColumn, term: string): SQL {
  const pattern = `%${term.replace(/[%_\\]/g, '\\$&')}%`;
  const exact = sql`${column} LIKE ${pattern} ESCAPE '\\'`;
  // pg_trgm remains effective for longer literals. PostgreSQL splits text by
  // Unicode character, so count code points rather than UTF-16 code units.
  if (Array.from(term).length !== 2) return exact;
  return and(
    sql`weibogroup_text_bigrams(${column}) @> ARRAY[${term}]::text[]`,
    exact,
  )!;
}
