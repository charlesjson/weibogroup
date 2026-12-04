import assert from 'node:assert/strict';
import { once } from 'node:events';
import { connect, createServer, type Socket } from 'node:net';
import { test, type TestContext } from 'node:test';
import { Pool } from 'pg';
import { binary, child, config, database, sandbox, until } from './support';

type Stage = 'handshake' | 'commit-reply' | 'after-ready';

// Relay real PG protocol frames. There is no timer that resumes replies.
// COMMIT is known to have executed when the server sends CommandComplete.
async function pgGate(t: TestContext, dsn: string, stage: Stage) {
  const endpoint = new URL(dsn),
    sockets = new Set<Socket>();
  let blocked = false,
    commits = 0;
  const server = createServer((front) => {
    const host = endpoint.searchParams.get('host') || endpoint.hostname;
    const port = Number(endpoint.searchParams.get('port') || endpoint.port || 5432);
    const back = host.startsWith('/') ? connect(host + '/.s.PGSQL.' + port) : connect(port, host);
    for (const socket of [front, back]) {
      sockets.add(socket);
      socket.on('error', () => {});
      socket.once('close', () => {
        sockets.delete(socket);
        front.destroy();
        back.destroy();
      });
    }
    front.setNoDelay(true);
    back.setNoDelay(true);
    front.pipe(back);
    let pending = Buffer.alloc(0),
      committed = false,
      ready = false;
    back.on('data', (data: Buffer) => {
      pending = Buffer.concat([pending, data]);
      while (pending.length >= 5) {
        const size = pending.readInt32BE(1) + 1;
        if (pending.length < size) return;
        const frame = pending.subarray(0, size);
        pending = pending.subarray(size);
        if (frame[0] === 67 && frame.subarray(5).toString() === 'COMMIT\0') {
          committed = true;
          commits++;
        }
        if (
          stage === 'handshake' ||
          (stage === 'commit-reply' && committed) ||
          (stage === 'after-ready' && ready)
        ) {
          blocked = true;
          continue;
        }
        front.write(frame);
        if (frame[0] === 90 && committed) ready = true;
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  t.after(async () => {
    for (const s of sockets) s.destroy();
    await new Promise<void>((ok) => server.close(() => ok()));
  });
  const url = new URL(dsn);
  url.hostname = '127.0.0.1';
  url.port = String(addr.port);
  url.searchParams.delete('host');
  url.searchParams.delete('port');
  url.searchParams.set('sslmode', 'disable');
  return {
    url: url.toString(),
    blocked: () => blocked,
    commits: () => commits,
    connections: () => sockets.size,
  };
}

test(
  'migration CLI cancels blocked startup and distinguishes committed work without a post-migration ping',
  { timeout: 45000 },
  async (t) => {
    const dir = sandbox(t, 'pr2-cancel-'),
      migrate = binary(dir, 'migrate', './cmd/weibogroup-migrate');
    for (const stage of ['handshake', 'commit-reply', 'after-ready'] as const) {
      await t.test(stage, async (sub) => {
        const target = await database(sub),
          gate = await pgGate(sub, target.url, stage),
          pool = new Pool({ connectionString: target.url, max: 1 });
        const p = child(migrate, ['-config', config(dir, gate.url)], dir, {});
        const count = async () =>
          (await pool.query("select to_regclass('public.__drizzle_migrations') ledger")).rows[0].ledger
            ? (await pool.query('select count(*)::int n from __drizzle_migrations')).rows[0].n
            : 0;
        try {
          if (stage === 'after-ready') {
            await until(
              () => p.proc.exitCode !== null,
              'CLI finishes with all replies after COMMIT/ReadyForQuery blocked',
              6000,
            );
            assert.equal((await p.done).code, 0, p.stderr());
            assert.equal(gate.commits(), 1);
            assert.equal(gate.blocked(), false, 'additional post-commit round trip');
          } else {
            await until(gate.blocked, 'real PostgreSQL reply held: ' + stage);
            assert.equal(await count(), stage === 'handshake' ? 0 : 91);
            const start = Date.now();
            p.proc.kill('SIGTERM');
            await until(() => p.proc.exitCode !== null, 'SIGTERM interrupts blocked ' + stage, 2200);
            const result = await p.done;
            assert.equal(result.code, 1, result.stderr);
            assert.match(result.stderr, /context canceled/);
            sub.diagnostic(stage + ' canceled in ' + (Date.now() - start) + 'ms');
          }
          await until(() => gate.connections() === 0, 'client and upstream sockets closed');
          assert.equal(await count(), stage === 'handshake' ? 0 : 91);
          assert.equal(
            (await pool.query('select pg_try_advisory_xact_lock($1) released', [0x77656962])).rows[0]
              .released,
            true,
          );
          await until(
            async () =>
              (
                await pool.query(
                  'select count(*)::int n from pg_stat_activity where datname=current_database() and pid<>pg_backend_pid()',
                )
              ).rows[0].n === 0,
            'server-side sessions closed',
          );
        } finally {
          p.proc.kill('SIGKILL');
          await pool.end();
        }
      });
    }
  },
);
