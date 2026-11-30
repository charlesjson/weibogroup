import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { Pool, type PoolClient } from 'pg';
import { resolveTestDatabaseUrl } from './testing.js';

test('write-checkpoint upgrade stops uncertain legacy sends while preserving untouched and read-only jobs', async () => {
  const connectionString: string = resolveTestDatabaseUrl();
  const pool: Pool = new Pool({ connectionString, max: 1 });
  const client: PoolClient = await pool.connect();
  const schema: string = `upgrade_${randomUUID().replaceAll('-', '')}`;
  try {
    await client.query('BEGIN');
    await client.query(`CREATE SCHEMA "${schema}"`);
    await client.query(`SET LOCAL search_path TO "${schema}", public`);
    await client.query(`CREATE TABLE ai_analysis_jobs (
      id text PRIMARY KEY, kind text, allow_send integer, run_attempts integer,
      status text, claim_token text, finished_at integer, updated_at integer,
      error_code text, error text
    )`);
    await client.query(`INSERT INTO ai_analysis_jobs (id,kind,allow_send,run_attempts,status,claim_token) VALUES
      ('fresh','ask',1,0,'queued',NULL),
      ('running-write','ask',1,1,'running','old-write-claim'),
      ('requeued-write','ask',1,1,'queued',NULL),
      ('running-read','ask',0,1,'running','read-claim'),
      ('summary','summary',1,1,'running','summary-claim'),
      ('finished','ask',1,1,'succeeded',NULL)`);
    await client.query(
      await readFile(resolve(__dirname, '../../drizzle-pg/0065_married_maelstrom.sql'), 'utf8'),
    );
    const rows: {
      id: string;
      status: string;
      claim_token: string | null;
      error_code: string | null;
      finished_at: number | null;
    }[] = (
      await client.query(
        'SELECT id,status,claim_token,error_code,finished_at FROM ai_analysis_jobs ORDER BY id',
      )
    ).rows;
    const states: Record<string, string> = Object.fromEntries(rows.map((row) => [row.id, row.status]));
    assert.deepEqual(states, {
      finished: 'succeeded',
      fresh: 'queued',
      'requeued-write': 'failed',
      'running-read': 'running',
      'running-write': 'failed',
      summary: 'running',
    });
    for (const row of rows.filter((row) => row.status === 'failed')) {
      assert.equal(row.claim_token, null);
      assert.equal(row.error_code, 'AI_WRITE_RESULT_UNCERTAIN');
      assert.equal(typeof row.finished_at, 'number');
    }
  } finally {
    await client.query('ROLLBACK');
    client.release();
    await pool.end();
  }
});
