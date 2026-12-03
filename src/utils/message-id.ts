/**
 * Message ID comparison and aggregation utilities.
 *
 * Weibo message IDs are numeric strings that exceed Number.MAX_SAFE_INTEGER,
 * so all ordering must go through BigInt. This module is the single source of
 * truth for message ID comparison — no other file should call `BigInt(id)` directly.
 */

/** An upstream message MID is positive; zero is only a pagination request sentinel. */
export function isMessageId(value: unknown): value is string | number {
  return typeof value === 'number'
    ? Number.isSafeInteger(value) && value > 0
    : typeof value === 'string' && /^[1-9]\d{0,29}$/.test(value);
}
export function assertMessageRange(newest: string, oldest: string): void {
  if (!isMessageId(newest) || !isMessageId(oldest) || compareMessageId(oldest, newest) > 0)
    throw new Error('Invalid message coverage range');
}

function isNumericId(value: string): boolean {
  return /^\d+$/.test(value);
}

/** Compare two message IDs (string or number). Returns <0 when a < b, 0 when equal, >0 when a > b. */
export function compareMessageId(a: string | number, b: string | number): number {
  const idA: string = String(a);
  const idB: string = String(b);
  const numericA: boolean = isNumericId(idA);
  const numericB: boolean = isNumericId(idB);

  if (numericA && numericB) {
    const bigA: bigint = BigInt(idA);
    const bigB: bigint = BigInt(idB);
    return bigA < bigB ? -1 : bigA > bigB ? 1 : 0;
  }

  if (numericA !== numericB) return numericA ? -1 : 1;
  return idA.localeCompare(idB);
}

/** Return the smallest ID from a non-empty array, or undefined when empty. */
export function minMessageId(ids: (string | number)[]): string | undefined {
  if (!ids.length) return undefined;
  let best: string = String(ids[0]);
  for (let i: number = 1; i < ids.length; i++) {
    if (compareMessageId(ids[i], best) < 0) best = String(ids[i]);
  }
  return best;
}
