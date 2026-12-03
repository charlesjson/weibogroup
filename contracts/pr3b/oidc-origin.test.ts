import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { once } from 'node:events';
import { database, sandbox } from '../pr2/support';
import { oldTree, start, freePort } from '../pr3a/process';
import { startOidcProvider, clientId, clientSecret } from '../support/oidc-provider';
import { check, request, cookie, groups } from './http';
test(
  'trusted HTTPS default-port spellings permit OIDC handover in both directions',
  { timeout: 120000 },
  async (t) => {
    const dir = sandbox(t, 'pr3b-origin-'),
      release = oldTree(dir),
      host = 'issuer.fixture.invalid',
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
        '/CN=' + host,
        '-addext',
        'subjectAltName=DNS:' + host,
        '-keyout',
        key,
        '-out',
        cert,
      ],
      { stdio: 'ignore' },
    );
    for (const explicit of [false, true])
      await t.test(
        explicit ? 'issuer explicit, endpoints implicit' : 'issuer implicit, endpoints explicit',
        async (st) => {
          const issuer = 'https://' + host + (explicit ? ':443' : ''),
            endpoints = 'https://' + host + (explicit ? '' : ':443');
          const provider = await startOidcProvider(
            { cert: readFileSync(cert), key: readFileSync(key) },
            { issuer, endpoints },
          );
          // A private CONNECT relay sends this single synthetic authority to the TLS
          // fixture. DNS and privileged port 443 are unnecessary; TLS still verifies
          // the certificate against the real URL hostname.
          const relay = createServer(),
            destinations = new Set<string>();
          relay.on('connect', (req, client, head) => {
            if (req.url !== host + ':443') {
              client.destroy();
              return;
            }
            destinations.add(req.url);
            const back = connect(provider.port, '127.0.0.1', () => {
              client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
              if (head.length) back.write(head);
              client.pipe(back);
              back.pipe(client);
            });
            client.on('error', () => back.destroy());
            back.on('error', () => client.destroy());
            client.on('close', () => back.destroy());
            back.on('close', () => client.destroy());
          });
          relay.listen(0, '127.0.0.1');
          await once(relay, 'listening');
          const address = relay.address();
          assert.ok(address && typeof address === 'object');
          const env = {
            WEIBOGROUP_EDITION: 'default',
            WEIBOGROUP_MIGRATION_MODE: 'false',
            OIDC_ISSUER_URI: issuer,
            OIDC_CLIENT_ID: clientId,
            OIDC_CLIENT_SECRET: clientSecret,
            SSL_CERT_FILE: cert,
            NODE_EXTRA_CA_CERTS: cert,
            NODE_USE_ENV_PROXY: '1',
            HTTPS_PROXY: 'http://127.0.0.1:' + address.port,
            NO_PROXY: 'localhost,127.0.0.1',
          };
          try {
            for (const first of ['ts', 'go'] as const)
              await st.test(first + ' initiates', async (sub) => {
                const target = await database(sub),
                  port = await freePort();
                const boot = (k: 'ts' | 'go') =>
                  start(
                    sub,
                    k,
                    dir,
                    k === 'ts' ? release : dir,
                    target.url,
                    port,
                    k === 'go' ? groups : [],
                    { publicBaseUrl: 'https://app.example.invalid', redisUrl: false },
                    env,
                  );
                let v = await boot(first);
                try {
                  const begin = await request(v.base, '/auth/lazycat/login?callback=%2Fadmin');
                  check(begin, 302);
                  const grant = provider.issue(begin.headers.get('location')!);
                  await v.stop();
                  v = await boot(first === 'go' ? 'ts' : 'go');
                  const cb = await request(
                    v.base,
                    '/auth/lazycat/callback?' + new URLSearchParams(grant),
                    'GET',
                    undefined,
                    { cookie: cookie(begin, 'wg_oidc_flow') },
                  );
                  check(cb, 302);
                  assert.equal(cb.headers.get('location'), '/admin');
                  const user = check(
                    await request(v.base, '/api/auth/me', 'GET', undefined, { cookie: cookie(cb) }),
                    200,
                  ).user;
                  assert.equal(user.role, 'admin');
                  assert.equal(user.id, 'legacy-owner');
                } finally {
                  await v.stop();
                }
              });
            assert.deepEqual([...destinations], [host + ':443']);
          } finally {
            await provider.close();
            relay.close();
            await once(relay, 'close');
          }
        },
      );
  },
);
