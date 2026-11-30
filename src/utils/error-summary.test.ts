import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  BoundedOperationalError,
  MAX_OPERATIONAL_ERROR_LENGTH,
  formatErrorSummary,
  summarizeError,
} from './error-summary.js';

test('summarizes the deepest PostgreSQL cause without retaining SQL parameters', () => {
  const postgres: Error & { code: string; table: string; constraint: string; detail: string } = Object.assign(
    new Error('item order invariant violated for index "idx_messages_search"'),
    {
      code: 'XX000',
      table: 'messages',
      constraint: 'idx_messages_search',
      detail: 'page 42 could not find insert offset',
    },
  );
  const drizzle: Error = new Error('Failed query: insert into messages ...\nparams: private-message-body', {
    cause: postgres,
  });
  const outer: Error = new Error('persistBatch failed', { cause: drizzle });

  const summary: ReturnType<typeof summarizeError> = summarizeError(outer);
  const formatted: string = formatErrorSummary('message upsert failed', summary);

  assert.equal(summary.code, 'XX000');
  assert.equal(summary.table, 'messages');
  assert.match(summary.message, /item order invariant/);
  assert.match(formatted, /code=XX000/);
  assert.doesNotMatch(formatted, /private-message-body|insert into messages/);
});

test('bounded operational errors cap persisted text and do not expose their original cause', () => {
  const original: Error = new Error(`Failed query: ${'x'.repeat(10_000)}\nparams: secret`);
  const error: BoundedOperationalError = new BoundedOperationalError(
    'persistBatch upsertMessage failed',
    original,
  );

  assert.ok(error.message.length <= MAX_OPERATIONAL_ERROR_LENGTH);
  assert.match(error.message, /^persistBatch upsertMessage failed/);
  assert.doesNotMatch(error.message, /secret/);
  assert.equal((error as { cause?: unknown }).cause, undefined);
});
