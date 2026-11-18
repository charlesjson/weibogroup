#!/usr/bin/env node
// Rehearse migration gates and compiled viewer startup on an internal network.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const image = process.argv[2];
const database = process.argv[3];
const nativeImages = {
  'analysis-worker': process.argv[6] || 'weibogroup-analysis-lpk:local',
  matcher: process.argv[4] || 'weibogroup-matcher-lpk:local',
  'telegram-worker': process.argv[5] || 'weibogroup-telegram-lpk:local',
};
if (!image || !database) throw new Error('Specify runtime image and restored rehearsal PostgreSQL container');
if (!database.startsWith('weibogroup-lpk-rehearsal-'))
  throw new Error('Use an isolated rehearsal database container');
const suffix = `${process.pid}`;
const network = `weibogroup-lpk-smoke-${suffix}`;
const names = { viewer: `${network}-viewer`, collector: `${network}-collector`, redis: `${network}-redis` };
const freshPostgres = `${network}-postgres`;
const docker = (...args) =>
  execFileSync('docker', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 4 * 1024 * 1024,
  }).trim();
const baselineCount = docker(
  'exec',
  database,
  'psql',
  '-X',
  '-U',
  'postgres',
  '-d',
  'weibogroup',
  '-At',
  '-c',
  'SELECT count(*) FROM messages',
);
const baselineIdentities = docker(
  'exec',
  database,
  'psql',
  '-X',
  '-U',
  'postgres',
  '-d',
  'weibogroup',
  '-At',
  '-c',
  'SELECT count(*) FROM external_identities',
);
const root = await mkdtemp(join(tmpdir(), 'weibogroup-lpk-smoke-'));
const started = [];
let connected = false;
let createdNetwork = false;

function fetchViewer(path) {
  const program = `fetch(${JSON.stringify(`http://127.0.0.1:8787${path}`)}, {signal:AbortSignal.timeout(2000)}).then(async r=>console.log(JSON.stringify({status:r.status,body:await r.text()}))).catch(()=>process.exit(1))`;
  return JSON.parse(docker('exec', names.viewer, 'node', '-e', program));
}
async function waitViewer(path, expected) {
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    try {
      const response = fetchViewer(path);
      if (response.status === expected) return response;
    } catch {
      /* The compiled initializer is still starting the server. */
    }
    if (docker('inspect', '--format', '{{.State.Running}}', names.viewer) !== 'true') {
      console.error(docker('logs', names.viewer));
      throw new Error('Compiled viewer exited during startup');
    }
    await delay(1000);
  }
  throw new Error(`Viewer did not return ${expected} for ${path}`);
}

