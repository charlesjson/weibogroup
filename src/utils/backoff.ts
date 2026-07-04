export function expBackoffMs(baseMs: number, attempt: number, capMs: number): number {
  return Math.min(capMs, baseMs * (2 ** Math.max(0, attempt - 1)));
}

export function linearBackoffMs(baseMs: number, attempt: number, capMs: number): number {
  return Math.min(capMs, baseMs * Math.max(1, attempt));
}
