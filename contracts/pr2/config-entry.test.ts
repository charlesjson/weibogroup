import assert from 'node:assert/strict';
import { once } from 'node:events';
import { writeFileSync, symlinkSync } from 'node:fs';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { Pool } from 'pg';
import { binary, child, database, reference, sandbox, success, testUrl, until } from './support';

test(
  'released Viewer and migration CLI select only the exact configured DB and reject invalid files before connecting',
  { timeout: 120000 },
  async (t) => {
    const dir = sandbox(t, 'pr2-entry-'),
      release = reference(dir, '4562a69811a357ccfaeed47022d85ceba522f381'),
      migrate = binary(dir, 'migrate', './cmd/weibogroup-migrate'),
      peer = binary(dir, 'peer', './contracts/support/archive-peer');
    symlinkSync(resolve('public'), join(release, 'public'));
    const inspector = new Pool({ connectionString: testUrl(), max: 1 });
    try {
      const cases = [
        ['exact-first', 'json', true],
        ['exact-last', 'json', true],
        ['two-documents', 'yaml', false],
        ['zone-lower', 'json', true],
        ['zone-offset', 'yaml', true],
        ['encoded-dots', 'json', true],
        ['missing-host', 'json', false],
        ['fractional-count', 'yaml', false],
      ] as const;
      for (const [name, format, valid] of cases) {
        await t.test(name, async (scenario) => {
          for (const runtime of ['ts', 'go']) {
            const a = await database(scenario),
              b = await database(scenario);
            const listener = createServer().listen(0, '127.0.0.1');
            await once(listener, 'listening');
            const address = listener.address();
            assert.ok(address && typeof address === 'object');
            const port = address.port;
            await new Promise<void>((ok) => listener.close(() => ok()));
            const base = { llm: { protocol: 'responses' }, webPort: port };
            const fields =
              name === 'exact-last'
                ? { DatabaseUrl: b.url, databaseUrl: a.url }
                : { databaseUrl: a.url, DatabaseUrl: b.url };
            let body = JSON.stringify({
              ...base,
              ...fields,
              ...(name === 'zone-lower'
                ? { timezone: 'asia/shanghai' }
                : name === 'encoded-dots'
                  ? { publicBaseUrl: 'https://host.invalid/app/%2e/foo/%2E%2e/viewer' }
                  : name === 'missing-host'
                    ? { chatUrl: 'http://' }
                    : {}),
            });
            if (format === 'yaml') {
              body =
                `databaseUrl: ${a.url}\nwebPort: ${port}\nllm: {protocol: responses}\n` +
                (name === 'two-documents'
                  ? `---\ndatabaseUrl: ${b.url}\n`
                  : name === 'zone-offset'
                    ? 'timezone: "+08:00"\n'
                    : 'queryCount: 20.75\n');
            }
            const file = join(dir, name + '-' + runtime + '.' + format);
            writeFileSync(file, body);
            const env = { WEIBO_CHAT_CONFIG: file, LOG_LEVEL: 'info' };
            // Neither DB has been connected to since CREATE DATABASE.
            const sessions = async () =>
              (
                await inspector.query(
                  'select sessions from pg_stat_database where datname=ANY($1) order by datname',
                  [[a.name, b.name]],
                )
              ).rows;
            const before = await sessions();
            const proc =
              runtime === 'ts'
                ? child(
                    process.execPath,
                    [
                      '--require',
                      resolve('contracts/support/loopback-listen.cjs'),
                      '--import',
                      'tsx',
                      'src/app/viewer.ts',
                    ],
                    release,
                    env,
                  )
                : child(migrate, ['-config', file], dir, env);
            try {
              if (runtime === 'ts' && valid) {
                await until(
                  () => proc.stdout().includes('viewer listening') || proc.proc.exitCode !== null,
                  'released Viewer startup',
                );
                assert.equal(proc.proc.exitCode, null, proc.stderr() + proc.stdout());
                const response = await fetch('http://127.0.0.1:' + port + '/api/auth/status', {
                  signal: AbortSignal.timeout(3000),
                });
                assert.equal(response.status, 200);
                await response.arrayBuffer();
                proc.proc.kill('SIGTERM');
              }
              const result = await proc.done;
              assert.equal(result.code, valid ? 0 : 1, name + ': ' + result.stderr + ' ' + result.stdout);
              if (!valid)
                assert.deepEqual(await sessions(), before, 'invalid configuration opened a PG session');
            } finally {
              proc.proc.kill('SIGKILL');
            }
            for (const [db, expectedRows] of [
              [a, valid ? 89 : 0],
              [b, 0],
            ] as const) {
              const sql = new Pool({ connectionString: db.url, max: 1 });
              try {
                const found = (await sql.query("select to_regclass('public.__drizzle_migrations') ledger"))
                  .rows[0].ledger;
                if (expectedRows === 0) assert.equal(found, null);
                else
                  assert.equal(
                    (await sql.query('select count(*)::int n from __drizzle_migrations')).rows[0].n,
                    expectedRows,
                  );
              } finally {
                await sql.end();
              }
            }
            if (valid) {
              const ts = JSON.parse(
                await success(
                  child(
                    process.execPath,
                    [
                      '--import',
                      'tsx',
                      '-e',
                      `const c=require('./src/config.ts').loadConfig();const format=t=>new Intl.DateTimeFormat('sv-SE',{timeZone:c.timezone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(t*1000);console.log(JSON.stringify([c.timezone,c.publicBaseUrl,format(1704067200),format(1719792000)]))`,
                    ],
                    release,
                    env,
                  ),
                ),
              );
              const go = JSON.parse(await success(child(peer, ['config', file], dir, env)));
              assert.deepEqual([go.timezone, go.publicBaseUrl, go.winter, go.summer], ts, name);
              if (name === 'zone-lower' || name === 'zone-offset') {
                assert.equal(go.timezone, name === 'zone-lower' ? 'asia/shanghai' : '+08:00');
                assert.equal(go.winter, '2024-01-01 08:00');
                assert.equal(go.summer, '2024-07-01 08:00');
              }
              if (name === 'encoded-dots') assert.equal(go.publicBaseUrl, 'https://host.invalid/app/viewer/');
            }
          }
        });
      }
    } finally {
      await inspector.end();
    }
  },
);
