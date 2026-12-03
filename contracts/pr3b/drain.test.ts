import assert from 'node:assert/strict';
import { test } from 'node:test';
import { connect } from 'node:net';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Pool } from 'pg';
import { database, sandbox, until } from '../pr2/support';
import { oldTree, freePort, start, launch } from '../pr3a/process';
import { request, cookie, check, password, groups } from './http';
test(
  'SIGTERM drains an accepted account write beyond ten seconds before the released Viewer takes the port',
  { timeout: 120000 },
  async (t) => {
    const dir = sandbox(t, 'pr3b-drain-'),
      root = oldTree(dir);
    for (const kind of ['ts', 'go'] as const)
      await t.test(kind, async (st) => {
        const db = await database(st),
          p = new Pool({ connectionString: db.url }),
          lock = await p.connect(),
          port = await freePort(),
          file = join(dir, kind + '.json'),
          base = 'http://127.0.0.1:' + port;
        const opts = { profilesRootDir: join(dir, 'profiles'), redisUrl: false };
        writeFileSync(
          file,
          JSON.stringify({ databaseUrl: db.url, webPort: port, llm: { protocol: 'responses' }, ...opts }),
        );
        const proc = launch(kind, file, kind === 'ts' ? root : dir, kind === 'go' ? groups : []);
        try {
          await until(
            () => proc.proc.exitCode !== null || (proc.stdout() + proc.stderr()).includes('viewer listening'),
            'listen',
          );
          assert.equal(proc.proc.exitCode, null);
          const reg = await request(
            base,
            '/api/auth/register',
            'POST',
            { username: 'drainer', password: password() },
            { connection: 'close' },
          );
          check(reg, 201);
          const h = { cookie: cookie(reg) };
          await lock.query('begin');
          await lock.query('lock table accounts in access exclusive mode');
          const reply = fetch(base + '/api/admin/accounts', {
            method: 'POST',
            headers: { ...h, 'content-type': 'application/json', connection: 'close' },
            body: JSON.stringify({ accountId: '9103', profileDir: join(opts.profilesRootDir, '9103') }),
            signal: AbortSignal.timeout(35000),
          }).then(
            async (res) => ({ status: res.status, id: (await res.json()).account?.accountId }),
            () => ({ status: 0, id: null }),
          );
          await until(
            async () =>
              (
                await p.query(
                  "select exists(select 1 from pg_locks l join pg_stat_activity a using(pid) where a.datname=current_database() and relation='accounts'::regclass and not granted) waiting",
                )
              ).rows[0].waiting,
            'accepted HTTP write is waiting in PG',
          );
          proc.proc.kill('SIGTERM');
          await until(
            () =>
              new Promise<boolean>((ok) => {
                const s = connect(port, '127.0.0.1');
                s.once('connect', () => {
                  s.destroy();
                  ok(false);
                });
                s.once('error', (e: NodeJS.ErrnoException) => ok(e.code === 'ECONNREFUSED'));
              }),
            'listener closed',
          );
          await delay(11500);
          const exitBeforeUnlock = proc.proc.exitCode;
          await lock.query('rollback');
          const result = await reply,
            exit = await proc.done;
          const n = (await p.query("select count(*)::int n from accounts where account_id='9103'")).rows[0].n;
          const back = await start(st, 'ts', dir, root, db.url, port, [], opts);
          try {
            check(await request(back.base, '/api/auth/me', 'GET', undefined, h), 200);
            const visible = check(
              await request(back.base, '/api/admin/accounts', 'GET', undefined, h),
              200,
            ).accounts.filter((a: any) => a.accountId === '9103').length;
            st.diagnostic(
              'after listener close + 11.5s: exit before unlock=' +
                exitBeforeUnlock +
                ', HTTP=' +
                result.status +
                ', exit=' +
                exit.code +
                ', PG rows=' +
                n +
                ', handback rows=' +
                visible,
            );
            assert.equal(exitBeforeUnlock, null);
            assert.deepEqual(result, { status: 200, id: '9103' });
            assert.equal(exit.code, 0);
            assert.equal(n, 1);
            assert.equal(visible, 1);
          } finally {
            await back.stop();
          }
        } finally {
          proc.proc.kill('SIGKILL');
          await proc.done;
          await lock.query('rollback').catch(() => {});
          lock.release();
          await p.end();
        }
      });
  },
);
