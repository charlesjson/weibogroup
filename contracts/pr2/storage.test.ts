import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { Pool } from 'pg';
import { binary, child, config, database, reference, sandbox, success, until, type Child } from './support';

const openTS =
  "const {ChatDatabase}=require('./src/db/index.ts'); (async()=>{const db=await ChatDatabase.open(process.env.WEIBO_CHAT_DB_URL);await db.close()})().catch(e=>{console.error(e);process.exitCode=1})";
const seedUser = `const {ChatDatabase}=require('./src/db/index.ts'),{hashPassword}=require('./src/auth/password.ts'),{hashSessionToken}=require('./src/auth/session.ts');
(async()=>{const db=await ChatDatabase.open(process.env.WEIBO_CHAT_DB_URL);try {
  const u=await db.auth.register({username:'fixture-owner',passwordHash:await hashPassword('fixture-password'),registrationEnabled:true});
  await db.auth.createSession({userId:u.id,tokenHash:hashSessionToken('fixture-browser'),expiresAt:2100000000});
} finally {await db.close()}})().catch(e=>{console.error(e);process.exitCode=1})`;
const readBack = `const {ChatDatabase}=require('./src/db/index.ts'),{verifyPassword}=require('./src/auth/password.ts'),{hashSessionToken}=require('./src/auth/session.ts');
(async()=>{const db=await ChatDatabase.open(process.env.WEIBO_CHAT_DB_URL);try {
  const u=await db.auth.findForLogin('fixture-owner'), s=await db.auth.resolveSession(hashSessionToken('fixture-browser'),Math.floor(Date.now()/1000)),j=await db.groups.getHistoryJob(71), key=await db.apiTokens.findByHash(require('./src/api-token.ts').hashApiToken('wg_ai_'+'a'.repeat(43))), foreign=await db.accounts.getAccount('foreign',u.id);
  console.log(JSON.stringify([await verifyPassword('fixture-password',u.passwordHash),s.id,j.accountId,j.cursorMid,j.status,j.leaseExpiresAt,key.ownerUserId,key.scopes,foreign??null]));
} finally {await db.close()}})().catch(e=>{console.error(e);process.exitCode=1})`;

async function snapshot(url: string, fresh = false, canonical = true, upgraded = true) {
  const p = new Pool({ connectionString: url, max: 1 });
  try {
    const ledger = (await p.query('select hash,created_at from __drizzle_migrations order by created_at'))
      .rows;
    const expected = JSON.parse(readFileSync('contracts/db/upgraded-0082.json', 'utf8'));
    assert.equal(ledger.length, upgraded ? 91 : 89);
    if (upgraded)
      assert.deepEqual(ledger.pop(), {
        hash: '1b64ead34c5efd894927333f8c7961acfe83ec87d640f502f70d8b2391fd4911',
        created_at: '1796379552752',
      });
    if (upgraded)
      assert.deepEqual(ledger.pop(), {
        hash: 'de897704b929dc00cb18d377ca75eb4e06f646587347bb859af2f83623199655',
        created_at: '1796332234957',
      });
    const ledgerHash = createHash('sha256').update(JSON.stringify(ledger)).digest('hex');
    // Independently calculated from d48c91e through 0086 and 4562a69 for 0087–0088.
    const shippedHash = 'e5718151a58dcbf7f274617fbd599746b55b245ceab619f81a89fc2e0ba88924';
    assert.equal(ledgerHash, canonical ? expected.ledgerSha256 : shippedHash);
    const releasedJournal = JSON.parse(readFileSync('drizzle-pg/meta/_journal.json', 'utf8')).entries;
    assert.deepEqual(
      ledger.map((row) => Number(row.created_at)),
      releasedJournal.slice(0, 89).map((e: { when: number }) => e.when),
    );
    assert.ok(ledger.every((row) => /^[0-9a-f]{64}$/.test(row.hash)));
    const data: Record<string, unknown> = { ledgerHash };
    for (const table of [
      'app_users',
      'user_sessions',
      'api_tokens',
      'accounts',
      'groups',
      'messages',
      'history_jobs',
      'account_leases',
      'crawl_commands',
      'alert_events',
      'push_jobs',
      'monitor_rule_destinations',
    ]) {
      // Compare complete rows in a deterministic order without exposing credentials in logs.
      // An empty DB creates its first user at migration time. Compare its
      // initial shape across installs; compare timestamps too on every reopen.
      const row =
        fresh && table === 'app_users' ? "to_jsonb(t) - 'created_at' - 'updated_at'" : 'to_jsonb(t)';
      const r = await p.query(`select md5(coalesce(string_agg(j,'' order by j),'')) digest,count(*)::int n
        from (select md5((${row})::text) j from ${table} t) rows`);
      data[table] = r.rows[0];
    }
    return data;
  } finally {
    await p.end();
  }
}