try {
  docker('network', 'create', '--internal', network);
  createdNetwork = true;
  docker('network', 'connect', '--alias', 'postgres', network, database);
  connected = true;
  for (const directory of ['config', 'data', 'profiles', 'logs']) await mkdir(join(root, directory));
  docker(
    'run',
    '-d',
    '--name',
    names.redis,
    '--network',
    network,
    '--network-alias',
    'redis',
    'redis:7-alpine',
  );
  started.push(names.redis);
  const argumentsFor = (service) => [
    'run',
    '-d',
    '--name',
    names[service],
    '--network',
    network,
    '-e',
    'PGHOST=postgres',
    '-e',
    'PGPASSWORD=lpk-rehearsal-only',
    '-e',
    'REDIS_URL=redis://redis:6379',
    '-e',
    'WEIBOGROUP_PUBLIC_BASE_URL=https://lpk-test.example.invalid/',
    '-e',
    'WEIBOGROUP_MIGRATION_MODE=true',
    ...['config', 'data', 'profiles', 'logs'].flatMap((directory) => [
      '-v',
      `${join(root, directory)}:/app/${directory}`,
    ]),
    image,
    service,
  ];
  for (const service of ['viewer', 'collector']) {
    docker(...argumentsFor(service));
    started.push(names[service]);
  }
  const pending = await waitViewer('/health/ready', 503);
  assert.equal(JSON.parse(pending.body).migrationPending, true);
  assert.match(fetchViewer('/').body, /正在等待导入已有数据/);
  console.log('PASS: installed app shows migration state and business services wait');
  await writeFile(join(root, 'data/.viewer-ready'), 'validated rehearsal\n');
  const ready = await waitViewer('/health/ready', 200);
  assert.equal(JSON.parse(ready.body).ok, true);
  assert.equal(fetchViewer('/login').status, 200);
  assert.equal(JSON.parse(fetchViewer('/api/auth/status').body).setupRequired, false);
  const count = docker(
    'exec',
    database,
    'psql',
    '-X',
    '-U',
    'postgres',
    '-d',
    'weibogroup',
    '-At',
    '-c',
    'SELECT count(*) FROM messages; SELECT count(*) FROM external_identities;',
  );
  assert.equal(count.split('\n')[0], baselineCount);
  assert.equal(count.split('\n')[1], baselineIdentities);
  assert.equal(docker('inspect', '--format', '{{.State.Running}}', names.collector), 'true');
  assert.match(docker('logs', names.collector), /Waiting for validated data migration/);
  assert.doesNotMatch(docker('logs', names.collector), /collector starting/);
  console.log(
    'PASS: compiled viewer starts, new migration applies, messages remain intact, collector stays gated',
  );

  for (const service of ['viewer', 'collector']) {
    docker('stop', '--time', '35', names[service]);
    docker('rm', names[service]);
    started.splice(started.indexOf(names[service]), 1);
  }
  docker('network', 'disconnect', network, database);
  connected = false;
  docker(
    'run',
    '-d',
    '--name',
    freshPostgres,
    '--network',
    network,
    '--network-alias',
    'postgres',
    '--shm-size',
    '256m',
    '-e',
    'POSTGRES_PASSWORD=lpk-rehearsal-only',
    '-e',
    'POSTGRES_DB=weibogroup',
    'pgvector/pgvector:0.8.5-pg16-bookworm',
  );
  started.push(freshPostgres);
  for (const directory of ['config', 'data', 'profiles', 'logs'])
    await mkdir(join(root, 'fresh', directory), { recursive: true });
  for (const service of [
    'viewer',
    'collector',
    'matcher',
    'analysis-worker',
    'telegram-worker',
    'discord-worker',
  ]) {
    const native = nativeImages[service];
    names[service] ||= `${network}-${service}`;
    docker(
      'run',
      '-d',
      '--name',
      names[service],
      '--network',
      network,
      '-e',
      'PGHOST=postgres',
      '-e',
      'PGPASSWORD=lpk-rehearsal-only',
      '-e',
      'REDIS_URL=redis://redis:6379',
      '-e',
      'WEIBOGROUP_PUBLIC_BASE_URL=https://lpk-test.example.invalid/',
      '-e',
      'WEIBOGROUP_MIGRATION_MODE=false',
      ...(service === 'viewer'
        ? [
            '-e',
            'OIDC_CLIENT_ID=smoke-client',
            '-e',
            'OIDC_CLIENT_SECRET=smoke-secret',
            '-e',
            'OIDC_ISSUER_URI=https://lpk-test.example.invalid/sys/oauth',
          ]
        : []),
      ...['config', 'data', 'profiles', 'logs'].flatMap((directory) => [
        '-v',
        `${join(root, 'fresh', directory)}:/app/${directory}`,
      ]),
      '-e',
      'AI_ANALYSIS_SOCKET=/app/data/analysis-rpc/service.sock',
      ...(native
        ? [
            '-e',
            'WEIBO_CHAT_CONFIG=/app/config/settings.json',
            '-e',
            service === 'analysis-worker'
              ? 'WEIBOGROUP_LAZYCAT_ANALYSIS=1'
              : service === 'matcher'
                ? 'WEIBOGROUP_LAZYCAT_MATCHER=1'
                : 'WEIBOGROUP_LAZYCAT_TELEGRAM=1',
            native,
          ]
        : [image, service]),
    );
    started.push(names[service]);
  }
  await waitViewer('/health/ready', 200);
  const freshStatus = JSON.parse(fetchViewer('/api/auth/status').body);
  assert.equal(freshStatus.setupRequired, true);
  assert.equal(freshStatus.lazycatSsoEnabled, true);
  assert.equal(freshStatus.lazycatSetupRequired, true);
  await delay(2000);
  for (const service of [
    'viewer',
    'collector',
    'matcher',
    'analysis-worker',
    'telegram-worker',
    'discord-worker',
  ]) {
    if (docker('inspect', '--format', '{{.State.Running}}', names[service]) !== 'true') {
      console.error(docker('logs', names[service]));
      throw new Error(`${service} failed on a fresh database`);
    }
  }
  console.log('PASS: all six services start on a fresh database with OAuth administrator setup');
} finally {
  for (const name of started.reverse()) {
    try {
      docker('stop', '--time', '35', name);
    } catch {
      /* Cleanup continues. */
    }
    try {
      docker('rm', name);
    } catch {
      /* Cleanup continues. */
    }
  }
  if (connected) docker('network', 'disconnect', network, database);
  if (createdNetwork) docker('network', 'rm', network);
  await rm(root, { recursive: true, force: true });
}
