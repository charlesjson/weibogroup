import { sql, type SQLWrapper } from 'drizzle-orm';

/** Same last-separator rule as parseQuoteContent, without greedy regex work. */
export function legacyQuoteVisibleTextSql(content: SQLWrapper) {
  return sql<string>`split_part(${content}, '」' || chr(10) || '- - - - - - - - - - - - - - -' || chr(10), -1)`;
}
