import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Pool } from 'pg';
import { join } from 'node:path';
import { database, sandbox } from '../pr2/support';
import { oldTree, start, freePort } from '../pr3a/process';
import { check, cookie, password, request } from './http';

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
    await create('202');
    check(await request(go.base, '/api/admin/accounts', 'GET', undefined, { cookie: cookie(login) }), 200);
    await sql.query(
      "insert into groups(account_id,group_id,name,updated_at) values('202','shared','Shared',1)",
    );
    // Profile sync is a 3c write route still owned by the old Viewer.
    check(
      await request(go.base, '/api/v1/accounts/202/groups/shared/profile-sync', 'POST', undefined, {
        authorization: 'Bearer ' + token,
      }),
      200,
    );
    await go.stop();
    go = await startGroup('legacy');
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
    assert.equal((await sql.query('select count(*)::int n from __drizzle_migrations')).rows[0].n, 89);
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
