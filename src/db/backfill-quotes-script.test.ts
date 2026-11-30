import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import { join } from 'node:path';

const projectRoot: string = process.cwd();
const script: string = readFileSync(join(projectRoot, 'scripts', 'backfill-quotes.ts'), 'utf8');

describe('quote backfill script', () => {
  test('claims rows and uses compare-and-swap writes for concurrent/idempotent runs', () => {
    assert.match(script, /FOR UPDATE/u);
    assert.doesNotMatch(script, /SKIP LOCKED/u);
    assert.match(script, /quote IS NOT DISTINCT FROM \$5::jsonb/u);
    assert.match(script, /WEIBO_CHAT_DB_URL/u);
    assert.match(script, /postgres:\/\/postgres:postgres@localhost:5432\/weibogroup/u);
  });

  test('supports narrow account/group/message scopes through pg parameters', () => {
    assert.match(script, /--account-id/u);
    assert.match(script, /--group-id/u);
    assert.match(script, /--message-id/u);
    assert.match(script, /scope\.messageIds\.length > 0/u);
    assert.match(script, /message_id = ANY\(\$\{bind\(scope\.messageIds\)\}::text\[\]\)/u);
    assert.match(script, /values\.push\(value\)/u);
    assert.match(script, /backfill scope:/u);
  });

  test('does not interpolate scope values into SQL text', () => {
    assert.doesNotMatch(script, /message_id\s*=\s*['"`]\$\{/u);
    assert.doesNotMatch(script, /account_id\s*=\s*['"`]\$\{/u);
    assert.doesNotMatch(script, /group_id\s*=\s*['"`]\$\{/u);
  });

  test('keeps SQL NULL distinct from JSONB null in the quote CAS', () => {
    assert.match(script, /function quoteCasValue\(quote: unknown, quoteIsSqlNull/u);
    assert.match(script, /quoteIsSqlNull = quote === null/u);
    assert.match(script, /quote IS NULL AS quote_is_sql_null/u);
    assert.match(script, /quoteCasValue\(row\.quote, row\.quote_is_sql_null\)/u);
  });
});
