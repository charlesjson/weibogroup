import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { Pool } from 'pg';
import { database, sandbox, until } from '../pr2/support';
import { start, freePort, oldTree } from '../pr3a/process';
import { commitGate } from './commit-gate';
import { request, password, groups, check, cookie } from './http';

test('0089 reconciles pending on-disk records left by the previous Go writer', async (t) => {
  const dir = sandbox(t, 'pr3b-upgrade-'),
    base = join(dir, 'previous'),
    bin = join(dir, 'viewer');
  mkdirSync(base);
  const archive = execFileSync(
    'git',
    [
      'archive',
      '8362f3f3362ff23046d22035e470fa0f7e9a77e5',
      'go.mod',
      'go.sum',
      'internal',
      'drizzle-pg',
      'cmd/weibogroup-viewer',
    ],
    { maxBuffer: 64 << 20 },
  );
  execFileSync('tar', ['-xf', '-', '-C', base], { input: archive });
  execFileSync('go', ['build', '-o', bin, './cmd/weibogroup-viewer'], { cwd: base });
  const released = oldTree(dir);
  for (const outcome of ['aborted', 'committed'] as const)
    await t.test(outcome, async (st) => {
      const db = await database(st),
        p = new Pool({ connectionString: db.url }),
        gate = await commitGate(db.url);
      const profiles = join(dir, outcome),
        id = 'old-binding',
        path = join(profiles, id),
        route = '/api/admin/accounts/' + id,
        config = { profilesRootDir: profiles, redisUrl: false };
      mkdirSync(profiles);
      let v = await start(st, 'go', dir, dir, gate.url, await freePort(), groups, config, {
        WEIBO_CHAT_TEST_VIEWER_BIN: bin,
      });
      try {
        const reg = await request(v.base, '/api/auth/register', 'POST', {
          username: 'owner',
          password: password(),
        });
        check(reg, 201);
        const h = { cookie: cookie(reg) };
        const req = (url: string, method = 'GET', body?: unknown) => request(v.base, url, method, body, h);
        check(await req('/api/admin/accounts', 'POST', { accountId: id, profileDir: path }), 200);
        mkdirSync(path);
        writeFileSync(join(path, 'file'), 'pre-upgrade content');
        check(await req(route + '/archive', 'POST'), 200);
        gate.arm(outcome);
        const late = req(route, 'DELETE');
        await until(() => gate.pid() > 0, 'old purge commit window');
        gate.disconnect(true);
        check(await late, 503);
        await v.stop();
        assert.ok(readdirSync(profiles).some((n) => n.startsWith('.wg-purge-')));
        assert.equal((await p.query('select count(*)::int n from __drizzle_migrations')).rows[0].n, 89);
        gate.online();
        if (outcome === 'committed') {
          // The released creator cleans old-style tombstones, but does not know about the marker.
          v = await start(st, 'ts', dir, released, db.url, await freePort(), [], config);
          check(
            await req('/api/admin/accounts', 'POST', {
              accountId: id,
              profileDir: path,
              label: 'replacement',
            }),
            200,
          );
          mkdirSync(path);
          writeFileSync(join(path, 'file'), 'released replacement');
          check(await req(route + '/archive', 'POST'), 200);
          await v.stop();
        }
        v = await start(st, 'go', dir, dir, db.url, await freePort(), groups, config);
        assert.equal((await p.query('select count(*)::int n from __drizzle_migrations')).rows[0].n, 90);
        if (outcome === 'aborted') {
          // The migration captures the original row version; later updates retain this evidence.
          await p.query('update accounts set updated_at=updated_at+1 where account_id=$1', [id]);
          check(await req(route + '/restore', 'POST'), 200);
          assert.equal(readFileSync(join(path, 'file'), 'utf8'), 'pre-upgrade content');
        } else {
          const stale = await req(route, 'DELETE');
          check(stale, 409);
          assert.equal(stale.data.code, 'ACCOUNT_INSTANCE_CHANGED');
          assert.equal(readFileSync(join(path, 'file'), 'utf8'), 'released replacement');
          check(
            await request(v.base, route, 'DELETE', undefined, {
              ...h,
              'If-Match': stale.headers.get('etag')!,
            }),
            200,
          );
        }
        assert.ok(!readdirSync(profiles).some((n) => n.startsWith('.wg-purge-')));
      } finally {
        gate.online();
        await v.stop();
        await gate.close();
        await p.end();
      }
    });
});

test('historical marker-like profile names remain usable and damaged legacy evidence stays scoped', async (t) => {
  const dir = sandbox(t, 'pr3b-layout-'),
    db = await database(t),
    released = oldTree(dir),
    profiles = join(dir, 'profiles'),
    config = { profilesRootDir: profiles, redisUrl: false };
  mkdirSync(profiles);
  let v = await start(t, 'ts', dir, released, db.url, await freePort(), [], config);
  try {
    const reg = async (username: string) => {
      const res = await request(v.base, '/api/auth/register', 'POST', { username, password: password() });
      check(res, 201);
      return { cookie: cookie(res) };
    };
    const h = await reg('owner'),
      other = await reg('other');
    const create = (id: string, path: string, cred = h) =>
      request(v.base, '/api/admin/accounts', 'POST', { accountId: id, profileDir: path }, cred);
    const historical = join(profiles, '.wg-purge-' + randomUUID() + '.json');
    mkdirSync(historical);
    writeFileSync(join(historical, 'owner-data'), 'history');
    check(await create('original', historical), 200);
    await v.stop();
    v = await start(t, 'go', dir, dir, db.url, await freePort(), groups, config);
    const legacy = check(await request(v.base, '/api/admin/accounts', 'GET', undefined, h), 200).accounts;
    assert.equal(legacy[0].profileDir, historical);
    const newer = join(profiles, '.wg-purge-' + randomUUID() + '.json');
    mkdirSync(newer);
    check(await create('also-valid', newer, other), 200);
    const suffix = randomUUID(),
      damaged = join(profiles, '.wg-purge-' + suffix + '.json'),
      privatePath = join(profiles, 'affected');
    check(await create('affected', privatePath), 200);
    mkdirSync(privatePath);
    writeFileSync(join(privatePath, 'bytes'), 'staged');
    check(await request(v.base, '/api/admin/accounts/affected/archive', 'POST', undefined, h), 200);
    const hidden = privatePath + '.deleting-123456789-' + suffix;
    renameSync(privatePath, hidden);
    writeFileSync(damaged, 'incomplete record');
    check(await request(v.base, '/api/admin/accounts/affected/restore', 'POST', undefined, h), 503);
    check(await request(v.base, '/api/admin/accounts/original', 'PATCH', { label: 'owner edit' }, h), 200);
    check(
      await request(v.base, '/api/admin/accounts/also-valid', 'PATCH', { label: 'other edit' }, other),
      200,
    );
    check(await create('other-new', join(profiles, 'unrelated.deleting-123-' + randomUUID()), other), 200);
    assert.equal(readFileSync(damaged, 'utf8'), 'incomplete record');
    assert.equal(readFileSync(join(hidden, 'bytes'), 'utf8'), 'staged');
    assert.equal(existsSync(privatePath), false);
    assert.equal(readFileSync(join(historical, 'owner-data'), 'utf8'), 'history');
  } finally {
    await v.stop();
  }
});
