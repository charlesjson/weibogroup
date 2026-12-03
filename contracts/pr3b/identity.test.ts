import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash, randomBytes } from 'node:crypto';
import { Pool } from 'pg';
import { createClient } from 'redis';
import { database, sandbox } from '../pr2/support';
import { oldTree, start, freePort } from '../pr3a/process';
import { cookie, check, request, groups, password } from './http';
test(
  'local credentials, roles, admin revocation, token scopes and security audits survive both handbacks',
  { timeout: 120000 },
  async (t) => {
    const dir = sandbox(t, 'pr3b-identity-'),
      release = oldTree(dir);
    const redis = createClient({ url: process.env.WEIBO_CHAT_TEST_REDIS_URL });
    await redis.connect();
    t.after(() => redis.quit());
    for (const first of ['ts', 'go'] as const)
      await t.test(first + ' issues; other Viewer reads and changes credentials', async (st) => {
        const db = await database(st),
          sql = new Pool({ connectionString: db.url }),
          port = await freePort(),
          next = first === 'go' ? 'ts' : 'go';
        const ip = '127.8.' + randomBytes(1)[0] + '.3',
          meta = { 'x-forwarded-for': ip, 'x-forwarded-proto': 'https', 'user-agent': 'pr3b-fixture' };
        const pw = password(),
          newPass = password();
        const launch = (kind: 'ts' | 'go') =>
          start(
            st,
            kind,
            dir,
            kind === 'ts' ? release : dir,
            db.url,
            port,
            kind === 'go' ? [...groups, '-trusted-ingress', '127.0.0.1'] : [],
            { registrationEnabled: true },
          );
        let v = await launch(first);
        const req = (path: string, method = 'GET', body?: unknown, auth: Record<string, string> = {}) =>
          request(v.base, path, method, body, { ...meta, ...auth });
        try {
          assert.equal(check(await req('/api/auth/status'), 200).setupRequired, true);
          const race = await Promise.all(
            ['one', 'two'].map((username) => req('/api/auth/register', 'POST', { username, password: pw })),
          );
          const users = race.map((r) => check(r, 201).user);
          assert.deepEqual(users.map((u) => u.role).sort(), ['admin', 'user']);
          assert.equal(users.find((u) => u.role === 'admin').id, 'legacy-owner');
          const admin = users.find((u) => u.role === 'admin'),
            ordinary = users.find((u) => u.role === 'user');
          const adminCookie = { cookie: cookie(race[users.indexOf(admin)]) },
            initial = { cookie: cookie(race[users.indexOf(ordinary)]) };
          assert.ok(
            race.every((r) =>
              r.cookies.some((c) => /; Path=\/; HttpOnly; SameSite=Lax; Max-Age=604800; Secure$/.test(c)),
            ),
          );
          const saved = (
            await sql.query(
              'select password_hash,expires_at-user_sessions.created_at ttl,user_agent,token_hash from app_users join user_sessions on user_sessions.user_id=app_users.id where app_users.id=$1',
              [ordinary.id],
            )
          ).rows[0];
          assert.ok(/^scrypt\$16384\$8\$1\$/.test(saved.password_hash));
          assert.ok(Math.abs(saved.ttl - 604800) <= 1);
          assert.ok(saved.token_hash === createHash('sha256').update(initial.cookie.slice(11)).digest('hex'));
          assert.equal(saved.user_agent, 'pr3b-fixture');
          check(await req('/api/auth/register', 'POST', { username: ordinary.username, password: pw }), 409);
          const issue = async (scopes: string[], cred: Record<string, string>, expiresAt?: number) => {
            const data = check(
              await req('/api/admin/api-tokens', 'POST', { name: ' scoped ', scopes, expiresAt }, cred),
              201,
            );
            assert.ok(/^wg_ai_[A-Za-z0-9_-]{43}$/.test(data.token));
            assert.ok(data.token.slice(0, 14) === data.record.prefix);
            return { id: data.record.id, h: { authorization: 'Bearer ' + data.token } };
          };
          const read = await issue(['api:read'], initial),
            write = await issue(['api:write'], initial),
            expired = await issue(['api:read'], initial, Math.floor(Date.now() / 1000) + 5000);
          await sql.query('update api_tokens set expires_at=1 where id=$1', [expired.id]);
          const expiring = await req('/api/auth/login', 'POST', {
            username: ordinary.username,
            password: pw,
          });
          check(expiring, 200);
          const expiredSession = { cookie: cookie(expiring) };
          const expiredHash = createHash('sha256').update(expiredSession.cookie.slice(11)).digest('hex');
          await sql.query(
            'update user_sessions set expires_at=floor(extract(epoch from now()))::int-1 where token_hash=$1',
            [expiredHash],
          );
          await v.stop();
          v = await launch(next);
          check(await req('/api/auth/me', 'GET', undefined, expiredSession), 401);
          assert.equal(
            (
              await sql.query(
                'select count(*)::int n from user_sessions where token_hash=$1 and revoked_at is null',
                [expiredHash],
              )
            ).rows[0].n,
            1,
          );
          assert.deepEqual(check(await req('/api/auth/me', 'GET', undefined, initial), 200).user, ordinary);
          check(await req('/api/v1/accounts', 'GET', undefined, read.h), 200);
          assert.equal(
            check(await req('/api/v1/accounts', 'GET', undefined, write.h), 403).code,
            'API_TOKEN_SCOPE_REQUIRED',
          );
          assert.equal(
            check(await req('/api/v1/accounts', 'GET', undefined, expired.h), 401).code,
            'API_TOKEN_EXPIRED',
          );
          const logs = check(
            await req(
              '/api/admin/api-tokens/' + write.id + '/audit?outcome=error',
              'GET',
              undefined,
              initial,
            ),
            200,
          );
          assert.equal(logs.total, 1);
          assert.equal(logs.logs[0].errorCode, 'API_TOKEN_SCOPE_REQUIRED');
          assert.equal(logs.token.errorCount, 1);
          check(await req('/api/admin/api-tokens/' + read.id + '/audit', 'GET', undefined, adminCookie), 404);
          check(await req('/api/admin/api-tokens/' + read.id + '/revoke', 'POST', undefined, initial), 200);
          const login = await req('/api/auth/login', 'POST', { username: ordinary.username, password: pw });
          check(login, 200);
          const keep = { cookie: cookie(login) };
          check(
            await req(
              '/api/auth/change-password',
              'POST',
              { currentPassword: pw, newPassword: newPass },
              keep,
            ),
            200,
          );
          check(await req('/api/auth/me', 'GET', undefined, initial), 401);
          check(await req('/api/auth/me', 'GET', undefined, keep), 200);
          check(await req('/api/admin/application-users', 'GET', undefined, keep), 403);
          check(
            await req('/api/admin/application-users/' + admin.id, 'PATCH', { role: 'user' }, adminCookie),
            409,
          );
          const third = check(
            await req(
              '/api/admin/application-users',
              'POST',
              { username: 'third', password: pw },
              adminCookie,
            ),
            201,
          ).user;
          const newToken = await issue(['api:read'], keep);
          await v.stop();
          v = await launch(first);
          assert.equal(
            check(await req('/api/v1/accounts', 'GET', undefined, read.h), 401).code,
            'API_TOKEN_REVOKED',
          );
          check(await req('/api/v1/accounts', 'GET', undefined, newToken.h), 200);
          check(await req('/api/auth/me', 'GET', undefined, keep), 200);
          const failed = await req('/api/auth/login', 'POST', { username: ordinary.username, password: pw });
          assert.equal(check(failed, 401).code, 'INVALID_CREDENTIALS');
          check(
            await req('/api/auth/login', 'POST', { username: ordinary.username, password: newPass }),
            200,
          );
          const revoke = '/api/admin/application-users/' + ordinary.id + '/revoke-sessions';
          const active = async () =>
            Number(
              (
                await sql.query(
                  'select count(*) from user_sessions where user_id=$1 and revoked_at is null and expires_at>extract(epoch from now())',
                  [ordinary.id],
                )
              ).rows[0].count,
            );
          // These routes consume usernames; revoke-sessions consumes only the target ID.
          for (const invalidName of [
            await req('/api/auth/register', 'POST', { username: 'bad name', password: pw }),
            await req(
              '/api/admin/application-users/' + ordinary.id,
              'PATCH',
              { username: 'bad name' },
              adminCookie,
            ),
          ])
            assert.equal(check(invalidName, 400).code, 'INVALID_USERNAME');
          const beforeRevoke = await active();
          assert.ok(beforeRevoke > 0);
          const broken = await fetch(v.base + revoke, {
            method: 'POST',
            headers: { ...meta, ...adminCookie, 'Content-Type': 'application/json' },
            body: '{',
          });
          assert.equal(broken.status, 400);
          assert.equal((await broken.json()).code, 'FST_ERR_CTP_INVALID_JSON_BODY');
          assert.equal(await active(), beforeRevoke);
          check(await req('/api/auth/me', 'GET', undefined, keep), 200);
          check(await req(revoke, 'POST', { username: '', extra: true }, adminCookie), 200);
          assert.equal(await active(), 0);
          check(await req('/api/auth/me', 'GET', undefined, keep), 401);
          check(await req('/api/auth/me', 'GET', undefined, adminCookie), 200);
          const again = await req('/api/auth/login', 'POST', {
            username: ordinary.username,
            password: newPass,
          });
          check(again, 200);
          assert.equal(await active(), 1);
          check(await req(revoke, 'POST', undefined, adminCookie), 200);
          assert.equal(await active(), 0);
          check(await req('/api/auth/me', 'GET', undefined, { cookie: cookie(again) }), 401);
          const reset = password();
          check(
            await req(
              '/api/admin/application-users/' + third.id + '/reset-password',
              'POST',
              { password: reset },
              adminCookie,
            ),
            200,
          );
          const thirdLogin = await req('/api/auth/login', 'POST', { username: 'third', password: reset });
          check(thirdLogin, 200);
          check(
            await req(
              '/api/admin/application-users/' + third.id,
              'PATCH',
              { status: 'disabled' },
              adminCookie,
            ),
            200,
          );
          check(await req('/api/auth/me', 'GET', undefined, { cookie: cookie(thirdLogin) }), 401);
          const events = check(
            await req('/api/admin/security-audit', 'GET', undefined, adminCookie),
            200,
          ).events;
          assert.ok(events.some((e: any) => e.action === 'user.password.change' && e.ipAddress === ip));
          assert.ok(events.some((e: any) => e.action === 'user.login' && e.outcome === 'failure'));
          assert.ok(
            check(await req('/api/admin/application-users', 'GET', undefined, adminCookie), 200).users.some(
              (u: any) => u.id === third.id && u.status === 'disabled',
            ),
          );
          const ipKey =
            'weibogroup:auth-limit:' +
            createHash('sha256')
              .update('login:ip:' + ip)
              .digest('hex');
          assert.ok(Number(await redis.get(ipKey)) >= 4);
          const userKey =
            'weibogroup:auth-limit:' +
            createHash('sha256')
              .update('login:user:' + ip + ':' + ordinary.username)
              .digest('hex');
          assert.equal(await redis.get(userKey), null);
          // Each token deletion is owner-scoped and immediately visible through the public API.
          check(await req('/api/admin/api-tokens/' + newToken.id, 'DELETE', undefined, adminCookie), 404);
          const validUser = await req('/api/auth/login', 'POST', {
            username: ordinary.username,
            password: newPass,
          });
          check(validUser, 200);
          check(
            await req('/api/admin/api-tokens/' + newToken.id, 'DELETE', undefined, {
              cookie: cookie(validUser),
            }),
            204,
          );
          assert.equal(
            check(await req('/api/v1/accounts', 'GET', undefined, newToken.h), 401).code,
            'INVALID_API_TOKEN',
          );
          // The next request is still a normal HTTP login. Pin this isolated bucket at its limit.
          await redis.set(ipKey, '100', { EX: 60 });
          const limited = await req('/api/auth/login', 'POST', {
            username: ordinary.username,
            password: newPass,
          });
          assert.equal(check(limited, 429).code, 'RATE_LIMITED');
          assert.equal(Number(limited.headers.get('retry-after')), limited.data.retryAfter);
          const bye = await req('/api/auth/logout', 'POST', undefined, adminCookie);
          check(bye, 200);
          assert.ok(bye.cookies[0].includes('Max-Age=0'));
          check(await req('/api/auth/me', 'GET', undefined, adminCookie), 401);
        } finally {
          await v.stop();
          await sql.end();
        }
      });
  },
);
