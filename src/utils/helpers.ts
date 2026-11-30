/**
 * Shared type-guards and conversion helpers used across the codebase.
 *
 * Every module that needs `isRecord`, `asStr`, or `asInt` should import from
 * here instead of defining its own copy.
 */

import { parseQuoteContent } from '../weibo/quote-parser.js';

/** Check if a value is a non-null, non-array object. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Convert a value to string, returning undefined for null/undefined/empty. */
export function asStr(value: unknown): string | undefined {
  return value == null || value === '' ? undefined : String(value);
}

/** Convert a value to a finite number, returning undefined when not representable. */
export function asInt(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const n: number = Number(value);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

/**
 * Like `asStr` but returns '' instead of undefined for null/empty — used where
 * the caller needs a guaranteed string (e.g. building search terms).
 */
export function asString(value: unknown): string {
  return value == null ? '' : String(value);
}

/**
 * Parse a positive integer from a raw query-string value, clamped to [1, max].
 *
 * @param rawLimit — value from request.query (string | undefined | null).
 * @param fallback — used when rawLimit is missing or NaN.
 * @param max      — upper bound (inclusive).
 */
export function parseLimit(rawLimit: unknown, fallback = 1000, max = 5000): number {
  const limit: number = Number(rawLimit ?? fallback);
  if (!Number.isFinite(limit)) return fallback;
  return Math.max(1, Math.min(Math.floor(limit), max));
}

export function parseSafeInt(value: unknown, defaultVal: number): number {
  const n: number = Number(value);
  return Number.isFinite(n) ? Math.max(0, Math.floor(n)) : defaultVal;
}

export function compactMessages(
  messages: Array<Record<string, unknown>>,
  includeRaw = false,
): Array<Record<string, unknown>> {
  return messages.map(({ rawJson, ...message }) => ({
    ...message,
    isRecalled: message.isRecalled === true || message.isRecalled === 1,
    isSystem: message.isSystem === true || message.isSystem === 1,
    quote: message.quote ?? (typeof message.content === 'string' ? parseQuoteContent(message.content) : null),
    ...(includeRaw ? { rawJson } : {}),
  }));
}