test(
  'released TS and concurrent Go open empty, sanitized 0088 and historical archives',
  { timeout: 180000 },
  async (t) => {
    const dir = sandbox(t, 'pr2-storage-'),
      deployed = reference(dir, '4562a69811a357ccfaeed47022d85ceba522f381'),
      early = reference(dir, '74cfa6b589bf9540557a371e28a1f94a58a97dd7'),
      rollback = reference(dir, '48f8c4fc29e80749e0ba5139851436f7cf6471ec');
    const migrate = binary(dir, 'migrate', './cmd/weibogroup-migrate'),
      peer = binary(dir, 'peer', './contracts/support/archive-peer');
    const ts = (url: string, script = openTS, cwd = process.cwd()) =>
      child(process.execPath, ['--import', 'tsx', '-e', script], cwd, {
        WEIBO_CHAT_DB_URL: url,
        SERVICE_NAME: 'storage-contract',
      });
    const go = (url: string) => child(migrate, ['-config', config(dir, url)], dir, {});
    async function seed(url: string, modern: boolean) {
      await success(ts(url, seedUser, modern ? deployed : early));
      const p = new Pool({ connectionString: url });
      try {
        await p.query(readFileSync('contracts/pr2/seed.sql', 'utf8'));
        if (modern) {
          await p.query(
            "update accounts set session_generation=7; update push_jobs set recall_repair=jsonb_build_object('eventId',alert_event_id,'outcome',case when sent_at is null then 'unknown' else 'delivered' end,'slotRepairReason','legacy delivery history incomplete')",
          );
        }
      } finally {
        await p.end();
      }
    }
    const empty = await database(t),
      old = await database(t),
      source = await database(t);
    await seed(old.url, false);
    const historicalReference = await database(t, old.name);
    await success(ts(historicalReference.url, openTS, deployed));
    await seed(source.url, true);
    const restored = await database(t, source.name);
    // Stop during actual DDL, after 0083 starts and before the journal can commit.
    const observer = new Pool({ connectionString: old.url, max: 2 });
    try {
      for (const runtime of ['go', 'ts', 'ts-crash']) {
        const guard = await observer.connect();
        let p: Child | undefined;
        let holding = true;
        try {
          await guard.query('begin');
          await guard.query('lock table push_jobs in access exclusive mode');
          p = runtime === 'go' ? go(old.url) : ts(old.url);
          await until(
            async () =>
              (
                await observer.query(`select 1 from pg_stat_activity where datname=current_database()
      and wait_event_type='Lock' and query ilike '%push_jobs%' and pid<>pg_backend_pid()`)
              ).rowCount === 1,
            'blocked migration DDL',
          );
          if (runtime === 'go') p.proc.kill('SIGTERM');
          else if (runtime === 'ts-crash') p.proc.kill('SIGKILL');
          else
            assert.equal(
              (
                await observer.query(
                  "select pg_cancel_backend(pid) ok from pg_stat_activity where datname=current_database() and wait_event_type='Lock' and query ilike '%push_jobs%'",
                )
              ).rows[0].ok,
              true,
            );
          const stopped = await p.done;
          assert.notEqual(stopped.code, 0);
          if (runtime === 'ts-crash') {
            assert.equal(stopped.signal, 'SIGKILL');
            // PostgreSQL may detect a dead client only when it resumes I/O.
            // Release the injected table blocker, then observe actual session lock release.
            await guard.query('rollback');
            holding = false;
          }
          await until(
            async () =>
              Boolean(
                (await guard.query('select pg_try_advisory_xact_lock($1) ok', [0x77656962])).rows[0].ok,
              ),
            'interrupted migration releases advisory lock',
          );
          assert.equal(
            (await observer.query('select count(*)::int n from __drizzle_migrations')).rows[0].n,
            83,
          );
          assert.equal(
            (await observer.query("select to_regclass('message_recalls') created")).rows[0].created,
            null,
          );
        } finally {
          p?.proc.kill('SIGKILL');
          if (holding) await guard.query('rollback');
          guard.release();
        }
      }
    } finally {
      await observer.end();
    }
    const emptyReference = await database(t);
    await success(ts(emptyReference.url, openTS, deployed));
    // Replay the originally shipped 0085/0086 SQL before bringing this physical
    // template to 0088; those two journal hashes legitimately differ forever.
    const legacy = reference(dir, 'd48c91ee37c7ea853ed1ea704ff7b136630bd175');
    const old0082 = await database(t);
    await seed(old0082.url, false);
    await success(ts(old0082.url, openTS, legacy));
    await success(ts(old0082.url, openTS, deployed));
    const historical0088 = await database(t, old0082.name);
    const cases: [string, typeof empty, typeof empty][] = [
      ['empty', empty, emptyReference],
      ['0082', old, historicalReference],
      ['0088', restored, source],
      ['shipped-0088', historical0088, old0082],
    ];
    for (const [name, target, expected] of cases) {
      await t.test(name, async (scenario) => {
        const canonical = name !== 'shipped-0088';
        const referenceState = await snapshot(expected.url, name === 'empty', canonical, false);
        const gate = new Pool({ connectionString: target.url, max: 1 }),
          children: Child[] = [];
        try {
          await gate.query('select pg_advisory_lock($1)', [0x77656962]);
          for (const open of [go, ts, go]) {
            children.push(open(target.url));
            await until(
              async () =>
                (
                  await gate.query(
                    "select count(*)::int n from pg_locks where locktype='advisory' and objid=$1 and database=(select oid from pg_database where datname=current_database()) and not granted",
                    [0x77656962],
                  )
                ).rows[0].n === children.length,
              'contenders for the TS migration lock',
            );
          }
          await gate.query('select pg_advisory_unlock($1)', [0x77656962]);
          await Promise.all(children.map(success));
          assert.equal(
            (
              await gate.query(
                "select count(*)::int n from pg_locks where locktype='advisory' and database=(select oid from pg_database where datname=current_database())",
              )
            ).rows[0].n,
            0,
          );
        } finally {
          for (const p of children) p.proc.kill('SIGKILL');
          await gate.end();
        }
        assert.deepEqual(await snapshot(target.url, name === 'empty', canonical), referenceState);
        const before = await snapshot(target.url, false, canonical);
        for (const open of [
          go,
          ts,
          () => ts(target.url, openTS, rollback),
          () => ts(target.url, openTS, deployed),
        ]) {
          await success(open(target.url));
          assert.deepEqual(await snapshot(target.url, false, canonical), before);
        }
        scenario.diagnostic('89-row migration ledger SHA-256 ' + before.ledgerHash);
        if (name !== 'empty') {
          const p = new Pool({ connectionString: target.url, max: 1 });
          try {
            assert.deepEqual(
              (
                await p.query(
                  "select owner_user_id,config_id,uid,cookies_json,session_generation from accounts where account_id='alias'",
                )
              ).rows,
              [
                {
                  owner_user_id: 'legacy-owner',
                  config_id: 'stable-config',
                  uid: '91001',
                  cookies_json: '[{"name":"fixture","value":"scrubbed"}]',
                  session_generation: name === '0088' ? 7 : 0,
                },
              ],
            );
            assert.deepEqual((await p.query('select account_id,owner,expires_at from account_leases')).rows, [
              { account_id: 'stable-config', owner: 'fixture-old-collector', expires_at: 2000000200 },
            ]);
            assert.deepEqual(
              (
                await p.query(
                  'select cursor_mid,target_mid,lease_owner,claim_generation,next_run_at,lease_expires_at,pages_done from history_jobs',
                )
              ).rows,
              [
                {
                  cursor_mid: '9007199254740993',
                  target_mid: '9007199254740992',
                  lease_owner: 'fixture-old-collector',
                  claim_generation: 4,
                  next_run_at: 2000000000,
                  lease_expires_at: 2000000100,
                  pages_done: 3,
                },
              ],
            );
            assert.deepEqual(
              (await p.query('select account_id,group_id,kind,expires_at from crawl_commands')).rows,
              [{ account_id: 'alias', group_id: '7', kind: 'sync-latest', expires_at: 2000000300 }],
            );
            const deliveries = (
              await p.query(
                "select alert_event_id,destination_id,status,sent_at,attempts,recall_repair->>'outcome' as outcome from push_jobs order by id",
              )
            ).rows;
            assert.deepEqual(deliveries, [
              {
                alert_event_id: 51,
                destination_id: 44,
                status: 'sent',
                sent_at: 1700000001,
                attempts: 1,
                outcome: name === '0088' ? 'delivered' : null,
              },
              {
                alert_event_id: 52,
                destination_id: 44,
                status: 'cancelled',
                sent_at: null,
                attempts: 1,
                outcome: name === '0088' ? 'unknown' : null,
              },
            ]);
            assert.deepEqual(
              (await p.query('select message_id from messages order by message_id')).rows.map(
                (r) => r.message_id,
              ),
              ['9007199254740992', '9007199254740993'],
            );
          } finally {
            await p.end();
          }
          const failed = await child(peer, ['transaction'], dir, {
            WEIBO_CHAT_CONFIG: config(dir, target.url),
          }).done;
          assert.notEqual(failed.code, 0);
          assert.match(failed.stdout, /read uncommitted revision on tx/);
          assert.match(failed.stderr, /duplicate key/);
          assert.deepEqual(await snapshot(target.url, false, canonical), before);
          // The deployed, rollback and candidate TS versions can still authenticate and read the same outstanding work.
          for (const root of [deployed, rollback, resolve('.')])
            assert.deepEqual(JSON.parse(await success(ts(target.url, readBack, root))), [
              true,
              'legacy-owner',
              'alias',
              '9007199254740993',
              'running',
              2000000100,
              'legacy-owner',
              ['api:read'],
              null,
            ]);
        }
      });
    }
  },
);
