import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Pool } from 'pg';
import { database, sandbox } from '../pr2/support';
import { start, oldTree, freePort } from '../pr3a/process';
import { cookie, check, password, request, groups } from './http';

test('identical signed sessions and historical verification states produce matching onboarding DTOs, cache headers and relay rows', async (t) => {
  const dir = sandbox(t, 'pr3b-attempts-'),
    root = oldTree(dir),
    seed = await database(t);
  const setup = await start(t, 'ts', dir, root, seed.url, await freePort(), [], { redisUrl: false });
  const signup = async (name: string) => {
    const r = await request(setup.base, '/api/auth/register', 'POST', {
      username: name,
      password: password(),
    });
    check(r, 201);
    return { cookie: cookie(r) };
  };
  const own = await signup('one'),
    other = await signup('two');
  await setup.stop();
  const dbs = await Promise.all([database(t, seed.name), database(t, seed.name)]);
  const pools = dbs.map((d) => new Pool({ connectionString: d.url }));
  const servers = [
    await start(t, 'ts', dir, root, dbs[0].url, await freePort(), [], { redisUrl: false }),
    await start(t, 'go', dir, dir, dbs[1].url, await freePort(), groups, { redisUrl: false }),
  ];
  const path = '/api/admin/onboarding';
  const pair = async (suffix: string, status: number, body?: unknown, h = own, method = 'POST') => {
    const responses = await Promise.all(servers.map((v) => request(v.base, path + suffix, method, body, h)));
    const [x, y] = responses.map((r) => check(r, status));
    assert.equal(
      responses[1].headers.get('cache-control'),
      responses[0].headers.get('cache-control'),
      suffix,
    );
    for (const [i, d] of [x, y].entries())
      if (d.session) {
        const raw = (
          await pools[i].query(
            'select created_at,updated_at,qr_expires_at,sms_resend_requested_at,verification_requested_at,code_requested_at from account_onboarding_sessions where id=$1',
            [d.session.id],
          )
        ).rows[0];
        for (const [http, sql] of [
          ['createdAt', 'created_at'],
          ['updatedAt', 'updated_at'],
          ['qrExpiresAt', 'qr_expires_at'],
          ['smsResendRequestedAt', 'sms_resend_requested_at'],
          ['verificationRequestedAt', 'verification_requested_at'],
          ['codeRequestedAt', 'code_requested_at'],
        ]) {
          assert.equal(d.session[http], raw[sql], suffix + ' ' + http);
          if (d.session[http] !== null) {
            assert.ok(Number.isInteger(d.session[http]));
            d.session[http] = 'checked-db-seconds';
          }
        }
      }
    assert.deepEqual(y, x, suffix);
    return x;
  };
  try {
    const id = (await pair('', 200, { mode: 'qr', label: 'Fixture' })).session.id;
    assert.equal((await pair('/' + id + '.0', 200, undefined, own, 'GET')).session.id, id);
    await pair('/' + id + '/code', 404, { code: '456789' }, other);
    await pair('/' + id + '/cancel', 404, undefined, other);
    await pair('/' + id + '/resend-code', 409);
    await pair('/' + id + '/verification-action', 400, { type: 'click', xRatio: '0.5', yRatio: 0 });
    await pair('/' + id + '/verification-action', 409, { type: 'refresh' });
    await Promise.all(
      pools.map((p) =>
        p.query("update account_onboarding_sessions set mode='sms',status='awaiting_code' where id=$1", [id]),
      ),
    );
    await pair('/' + id + '/code', 200, { code: '456789' });
    await pair('/' + id + '/resend-code', 200);
    await Promise.all(
      pools.map((p) =>
        p.query("update account_onboarding_sessions set status='awaiting_verification' where id=$1", [id]),
      ),
    );
    for (const body of [
      { type: 'click', xRatio: 0.25, yRatio: 1 },
      {
        type: 'drag',
        points: [
          { xRatio: 0, yRatio: 1 },
          { xRatio: 1, yRatio: 0 },
        ],
      },
      { type: 'refresh' },
    ]) {
      await pair('/' + id + '/verification-action', 200, body);
      for (const p of pools) {
        const raw = (
          await p.query('select verification_input,code_input from account_onboarding_sessions where id=$1', [
            id,
          ])
        ).rows[0];
        assert.deepEqual(JSON.parse(raw.verification_input), body);
        assert.ok(raw.code_input === '456789');
      }
    }
    assert.equal((await pair('/' + id + '/cancel', 200)).session.status, 'canceled');
    assert.equal((await pair('/' + id, 200, undefined, own, 'GET')).session.status, 'canceled');
  } finally {
    for (const s of servers) await s.stop();
    for (const p of pools) await p.end();
  }
});
