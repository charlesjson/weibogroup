import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import type { ChatDatabase } from './index.js';
import { createTestDatabase } from './testing.js';

describe('phase-3 cleanup migration', () => {
  let db: ChatDatabase;

  before(async () => {
    db = await createTestDatabase();
  });

  after(async () => {
    await db.close();
  });

  test('drops legacy notification tables and deprecated telegram_bots columns in scratch databases', async () => {
    const pool: {
      query: (sql: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>;
    } = (
      db as unknown as {
        pool: {
          query: (sql: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>;
        };
      }
    ).pool;
    const tables: Awaited<ReturnType<typeof pool.query>> = await pool.query(`
      select to_regclass(current_schema() || '.telegram_routes') as telegram_routes,
             to_regclass(current_schema() || '.keyword_alerts') as keyword_alerts,
             to_regclass(current_schema() || '.keyword_hits') as keyword_hits,
             to_regclass(current_schema() || '.keyword_hit_deliveries') as keyword_hit_deliveries,
             to_regclass(current_schema() || '.telegram_jobs') as telegram_jobs
    `);
    assert.equal(tables.rows[0]?.telegram_routes, null);
    assert.equal(tables.rows[0]?.keyword_alerts, null);
    assert.equal(tables.rows[0]?.keyword_hits, null);
    assert.equal(tables.rows[0]?.keyword_hit_deliveries, null);
    assert.equal(tables.rows[0]?.telegram_jobs, null);

    const columns: Awaited<ReturnType<typeof pool.query>> = await pool.query(`
      select column_name
      from information_schema.columns
      where table_schema = current_schema()
        and table_name = 'telegram_bots'
        and column_name in ('chat_id', 'target_chats', 'keywords', 'message_template', 'filter_accounts', 'filter_groups', 'admin_chat_ids')
    `);
    assert.equal(columns.rows.length, 0);
  });
});
