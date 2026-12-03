import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { connect, createServer, type Socket } from 'node:net';
import { test } from 'node:test';
import { Pool } from 'pg';
import { database, sandbox, until } from '../pr2/support';
import { freePort, start } from '../pr3a/process';
import { request, check, cookie, password, groups } from './http';

// The relay handles real length-delimited PG frames. It can withhold COMMIT
// itself or its server-side CommandComplete. Only the purge connection is cut.
async function commitGate(dsn: string) {
  const u = new URL(dsn),
    upstream = { port: Number(u.port), host: u.hostname },
    live = new Set<Socket>();
  let fault: '' | 'aborted' | 'committed' = '',
    offline = false,
    pid = 0,
    waiting: Socket | undefined;
  const server = createServer((front) => {
    if (offline) {
      front.destroy();
      return;
    }
    const back = connect(upstream);
    for (const s of [front, back]) {
      live.add(s);
      s.on('error', () => {});
      s.on('close', () => live.delete(s));
      s.setNoDelay(true);
    }
    let startup = true,
      hold = false,
      backendPid = 0,
      toDB = Buffer.alloc(0),
      toClient = Buffer.alloc(0);
    const cut = () => {
      hold = true;
      pid = backendPid;
      waiting = front;
      fault = '';
      back.destroy();
    };
    front.once('close', () => back.destroy());
    back.once('close', () => {
      if (!hold) front.destroy();
    });
    front.on('data', (chunk: Buffer) => {
      toDB = Buffer.concat([toDB, chunk]);
      while (!hold && toDB.length >= (startup ? 4 : 5)) {
        const n = startup ? toDB.readUInt32BE(0) : toDB.readUInt32BE(1) + 1;
        if (toDB.length < n) return;
        const frame = toDB.subarray(0, n);
        toDB = toDB.subarray(n);
        if (
          !startup &&
          fault === 'aborted' &&
          frame[0] === 81 &&
          frame.subarray(5).toString() === 'COMMIT\0'
        ) {
          cut();
          return;
        }
        startup = false;
        back.write(frame);
      }
    });
    back.on('data', (chunk: Buffer) => {
      toClient = Buffer.concat([toClient, chunk]);
      while (!hold && toClient.length >= 5) {
        const n = toClient.readUInt32BE(1) + 1;
        if (toClient.length < n) return;
        const frame = toClient.subarray(0, n);
        toClient = toClient.subarray(n);
        if (frame[0] === 75) backendPid = frame.readUInt32BE(5);
        if (fault === 'committed' && frame[0] === 67 && frame.subarray(5).toString() === 'COMMIT\0') {
          cut();
          return;
        }
        front.write(frame);
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const a = server.address();
  assert.ok(a && typeof a === 'object');
  u.hostname = '127.0.0.1';
  u.port = String(a.port);
  u.searchParams.set('sslmode', 'disable');
  u.searchParams.set('connect_timeout', '2');
  return {
    url: u.href,
    arm(outcome: typeof fault) {
      pid = 0;
      fault = outcome;
    },
    pid: () => pid,
    disconnect(unavailable: boolean) {
      assert.ok(waiting);
      offline = unavailable;
      waiting.destroy();
      waiting = undefined;
    },
    online() {
      offline = false;
    },
    async close() {
      for (const s of live) s.destroy();
      await new Promise<void>((ok) => server.close(() => ok()));
    },
  };
}
test(
  'the purge journal follows the exact PG transaction across lost replies and restarts',
  { timeout: 90000 },
  async (t) => {
    const dir = sandbox(t, 'pr3b-commit-'),
      db = await database(t),
      p = new Pool({ connectionString: db.url }),
      gate = await commitGate(db.url),
      profiles = join(dir, 'profiles'),
      port = await freePort();
    mkdirSync(profiles);
    const boot = () =>
      start(t, 'go', dir, dir, gate.url, port, groups, {
        profilesRootDir: profiles,
        redisUrl: false,
      });
    let v = await boot().catch(async (error) => {
      await gate.close();
      await p.end();
      throw error;
    });
    try {
      const reg = await request(v.base, '/api/auth/register', 'POST', {
        username: 'owner',
        password: password(),
      });
      const owner = check(reg, 201).user.id,
        h = { cookie: cookie(reg) };
      const req = (url: string, method = 'GET', body?: unknown) => request(v.base, url, method, body, h);
      for (const outcome of ['aborted', 'committed'] as const)
        for (const retry of [false, true])
          await t.test(
            outcome + (retry ? ' with reconnect unavailable' : ' with immediate reconciliation'),
            async (sub) => {
              const id = outcome + Number(retry),
                path = join(profiles, id),
                route = '/api/admin/accounts/' + id;
              check(
                await req('/api/admin/accounts', 'POST', {
                  accountId: id,
                  profileDir: path,
                }),
                200,
              );
              mkdirSync(path);
              writeFileSync(join(path, 'original'), 'retained ' + id);
              check(await req(route + '/archive', 'POST'), 200);
              gate.arm(outcome);
              const response = req(route, 'DELETE');
              await until(() => gate.pid() > 0, 'PG cut at purge COMMIT');
              await until(
                async () =>
                  !(await p.query('select 1 from pg_stat_activity where pid=$1', [gate.pid()])).rowCount,
                'cut PG session fully ended',
              );
              assert.equal(
                (await p.query('select count(*)::int n from accounts where account_id=$1', [id])).rows[0].n,
                outcome === 'committed' ? 0 : 1,
              );
              const hidden = readdirSync(profiles).find((f) => f.startsWith(id + '.deleting-'));
              assert.ok(hidden);
              assert.equal(readFileSync(join(profiles, hidden, 'original'), 'utf8'), 'retained ' + id);
              gate.disconnect(retry);
              const result = await response;
              sub.diagnostic(
                'HTTP ' + result.status + ' after PG ' + outcome + '; reconciliation offline=' + retry,
              );
              if (retry) {
                check(result, 503);
                assert.equal(result.data.code, 'PROFILE_RECOVERY_PENDING');
                assert.equal(existsSync(path), false);
                assert.ok(existsSync(join(profiles, hidden, 'original')));
                await v.stop();
                gate.online();
                v = await boot();
                if (outcome === 'committed') {
                  check(await req(route, 'DELETE'), 404);
                  assert.ok(!existsSync(join(profiles, hidden)));
                  check(
                    await req('/api/admin/accounts', 'POST', {
                      accountId: id,
                      profileDir: path,
                    }),
                    200,
                  );
                  mkdirSync(path);
                  writeFileSync(join(path, 'replacement'), 'new');
                  assert.ok(!existsSync(join(path, 'original')));
                } else {
                  // A conflicting live name must be preserved even for the original row.
                  mkdirSync(path);
                  writeFileSync(join(path, 'replacement'), 'new');
                  check(await req(route + '/restore', 'POST'), 503);
                  assert.equal(readFileSync(join(path, 'replacement'), 'utf8'), 'new');
                  assert.ok(existsSync(join(profiles, hidden, 'original')));
                  renameSync(path, path + '.moved');
                  check(await req(route + '/restore', 'POST'), 200);
                }
              } else if (outcome === 'committed') {
                check(result, 200);
                assert.equal(result.data.profileRemoved, true);
                assert.ok(!existsSync(path));
              } else {
                check(result, 500);
                assert.equal(readFileSync(join(path, 'original'), 'utf8'), 'retained ' + id);
                check(await req(route + '/restore', 'POST'), 200);
              }
              assert.ok(!existsSync(join(profiles, hidden)));
              if (outcome === 'aborted')
                assert.equal(readFileSync(join(path, 'original'), 'utf8'), 'retained ' + id);
            },
          );
      await t.test(
        'a reused account row never receives an aborted purge from an earlier generation',
        async () => {
          const id = 'reused',
            path = join(profiles, id),
            route = '/api/admin/accounts/' + id;
          check(
            await req('/api/admin/accounts', 'POST', {
              accountId: id,
              profileDir: path,
            }),
            200,
          );
          mkdirSync(path);
          writeFileSync(join(path, 'original'), 'first generation');
          check(await req(route + '/archive', 'POST'), 200);
          gate.arm('aborted');
          const late = req(route, 'DELETE');
          await until(() => gate.pid() > 0, 'interrupted purge');
          await until(
            async () =>
              !(await p.query('select 1 from pg_stat_activity where pid=$1', [gate.pid()])).rowCount,
            'purge transaction ended',
          );
          // Another writer commits a different row with the very same owner, id and path.
          const c = await p.connect();
          try {
            await c.query('begin');
            await c.query('delete from accounts where account_id=$1', [id]);
            await c.query(
              'insert into accounts(account_id,owner_user_id,profile_dir,label,updated_at) values ($1,$2,$3,$4,1)',
              [id, owner, path, 'second generation'],
            );
            await c.query('commit');
          } finally {
            await c.query('rollback');
            c.release();
          }
          gate.disconnect(false);
          check(await late, 503);
          assert.equal(existsSync(path), false);
          const hidden = readdirSync(profiles).find((n) => n.startsWith(id + '.deleting-'));
          assert.ok(hidden);
          assert.equal(readFileSync(join(profiles, hidden, 'original'), 'utf8'), 'first generation');
          check(await req(route, 'PATCH', { enabled: true }), 503);
          const reservation = await req('/api/admin/accounts', 'POST', {
            accountId: 'other',
            profileDir: join(profiles, hidden),
          });
          check(reservation, 409);
          assert.equal(reservation.data.code, 'PROFILE_PATH_CONFLICT');
          assert.equal(
            (await p.query('select label from accounts where account_id=$1', [id])).rows[0].label,
            'second generation',
          );
        },
      );
      await t.test('late cleanup leaves a new binding and its files untouched', async () => {
        const id = 'rebinding',
          path = join(profiles, id),
          route = '/api/admin/accounts/' + id;
        check(
          await req('/api/admin/accounts', 'POST', {
            accountId: id,
            profileDir: path,
          }),
          200,
        );
        mkdirSync(path);
        writeFileSync(join(path, 'original'), 'old bytes');
        check(await req(route + '/archive', 'POST'), 200);
        gate.arm('committed');
        const late = req(route, 'DELETE');
        await until(() => gate.pid() > 0, 'original purge committed, reply held');
        const other = await start(t, 'go', dir, dir, db.url, await freePort(), groups, {
          profilesRootDir: profiles,
          redisUrl: false,
        });
        try {
          check(
            await request(
              other.base,
              '/api/admin/accounts',
              'POST',
              { accountId: id, profileDir: path, label: 'replacement' },
              h,
            ),
            200,
          );
          mkdirSync(path);
          writeFileSync(join(path, 'new'), 'replacement bytes');
          gate.disconnect(false);
          check(await late, 200);
          assert.equal(readFileSync(join(path, 'new'), 'utf8'), 'replacement bytes');
          assert.ok(!existsSync(join(path, 'original')));
          assert.deepEqual(
            (await p.query('select owner_user_id,label from accounts where account_id=$1', [id])).rows,
            [{ owner_user_id: owner, label: 'replacement' }],
          );
        } finally {
          await other.stop();
        }
      });
    } finally {
      gate.online();
      try {
        await v.stop();
      } finally {
        await gate.close();
        await p.end();
      }
    }
  },
);
