import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync, spawn } from 'node:child_process';
import { writeFileSync, readFileSync, mkdirSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { Pool } from 'pg';
import { once } from 'node:events';
async function dockerText(args: string[]) {
  const child = spawn('docker', args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let text = '';
  child.stdout.on('data', (c) => (text += c));
  child.stderr.on('data', () => {});
  const [code] = await once(child, 'close');
  assert.equal(code, 0);
  return text;
}
import { until } from '../../pr2/support';
import { redisGate } from '../../pr3c/redis-gate';
import { mediaFixture } from './retirement-media';
import { handback, inspect, noLegacy, https, record } from './retirement-fixture';

import { freePort } from '../../pr3a/process';
test('concurrent native recovery with one shared media generation', { timeout: 220000 }, async (t) => {
  const f = await mediaFixture(t),
    { ctx, raw, pg, master } = f;
  const gate = await redisGate(f.redisURL);
  const processes = new Set<any>();
  const start = async (label: string) => {
    const config = join(ctx.dir, label + '.json'),
      port = await freePort();
    writeFileSync(
      config,
      JSON.stringify({
        ...f.cfg,
        databaseUrl:
          'postgres://postgres:postgres@' + ctx.run(f.native, 'port', 'postgres', '5432') + '/weibogroup',
        redisUrl: gate.url,
        redisConnectTimeoutMs: 10000,
        webPort: port,
      }),
    );
    const p = spawn(
      ctx.fixture.binary,
      [
        '-host',
        '127.0.0.1',
        '-groups',
        'identity,account-management,media',
        '-config',
        config,
        '-docs',
        join(process.cwd(), 'dist/viewer-docs'),
        '-public',
        join(process.cwd(), 'public'),
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stderr = '';
    p.stderr.on('data', (c) => (stderr += c));
    const done = once(p, 'close');
    processes.add(p);
    return { p, done, port, msg: () => stderr };
  };
  try {
    await f.arun(f.native, 'stop', '--timeout', '-1', 'nginx', 'viewer');
    gate.arm(
      (parts) =>
        parts[0]?.toString().toUpperCase() === 'EVAL' && parts[1]?.toString().includes("ARGV[2]=='first'"),
    );
    const leader = await start('leader');
    await until(() => gate.held, 'first native writer initializing');
    const second = await start('peer');
    await Promise.race([second.done, new Promise((r) => setTimeout(r, 600))]);
    const during = second.p.exitCode;
    await gate.release();
    await until(() => leader.msg().includes('viewer listening'), 'leader ready');
    assert.equal(during, null, 'peer must wait for native initialization rather than exit');
    let restarted = second;
    await until(() => restarted.msg().includes('viewer listening'), 'peer ready');
    const get = async (port: number) =>
      (await fetch('http://127.0.0.1:' + port + '/api/auth/me', { headers: f.h })).status;
    const peerFailure = second.msg().includes('media handoff is in progress');
    assert.equal(peerFailure, false);
    assert.equal(await get(leader.port), 200);
    assert.equal(await get(second.port), 200);
    assert.ok((await raw.get(master))?.startsWith('native:'));
    t.diagnostic(
      JSON.stringify({
        peerExitWhileInitializing: during,
        peerReportedHandoff: peerFailure,
        leaderHTTP: await get(leader.port),
        peerHTTPAfterRetry: await get(restarted.port),
        nativeGeneration: (await raw.get(master))?.startsWith('native:'),
        retirementInProgress: !!(await raw.get(master + ':retirement')),
      }),
    );
    await f.relay.release();
  } finally {
    for (const p of processes) if (p.exitCode === null) p.kill('SIGTERM');
    await gate.close();
  }
});
