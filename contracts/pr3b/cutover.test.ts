import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Pool } from 'pg';
import { join } from 'node:path';
import { connect } from 'node:net';
import { database, sandbox, until } from '../pr2/support';
import { oldTree, start, freePort } from '../pr3a/process';
import { check, cookie, password, request, groups } from './http';

test('drained group cutovers have one actual writer per HTTP operation on the shared archive', async (t) => {
  const dir = sandbox(t, 'pr3b-cutover-'),
    release = oldTree(dir),
    db = await database(t),
    sql = new Pool({ connectionString: db.url }),
    port = await freePort();
  const dsn = (source: string) => {
    const u = new URL(db.url);
    u.searchParams.set('application_name', source);
    return u.href;
  };
  const cfg = { profilesRootDir: join(dir, 'profiles'), redisUrl: false };
  const old = await start(t, 'ts', dir, release, dsn('cutover-old'), await freePort(), [], cfg);
  const startGroup = (group: string) =>
    start(t, 'go', dir, dir, dsn('cutover-go'), port, ['-groups', group, '-legacy-url', old.base], cfg);
  let go = await startGroup('identity');
  try {
    await sql.query(`create table writer_observations(seq bigserial primary key,entity text,writer text);
   create function observe_writer() returns trigger language plpgsql as $$begin insert into writer_observations(entity,writer) values(TG_TABLE_NAME,current_setting('application_name'));return NEW;end$$;
   create trigger seen_session after insert on user_sessions for each row execute function observe_writer();
   create trigger seen_account after insert on accounts for each row execute function observe_writer();
   create trigger seen_token after insert on api_tokens for each row execute function observe_writer();`);
    const pw = password();
    const registered = await request(go.base, '/api/auth/register', 'POST', {
      username: 'cutover',
      password: pw,
    });
    check(registered, 201);
    const h = { cookie: cookie(registered) };
    const create = async (id: string) =>
      check(
        await request(
          go.base,
          '/api/admin/accounts',
          'POST',
          { accountId: id, profileDir: join(cfg.profilesRootDir, id) },
          h,
        ),
        200,
      );
    await create('101');
    const token = check(
      await request(go.base, '/api/admin/api-tokens', 'POST', { name: 'handover', scopes: ['api:write'] }, h),
      201,
    ).token;
    await go.stop();
    go = await startGroup('account-management');
    check(await request(go.base, '/api/auth/me', 'GET', undefined, h), 200);
    const login = await request(go.base, '/api/auth/login', 'POST', { username: 'cutover', password: pw });
    check(login, 200);
    // Verify an in-flight native write is drained at SIGTERM before
    // rebinding the same ingress port to the released writer.
    const lock = await sql.connect();
    let draining: Promise<void> | undefined;
    let accepted: Promise<unknown> | undefined;
    try {
      await lock.query('begin');
      await lock.query('lock table accounts in access exclusive mode');
      accepted = create('202');
      await until(
        async () =>
          Boolean(
            (
              await sql.query(
                "select 1 from pg_locks l join pg_stat_activity a using(pid) where a.datname=current_database() and a.application_name='cutover-go' and l.relation='accounts'::regclass and not l.granted",
              )
            ).rowCount,
          ),
        'native HTTP write reached the database',
      );
      draining = go.stop();
      await until(
        () =>
          new Promise<boolean>((resolve) => {
            const socket = connect({ host: '127.0.0.1', port });
            socket.once('connect', () => {
              socket.destroy();
              resolve(false);
            });
            socket.once('error', (err: NodeJS.ErrnoException) => resolve(err.code === 'ECONNREFUSED'));
          }),
        'listener closed while accepted SQL still waits',
      );
    } finally {
      await lock.query('rollback');
      lock.release();
    }
    await accepted;
    await draining;
    go = await startGroup('legacy');
    check(await request(go.base, '/api/admin/accounts', 'GET', undefined, { cookie: cookie(login) }), 200);
    await sql.query(
      "insert into groups(account_id,group_id,name,updated_at) values('202','shared','Shared',1)",
    );
    check(
      await request(go.base, '/api/v1/accounts/202/groups/shared/profile-sync', 'POST', undefined, {
        authorization: 'Bearer ' + token,
      }),
      200,
    );
    assert.deepEqual(
      check(await request(go.base, '/api/admin/accounts', 'GET', undefined, h), 200).accounts.map(
        (a: any) => a.accountId,
      ),
      ['101', '202'],
    );
    const observed = (await sql.query('select entity,writer from writer_observations order by seq')).rows.map(
      (x) => [x.entity, x.writer],
    );
    assert.deepEqual(observed, [
      ['user_sessions', 'cutover-go'],
      ['accounts', 'cutover-old'],
      ['api_tokens', 'cutover-go'],
      ['user_sessions', 'cutover-old'],
      ['accounts', 'cutover-go'],
    ]);
    assert.equal(
      (
        await sql.query(
          "select count(*)::int n from history_jobs where job_kind='profile-sync' and account_id='202'",
        )
      ).rows[0].n,
      1,
    );
    assert.equal((await sql.query('select count(*)::int n from __drizzle_migrations')).rows[0].n, 90);
  } finally {
    await go.stop();
    await old.stop();
    await sql.end();
  }
});
test('closed registration admits exactly one bootstrap administrator under concurrent requests', async (t) => {
  const dir = sandbox(t, 'pr3b-bootstrap-'),
    release = oldTree(dir);
  for (const kind of ['ts', 'go'] as const) {
    const db = await database(t),
      s = await start(
        t,
        kind,
        dir,
        kind === 'ts' ? release : dir,
        db.url,
        await freePort(),
        kind === 'go' ? ['-groups', 'identity'] : [],
        { registrationEnabled: false, redisUrl: false },
      );
    try {
      assert.deepEqual(check(await request(s.base, '/api/auth/status'), 200), {
        setupRequired: true,
        registrationEnabled: true,
      });
      const attempts = await Promise.all(
        ['alpha', 'beta', 'gamma'].map((username) =>
          request(s.base, '/api/auth/register', 'POST', { username, password: password() }),
        ),
      );
      assert.deepEqual(attempts.map((a) => a.status).sort(), [201, 403, 403]);
      const winner = attempts.find((a) => a.status === 201)!;
      assert.equal(winner.data.user.id, 'legacy-owner');
      assert.equal(winner.data.user.role, 'admin');
      assert.deepEqual(check(await request(s.base, '/api/auth/status'), 200), {
        setupRequired: false,
        registrationEnabled: false,
      });
    } finally {
      await s.stop();
    }
  }
});

