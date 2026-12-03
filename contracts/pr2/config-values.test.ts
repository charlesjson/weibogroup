import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { binary, child, reference, sandbox, success } from './support';

type Values = {
  queryCount: number;
  redisUrl?: string;
  profileDir: string;
  timezone: string;
  rule: string;
  winter: string;
  summer: string;
  winterOffset: number;
  summerOffset: number;
};
type Sample = { name: string; yaml: string; check?: (actual: Values | null) => void };
const oracle = `
const {loadConfig}=require('./src/config.ts');
for(const file of process.argv.slice(1)){
 try{
  const c=loadConfig(file);
  const local=new Intl.DateTimeFormat('sv-SE',{timeZone:c.timezone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
  const offset=t=>{const label=new Intl.DateTimeFormat('en-US',{timeZone:c.timezone,timeZoneName:'longOffset'}).formatToParts(t).find(p=>p.type==='timeZoneName').value;
    if(label==='GMT')return 0;const [,sign,h,m]=/^GMT([+-])([0-9]{2}):([0-9]{2})$/.exec(label);return (sign==='-'?-1:1)*(Number(h)*3600+Number(m)*60);};
  const winter=1704067200000,summer=1719792000000;
  console.log(JSON.stringify({...c,rule:local.resolvedOptions().timeZone,winter:local.format(winter),summer:local.format(summer),winterOffset:offset(winter),summerOffset:offset(summer)}));
 }catch(e){console.log('null')}
}`;

async function compare(t: TestContext, samples: Sample[], env: NodeJS.ProcessEnv = {}) {
  const dir = sandbox(t, 'pr2-values-'),
    old = reference(dir, '4562a69811a357ccfaeed47022d85ceba522f381'),
    peer = binary(dir, 'peer', './contracts/support/archive-peer');
  const files = samples.map((s, i) => {
    const file = join(dir, i + '.yaml');
    writeFileSync(file, s.yaml);
    return file;
  });
  const inputs = { LLM_PROTOCOL: 'responses', ...env };
  const [ts, go] = await Promise.all([
    success(child(process.execPath, ['--import', 'tsx', '-e', oracle, ...files], old, inputs)),
    success(child(peer, ['configs', ...files], dir, inputs)),
  ]);
  const parse = (text: string): Array<Values | null> =>
    text
      .trimEnd()
      .split('\n')
      .map((l) => JSON.parse(l));
  const a = parse(ts),
    b = parse(go);
  assert.equal(a.length, samples.length);
  assert.equal(b.length, samples.length);
  for (const [i, sample] of samples.entries()) {
    const expected = a[i],
      actual = b[i];
    assert.equal(actual === null, expected === null, sample.name + ' acceptance');
    sample.check?.(expected);
    if (expected && actual && !/^[+-]/.test(expected.timezone))
      assert.equal(actual.rule, expected.rule, sample.name + ' resolved rules');
    if (expected && actual)
      for (const key of [
        'queryCount',
        'profileDir',
        'redisUrl',
        'timezone',
        'winter',
        'summer',
        'winterOffset',
        'summerOffset',
      ] as const)
        assert.deepEqual(actual[key], expected[key], sample.name + ' ' + key);
  }
  t.diagnostic(
    samples.length +
      ' released-loader cases: ' +
      a.filter((v) => v !== null).length +
      ' accepted, ' +
      a.filter((v) => v === null).length +
      ' rejected',
  );
}

test('numeric YAML scalar grammar matches the released js-yaml before shared field validation', async (t) => {
  const counts: [string, number | null][] = [
    ['050', 50],
    ['060', null],
    ['008', 8],
    ['+00049', 49],
    ['0000', null],
    ['-01', null],
    ['51', null],
    ['0o62', 50],
    ['0o63', null],
    ['0x32', 50],
    ['0x33', null],
    ['+0b110010', 50],
    ['0b110011', null],
    ['050.00', 50],
    ['20.75', null],
    ['5e1', 50],
    ['.5e2', 50],
    ['+.5e2', null],
    ['.inf', null],
    ['.NaN', null],
    ['"050"', null],
    ["'0o62'", null],
    ['!!str 050', null],
    ['!!int "050"', 50],
    ['!!float "050"', 50],
    ['!!int 20.75', null],
    ['!!float 0x32', null],
    ['0X32', null],
    ['1_0', null],
    ['0b_11', null],
    ['1e999', null],
  ];
  const samples: Sample[] = counts.map(([literal, want]) => ({
    name: literal,
    yaml: 'queryCount: ' + literal,
    check: (v) => assert.equal(v?.queryCount ?? null, want, literal),
  }));
  samples.push(
    {
      name: 'anchored plain integer',
      yaml: 'value: &n 050\nqueryCount: *n',
      check: (v) => assert.equal(v?.queryCount, 50),
    },
    {
      name: 'numeric-looking strings',
      yaml: 'profileDir: 1_0\nredisUrl: "050"',
      check: (v) => assert.deepEqual([v?.profileDir, v?.redisUrl], ['1_0', '050']),
    },
  );
  await compare(t, samples);
});

