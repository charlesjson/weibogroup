import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { reference, sandbox } from './support';

test('released Intl and static Go convert transition boundaries in separate roots without system zoneinfo', async (t) => {
  const dir = sandbox(t, 'pr2-zone-root-'),
    release = reference(dir, '4562a69811a357ccfaeed47022d85ceba522f381');
  const old = join(dir, 'node-root'),
    go = join(dir, 'go-root');
  mkdirSync(old);
  mkdirSync(go);
  // Copy only the interpreter and its linked libraries, including the reference
  // ICU shared data. Neither root has /usr/share/zoneinfo, GOROOT or TZ files.
  copyFileSync(process.execPath, join(old, 'node'));
  const libs = execFileSync('ldd', [process.execPath], { encoding: 'utf8' }).matchAll(/(\/[^\s]+) \(0x/g);
  for (const [_, lib] of libs) {
    const dest = join(old, lib);
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(lib, dest);
  }
  const loader = execFileSync('readelf', ['-l', process.execPath], {
    encoding: 'utf8',
    env: { ...process.env, LC_ALL: 'C' },
  }).match(/Requesting program interpreter: ([^\]]+)/)?.[1];
  if (loader) {
    const dest = join(old, loader);
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(loader, dest);
  }
  const input = join(release, 'oracle.cjs');
  writeFileSync(
    input,
    `const {loadConfig}=require('./src/config.ts'),fs=require('node:fs');
 for(const {Path,Epochs} of JSON.parse(fs.readFileSync(0,'utf8'))){
  let cfg;try{cfg=loadConfig(Path)}catch{console.log('null');continue}
  const f=new Intl.DateTimeFormat('sv-SE',{timeZone:cfg.timezone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23',timeZoneName:'longOffset'});
  const values=Epochs.map(t=>{const p=Object.fromEntries(f.formatToParts(t*1000).map(x=>[x.type,x.value]));
    const offset=p.timeZoneName.replace('−','-').match(/^GMT(?:([+-])(\\d\\d):(\\d\\d)(?::(\\d\\d))?)?$/);
    if(!offset)throw Error(p.timeZoneName);
    return [p.year+'-'+p.month+'-'+p.day+' '+p.hour+':'+p.minute+':'+p.second,(offset[1]==='-'?-1:1)*(Number(offset[2]||0)*3600+Number(offset[3]||0)*60+Number(offset[4]||0))]});
  console.log(JSON.stringify([cfg.timezone,f.resolvedOptions().timeZone,values]));
 }`,
  );
  execFileSync(resolve('node_modules/.bin/esbuild'), [
    input,
    '--bundle',
    '--platform=node',
    '--format=cjs',
    '--log-level=error',
    '--outfile=' + join(old, 'oracle.cjs'),
  ]);
  execFileSync('go', ['build', '-trimpath', '-o', join(go, 'peer'), './contracts/support/archive-peer'], {
    env: { ...process.env, GOFLAGS: '', CGO_ENABLED: '0' },
  });
  const names = [
    'Canada/Pacific',
    'America/Vancouver',
    'PST',
    'America/Los_Angeles',
    'America/Coyhaique',
    'America/Santiago',
    'America/Asuncion',
    'Asia/Almaty',
    'CST',
    'SystemV/CST6CDT',
    '−05:30',
    '-05:30',
    'cSt',
    'CſT',
    'ＣＳＴ',
    '＋05:00',
  ];
  for (const name of Intl.supportedValuesOf('timeZone')) if (!names.includes(name)) names.push(name);
  const instants = [
    '2026-12-03T07:30:00Z',
    '2026-11-01T08:59:59Z',
    '2026-11-01T09:00:00Z',
    '2026-03-08T09:59:59Z',
    '2026-03-08T10:00:00Z',
    '2025-04-06T02:59:59Z',
    '2025-04-06T03:00:00Z',
    '2025-03-23T03:00:00Z',
    '2024-02-29T17:59:59Z',
    '2024-02-29T18:00:00Z',
    '1974-02-01T00:00:00Z',
    '2024-03-20T00:00:00Z',
  ];
  const Epochs = instants.map((s) => Date.parse(s) / 1000);
  const cases = names.map((timezone, i) => {
    const file = 'zone-' + i + '.json';
    for (const root of [old, go])
      writeFileSync(join(root, file), JSON.stringify({ timezone, llm: { protocol: 'responses' } }));
    return { Path: '/' + file, Epochs };
  });
  function run(root: string, ...cmd: string[]) {
    const text = execFileSync('unshare', ['--user', '--map-root-user', 'chroot', root, ...cmd], {
      input: JSON.stringify(cases),
      encoding: 'utf8',
      env: { PATH: process.env.PATH, TZ: 'UTC', ZONEINFO: '/absent' },
    });
    return text
      .trimEnd()
      .split('\n')
      .map((s) => JSON.parse(s));
  }
  const ts = run(old, '/node', '/oracle.cjs'),
    candidate = run(go, '/peer', 'times');
  for (const [i, name] of names.entries()) assert.deepEqual(candidate[i], ts[i], name);
  for (const i of [0, 1]) {
    assert.deepEqual(ts[i][2][0], ['2026-12-02 23:30:00', -28800]);
    assert.deepEqual(ts[i][2].slice(1, 5), [
      ['2026-11-01 01:59:59', -25200],
      ['2026-11-01 01:00:00', -28800],
      ['2026-03-08 01:59:59', -28800],
      ['2026-03-08 03:00:00', -25200],
    ]);
  }
  assert.deepEqual(ts[names.indexOf('America/Coyhaique')][2].slice(5, 7), [
    ['2025-04-05 23:59:59', -10800],
    ['2025-04-06 00:00:00', -10800],
  ]);
  assert.deepEqual(ts[names.indexOf('America/Santiago')][2].slice(5, 7), [
    ['2025-04-05 23:59:59', -10800],
    ['2025-04-05 23:00:00', -14400],
  ]);
  assert.deepEqual(ts[names.indexOf('Asia/Almaty')][2].slice(8, 10), [
    ['2024-02-29 23:59:59', 21600],
    ['2024-02-29 23:00:00', 18000],
  ]);
  assert.equal(candidate[names.indexOf('CſT')], null);
  assert.deepEqual(candidate[names.indexOf('−05:30')].slice(1), ts[names.indexOf('-05:30')].slice(1));
  t.diagnostic(names.length + ' identifiers, ' + instants.length + ' UTC instants, two minimal roots');
});
