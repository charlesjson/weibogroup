import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Pool, QueryResult } from 'pg';
import { createTestDatabase } from './testing.js';
import { BOOTSTRAP_OWNER_ID } from './ownership.js';
import { sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';

test('outbox reconciliation bounds inspected messages even when no events are missing', async () => {
  const db: Awaited<ReturnType<typeof createTestDatabase>> = await createTestDatabase();
  const pool: Pool = (db as unknown as { pool: Pool }).pool;
  try {
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId: 'perf',
      profileDir: '/tmp/ingestion-perf',
    });
    await db.groups.upsertGroup('perf', 'g', 'Performance');
    await pool.query('ALTER TABLE messages DISABLE TRIGGER USER');
    await pool.query(`INSERT INTO messages (account_id, group_id, message_id, content, raw_json,
      alert_eligible, inserted_at, updated_at)
      SELECT 'perf', 'g', value::text, 'body', '{}', 1, 1, 1 FROM generate_series(1, 5000) value`);
    await pool.query('ALTER TABLE messages ENABLE TRIGGER USER');
    await pool.query(`INSERT INTO alert_events (account_id, group_id, message_id, source, payload_json, status, created_at)
      SELECT account_id, group_id, message_id, 'latest-poll', '{}', 'done', 1 FROM messages`);
    await pool.query('VACUUM ANALYZE messages');
    await pool.query('ANALYZE alert_events');
    const original: typeof pool.query = pool.query.bind(pool);
    let inspected: number = 0;
    const messageScanTypes = new Set<string>();
    // Inspect the real reconciliation statement, not a hand-written lookalike.
    const visit = (node: Record<string, any>): void => {
      if (node['Relation Name'] === 'messages') {
        inspected += (node['Actual Rows'] + (node['Rows Removed by Filter'] ?? 0)) * node['Actual Loops'];
        if (node['Actual Loops'] > 0) messageScanTypes.add(node['Node Type']);
      }
      for (const child of node.Plans ?? []) visit(child);
    };
    pool.query = (async (query: string, values?: unknown[]) => {
      if (typeof query === 'string' && /INSERT INTO alert_events/.test(query)) {
        const result: QueryResult = await original(`EXPLAIN (ANALYZE, FORMAT JSON) ${query}`, values);
        visit(result.rows[0]['QUERY PLAN'][0].Plan);
      }
      return original(query, values);
    }) as typeof pool.query;
    try {
      assert.equal(await db.alerts.backfillAlertEventsFromMessages(50), 0);
    } finally {
      pool.query = original;
    }
    assert.ok(inspected <= 100, `one 50-row reconciliation inspected ${inspected} message rows`);
    assert.deepEqual(
      [...messageScanTypes],
      ['Index Only Scan'],
      'candidate status reads must not fetch archived message heap pages',
    );
  } finally {
    await db.close();
  }
});

test('partial asset observations do not rewrite unchanged retained metadata', async () => {
  const db: Awaited<ReturnType<typeof createTestDatabase>> = await createTestDatabase();
  const pool: Pool = (db as unknown as { pool: Pool }).pool;
  try {
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId: 'assets',
      profileDir: '/tmp/assets-perf',
    });
    await db.groups.upsertGroup('assets', 'g', 'Assets');
    await db.messages.upsertMessage({ accountId: 'assets', groupId: 'g', messageId: '1', rawJson: {} });
    const asset: {
      accountId: string;
      groupId: string;
      messageId: string;
      assetType: string;
      assetKey: string;
    } = { accountId: 'assets', groupId: 'g', messageId: '1', assetType: 'image', assetKey: 'a' };
    await db.messages.upsertAsset({
      ...asset,
      url: 'https://example.com/a.jpg',
      title: 'image',
      rawJson: { size: 100 },
    });
    const before: string = (await pool.query('SELECT xmin::text AS revision FROM message_assets')).rows[0]
      .revision;
    await db.messages.upsertAsset(asset);
    const after: { revision: string; url: string; title: string } = (
      await pool.query('SELECT xmin::text AS revision, url, title FROM message_assets')
    ).rows[0];
    assert.equal(after.revision, before, 'null incoming metadata must not create a new row version/WAL');
    assert.equal(after.title, 'image');
    await db.messages.upsertAsset({ ...asset, title: 'new title' });
    assert.equal((await pool.query('SELECT title FROM message_assets')).rows[0].title, 'new title');
  } finally {
    await db.close();
  }
});

test('bounded outbox pages advance, wrap, and recover old eligibility upgrades', async () => {
  const db: Awaited<ReturnType<typeof createTestDatabase>> = await createTestDatabase();
  try {
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId: 'sweep',
      profileDir: '/tmp/outbox-sweep',
    });
    await db.groups.upsertGroup('sweep', 'g', 'Sweep');
    for (let i: number = 0; i < 8; i++)
      await db.messages.upsertMessage({
        accountId: 'sweep',
        groupId: 'g',
        messageId: String(i),
        rawJson: {},
        alertEligible: i !== 0,
        source: 'latest-poll',
      });
    assert.equal(await db.alerts.backfillAlertEventsFromMessages(3), 2);
    await db.messages.upsertMessage({
      accountId: 'sweep',
      groupId: 'g',
      messageId: '0',
      rawJson: {},
      alertEligible: true,
    });
    assert.equal(await db.alerts.backfillAlertEventsFromMessages(3), 3);
    assert.equal(await db.alerts.backfillAlertEventsFromMessages(3), 2);
    assert.equal(await db.alerts.backfillAlertEventsFromMessages(3), 1);
    assert.equal(await db.alerts.backfillAlertEventsFromMessages(3), 0);
    assert.equal((await db.alerts.listRecentAlertEvents(20)).length, 8);
  } finally {
    await db.close();
  }
});

test('last successful poll records the statement time, not the transaction start', async () => {
  const db: Awaited<ReturnType<typeof createTestDatabase>> = await createTestDatabase();
  try {
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId: 'clock',
      profileDir: '/tmp/ingest-clock',
    });
    await db.groups.upsertGroup('clock', 'g', 'Clock');
    let started: number = 0;
    await db.withTransaction(async (tx) => {
      const connection: NodePgDatabase<Record<string, never>> = (
        tx.messages as unknown as { db: NodePgDatabase }
      ).db;
      started = Number(
        (await connection.execute(sql`SELECT extract(epoch FROM now())::int AS epoch`)).rows[0].epoch,
      );
      await connection.execute(sql`SELECT pg_sleep(1.1)`);
      await tx.groups.updateState('clock', 'g', { touchLastPollAt: true });
    });
    assert.ok((await db.groups.getState('clock', 'g')).lastPollAt! >= started + 1);
  } finally {
    await db.close();
  }
});
