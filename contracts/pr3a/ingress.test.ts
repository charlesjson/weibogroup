import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';
import { once } from 'node:events';
import { test } from 'node:test';
import { Pool } from 'pg';
import { createClient } from 'redis';
import { database, sandbox } from '../pr2/support';
import { freePort, oldTree, start } from './process';
import { issue } from './http';

test('one confirmed client hop reaches legacy login auditing and Redis rate accounting in every route mode', async (t) => {
  const dir = sandbox(t, 'pr3a-ingress-'),
    root = oldTree(dir),
    db = await database(t);
  const pool = new Pool({ connectionString: db.url }),
    redis = createClient({ url: process.env.WEIBO_CHAT_TEST_REDIS_URL });
  const signer = await start(t, 'ts', dir, root, db.url, await freePort(), [], { redisUrl: false });
  await issue(signer.base, 'reader');
  await signer.stop();
  await redis.connect();
  const ts = await start(t, 'ts', dir, root, db.url, await freePort());
  let target = ts.base;
  // Same topology as nginx.conf: append the downstream socket's address and
  // overwrite the forwarded host/protocol. The Go listener pins this TCP peer.
  const run = randomBytes(2);
  const prefix = '127.' + run[0] + '.' + run[1] + '.';
  const ingressIP = prefix + '4';
  const server = http.createServer((incoming, outgoing) => {
    const headers = {
      ...incoming.headers,
      'x-forwarded-for': [incoming.headers['x-forwarded-for'], incoming.socket.remoteAddress]
        .filter(Boolean)
        .join(', '),
      'x-forwarded-proto': 'http',
      'x-forwarded-host': 'archive.example.test',
    };
    const upstream = http.request(
      new URL(incoming.url!, target),
      { method: incoming.method, localAddress: ingressIP, headers },
      (res) => {
        outgoing.writeHead(res.statusCode!, res.headers);
        res.pipe(outgoing);
      },
    );
    upstream.on('error', () => outgoing.writeHead(502).end());
    incoming.pipe(upstream);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const gateway = 'http://127.0.0.1:' + address.port;
  const hosts = [prefix + '2', prefix + '3'];
  const key = (logicalKey: string) =>
    'weibogroup:auth-limit:' + createHash('sha256').update(logicalKey).digest('hex');
  const login = async (base: string, ip: string, tag: string, expectedIP: string) => {
    const ipKey = key('login:ip:' + expectedIP);
    const userKey = key('login:user:' + expectedIP + ':reader');
    const otherUserKey = key('login:user:' + expectedIP + ':other-reader');
    const before = Number(await redis.get(ipKey));
    // Successful logins clear the matching username/IP bucket. Start both
    // synthetic buckets at one prior attempt to make that reset observable.
    await redis.set(userKey, '1', { EX: 60 });
    await redis.set(otherUserKey, '1', { EX: 60 });
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        base + '/api/auth/login',
        {
          method: 'POST',
          localAddress: ip,
          headers: { 'content-type': 'application/json', 'user-agent': tag },
        },
        (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode!));
        },
      );
      req.on('error', reject);
      req.end(JSON.stringify({ username: 'reader', password: 'local-test-password-123' }));
    });
    assert.equal(status, 200, tag);
    const audit = (
      await pool.query(
        "select ip_address from security_audit_events where action='user.login' and user_agent=$1 order by id desc limit 1",
        [tag],
      )
    ).rows;
    assert.deepEqual(audit, [{ ip_address: expectedIP }], tag);
    assert.equal(Number(await redis.get(ipKey)), before + 1, tag + ' rate key');
    assert.equal(await redis.get(userKey), null, tag + ' resets this username/IP');
    assert.equal(await redis.get(otherUserKey), '1', tag + ' preserves the other username/IP');
  };
  try {
    for (const mode of ['direct', 'legacy', 'messages', 'untrusted'] as const) {
      const go =
        mode === 'direct'
          ? undefined
          : await start(t, 'go', dir, dir, db.url, await freePort(), [
              '-groups',
              mode === 'messages' ? mode : 'legacy',
              '-legacy-url',
              ts.base,
              ...(mode === 'untrusted' ? [] : ['-trusted-ingress', ingressIP]),
            ]);
      target = go?.base ?? ts.base;
      try {
        for (const ip of hosts) {
          await login(gateway, ip, 'pr3a-' + mode + '-' + ip, mode === 'untrusted' ? ingressIP : ip);
        }
        t.diagnostic(
          mode + ' socket clients ' + hosts.join(', ') + '; audit and Redis login:ip counters matched',
        );
        // A connection straight to the Go listener still uses its actual socket address.
        if (mode === 'legacy') await login(target, hosts[0], 'pr3a-direct-client-' + hosts[0], hosts[0]);
      } finally {
        if (go) await go.stop();
      }
    }
  } finally {
    server.close();
    await once(server, 'close');
    await ts.stop();
    await pool.end();
    await redis.quit();
  }
});
