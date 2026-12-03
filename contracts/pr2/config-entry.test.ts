import assert from 'node:assert/strict';
import { once } from 'node:events';
import { writeFileSync, symlinkSync } from 'node:fs';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { Pool } from 'pg';
import { createClient } from 'redis';
import { binary, child, database, reference, sandbox, success, testUrl, until } from './support';

test(
  'released Viewer and migration CLI select only the exact configured DB and reject invalid files before connecting',
  { timeout: 360000 },
  async (t) => {
    const dir = sandbox(t, 'pr2-entry-'),
      release = reference(dir, '4562a69811a357ccfaeed47022d85ceba522f381'),
      migrate = binary(dir, 'migrate', './cmd/weibogroup-migrate'),
      peer = binary(dir, 'peer', './contracts/support/archive-peer');
    symlinkSync(resolve('public'), join(release, 'public'));
    const inspector = new Pool({ connectionString: testUrl(), max: 1 });
    const redisUrl = process.env.WEIBO_CHAT_TEST_REDIS_URL;
    assert.ok(redisUrl, 'set a dedicated Redis URL');
    const redis = createClient({ url: redisUrl });
    await redis.connect();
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
        ['count050', 'yaml', true],
        ['count060', 'yaml', false],
        ['zone-cst', 'json', true],
        ['zone-factory', 'json', false],
        ['redis-disabled', 'yaml', true],
        ['redis-file', 'json', true],
        ['redis-unset', 'json', true],
        ['bare-tag', 'yaml', false],
        ['duplicate-flat', 'yaml', false],
        ['duplicate-nested', 'yaml', false],
        ['distinct-flat', 'yaml', true],
        ['distinct-nested', 'yaml', true],
        ['redis-binary', 'yaml', true],
        ['redis-string', 'yaml', true],
        ['long-s', 'json', false],
        ['unicode-minus', 'json', true],
        ['nel-before', 'json', false],
        ['nel-after', 'json', false],
        ['bom-edges', 'json', true],
        ['bang-port', 'yaml', true],
        ['quoted-port', 'yaml', true],
        ['str-port', 'yaml', true],
        ['hex-port', 'yaml', true],
        ['hex-no-base', 'yaml', false],
        ['fractional-listener', 'yaml', false],
        ['db-binary-env', 'yaml', true],
        ['db-binary-unset', 'yaml', false],
        ['db-binary-empty', 'yaml', false],
        ['db-url-env', 'yaml', true],
        ['db-url-empty', 'yaml', true],
        ['db-invalid-doc-env', 'yaml', false],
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
            const channel = 'pr2:' + a.name;
            const enabled = name === 'redis-file' || name === 'redis-string';
            const subscriberCount = async () => Number((await redis.pubSubNumSub(channel))[channel]);
            const base = { llm: { protocol: 'responses' }, webPort: port, redisChannel: channel };
            const fields =
              name === 'exact-last'
                ? { DatabaseUrl: b.url, databaseUrl: a.url }
                : { databaseUrl: a.url, DatabaseUrl: b.url };
            const jsonFields: Record<string, object> = {
              'zone-lower': { timezone: 'asia/shanghai' },
              'zone-cst': { timezone: 'CST' },
              'zone-factory': { timezone: 'Factory' },
              'long-s': { timezone: 'CſT' },
              'nel-before': { timezone: '\u0085−05:30' },
              'nel-after': { timezone: '−05:30\u0085' },
              'bom-edges': { timezone: '\ufeff−05:30\ufeff' },
              'unicode-minus': { timezone: '−05:30' },
              'encoded-dots': { publicBaseUrl: 'https://host.invalid/app/%2e/foo/%2E%2e/viewer' },
              'missing-host': { chatUrl: 'http://' },
              'redis-file': { redisUrl },
            };
            const yamlFields: Record<string, string> = {
              'two-documents': `---\ndatabaseUrl: ${b.url}`,
              'zone-offset': 'timezone: "+08:00"',
              'fractional-count': 'queryCount: 20.75',
              count050: 'queryCount: 050',
              count060: 'queryCount: 060',
              'redis-disabled': 'redisUrl: false',
              'bare-tag': 'queryCount: ! 050',
              'duplicate-flat': '1000000: first\n"1000000": second',
              'distinct-flat': '1000000: first\n"1e+06": second',
              'duplicate-nested': 'extra: {1000000: first, "1000000": second}',
              'distinct-nested': 'extra: {1000000: first, "1e+06": second}',
              'redis-string': 'redisUrl: ' + JSON.stringify(redisUrl),
              'redis-binary': 'redisUrl: !!binary ' + Buffer.from(redisUrl).toString('base64'),
            };
            const dbOverride = ['db-binary-env', 'db-url-env', 'db-invalid-doc-env'].includes(name);
            const fileDB = name.startsWith('db-binary')
              ? '!!binary ' + Buffer.from(b.url).toString('base64')
              : dbOverride
                ? b.url
                : a.url;
            const portScalar: Record<string, string> = {
              'bang-port': '! ' + port,
              'quoted-port': '"0' + port + '"',
              'str-port': '!!str ' + port,
              'hex-port': '"0x' + port.toString(16) + '"',
              'fractional-listener': '"' + port + '.5"',
              'hex-no-base': '"0x' + port.toString(16) + '"',
            };
            const body =
              format === 'json'
                ? JSON.stringify({ ...base, ...fields, ...jsonFields[name] })
                : `databaseUrl: ${fileDB}\nwebPort: ${portScalar[name] ?? port}\nredisChannel: ${channel}\nllm: {protocol: responses}\n${yamlFields[name] ?? ''}\n` +
                  (name === 'hex-port' || name === 'fractional-listener'
                    ? 'publicBaseUrl: https://fixture.invalid/\n'
                    : '') +
                  (name === 'db-invalid-doc-env' ? '---\nwebPort: 1\n' : '');
            const file = join(dir, name + '-' + runtime + '.' + format);
            writeFileSync(file, body);
            const env: NodeJS.ProcessEnv = {
              WEIBO_CHAT_CONFIG: file,
              LOG_LEVEL: 'info',
              ...(dbOverride
                ? { WEIBO_CHAT_DB_URL: a.url }
                : name.endsWith('-empty')
                  ? { WEIBO_CHAT_DB_URL: '' }
                  : {}),
              REDIS_URL: enabled ? 'redis://127.0.0.1:1' : redisUrl,
            };
            // Neither DB has been connected to since CREATE DATABASE.
            const sessions = async () =>
              (
                await inspector.query(
                  'select datname,sessions from pg_stat_database where datname=ANY($1) order by datname',
                  [[a.name, b.name]],
                )
              ).rows;
            const before = await sessions();
            // The released Viewer validates this numeric string only in listen(), after migrating.
            const openedA = valid || (name === 'fractional-listener' && runtime === 'ts');
            const proc: ReturnType<typeof child> =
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
                if (name.startsWith('redis-'))
                  assert.match(
                    proc.stdout(),
                    enabled ? /"mode":"redis-subscriber\+db-reconcile"/ : /"mode":"db-polling"/,
                  );
                if (name.startsWith('redis-'))
                  assert.equal(await subscriberCount(), enabled ? 1 : 0, 'actual TS subscriptions');
                proc.proc.kill('SIGTERM');
              }
              const result = await proc.done;
              assert.equal(result.code, valid ? 0 : 1, name + ': ' + result.stderr + ' ' + result.stdout);
              const after = await sessions();
              if (!openedA) assert.deepEqual(after, before, 'invalid configuration opened a PG session');
              else
                assert.deepEqual(
                  after.find((row) => row.datname === b.name),
                  before.find((row) => row.datname === b.name),
                  'unselected database opened',
                );
            } finally {
              proc.proc.kill('SIGKILL');
            }
            for (const [db, expectedRows] of [
              [a, openedA ? (runtime === 'go' ? 90 : 89) : 0],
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
                      `const c=require('./src/config.ts').loadConfig();const format=t=>new Intl.DateTimeFormat('sv-SE',{timeZone:c.timezone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(t*1000);console.log(JSON.stringify([c.timezone,c.publicBaseUrl,format(1704067200),format(1719792000),Number(c.webPort),c.databaseUrl]))`,
                    ],
                    release,
                    env,
                  ),
                ),
              );
              const go = JSON.parse(await success(child(peer, ['config', file], dir, env)));
              assert.deepEqual(
                [go.timezone, go.publicBaseUrl, go.winter, go.summer, go.webPort, go.databaseUrl],
                ts,
                name,
              );
              if (name === 'zone-lower' || name === 'zone-offset') {
                assert.equal(go.timezone, name === 'zone-lower' ? 'asia/shanghai' : '+08:00');
                assert.equal(go.winter, '2024-01-01 08:00');
                assert.equal(go.summer, '2024-07-01 08:00');
              }
              assert.equal(go.webPort, port);
              assert.equal(go.databaseUrl, a.url);
              if (name === 'bom-edges')
                assert.deepEqual(
                  [go.timezone, go.rule, go.winterOffset, go.winter],
                  ['−05:30', '-05:30', -19800, '2023-12-31 18:30'],
                );
              if (name === 'count050') assert.equal(go.queryCount, 50);
              if (name === 'zone-cst')
                assert.deepEqual(
                  [go.winter, go.summer, go.winterOffset, go.summerOffset],
                  ['2023-12-31 18:00', '2024-06-30 19:00', -21600, -18000],
                );
              if (name.startsWith('redis-') && runtime === 'go') {
                assert.equal(go.redisUrl, enabled ? redisUrl : undefined);
                const subscriber = child(peer, ['subscribe'], dir, env);
                try {
                  if (enabled) {
                    await until(() => subscriber.stdout().includes('subscribed'), 'Go Redis subscription');
                    assert.equal(await subscriberCount(), 1, 'actual Go subscription');
                    subscriber.proc.kill('SIGTERM');
                    await success(subscriber);
                  } else {
                    const closed = await subscriber.done;
                    assert.equal(closed.code, 1);
                    assert.match(closed.stderr, /redisUrl is not configured/);
                    assert.equal(await subscriberCount(), 0, 'disabled Go subscription');
                  }
                } finally {
                  subscriber.proc.kill('SIGKILL');
                }
              }
              if (name === 'encoded-dots') assert.equal(go.publicBaseUrl, 'https://host.invalid/app/viewer/');
            }
          }
        });
      }
    } finally {
      await redis.quit();
      await inspector.end();
    }
  },
);
