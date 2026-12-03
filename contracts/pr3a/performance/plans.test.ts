// Requires a dedicated PG16 instance with jsonlog, logging_collector, and
// permission to use auto_explain and inspect the server's current JSON log.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Pool } from 'pg';
import { database, sandbox, testUrl, until } from '../../pr2/support';
import { start, oldTree, freePort } from '../process';
import { call, issue } from '../http';

type Node = {
  'Node Type': string;
  'Index Name'?: string;
  'Relation Name'?: string;
  'Actual Rows': number;
  'Actual Loops': number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Index Recheck'?: number;
  Plans?: Node[];
};
const nodes = (n: Node): Node[] => [n, ...(n.Plans ?? []).flatMap(nodes)];
test('both real HTTP readers use indexed two-character candidates before relevance pagination', async (t) => {
  const dir = sandbox(t, 'pr3a-plans-'),
    root = oldTree(dir),
    seed = await database(t),
    admin = new Pool({ connectionString: testUrl() });
  try {
    const signer = await start(t, 'ts', dir, root, seed.url, await freePort(), [], { redisUrl: false });
    const user = await issue(signer.base, 'plan-reader'),
      read = await user.token(['api:read']);
    await signer.stop();
    const pool = new Pool({ connectionString: seed.url });
    try {
      await pool.query(
        "insert into accounts(account_id,owner_user_id,profile_dir,updated_at) values('own',$1,'fixture',1)",
        [user.id],
      );
      await pool.query(
        "insert into groups(account_id,group_id,name,updated_at) values('own','bench','Archive',1)",
      );
      assert.equal((await pool.query('show enable_seqscan')).rows[0].enable_seqscan, 'on');
      await pool.query('alter table messages disable trigger user');
      await pool.query(`insert into messages(account_id,group_id,message_id,message_time,content,raw_json,inserted_at,updated_at)
    select 'own','bench',i::text,1751328000,case when i%5000=0 then '关注美股表现' else 'ordinary archived message '||i end,'{}',1,1 from generate_series(1,20000)i`);
      await pool.query('alter table messages enable trigger user');
      await pool.query('analyze');
    } finally {
      await pool.end();
    }
    const released = new Map<string, unknown[]>();
    const logFile = (await admin.query("select pg_current_logfile('jsonlog') f")).rows[0].f;
    assert.ok(logFile, 'enable PG logging_collector and jsonlog for actual HTTP plan capture');
    for (const kind of ['ts', 'go'] as const) {
      const db = await database(t, seed.name);
      for (const [key, value] of Object.entries({
        session_preload_libraries: 'auto_explain',
        'auto_explain.log_analyze': 'on',
        'auto_explain.log_min_duration': '0ms',
        'auto_explain.log_format': 'json',
        'auto_explain.log_timing': 'off',
      }))
        await admin.query('alter database ' + db.name + ' set ' + key + "='" + value + "'");
      const probe = await start(
        t,
        kind,
        dir,
        kind === 'ts' ? root : dir,
        db.url,
        await freePort(),
        kind === 'go' ? ['-shadow'] : [],
        { redisUrl: false },
      );
      try {
        for (const [scope, base] of [
          ['group', '?accountId=own&groupId=bench&'],
          ['owner', '?'],
        ] as const) {
          const offset = (await admin.query('select (pg_stat_file($1)).size n', [logFile])).rows[0].n;
          const kw = encodeURIComponent('美股');
          const stats = await call(
            probe.base,
            '/api/v1/analytics/keyword-stats' + base + 'keyword=' + kw,
            read,
          );
          const search = await call(
            probe.base,
            '/api/v1/messages' + base + 'q=' + kw + '&sort=relevance&limit=1',
            read,
          );
          assert.equal(stats.status, 200);
          assert.equal(search.status, 200);
          assert.equal(stats.body.buckets[0].count, 4);
          assert.ok(search.body.nextCursor);
          if (kind === 'ts') released.set(scope, [stats.body, search.body]);
          else assert.deepEqual([stats.body, search.body], released.get(scope));
          const plans = new Map<string, Node>();
          await until(async () => {
            const log = (await admin.query('select pg_read_file($1,$2,8388608) data', [logFile, offset]))
              .rows[0].data;
            for (const line of log.split('\n').slice(0, -1)) {
              const entry = JSON.parse(line);
              if (entry.dbname !== db.name) continue;
              const payload = entry.message.split('  plan:\n')[1];
              if (!payload) continue;
              const doc = JSON.parse(payload);
              if (!doc['Query Parameters']?.includes('美股')) continue;
              plans.set(doc['Query Text'].includes('to_char(') ? 'keyword' : 'rank', doc.Plan);
            }
            return plans.size === 2;
          }, 'both executed archive query plans');
          for (const [endpoint, plan] of plans) {
            await t.test(kind + ' ' + scope + ' ' + endpoint + ' uses GIN candidates', () => {
              const scans = nodes(plan);
              const indexes = scans.map((n) => n['Index Name']).filter(Boolean);
              const inspected = scans
                .filter((n) => n['Relation Name'] === 'messages')
                .reduce(
                  (n, p) =>
                    n +
                    (p['Actual Rows'] +
                      (p['Rows Removed by Filter'] ?? 0) +
                      (p['Rows Removed by Index Recheck'] ?? 0)) *
                      p['Actual Loops'],
                  0,
                );
              t.diagnostic(
                kind +
                  ' ' +
                  scope +
                  ' ' +
                  endpoint +
                  ': heap rows ' +
                  inspected +
                  ', indexes ' +
                  indexes.join(', '),
              );
              assert.ok(
                indexes.includes('idx_messages_content_bigrams'),
                kind + ' ' + scope + ' ' + endpoint + ' content GIN',
              );
              assert.ok(
                inspected <= (endpoint === 'keyword' ? 8 : 16),
                'actual message heap visits ' + inspected,
              );
              // The released owner-wide rank uses covering sender indexes rather than
              // the account-scoped sender GIN. Both must retain the bounded row budget.
              if (endpoint === 'rank' && (kind === 'go' || scope === 'group'))
                assert.ok(indexes.includes('idx_messages_sender_bigrams'));
            });
          }
        }
      } finally {
        await probe.stop();
      }
    }
  } finally {
    await admin.end();
  }
});
