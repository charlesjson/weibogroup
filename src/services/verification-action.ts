import { isRecord } from '../utils/helpers.js';

export interface VerificationPoint {
  xRatio: number;
  yRatio: number;
}

export type VerificationAction =
  | { type: 'refresh' }
  | { type: 'click'; xRatio: number; yRatio: number }
  | { type: 'drag'; points: VerificationPoint[] };

function coordinateRatio(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1 ? value : undefined;
}

/** Parse an untrusted operator action without coercing strings, nulls, or booleans. */
export function parseVerificationAction(input: unknown): VerificationAction | undefined {
  if (!isRecord(input)) return undefined;

  if (input.type === 'refresh') return { type: 'refresh' };
  if (input.type === 'click') {
    const xRatio: number | undefined = coordinateRatio(input.xRatio);
    const yRatio: number | undefined = coordinateRatio(input.yRatio);
    if (xRatio === undefined || yRatio === undefined) return undefined;
    return { type: 'click', xRatio, yRatio };
  }
  if (input.type !== 'drag' || !Array.isArray(input.points)) return undefined;
  if (input.points.length < 2 || input.points.length > 80) return undefined;

  const points: VerificationPoint[] = [];
  for (const point of input.points) {
    if (!isRecord(point)) return undefined;
    const xRatio: number | undefined = coordinateRatio(point.xRatio);
    const yRatio: number | undefined = coordinateRatio(point.yRatio);
    if (xRatio === undefined || yRatio === undefined) return undefined;
    points.push({ xRatio, yRatio });
  }
  return { type: 'drag', points };
}

export function parseVerificationActionJson(raw: string): VerificationAction | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parseVerificationAction(parsed);
  } catch {
    return undefined;
  }
}
