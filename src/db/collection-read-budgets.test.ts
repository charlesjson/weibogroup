import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import type { Pool, QueryResult } from 'pg';
import type { ChatDatabase } from './index.js';
import { createTestDatabase } from './testing.js';
import { BOOTSTRAP_OWNER_ID } from './ownership.js';

let db: ChatDatabase;
beforeEach(async () => {
  db = await createTestDatabase();
  for (const accountId of ['a', 'b']) {
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId,
      configId: accountId,
      profileDir: `/tmp/${accountId}`,
    });
    await db.groups.upsertGroup(accountId, 'g', 'Group');
    await db.accounts.acquireAccountLease(accountId, 'worker', 120);
    await db.heartbeats.upsertHeartbeat({
      workerKey: accountId,
      owner: 'worker',
      sessionStatus: 'active',
      breakerState: 'closed',
    });
    await db.commands.enqueueCommand({ accountId, groupId: 'g', kind: 'sync-latest' });
    await db.groups.enqueueBackfillJob(accountId, 'g');
  }
});
afterEach(async () => {
  await db.close();
});

function captureSql() {
  const pool: Pool = (db as unknown as { pool: Pool }).pool;
  const original: typeof pool.query = pool.query.bind(pool);
  const queries: string[] = [];
  pool.query = (async (query: string | { text: string }, values?: unknown[]) => {
    queries.push(typeof query === 'string' ? query : query.text);
    return original(query, values);
  }) as typeof pool.query;
  return {
    queries,
    restore: () => {
      pool.query = original;
    },
  };
}

test('status reads honor selected keys and empty scopes do no database work', async () => {
  const now: number = await db.groups.currentEpoch();
  assert.deepEqual(
    (await db.accounts.listCrawlerAccounts(BOOTSTRAP_OWNER_ID, { limit: 1, offset: 1 })).map(
      (row) => row.accountId,
    ),
    ['b'],
  );
  assert.deepEqual(
    (await db.accounts.listAccountLeases(['a'])).map((row) => row.leaseKey),
    ['a'],
  );
  assert.deepEqual(
    (await db.heartbeats.listHeartbeats(['a'])).map((row) => row.workerKey),
    ['a'],
  );
  assert.deepEqual(
    (await db.groups.getHistoryJobAggregates(now, BOOTSTRAP_OWNER_ID, ['a'])).map((row) => row.accountId),
    ['a'],
  );
  assert.deepEqual(
    (await db.commands.getCommandBacklogAggregates(['a'])).map((row) => row.accountId),
    ['a'],
  );
  assert.deepEqual(await db.groups.getHistoryJobAggregates(now, 'missing-owner', ['a']), []);
  const sql: ReturnType<typeof captureSql> = captureSql();
  try {
    assert.deepEqual(await db.accounts.listAccountLeases([]), []);
    assert.deepEqual(await db.heartbeats.listHeartbeats([]), []);
    assert.deepEqual(await db.groups.getHistoryJobAggregates(now, BOOTSTRAP_OWNER_ID, []), []);
    assert.deepEqual(await db.commands.getCommandBacklogAggregates([]), []);
    assert.deepEqual(sql.queries, []);
  } finally {
    sql.restore();
  }
});

test('external task lists execute one narrow query without count or private columns', async () => {
  const sql: ReturnType<typeof captureSql> = captureSql();
  try {
    const rows: Awaited<ReturnType<typeof db.groups.listHistoryJobsPage>> =
      await db.groups.listHistoryJobsPage({
        ownerUserId: BOOTSTRAP_OWNER_ID,
        accountId: 'a',
        limit: 2,
      });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].accountId, 'a');
    assert.equal(sql.queries.length, 1);
    assert.doesNotMatch(
      sql.queries[0],
      /count\s*\(|payload_json|lease_owner|lease_expires_at|claim_generation|"error"/i,
    );
    assert.deepEqual(await db.groups.listHistoryJobsPage({ ownerUserId: 'missing-owner', limit: 2 }), []);
  } finally {
    sql.restore();
  }
});

test('bounded gap summaries retain predecessor semantics across filled sessions', async () => {
  for (let index: number = 1; index <= 155; index++) {
    const session: Awaited<ReturnType<typeof db.groups.createSession>> = await db.groups.createSession(
      'a',
      'g',
      String(index * 100),
      String(index * 100 - 10),
    );
    if (index % 10 === 0) await db.groups.sealGap(session.id);
  }
  const expected: Awaited<ReturnType<typeof db.groups.findGaps>> = await db.groups.findGaps('a', 'g');
  assert.ok(expected.length > 100);
  const sql: ReturnType<typeof captureSql> = captureSql();
  try {
    const summary: Awaited<ReturnType<typeof db.groups.getGapSummary>> = await db.groups.getGapSummary(
      'a',
      'g',
      BOOTSTRAP_OWNER_ID,
    );
    assert.equal(summary.total, expected.length);
    assert.deepEqual(summary.gaps, expected.slice(0, 100));
    assert.equal(sql.queries.length, 1);
    assert.deepEqual(await db.groups.getGapSummary('a', 'g', 'missing-owner'), { total: 0, gaps: [] });
    assert.deepEqual(await db.groups.getGapSummary('b', 'g', BOOTSTRAP_OWNER_ID), { total: 0, gaps: [] });
  } finally {
    sql.restore();
  }
});

