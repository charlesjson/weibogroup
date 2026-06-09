/**
 * Message ID comparison and aggregation utilities.
 *
 * Weibo message IDs are numeric strings that exceed Number.MAX_SAFE_INTEGER,
 * so all ordering must go through BigInt. This module is the single source of
 * truth for message ID comparison — no other file should call `BigInt(id)` directly.
 */

function isNumericId(value: string): boolean {
  return /^\d+$/.test(value);
}

/** Compare two message IDs (string or number). Returns <0 when a < b, 0 when equal, >0 when a > b. */
export function compareMessageId(a: string | number, b: string | number): number {
  const idA = String(a);
  const idB = String(b);
  const numericA = isNumericId(idA);
  const numericB = isNumericId(idB);

  if (numericA && numericB) {
    const bigA = BigInt(idA);
    const bigB = BigInt(idB);
    return bigA < bigB ? -1 : bigA > bigB ? 1 : 0;
  }

  if (numericA !== numericB) return numericA ? -1 : 1;
  return idA.localeCompare(idB);
}

/** Return the smallest ID from a non-empty array, or undefined when empty. */
export function minMessageId(ids: (string | number)[]): string | undefined {
  if (!ids.length) return undefined;
  let best = String(ids[0]);
  for (let i = 1; i < ids.length; i++) {
    if (compareMessageId(ids[i], best) < 0) best = String(ids[i]);
  }
  return best;
}

/** Return the largest ID from a non-empty array, or undefined when empty. */
export function maxMessageId(ids: (string | number)[]): string | undefined {
  if (!ids.length) return undefined;
  let best = String(ids[0]);
  for (let i = 1; i < ids.length; i++) {
    if (compareMessageId(ids[i], best) > 0) best = String(ids[i]);
  }
  return best;
}

/** Sort an array in-place by message ID, ascending. Returns the same array. */
export function sortMessageIds(ids: string[]): string[] {
  return ids.sort(compareMessageId);
}
