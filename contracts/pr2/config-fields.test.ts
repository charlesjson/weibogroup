import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { binary, child, reference, sandbox } from './support';

test('shared application fields follow released source selection, string predicates and field-specific coercion', async (t) => {
  const dir = sandbox(t, 'pr2-fields-'),
    release = reference(dir, '4562a69811a357ccfaeed47022d85ceba522f381'),
    peer = binary(dir, 'peer', './contracts/support/archive-peer');
  const keys = [
    'webPort',
    'databaseUrl',
    'publicBaseUrl',
    'timezone',
    'chatUrl',
    'profileDir',
    'profilesRootDir',
    'captureDir',
    'pollIntervalMs',
    'contactSyncIntervalMs',
    'historyScrollPages',
    'queryCount',
    'redisUrl',
    'redisChannel',
    'redisConnectTimeoutMs',
    'registrationEnabled',
    'realtimeEnabled',
    'realtimeConnectTimeoutMs',
  ];
  // Keep the raw released result and derive typed effective values only for
  // the listener, numeric parameters, and collector's if(realtimeEnabled).
  const oracle = `const {loadConfig}=require('./src/config.ts');
 for(const path of process.argv.slice(1)){try{const c=loadConfig(path),raw={...c};
 for(const k of ['webPort','pollIntervalMs','historyScrollPages','redisConnectTimeoutMs','realtimeConnectTimeoutMs'])c[k]=Number(c[k]);
 c.realtimeEnabled=Boolean(c.realtimeEnabled);console.log(JSON.stringify({raw,value:c}));}catch{console.log('null')}}`;
  const files: Array<[string, object | string, boolean]> = [
    ['defaults', {}, true],
    ['null fields', Object.fromEntries(keys.map((k) => [k, null])), true],
    [
      'typed values',
      {
        webPort: 9012,
        databaseUrl: 'postgres://file/db',
        publicBaseUrl: 'https://file.invalid/base',
        timezone: 'UTC',
        chatUrl: 'https://chat.invalid/',
        profileDir: './p',
        profilesRootDir: ' root ',
        captureDir: '../data',
        pollIntervalMs: 1200.5,
        contactSyncIntervalMs: 60001,
        historyScrollPages: 0,
        queryCount: 50,
        redisUrl: 'redis://file.invalid',
        redisChannel: ' notices ',
        redisConnectTimeoutMs: 380,
        realtimeEnabled: false,
        realtimeConnectTimeoutMs: 1234,
        registrationEnabled: false,
      },
      true,
    ],
    [
      'falsy || defaults',
      {
        databaseUrl: false,
        chatUrl: 0,
        profileDir: false,
        captureDir: '',
        historyScrollPages: 0,
        redisConnectTimeoutMs: 0,
        registrationEnabled: 0,
        realtimeEnabled: 0,
      },
      true,
    ],
    [
      'guarded nonstrings',
      { timezone: false, profilesRootDir: [], publicBaseUrl: {}, redisChannel: 1, redisUrl: false },
      true,
    ],
    ['strict registration', { registrationEnabled: 'False' }, false],
    ['contact requires number', { contactSyncIntervalMs: '60000' }, false],
    ['query requires number', { queryCount: '20' }, false],
    [
      'numeric consumers',
      {
        webPort: '09002',
        pollIntervalMs: '1500.5',
        historyScrollPages: '0b11',
        redisConnectTimeoutMs: '0xFF',
        realtimeConnectTimeoutMs: '1E3',
        realtimeEnabled: 'false',
        registrationEnabled: 'false',
      },
      true,
    ],
    ['public base retains port spelling', { webPort: '0x2312' }, false],
    ['public base supplied', { webPort: '0x2312', publicBaseUrl: 'https://example.invalid/base' }, true],
    ['port bang 53141', 'webPort: ! 53141', true],
    ['integral string port', { webPort: '9310.0', publicBaseUrl: 'https://example.invalid/' }, true],
    ['binary DB overridden', 'databaseUrl: !!binary ZmlsZQ==\nllm: {protocol: responses}', true],
  ];
  // All ECMAScript whitespace plus a nearby non-member. Test both ends of
  // each string and both source rules: trim the value vs only test emptiness.
  const blank =
    '\u0009\u000a\u000b\u000c\u000d\u0020\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff';
  for (const c of blank) {
    files.push([
      'JS trim U+' + c.charCodeAt(0).toString(16),
      {
        timezone: c + '−05:30' + c,
        profilesRootDir: c + 'local' + c,
        publicBaseUrl: c + 'https://file.invalid' + c,
        redisChannel: c,
        redisUrl: c,
      },
      true,
    ]);
  }
  files.push(
    ['NEL public URL', { publicBaseUrl: '\u0085https://file.invalid' }, false],
    ['NEL timezone', { timezone: '−05:30\u0085' }, false],
    [
      'NEL retained',
      { profilesRootDir: '\u0085here\u0085', redisUrl: '\u0085', redisChannel: '\u0085' },
      true,
    ],
  );
  const overrides = {
    WEIBO_CHAT_DB_URL: 'postgres://environment/db',
    WEIBOGROUP_PUBLIC_BASE_URL: 'https://env.invalid/app',
    WEIBO_PROFILES_DIR: ' env/root ',
    REGISTRATION_ENABLED: '1',
    REDIS_URL: 'redis://ignored.invalid',
    LLM_PROTOCOL: 'responses',
  };
  const origins: NodeJS.ProcessEnv[] = [
    { LLM_PROTOCOL: 'responses' },
    overrides,
    {
      ...overrides,
      WEIBO_CHAT_DB_URL: '',
      WEIBOGROUP_PUBLIC_BASE_URL: '',
      WEIBO_PROFILES_DIR: '',
      REGISTRATION_ENABLED: '0',
    },
  ];
  let checked = 0;
  for (const [i, env] of origins.entries()) {
    // Without an override the TS loader can return a Uint8Array as the DSN.
    // Its actual PG startup failure is compared in config-entry.
    const samples = files.filter(([name]) => name !== 'binary DB overridden' || !!env.WEIBO_CHAT_DB_URL);
    const paths = samples.map(([_, data], n) => {
      const file = join(dir, i + '-' + n + (typeof data === 'string' ? '.yaml' : '.json'));
      writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data));
      return file;
    });
    const [ts, go] = await Promise.all([
      child(process.execPath, ['--import', 'tsx', '-e', oracle, ...paths], release, env).done,
      child(peer, ['configs', ...paths], dir, env).done,
    ]);
    assert.equal(ts.code, 0, ts.stderr);
    assert.equal(go.code, 0, go.stderr);
    const parse = (s: string) =>
      s
        .trimEnd()
        .split('\n')
        .map((line) => JSON.parse(line));
    const old = parse(ts.stdout),
      actual = parse(go.stdout);
    assert.equal(old.length, paths.length);
    assert.equal(actual.length, paths.length);
    for (const [n, [name, , ok]] of samples.entries()) {
      const label = name + ' source #' + i,
        expected = old[n];
      const accepted =
        ok ||
        (name === 'strict registration' && env.REGISTRATION_ENABLED !== undefined) ||
        ((name === 'public base retains port spelling' || name === 'NEL public URL') &&
          !!env.WEIBOGROUP_PUBLIC_BASE_URL);
      assert.equal(expected !== null, accepted, label + ' old');
      assert.equal(actual[n] !== null, accepted, label + ' Go');
      if (expected)
        for (const key of keys) assert.deepEqual(actual[n][key], expected.value[key], label + ' ' + key);
      if (expected && name === 'numeric consumers')
        assert.deepEqual(
          [expected.raw.webPort, expected.raw.realtimeEnabled, actual[n].webPort, actual[n].realtimeEnabled],
          ['09002', 'false', 9002, true],
        );
      checked++;
    }
  }
  t.diagnostic(checked + ' rows, ' + keys.length + ' fields, released 4562a698');
});
