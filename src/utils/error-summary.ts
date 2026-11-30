import { isRecord } from './helpers.js';

export const MAX_OPERATIONAL_ERROR_LENGTH = 2_048 satisfies number;
const MAX_ERROR_FIELD_LENGTH = 512 satisfies number;
const MAX_CAUSE_DEPTH = 8 satisfies number;
const ERROR_SUMMARY_FIELD_KEYS = [
  'code',
  'detail',
  'hint',
  'schema',
  'table',
  'column',
  'constraint',
] as const;
type ErrorSummaryField = (typeof ERROR_SUMMARY_FIELD_KEYS)[number];

export type ErrorSummary = {
  message: string;
} & Partial<Record<ErrorSummaryField, string>>;

function boundedText(value: unknown, limit = MAX_ERROR_FIELD_LENGTH): string | undefined {
  if (value == null) return undefined;
  const text: string = String(value).replace(/\s+/g, ' ').trim();
  if (!text) return undefined;
  return text.length <= limit ? text : `${text.slice(0, Math.max(0, limit - 1))}…`;
}

function safeMessage(value: unknown): string | undefined {
  const message: string | undefined = boundedText(value);
  if (!message) return undefined;
  if (/^Failed query:/i.test(message) || /\bparams:/i.test(message)) return 'database query failed';
  return message;
}

function errorCause(value: unknown): unknown {
  if (value instanceof Error) return (value as Error & { cause?: unknown }).cause;
  return isRecord(value) ? value.cause : undefined;
}

export function summarizeError(error: unknown): ErrorSummary {
  let current: unknown = error;
  let message: string = safeMessage(error instanceof Error ? error.message : error) ?? 'unknown error';
  const fields: Omit<ErrorSummary, 'message'> = {};

  for (let depth: number = 0; current != null && depth < MAX_CAUSE_DEPTH; depth += 1) {
    const record: Record<string, unknown> | undefined = isRecord(current) ? current : undefined;
    const currentMessage: string | undefined = safeMessage(
      current instanceof Error ? current.message : record?.message,
    );
    // Walk from wrapper to root cause; the deepest useful message wins.
    if (currentMessage && currentMessage !== 'database query failed') message = currentMessage;
    for (const key of ERROR_SUMMARY_FIELD_KEYS) {
      const value: string | undefined = boundedText(record?.[key]);
      if (value) fields[key] = value;
    }
    current = errorCause(current);
  }

  return { message, ...fields };
}

export function formatErrorSummary(
  context: string | undefined,
  summary: ErrorSummary,
  maxLength = MAX_OPERATIONAL_ERROR_LENGTH,
): string {
  const parts: (string | undefined)[] = [context, summary.message];
  for (const key of ERROR_SUMMARY_FIELD_KEYS) {
    if (summary[key]) parts.push(`${key}=${summary[key]}`);
  }
  const text: string = parts.filter(Boolean).join(' | ');
  return text.length <= maxLength ? text : `${text.slice(0, Math.max(0, maxLength - 1))}…`;
}

/**
 * Error wrapper for durable job/log boundaries. It deliberately does not retain
 * the original cause because ORM errors may embed the complete SQL and params.
 */
export class BoundedOperationalError extends Error {
  readonly summary: ErrorSummary;
  readonly code?: string;
  readonly detail?: string;
  readonly hint?: string;
  readonly schema?: string;
  readonly table?: string;
  readonly column?: string;
  readonly constraint?: string;

  constructor(context: string, error: unknown) {
    const summary: ErrorSummary = summarizeError(error);
    super(formatErrorSummary(context, summary));
    this.name = 'BoundedOperationalError';
    this.summary = summary;
    Object.assign(
      this,
      Object.fromEntries(
        ERROR_SUMMARY_FIELD_KEYS.filter((key) => summary[key] !== undefined).map((key) => [
          key,
          summary[key],
        ]),
      ),
    );
  }
}

export function errorSummaryLogFields(summary: ErrorSummary): Record<string, string> {
  return Object.fromEntries(Object.entries(summary).filter(([, value]) => value !== undefined)) as Record<
    string,
    string
  >;
}

export function boundOperationalErrorText(value: string): string {
  const normalized: string = value.replace(/\s+/g, ' ').trim();
  return normalized.length <= MAX_OPERATIONAL_ERROR_LENGTH
    ? normalized
    : `${normalized.slice(0, MAX_OPERATIONAL_ERROR_LENGTH - 1)}…`;
}
