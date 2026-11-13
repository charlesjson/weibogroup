import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import type { Pool } from 'pg';
import type { ChatDatabase } from './index.js';
import { createTestDatabase } from './testing.js';
import { BOOTSTRAP_OWNER_ID } from './ownership.js';

let db: ChatDatabase;
beforeEach(async () => {
  db = await createTestDatabase();
  for (const accountId of ['a', 'b']) {
    await db.accounts.upsertAccount({ ownerUserId: BOOTSTRAP_OWNER_ID, accountId, configId: accountId, profileDir: `/tmp/${accountId}` });
    await db.groups.upsertGroup(accountId, 'g', 'Group');
    await db.accounts.acquireAccountLease(accountId, 'worker', 120);
    await db.heartbeats.upsertHeartbeat({ workerKey: accountId, owner: 'worker', sessionStatus: 'active', breakerState: 'closed' });
    await db.commands.enqueueCommand({ accountId, groupId: 'g', kind: 'sync-latest' });
    await db.groups.enqueueBackfillJob(accountId, 'g');
  }
});
afterEach(async () => { await db.close(); });

function captureSql() {
  const pool = (db as unknown as { pool: Pool }).pool;
  const original = pool.query.bind(pool);
  const queries: string[] = [];
  pool.query = (async (query: string | { text: string }, values?: unknown[]) => {
    queries.push(typeof query === 'string' ? query : query.text);
    return original(query, values);
  }) as typeof pool.query;
  return { queries, restore: () => { pool.query = original; } };
}

test('status reads honor selected keys and empty scopes do no database work', async () => {
  const now = await db.groups.currentEpoch();
  assert.deepEqual((await db.accounts.listCrawlerAccounts(BOOTSTRAP_OWNER_ID, { limit: 1, offset: 1 })).map(row => row.accountId), ['b']);
  assert.deepEqual((await db.accounts.listAccountLeases(['a'])).map(row => row.leaseKey), ['a']);
  assert.deepEqual((await db.heartbeats.listHeartbeats(['a'])).map(row => row.workerKey), ['a']);
  assert.deepEqual((await db.groups.getHistoryJobAggregates(now, BOOTSTRAP_OWNER_ID, ['a'])).map(row => row.accountId), ['a']);
  assert.deepEqual((await db.commands.getCommandBacklogAggregates(['a'])).map(row => row.accountId), ['a']);
  assert.deepEqual(await db.groups.getHistoryJobAggregates(now, 'missing-owner', ['a']), []);
  const sql = captureSql();
  try {
    assert.deepEqual(await db.accounts.listAccountLeases([]), []);
    assert.deepEqual(await db.heartbeats.listHeartbeats([]), []);
    assert.deepEqual(await db.groups.getHistoryJobAggregates(now, BOOTSTRAP_OWNER_ID, []), []);
    assert.deepEqual(await db.commands.getCommandBacklogAggregates([]), []);
    assert.deepEqual(sql.queries, []);
  } finally { sql.restore(); }
});

test('external task lists execute one narrow query without count or private columns', async () => {
  const sql = captureSql();
  try {
    const rows = await db.groups.listHistoryJobsPage({ ownerUserId: BOOTSTRAP_OWNER_ID, accountId: 'a', limit: 2 });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].accountId, 'a');
    assert.equal(sql.queries.length, 1);
    assert.doesNotMatch(sql.queries[0], /count\s*\(|payload_json|lease_owner|lease_expires_at|claim_generation|"error"/i);
    assert.deepEqual(await db.groups.listHistoryJobsPage({ ownerUserId: 'missing-owner', limit: 2 }), []);
  } finally { sql.restore(); }
});

test('bounded gap summaries retain predecessor semantics across filled sessions', async () => {
  for (let index = 1; index <= 155; index++) {
    const session = await db.groups.createSession('a', 'g', String(index * 100), String(index * 100 - 10));
    if (index % 10 === 0) await db.groups.sealGap(session.id);
  }
  const expected = await db.groups.findGaps('a', 'g');
  assert.ok(expected.length > 100);
  const sql = captureSql();
  try {
    const summary = await db.groups.getGapSummary('a', 'g', BOOTSTRAP_OWNER_ID);
    assert.equal(summary.total, expected.length);
    assert.deepEqual(summary.gaps, expected.slice(0, 100));
    assert.equal(sql.queries.length, 1);
    assert.deepEqual(await db.groups.getGapSummary('a', 'g', 'missing-owner'), { total: 0, gaps: [] });
    assert.deepEqual(await db.groups.getGapSummary('b', 'g', BOOTSTRAP_OWNER_ID), { total: 0, gaps: [] });
  } finally { sql.restore(); }
});
