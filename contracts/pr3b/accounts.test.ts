import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { Pool } from 'pg';
import { database, sandbox, child, success, until } from '../pr2/support';
import { freePort, oldTree, start } from '../pr3a/process';
import { displayedPurge, request, cookie, check, password, groups } from './http';

test(
  'owner-scoped account management hands committed commands to the released collector and preserves profile lifecycle',
  { timeout: 120000 },
  async (t) => {
    const dir = sandbox(t, 'pr3b-accounts-'),
      release = oldTree(dir),
      profiles = join(dir, 'profiles');
    mkdirSync(profiles);
    const network: string[] = [];
    const origin = createServer((req, res) => {
      network.push(req.url!);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ filename: 'fixture-file' }));
    });
    origin.listen(0, '127.0.0.1');
    await once(origin, 'listening');
    const addr = origin.address();
    assert.ok(addr && typeof addr === 'object');
    t.after(() => new Promise<void>((ok) => origin.close(() => ok())));
    for (const first of ['go', 'ts'] as const)
      await t.test(first + ' writes; peer takes over', async (st) => {
        const db = await database(st),
          pool = new Pool({ connectionString: db.url }),
          port = await freePort();
        const launch = (kind: 'go' | 'ts') =>
          start(st, kind, dir, kind === 'ts' ? release : dir, db.url, port, kind === 'go' ? groups : [], {
            profilesRootDir: profiles,
            redisUrl: false,
          });
        let native = first === 'go';
        let v = await launch(first);
        const pw = password();
        const newUser = async (name: string) => {
          const res = await request(v.base, '/api/auth/register', 'POST', { username: name, password: pw });
          const user = check(res, 201).user;
          return { id: user.id, h: { cookie: cookie(res) } };
        };
        try {
          const other = await newUser('admin'),
            own = await newUser('operator');
          const req = (path: string, method = 'GET', b?: unknown, h: Record<string, string> = own.h) =>
            request(v.base, path, method, b, h);
          const confirmedDelete = async (id: string, query = '') =>
            request(
              v.base,
              '/api/admin/accounts/' + id + query,
              'DELETE',
              undefined,
              native ? await displayedPurge(v.base, id, own.h) : own.h,
            );
          const create = (id: string, h = own.h) =>
            req(
              '/api/admin/accounts',
              'POST',
              { accountId: id, profileDir: join(profiles, first + '-' + id) },
              h,
            );
          const token = check(
            await req('/api/admin/api-tokens', 'POST', { name: 'read', scopes: ['api:read'] }),
            201,
          ).token;
          // A valid account ID can also be the name of a lifecycle action.
          check(await create('archive'), 200);
          assert.equal(
            check(await req('/api/admin/accounts/archive', 'PATCH', { label: 'Renamed' }), 200).account
              .archivedAt,
            null,
          );
          check(await req('/api/admin/accounts/archive/archive', 'POST'), 200);
          check(await confirmedDelete('archive', '?deleteProfile=0'), 200);
          const firstCreate = await Promise.all([create('10001'), create('10001')]);
          assert.deepEqual(firstCreate.map((r) => r.status).sort(), [200, 409]);
          check(await create('10002'), 200);
          check(await create('20001', other.h), 200);
          assert.deepEqual(
            check(await req('/api/admin/accounts'), 200).accounts.map((x: any) => x.accountId),
            ['10001', '10002'],
          );
          check(await req('/api/admin/accounts/10001', 'PATCH', { label: 'steal' }, other.h), 404);
          check(await create('10002', other.h), 409);
          const copy = check(
            await req('/api/admin/accounts/10001', 'PATCH', { label: '  Monitor  ', enabled: false }),
            200,
          );
          assert.equal(copy.account.label, 'Monitor');
          assert.equal(copy.account.enabled, 0);
          check(
            await req('/api/admin/accounts/10001', 'PATCH', { profileDir: join(profiles, first + '-10002') }),
            409,
          );
          check(await req('/api/admin/accounts/order', 'PATCH', { accountIds: ['10002', '10001'] }), 200);
          check(await req('/api/admin/accounts/order', 'PATCH', { accountIds: ['10002'] }), 409);
          await pool.query(
            "insert into groups(account_id,group_id,name,updated_at) select account_id,'shared','same group',1 from accounts",
          );
          const tracking = '/api/admin/accounts/10001/groups/shared';
          const tracked = await Promise.all([
            req(tracking, 'PATCH', { tracked: true }),
            req(tracking, 'PATCH', { tracked: true }),
          ]);
          tracked.forEach((r) => check(r, 200));
          check(await req(tracking, 'PATCH', { tracked: false }, other.h), 404);
          const tasks = (
            await pool.query(
              "select job_kind,requested_pages,request_count from history_jobs where account_id='10001' order by job_kind",
            )
          ).rows;
          assert.deepEqual(tasks, [
            { job_kind: 'initial-backfill', requested_pages: 30, request_count: 20 },
            { job_kind: 'profile-sync', requested_pages: 1, request_count: 0 },
          ]);
          check(await req('/api/admin/accounts/10001/groups/order', 'PATCH', { groupIds: ['shared'] }), 200);
          await pool.query(
            "insert into messages(account_id,group_id,message_id,message_time,raw_json,inserted_at,updated_at) select account_id,'shared','9007199254740993',100,'{}',1,1 from accounts",
          );
          await pool.query(
            "insert into message_assets(account_id,group_id,message_id,asset_type,asset_key,updated_at) select account_id,group_id,message_id,'fid','fixture-fid-'||account_id,1 from messages",
          );
          const repair = '/api/admin/refetch-fid-meta';
          const replies = await Promise.all([req(repair, 'POST'), req(repair, 'POST')]);
          replies.forEach((r) =>
            assert.deepEqual(check(r, 200), { ok: true, total: 2, updated: 0, failed: 0, queued: 2 }),
          );
          const queue = (
            await pool.query(
              'select id,account_id,status,kind,expires_at-created_at ttl from crawl_commands order by account_id',
            )
          ).rows;
          assert.deepEqual(
            queue.map(({ id, ...fields }) => fields),
            ['10001', '10002'].map((account_id) => ({
              account_id,
              status: 'pending',
              kind: 'repair-fids',
              ttl: 300,
            })),
          );
          await v.stop();
          v = await launch(first === 'go' ? 'ts' : 'go');
          native = !native;
          const owned = check(await req('/api/admin/crawler/status'), 200).accounts;
          assert.equal(owned.find((x: any) => x.accountId === '10001').pendingCommands, 1);
          assert.ok(owned.every((x: any) => x.accountId !== '20001'));
          const external = check(
            await req('/api/v1/collection/status?accountId=10001', 'GET', undefined, {
              authorization: 'Bearer ' + token,
            }),
            200,
          );
          assert.equal(external.accounts[0].pendingCommands, 1);
          assert.ok(!('leaseOwner' in external.accounts[0]));
          // Execute the shipped claim/dispatch/completion and FID queue code against
          // the same database; only the upstream metadata read goes to the loopback peer.
          const script = `(async()=>{const db=await require('./src/db/index.ts').ChatDatabase.open(process.env.WEIBO_CHAT_DB_URL);
   const {runCommandQuantum}=require('./src/services/collector/commands.ts'),{createFidWorkQueue}=require('./src/services/collector/fid-queue.ts'),log=require('pino')({enabled:false});
   try{const queue=createFidWorkQueue(db,{get:async(url)=>{const fid=new URL(url).searchParams.get('fid');return (await fetch(process.env.FIXTURE_ORIGIN+'/'+fid)).json()}},log);
   const ctx={db,log,fidQueue:queue,account:{id:process.env.ACCOUNT},defaultCount:20,owner:process.env.WORKER};const state=await runCommandQuantum(ctx);await queue.drain();console.log(state)}finally{await db.close()}})().catch(()=>{process.exitCode=1})`;
          const was = network.length;
          const locker = await pool.connect();
          const workers: { account: string; proc: ReturnType<typeof child> }[] = [];
          try {
            await locker.query('begin');
            await locker.query('lock table crawl_commands in access exclusive mode');
            for (const account of ['10001', '10002'])
              for (const worker of ['a', 'b']) {
                const url = new URL(db.url);
                url.searchParams.set('application_name', 'pr3b-claim-' + account + '-' + worker);
                workers.push({
                  account,
                  proc: child(process.execPath, ['--import', 'tsx', '-e', script], release, {
                    WEIBO_CHAT_DB_URL: url.href,
                    FIXTURE_ORIGIN: 'http://127.0.0.1:' + addr.port,
                    ACCOUNT: account,
                    WORKER: 'worker-' + worker,
                  }),
                });
              }
            await until(
              async () =>
                (
                  await pool.query(
                    "select count(distinct a.pid)::int n from pg_locks l join pg_stat_activity a using(pid) where a.datname=current_database() and a.application_name like 'pr3b-claim-%' and l.relation='crawl_commands'::regclass and not l.granted",
                  )
                ).rows[0].n === 4,
              'four independent collector processes waiting on command queue',
              20000,
            );
          } finally {
            await locker.query('rollback');
            locker.release();
          }
          try {
            const results = await Promise.all(
              workers.map(async (w) => ({ account: w.account, state: (await success(w.proc)).trim() })),
            );
            for (const acct of ['10001', '10002'])
              assert.deepEqual(
                results
                  .filter((w) => w.account === acct)
                  .map((w) => w.state)
                  .sort(),
                ['idle', 'processed'],
              );
          } finally {
            workers.forEach((w) => w.proc.proc.kill('SIGKILL'));
          }
          assert.deepEqual(network.slice(was).sort(), ['/fixture-fid-10001', '/fixture-fid-10002']);
          assert.deepEqual(
            (await pool.query('select id,status,result_json from crawl_commands order by account_id')).rows,
            queue.map((q) => ({ id: q.id, status: 'succeeded', result_json: { queued: 1 } })),
          );
          assert.equal(
            (await pool.query("select title from message_assets where account_id='10001'")).rows[0].title,
            'fixture-file',
          );
          assert.equal(check(await req('/api/admin/refetch-fid-meta', 'POST'), 200).queued, 0);
          await pool.query(
            "update message_assets set url=null where account_id='10001' and asset_type='fid'",
          );
          assert.equal(check(await req(repair, 'POST'), 200).queued, 1);
          check(await req('/api/admin/accounts/10001', 'DELETE'), native ? 428 : 409);
          check(await req('/api/admin/accounts/10001/archive', 'POST'), 200);
          check(await req('/api/admin/accounts/10001', 'PATCH', { label: 'archived' }), 409);
          assert.equal(
            (
              await pool.query(
                "select count(*)::int n from history_jobs where account_id='10001' and status='canceled'",
              )
            ).rows[0].n,
            2,
          );
          assert.deepEqual(
            (
              await pool.query(
                "select status,error from crawl_commands where account_id='10001' order by id desc limit 1",
              )
            ).rows,
            [{ status: 'expired', error: 'account archived' }],
          );
          check(await req('/api/admin/accounts/10001/restore', 'POST'), 200);
          assert.equal(
            check(await req('/api/admin/accounts'), 200).accounts.find((a: any) => a.accountId === '10001')
              .enabled,
            false,
          );
          check(await req('/api/admin/accounts/10001/archive', 'POST'), 200);
          await pool.query(
            "insert into account_leases(account_id,owner,expires_at,acquired_at,updated_at) values('10001','worker',extract(epoch from now())::int+60,1,1)",
          );
          check(await confirmedDelete('10001'), 409);
          await pool.query('delete from account_leases');
          const profile = join(profiles, first + '-10001');
          mkdirSync(profile);
          writeFileSync(join(profile, 'owned'), 'fixture');
          await pool.query(
            "create function hold_purge() returns trigger language plpgsql as $$begin raise exception 'test rollback';end$$;create trigger hold_purge before delete on accounts for each row execute function hold_purge()",
          );
          check(await confirmedDelete('10001'), 500);
          assert.ok(existsSync(join(profile, 'owned')));
          assert.equal(
            (await pool.query("select count(*)::int n from accounts where account_id='10001'")).rows[0].n,
            1,
          );
          await pool.query('drop trigger hold_purge on accounts');
          const purge = check(await confirmedDelete('10001'), 200);
          assert.equal(purge.profileRemoved, true);
          assert.equal(purge.result.deleted.messages, 1);
          assert.equal(purge.result.deleted.crawlCommands, 2);
          assert.ok(!existsSync(profile));
          assert.equal(
            (await pool.query("select count(*)::int n from messages where account_id='20001'")).rows[0].n,
            1,
          );
          // Legacy profiles can be outside the root. Removing their owner row must
          // not remove the directory when the operator selects deleteProfile=0.
          const outside = join(dir, 'external-' + first);
          mkdirSync(outside);
          writeFileSync(join(outside, 'owned'), 'fixture');
          await pool.query("update accounts set profile_dir=$1 where account_id='10002'", [outside]);
          check(await req('/api/admin/accounts/10002/archive', 'POST'), 200);
          check(await confirmedDelete('10002'), 409);
          assert.ok(existsSync(join(outside, 'owned')));
          assert.equal(check(await confirmedDelete('10002', '?deleteProfile=0'), 200).profileRemoved, false);
          assert.ok(existsSync(join(outside, 'owned')));
        } finally {
          await v.stop();
          await pool.end();
        }
      });
  },
);
