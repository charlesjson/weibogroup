import assert from 'node:assert/strict';
import { Pool } from 'pg';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { child, config, database, sandbox, success, until } from './support';

test(
  'matcher, unified notification, analysis and TS share the named schema and release their single pool slots',
  { timeout: 90000 },
  async (t) => {
    const dir = sandbox(t, 'pr2-workers-'),
      target = await database(t),
      p = new Pool({ connectionString: target.url, max: 1 });
    try {
      await p.query(`create schema handoff; create extension pg_trgm with schema public; create extension vector with schema public;
    create table public.__drizzle_migrations(hash text,created_at bigint);
    insert into public.__drizzle_migrations values('sentinel',2000000000000)`);
      const dsn = new URL(target.url);
      dsn.searchParams.set('options', '-c search_path=handoff,public');
      const file = config(dir, dsn.toString());
      const env = {
        WEIBO_CHAT_CONFIG: file,
        AI_ANALYSIS_SOCKET: join(dir, 'run/service.sock'),
        LOG_DIR: dir,
      };
      for (let pass = 0; pass < 2; pass++) {
        await p.query('select pg_advisory_lock($1)', [0x77656962]);
        const workers = ['matcher', 'telegram-worker', 'analysis-worker'].map((n) =>
          child(resolve('dist/bin/weibogroup-' + n), [], dir, env),
        );
        const ts = child(
          process.execPath,
          [
            '--import',
            'tsx',
            '-e',
            `require('./src/db/index.ts').ChatDatabase.open(process.env.WEIBO_CHAT_DB_URL).then(db=>db.close()).catch(e=>{console.error(e);process.exitCode=1})`,
          ],
          process.cwd(),
          { WEIBO_CHAT_DB_URL: dsn.toString() },
        );
        try {
          await until(
            async () =>
              (
                await p.query(
                  "select count(*)::int n from pg_locks where database=(select oid from pg_database where datname=current_database()) and locktype='advisory' and objid=$1 and not granted",
                  [0x77656962],
                )
              ).rows[0].n === 4,
            'four real startup processes queued',
          );
          await p.query('select pg_advisory_unlock($1)', [0x77656962]);
          await success(ts);
          await until(
            () =>
              workers[0].stdout().includes('matcher starting') &&
              workers[2].stdout().includes('analysis worker ready'),
            'started data consumers',
          );
          await p.query('begin');
          try {
            await p.query('lock table handoff.push_jobs in access exclusive mode');
            await until(
              async () =>
                !!(
                  await p.query(`select 1 from pg_locks l join pg_stat_activity a on a.pid=l.pid
              where a.datname=current_database() and a.application_name='weibogroup-telegram-worker'
              and l.relation='handoff.push_jobs'::regclass and not l.granted`)
                ).rowCount,
              'notification worker reading the named queue',
            );
          } finally {
            await p.query('rollback');
          }
          assert.deepEqual((await p.query('select hash from public.__drizzle_migrations')).rows, [
            { hash: 'sentinel' },
          ]);
          assert.equal(
            (await p.query('select count(*)::int n from handoff.__drizzle_migrations')).rows[0].n,
            90,
          );
          assert.equal((await p.query("select to_regclass('public.accounts') wrong")).rows[0].wrong, null);
          for (const w of workers) w.proc.kill('SIGTERM');
          await Promise.all(workers.map(success));
          assert.equal(
            (
              await p.query(
                'select count(*)::int n from pg_stat_activity where datname=current_database() and pid<>pg_backend_pid()',
              )
            ).rows[0].n,
            0,
          );
        } finally {
          for (const w of [...workers, ts]) w.proc.kill('SIGKILL');
        }
      }
    } finally {
      await p.end();
    }
  },
);
