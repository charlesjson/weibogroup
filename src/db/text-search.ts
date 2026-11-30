import { and, sql, type SQL } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';

/** Each pair belongs to one field, including when the other field is null. */
export function senderBigrams(name: AnyPgColumn, uid: AnyPgColumn): SQL {
  return sql`(weibogroup_text_bigrams(${name}) || weibogroup_text_bigrams(${uid}))`;
}

/** Use the existing trigram indexes when the literal has a usable word trigram.
 * Short/punctuation-only terms keep scanning the skinny covering sender indexes
 * instead of making GIN visit every entry and then fetch the message heap. */
export function literalSenderCondition(column: AnyPgColumn, term: string): SQL {
  if (!/[\p{L}\p{N}]{3}/u.test(term)) return sql`strpos(${column}, ${term}) > 0`;
  const pattern: string = `%${term.replace(/[%_\\]/g, '\\$&')}%`;
  return sql`${column} LIKE ${pattern} ESCAPE '\\'`;
}

/** Exact content-only substring search, with a short-literal GIN prefilter. */
export function literalContentCondition(column: AnyPgColumn, term: string): SQL {
  const pattern: string = `%${term.replace(/[%_\\]/g, '\\$&')}%`;
  const exact: SQL<unknown> = sql`${column} LIKE ${pattern} ESCAPE '\\'`;
  // pg_trgm remains effective for longer literals. PostgreSQL splits text by
  // Unicode character, so count code points rather than UTF-16 code units.
  if (Array.from(term).length !== 2) return exact;
  return and(sql`weibogroup_text_bigrams(${column}) @> ARRAY[${term}]::text[]`, exact)!;
}