test('command backlog ignores expired rows before the cleanup worker runs', async () => {
  const pool: Pool = (db as unknown as { pool: Pool }).pool;
  await pool.query("UPDATE crawl_commands SET expires_at=0 WHERE account_id='a'");
  assert.equal((await db.commands.getCommandBacklogAggregates(['a']))[0]?.pendingCommands ?? 0, 0);
  assert.equal((await db.commands.getCommandBacklogAggregates(['b']))[0]?.pendingCommands, 1);
});

test('collection aggregates do not scan completed historical tasks', async () => {
  const pool: Pool = (db as unknown as { pool: Pool }).pool;
  await pool.query(`INSERT INTO history_jobs (account_id,group_id,status,job_kind,created_at,updated_at)
    SELECT 'a','g','succeeded','manual',1,1 FROM generate_series(1,10000)`);
  await pool.query(`INSERT INTO crawl_commands (account_id,group_id,kind,status,expires_at,created_at,updated_at)
    SELECT 'a','g','fetch-older','succeeded',1,1,1 FROM generate_series(1,10000)`);
  await pool.query('ANALYZE history_jobs');
  await pool.query('ANALYZE crawl_commands');
  const original: typeof pool.query = pool.query.bind(pool);
  const queries: Array<{ text: string; values?: unknown[] }> = [];
  pool.query = (async (query: string | { text: string }, values?: unknown[]) => {
    queries.push({ text: typeof query === 'string' ? query : query.text, values });
    return original(query, values);
  }) as typeof pool.query;
  try {
    const now: number = await db.groups.currentEpoch();
    assert.equal((await db.groups.getHistoryJobAggregates(now, BOOTSTRAP_OWNER_ID, ['a']))[0].queueDepth, 1);
    assert.equal((await db.commands.getCommandBacklogAggregates(['a']))[0].pendingCommands, 1);
  } finally {
    pool.query = original;
  }
  for (const query of queries.filter((q) => /FROM (history_jobs|crawl_commands)/.test(q.text))) {
    const result: QueryResult = await pool.query(
      `EXPLAIN (ANALYZE, FORMAT JSON) ${query.text}`,
      query.values,
    );
    interface Plan {
      'Relation Name'?: string;
      'Actual Rows': number;
      'Rows Removed by Filter'?: number;
      'Actual Loops': number;
      Plans?: Plan[];
    }
    const visit = (p: Plan): number =>
      (['history_jobs', 'crawl_commands'].includes(p['Relation Name'] ?? '')
        ? (p['Actual Rows'] + (p['Rows Removed by Filter'] ?? 0)) * p['Actual Loops']
        : 0) + (p.Plans ?? []).reduce((n: number, child: Plan) => n + visit(child), 0);
    const inspected: number = visit(result.rows[0]['QUERY PLAN'][0].Plan);
    assert.ok(inspected < 50, `status aggregate inspected ${inspected} rows with only one active task`);
  }
});

test('filtered history aggregates retain paused jobs and recent failures only', async () => {
  const pool: Pool = (db as unknown as { pool: Pool }).pool;
  const now: number = await db.groups.currentEpoch();
  await pool.query(
    `INSERT INTO history_jobs (account_id,group_id,status,job_kind,created_at,updated_at,finished_at,next_run_at)
    VALUES ('a','g','paused','manual',1,$1,NULL,1),
      ('a','g','failed','manual',1,$1,NULL,1),
      ('a','g','failed','manual',1,$1,$1-86401,1),
      ('a','g','succeeded','manual',1,$1,$1,1)`,
    [now],
  );
  const result: { accountId: string; queueDepth: number; oldestDueAt: number | null; failedJobs24h: number } =
    (await db.groups.getHistoryJobAggregates(now, BOOTSTRAP_OWNER_ID, ['a']))[0];
  assert.equal(result.queueDepth, 2);
  assert.equal(result.failedJobs24h, 1);
  assert.notEqual(result.oldestDueAt, 1, 'paused tasks are not due work');
  assert.deepEqual(await db.groups.getHistoryJobAggregates(now, 'not-owner', ['a']), []);
});