test('simultaneous administrator changes recheck the actor in the serialized management transaction', async (t) => {
  const dir = sandbox(t, 'pr3b-roles-'),
    release = oldTree(dir);
  for (const kind of ['ts', 'go'] as const) {
    const db = await database(t),
      pool = new Pool({ connectionString: db.url }),
      v = await start(
        t,
        kind,
        dir,
        kind === 'ts' ? release : dir,
        db.url,
        await freePort(),
        kind === 'go' ? groups : [],
        { redisUrl: false },
      );
    try {
      const pw = password(),
        a = await request(v.base, '/api/auth/register', 'POST', { username: 'admin-a', password: pw });
      const A = check(a, 201).user,
        hA = { cookie: cookie(a) };
      const B = check(
        await request(
          v.base,
          '/api/admin/application-users',
          'POST',
          { username: 'admin-b', password: pw, role: 'admin' },
          hA,
        ),
        201,
      ).user;
      const login = await request(v.base, '/api/auth/login', 'POST', { username: 'admin-b', password: pw });
      check(login, 200);
      const hB = { cookie: cookie(login) };
      const updates = await Promise.all(
        [
          [B.id, hA],
          [A.id, hB],
        ].map(([id, h]) =>
          request(v.base, '/api/admin/application-users/' + id, 'PATCH', { role: 'user' }, h),
        ),
      );
      assert.deepEqual(updates.map((r) => r.status).sort(), [200, 403]);
      assert.equal(
        (await pool.query("select count(*)::int n from app_users where status='active' and role='admin'"))
          .rows[0].n,
        1,
      );
      const reads = await Promise.all(
        [hA, hB].map((h) => request(v.base, '/api/admin/security-audit', 'GET', undefined, h)),
      );
      assert.deepEqual(reads.map((r) => r.status).sort(), [200, 403]);
    } finally {
      await v.stop();
      await pool.end();
    }
  }
});
