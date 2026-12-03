import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { Pool } from 'pg';
import { database, sandbox } from '../pr2/support';
import { freePort, oldTree, start } from '../pr3a/process';
import { clientId, clientSecret, startOidcProvider } from '../support/oidc-provider';
import { request, cookie, check, password, groups } from './http';
test(
  'sealed OIDC flows and pending identity links cross the two real Viewer implementations',
  { timeout: 120000 },
  async (t) => {
    const dir = sandbox(t, 'pr3b-oidc-'),
      root = oldTree(dir),
      cert = join(dir, 'cert.pem'),
      key = join(dir, 'key.pem');
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-days',
        '1',
        '-subj',
        '/CN=127.0.0.1',
        '-addext',
        'subjectAltName=IP:127.0.0.1',
        '-keyout',
        key,
        '-out',
        cert,
      ],
      { stdio: 'ignore' },
    );
    const provider = await startOidcProvider({ key: readFileSync(key), cert: readFileSync(cert) });
    t.after(() => provider.close());
    for (const first of ['go', 'ts'] as const)
      await t.test(first + ' starts OIDC; peer verifies and issues', async (st) => {
        const db = await database(st),
          port = await freePort(),
          next = first === 'go' ? 'ts' : 'go',
          sql = new Pool({ connectionString: db.url });
        const origin = 'https://app.example.invalid';
        const env = {
          WEIBOGROUP_EDITION: 'default',
          OIDC_ISSUER_URI: provider.issuer,
          OIDC_CLIENT_ID: clientId,
          OIDC_CLIENT_SECRET: clientSecret,
          SSL_CERT_FILE: cert,
          NODE_EXTRA_CA_CERTS: cert,
        };
        const launch = (kind: 'ts' | 'go', provision: boolean) =>
          start(
            st,
            kind,
            dir,
            kind === 'go' ? dir : root,
            db.url,
            port,
            kind === 'go' ? groups : [],
            { publicBaseUrl: origin, redisUrl: false },
            { ...env, WEIBOGROUP_MIGRATION_MODE: provision ? 'false' : 'true' },
          );
        let v = await launch(first, true);
        const begin = async (callback = '/admin?tab=accounts') => {
          const start = await request(v.base, '/auth/lazycat/login?callback=' + encodeURIComponent(callback));
          check(start, 302);
          assert.equal(start.headers.get('cache-control'), 'no-store');
          assert.ok(start.cookies.some((c) => c.includes('; HttpOnly; Secure; SameSite=Lax; Max-Age=600')));
          const loc = start.headers.get('location')!;
          provider.verifyAuthorizationRequest(loc);
          return { loc, flow: cookie(start, 'wg_oidc_flow') };
        };
        const finish = (state: { code: string; state: string }, flow: string) =>
          request(v.base, '/auth/lazycat/callback?' + new URLSearchParams(state), 'GET', undefined, {
            cookie: flow,
          });
        try {
          assert.deepEqual(check(await request(v.base, '/api/auth/status'), 200), {
            setupRequired: true,
            registrationEnabled: true,
            lazycatSsoEnabled: true,
            lazycatLinkPending: false,
            lazycatSetupRequired: true,
          });
          check(
            await request(v.base, '/api/auth/register', 'POST', { username: 'local', password: password() }),
            403,
          );
          const flow = await begin();
          await v.stop();
          v = await launch(next, true);
          const denied = provider.issue(flow.loc, { groups: [] });
          check(await finish(denied, flow.flow), 403);
          for (const claims of [
            { nonce: 'mismatch' },
            { aud: 'wrong-client' },
            { azp: 'wrong-party' },
            { azp: null },
            { aud: [clientId, 'second-aud'] },
            { exp: 1 },
            { iss: origin },
          ]) {
            const f = await begin();
            check(await finish(provider.issue(f.loc, claims), f.flow), 401);
          }
          const f = await begin(),
            grant = provider.issue(f.loc, { preferred_username: 'platform-admin' });
          check(await finish({ ...grant, state: 'wrong' }, f.flow), 401);
          const result = await finish(grant, f.flow);
          check(result, 302);
          assert.equal(result.headers.get('location'), '/admin?tab=accounts');
          const admin = { cookie: cookie(result) };
          assert.equal(
            check(await request(v.base, '/api/auth/me', 'GET', undefined, admin), 200).user.role,
            'admin',
          );
          check(await finish(grant, f.flow), 401);
          const f2 = await begin('//foreign.invalid');
          const ordinary = await finish(
            provider.issue(f2.loc, {
              sub: 'second-platform',
              groups: [],
              preferred_username: 'platform-admin',
            }),
            f2.flow,
          );
          check(ordinary, 302);
          assert.equal(ordinary.headers.get('location'), '/');
          assert.equal(
            check(await request(v.base, '/api/auth/me', 'GET', undefined, { cookie: cookie(ordinary) }), 200)
              .user.role,
            'user',
          );
          await v.stop();
          v = await launch(first, false);
          check(await request(v.base, '/api/auth/me', 'GET', undefined, admin), 200);
          const pw = password();
          const local = check(
            await request(v.base, '/api/auth/register', 'POST', { username: 'imported', password: pw }),
            201,
          ).user;
          const linkFlow = await begin('/admin'),
            link = await finish(
              provider.issue(linkFlow.loc, { sub: 'imported-subject', preferred_username: 'imported' }),
              linkFlow.flow,
            );
          check(link, 302);
          assert.equal(link.headers.get('location'), '/login?callback=%2Fadmin');
          const pending = { cookie: cookie(link, 'wg_oidc_link') };
          await v.stop();
          v = await launch(next, false);
          assert.equal(
            check(await request(v.base, '/api/auth/status', 'GET', undefined, pending), 200)
              .lazycatLinkPending,
            true,
          );
          const deniedLink = await request(
            v.base,
            '/api/auth/login',
            'POST',
            { username: 'imported', password: pw },
            { ...pending, origin: 'https://other.invalid' },
          );
          check(deniedLink, 403);
          assert.ok(deniedLink.cookies.some((s) => s.startsWith('wg_session=;') && s.includes('Max-Age=0')));
          assert.equal(
            (
              await sql.query(
                "select count(*)::int n from external_identities where subject='imported-subject'",
              )
            ).rows[0].n,
            0,
          );
          check(
            await request(
              v.base,
              '/api/auth/login',
              'POST',
              { username: 'imported', password: pw },
              { ...pending, origin },
            ),
            200,
          );
          assert.equal(
            (await sql.query("select user_id from external_identities where subject='imported-subject'"))
              .rows[0].user_id,
            local.id,
          );
          const linked = await begin();
          check(await finish(provider.issue(linked.loc, { sub: 'imported-subject' }), linked.flow), 302);
          assert.ok(
            (
              await sql.query(
                "select count(*)::int n from security_audit_events where action='user.link.lazycat' and target_user_id=$1",
                [local.id],
              )
            ).rows[0].n === 1,
          );
        } finally {
          await v.stop();
          await sql.end();
        }
      });
  },
);
