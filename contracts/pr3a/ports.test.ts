import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import { Pool } from 'pg';
import { database, sandbox, testUrl, until } from '../pr2/support';
import { freePort, launch, oldTree } from './process';
test('Go and released Viewer agree on configuration failure versus late listener failure and old handback', async (t) => {
  const dir = sandbox(t, 'pr3a-ports-'),
    root = oldTree(dir),
    stats = new Pool({ connectionString: testUrl() });
  t.after(() => stats.end());
  const ledger = async (dsn: string) => {
    const pool = new Pool({ connectionString: dsn });
    try {
      return (await pool.query("select to_regclass('__drizzle_migrations') val")).rows[0].val
        ? (await pool.query('select count(*)::int n from __drizzle_migrations')).rows[0].n
        : 0;
    } finally {
      await pool.end();
    }
  };
  for (const kind of ['ts', 'go'] as const)
    for (const scalar of ['numeric', 'string', 'tagged'])
      for (const explicit of scalar === 'tagged' ? [false] : [false, true]) {
        await t.test([kind, scalar, explicit ? 'explicit' : 'default'].join(' '), async (st) => {
          const a = await database(st),
            b = await database(st),
            file = join(dir, 'port.yaml'),
            port = scalar === 'tagged' ? 53141 : await freePort();
          const yaml = (v: string) =>
            'databaseUrl: ' +
            a.url +
            '\nwebPort: ' +
            v +
            '\nllm: {protocol: responses}\n' +
            (explicit ? 'publicBaseUrl: https://example.invalid/\n' : '');
          writeFileSync(
            file,
            yaml(scalar === 'tagged' ? '! 53141' : scalar === 'numeric' ? port + '.5' : '"' + port + '.5"'),
          );
          const sessions = async (db: string) =>
            Number(
              (await stats.query('select sessions from pg_stat_database where datname=$1', [db])).rows[0]
                .sessions,
            );
          const proc = launch(kind, file, root);
          try {
            if (scalar === 'tagged') {
              await until(
                () =>
                  proc.proc.exitCode !== null || (proc.stdout() + proc.stderr()).includes('viewer listening'),
                'tagged port',
              );
              assert.equal((await fetch('http://127.0.0.1:53141/health/ready')).status, 200);
              proc.proc.kill('SIGTERM');
            }
            const result = await proc.done;
            assert.equal(result.code, scalar === 'tagged' ? 0 : 1, result.stderr);
            if (scalar !== 'tagged') {
              assert.doesNotMatch(result.stdout + result.stderr, /viewer listening/);
              await assert.rejects(
                fetch('http://127.0.0.1:' + port + '/health/ready', { signal: AbortSignal.timeout(1000) }),
              );
            }
            const migrated = scalar === 'tagged' || explicit;
            const aConnections = await sessions(a.name),
              bConnections = await sessions(b.name);
            const aRows = await ledger(a.url),
              bRows = await ledger(b.url);
            assert.equal(aConnections > 0, migrated);
            assert.equal(bConnections, 0);
            assert.equal(aRows, migrated ? 89 : 0);
            assert.equal(bRows, 0);
            st.diagnostic(
              `exit=${result.code} sessions A/B=${aConnections}/${bConnections} ledger A/B=${aRows}/${bRows}`,
            );
            if (kind === 'go' && scalar !== 'tagged' && explicit) assert.match(result.stderr, /listen tcp/);
            writeFileSync(file, yaml(String(port)));
            for (const next of kind === 'go' ? (['go', 'ts'] as const) : (['ts'] as const)) {
              const p = launch(next, file, root);
              try {
                await until(
                  () => p.proc.exitCode !== null || (p.stdout() + p.stderr()).includes('viewer listening'),
                  'legal restart',
                );
                assert.equal((await fetch('http://127.0.0.1:' + port + '/health/ready')).status, 200);
                p.proc.kill('SIGTERM');
                assert.equal((await p.done).code, 0);
              } finally {
                p.proc.kill('SIGKILL');
              }
            }
            assert.equal(await ledger(a.url), 89);
          } finally {
            proc.proc.kill('SIGKILL');
          }
        });
      }
});
