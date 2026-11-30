/** Rows must already have offset applied. One lookahead row indicates truncation; offsets are capped at 10,000. */
export function apiPage<K extends string, T>(
  key: K,
  rows: T[],
  { limit = 20, offset = 0 }: { limit?: number; offset?: number },
) {
  const truncated: boolean = rows.length > limit;
  return {
    ...({ [key]: rows.slice(0, limit) } as Record<K, T[]>),
    pagination: { truncated, nextOffset: truncated && offset + limit <= 10000 ? offset + limit : null },
  };
}