test('ICU zone identifiers agree with the old loader on acceptance, local dates and UTC offsets', async (t) => {
  const root = execFileSync('go', ['env', 'GOROOT'], { encoding: 'utf8' }).trim();
  const names = new Set(
    execFileSync('unzip', ['-Z1', join(root, 'lib/time/zoneinfo.zip')], { encoding: 'utf8' })
      .trim()
      .split('\n'),
  );
  for (const id of Intl.supportedValuesOf('timeZone')) names.add(id);
  for (const line of readFileSync('scripts/icu/icuzones', 'utf8').split('\n')) {
    const [kind, name, alias] = line.trim().split(/\s+/);
    if (kind === 'Link') names.add(alias);
    if (kind === 'Zone') names.add(name);
  }
  const offsets: Record<string, [number, number]> = {
    CST: [-21600, -18000],
    PST: [-28800, -25200],
    JST: [32400, 32400],
    EST: [-18000, -18000],
    PNT: [-25200, -25200],
    IST: [19800, 19800],
    ACT: [34200, 34200],
    NST: [46800, 43200],
    cSt: [-21600, -18000],
    '+08:00': [28800, 28800],
  };
  for (const n of [
    ...Object.keys(offsets),
    'asia/shanghai',
    '+05:45',
    '-0330',
    '-08',
    '+24:00',
    'Factory',
    'Etc/Unknown',
    'Not/AZone',
  ])
    names.add(n);
  await compare(
    t,
    [...names].sort().map((name) => ({
      name,
      yaml: 'timezone: ' + JSON.stringify(name),
      check: (v) => {
        if (offsets[name]) assert.deepEqual([v?.winterOffset, v?.summerOffset], offsets[name], name);
        if (['Factory', 'Etc/Unknown', 'Not/AZone', '+24:00'].includes(name)) assert.equal(v, null, name);
        if (name === 'PST')
          assert.deepEqual([v?.winter, v?.summer], ['2023-12-31 16:00', '2024-06-30 17:00']);
        if (name === 'JST')
          assert.deepEqual([v?.winter, v?.summer], ['2024-01-01 09:00', '2024-07-01 09:00']);
      },
    })),
  );
});

test('only a nonblank file string selects application Redis, regardless of REDIS_URL', async (t) => {
  const file = 'redis://file.invalid:6379/3';
  const samples: Sample[] = [
    ['missing', 'llm: {protocol: responses}', undefined],
    ['false', 'redisUrl: false', undefined],
    ['quoted false', 'redisUrl: "false"', 'false'],
    ['null', 'redisUrl: null', undefined],
    ['empty', 'redisUrl: ""', undefined],
    ['spaces', 'redisUrl: "   "', undefined],
    ['BOM whitespace', 'redisUrl: "\\uFEFF"', undefined],
    ['NEL is not JS whitespace', 'redisUrl: "\\u0085"', '\u0085'],
    ['number', 'redisUrl: 1', undefined],
    ['map', 'redisUrl: {}', undefined],
    ['string', 'redisUrl: ' + file, file],
    ['nonblank preserved', 'redisUrl: " ' + file + ' "', ' ' + file + ' '],
  ].map(([name, yaml, want]) => ({
    name: name!,
    yaml: yaml!,
    check: (v) => {
      assert.ok(v);
      assert.equal(v.redisUrl, want, name);
    },
  }));
  await compare(t, samples);
  await compare(t, samples, { REDIS_URL: '' });
  await compare(t, samples, { REDIS_URL: 'redis://env.invalid:6380' });
});

