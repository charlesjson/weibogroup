import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { Pool } from 'pg';
import { database, sandbox } from '../pr2/support';
import { start, freePort } from '../pr3a/process';
import { request, check, cookie, password, groups } from '../pr3b/http';

test('keyed sends never enter an incapable legacy writer, including base-path forwarding', async (t) => {
  const dir = sandbox(t, 'pr3c-key-'),
    db = await database(t),
    pool = new Pool({ connectionString: db.url });
  let accepted = 0;
  const upstream = createServer((req, res) => {
    accepted++;
    req.resume();
    res.writeHead(500);
    res.end('lost result');
  }).listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const addr = upstream.address();
  assert.ok(addr && typeof addr === 'object');
  try {
    let go = await start(t, 'go', dir, dir, db.url, await freePort(), groups, {
      redisUrl: false,
      profilesRootDir: dir,
    });
    const reg = await request(go.base, '/api/auth/register', 'POST', {
      username: 'owner',
      password: password(),
    });
    check(reg, 201);
    const h = { cookie: cookie(reg), 'Idempotency-Key': 'first-legacy' };
    check(
      await request(
        go.base,
        '/api/admin/accounts',
        'POST',
        { accountId: '100', profileDir: dir + '/account' },
        h,
      ),
      200,
    );
    await go.stop();
    for (const mode of ['legacy', 'identity'])
      for (const base of ['', '/api/ui/accounts/100/groups/200']) {
        go = await start(
          t,
          'go',
          dir,
          dir,
          db.url,
          await freePort(),
          ['-groups', mode, '-legacy-url', 'http://127.0.0.1:' + addr.port + base],
          { redisUrl: false },
        );
        const path = base ? '/messages' : '/api/ui/accounts/100/groups/200/messages';
        for (let attempt = 0; attempt < 2; attempt++)
          check(await request(go.base, path, 'POST', { content: 'unknown' }, h), 503);
        await go.stop();
      }
    assert.equal(accepted, 0);
    assert.equal((await pool.query('select count(*)::int n from viewer_send_receipts')).rows[0].n, 0);
  } finally {
    await pool.end();
    await new Promise<void>((r) => upstream.close(() => r()));
  }
});

test('missing credentials leave no unknown receipt or blocking handback state', async (t) => {
  const dir = sandbox(t, 'pr3c-local-'),
    db = await database(t),
    pool = new Pool({ connectionString: db.url });
  try {
    const go = await start(
      t,
      'go',
      dir,
      dir,
      db.url,
      await freePort(),
      ['-groups', groups[1] + ',chat-write'],
      { redisUrl: false, profilesRootDir: dir },
    );
    const reg = await request(go.base, '/api/auth/register', 'POST', {
      username: 'owner',
      password: password(),
    });
    check(reg, 201);
    const h = { cookie: cookie(reg) };
    check(
      await request(
        go.base,
        '/api/admin/accounts',
        'POST',
        { accountId: '100', profileDir: dir + '/account' },
        h,
      ),
      200,
    );
    check(
      await request(
        go.base,
        '/api/ui/accounts/100/groups/200/messages',
        'POST',
        { content: 'hello' },
        { ...h, 'Idempotency-Key': 'local-retry' },
      ),
      500,
    );
    assert.equal(
      (
        await pool.query(
          "select count(*)::int n from viewer_send_receipts where state in ('unknown','accepted')",
        )
      ).rows[0].n,
      0,
    );
    await go.stop();
  } finally {
    await pool.end();
  }
});
