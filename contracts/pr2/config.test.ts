import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { binary, child, reference, sandbox } from './support';

test('Go application configuration agrees with the released TS loader on the shared slice', async (t) => {
  const dir = sandbox(t, 'pr2-config-'),
    old = reference(dir, '4562a69811a357ccfaeed47022d85ceba522f381'),
    peer = binary(dir, 'peer', './contracts/support/archive-peer');
  const keys = [
    'webPort',
    'publicBaseUrl',
    'timezone',
    'databaseUrl',
    'chatUrl',
    'profilesRootDir',
    'profileDir',
    'captureDir',
    'queryCount',
    'pollIntervalMs',
    'historyScrollPages',
    'contactSyncIntervalMs',
    'registrationEnabled',
    'realtimeEnabled',
    'realtimeConnectTimeoutMs',
    'redisUrl',
    'redisChannel',
    'redisConnectTimeoutMs',
  ];
  mkdirSync(join(dir, 'config'));
  writeFileSync(
    join(dir, 'config/config.yaml'),
    'webPort: 9010\nredisChannel: yaml-channel\ntimezone: UTC\nprofileDir: profiles/local\nhistoryScrollPages: 0\n',
  );
  writeFileSync(join(dir, 'config.yaml'), 'webPort: 9020\ncontactSyncIntervalMs: 60000\n');
  writeFileSync(
    join(dir, 'explicit.json'),
    JSON.stringify({
      webPort: 9030,
      redisUrl: 'redis://file:6379',
      redisConnectTimeoutMs: 3000,
      queryCount: 25,
      pollIntervalMs: 1500,
      registrationEnabled: '0',
      realtimeEnabled: false,
      profilesRootDir: ' local-profiles ',
      captureDir: 'captures/test',
      databaseUrl: 'postgres://from-file/db',
    }),
  );
  writeFileSync(join(dir, 'bad.json'), 'webPort: 9010');
  writeFileSync(join(dir, 'bad-zone.yaml'), 'timezone: This/DoesNotExist');
  writeFileSync(
    join(dir, 'case.json'),
    JSON.stringify({
      webPort: 9012,
      WebPort: 9040,
      pollIntervalMs: 1500.5,
      llm: { protocol: 'responses', Protocol: 'ignored' },
    }),
  );
  writeFileSync(join(dir, 'empty.yaml'), '# no document\n');
  const script = `const c=require(${JSON.stringify(join(old, 'src/config.ts'))}).loadConfig(process.argv[1]);console.log(JSON.stringify(c))`;
  for (const [path, env, ok] of [
    [null, {}, true],
    ['missing', {}, true],
    ['case.json', {}, true],
    ['empty.yaml', {}, false],
    [null, { WEIBOGROUP_PUBLIC_BASE_URL: 'https://[0:0:0:0:0:0:0:1]:443/app' }, true],
    [null, { WEIBOGROUP_PUBLIC_BASE_URL: 'http://127.1/app/%2e/' }, true],
    [null, { WEIBO_CHAT_CONFIG: 'config.yaml' }, true],
    ['explicit.json', { WEIBO_CHAT_CONFIG: 'config.yaml', REDIS_URL: 'redis://ignored' }, true],
    [
      'explicit.json',
      {
        WEIBO_CHAT_DB_URL: 'postgres://env/db',
        WEIBO_PROFILES_DIR: 'env/profiles',
        WEIBOGROUP_PUBLIC_BASE_URL: 'https://ARCHIVE.invalid:443/base',
        REGISTRATION_ENABLED: 'false',
      },
      true,
    ],
    [null, { WEIBOGROUP_PUBLIC_BASE_URL: 'https://archive.invalid:90000' }, false],
    ['bad-zone.yaml', {}, false],
    ['bad.json', {}, false],
    [null, { WEIBOGROUP_PUBLIC_BASE_URL: 'https://u:p@example.invalid/' }, false],
    [null, { REGISTRATION_ENABLED: 'sometimes' }, false],
    [null, { LLM_PROTOCOL: '' }, false],
  ] as [string | null, NodeJS.ProcessEnv, boolean][]) {
    const args = path ? [path] : [],
      e = { LLM_PROTOCOL: 'responses', ...env };
    const [a, b] = await Promise.all([
      child(process.execPath, ['--import', require.resolve('tsx'), '-e', script, ...args], dir, e).done,
      child(peer, ['config', ...args], dir, e).done,
    ]);
    assert.equal(a.code === 0, ok, a.stderr);
    assert.equal(b.code === 0, ok, b.stderr);
    if (ok) {
      const ts = JSON.parse(a.stdout),
        go = JSON.parse(b.stdout);
      for (const k of keys) assert.deepEqual(go[k], ts[k], String(path) + ': ' + k);
    }
  }
});