test('released JS mapping key coercion, non-specific tags and binary scalar types survive YAML construction', async (t) => {
  const cases: [string, string, number | null][] = [
    ['bare count', 'queryCount: ! 050', null],
    ['bare decimal', 'queryCount: ! 5e1', null],
    ['anchor before bare tag', 'value: &n ! 050\nqueryCount: *n', null],
    ['tag before anchor', 'value: ! &n 050\nqueryCount: *n', null],
    ['anchor before tag on next line', 'value: &n\n  # separator\n  ! 050\nqueryCount: *n', null],
    ['verbatim non-specific tag', 'queryCount: !<!> 050', null],
    ['bare tagged empty', 'queryCount: !', 20],
    ['tag-looking string', 'profileDir: "! 050"', 20],
    ['no conversion of quoted key', 'metadata: {050: a, "050": b}', 20],
    ['duplicate decimal', '1000000: first\n"1000000": second', null],
    ['distinct decimal', '1000000: first\n"1e+06": second', 20],
    ['duplicate exponent', 'metadata: {1e6: a, "1000000": b}', null],
    ['different exponents as text', 'metadata: {1e6: a, "1e6": b}', 20],
    ['decimal at 1e-6', 'metadata: {0.000001: a, "0.000001": b}', null],
    ['exponent at 1e-7', 'metadata: {0.0000001: a, "1e-7": b}', null],
    ['exponent padding differs', 'metadata: {0.0000001: a, "1e-07": b}', 20],
    ['exponent at 1e21', 'metadata: {1000000000000000000000: a, "1e+21": b}', null],
    ['large integer rounds to double', 'metadata: {9007199254740993: a, "9007199254740992": b}', null],
    ['negative zero key', 'metadata: {-0: a, "0": b}', null],
    ['bare tag key', 'metadata: {! 050: a, "050": b}', null],
    ['numeric vs bare key', 'metadata: {0x32: a, ! 050: b}', 20],
    ['alias key', 'k: &k 1000000\nmetadata: {*k: a, "1000000": b}', null],
    ['boolean key', 'metadata: {true: a, "true": b}', null],
    [
      'merged property may be overridden',
      'defaults: &base {1000000: a}\nmetadata: {<<: *base, "1000000": b}',
      20,
    ],
    [
      'merged property overridden twice',
      'defaults: &base {1000000: a}\nmetadata: {<<: *base, "1000000": b, 1e6: c}',
      null,
    ],
    ['typed array key', 'metadata: {!!binary YQ==: a, "97": b}', null],
    ['typed array key differs from text', 'metadata: {!!binary YQ==: a, "a": b}', 20],
    ['array key', 'metadata: { [1, 2]: a, "1,2": b}', null],
    ['object key', 'metadata: { {a: 1}: first, "[object Object]": second}', null],
    ['binary count', 'queryCount: !!binary NTA=', null],
    ['binary mapping rejected', 'redisUrl: !!binary {}', null],
    ['binary sequence rejected', 'redisUrl: !!binary [YQ==]', null],
    ['malformed binary', 'redisUrl: !!binary "!AA="', null],
    ['binary not string', 'redisUrl: !!binary cmVkaXM6Ly9maWxlLzA=', 20],
    ['binary via alias', 'blob: &b !!binary cmVkaXM6Ly9maWxlLzA=\nredisUrl: *b', 20],
    ['binary in merge', 'base: &b {redisUrl: !!binary cmVkaXM6Ly9maWxlLzA=}\n<<: *b', 20],
    ['explicit string of base64 text', 'redisUrl: !!str cmVkaXM6Ly9maWxlLzA=', 20],
  ];
  await compare(
    t,
    cases.map(([name, yaml, want]) => ({
      name,
      yaml,
      check: (v) => {
        assert.equal(v?.queryCount ?? null, want, name);
        if (name.startsWith('binary ') && want !== null) assert.equal(v?.redisUrl, undefined, name);
        if (name.startsWith('explicit string')) assert.equal(v?.redisUrl, 'cmVkaXM6Ly9maWxlLzA=');
      },
    })),
    { REDIS_URL: 'redis://ignored.invalid' },
  );
});
