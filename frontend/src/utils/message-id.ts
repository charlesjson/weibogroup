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
