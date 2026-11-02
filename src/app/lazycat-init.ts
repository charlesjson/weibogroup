import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { chown, link, mkdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from 'pg';
import { superviseChild } from '../services/child-supervisor.js';

const services = new Set(['viewer', 'collector', 'matcher', 'telegram-worker', 'discord-worker']);

async function publishJson(path: string, value: unknown): Promise<void> {
  const temporary = `${path}.${randomBytes(8).toString('hex')}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  try {
    // A hard link publishes a complete file without overwriting another
    // service's settings or an imported configuration.
    await link(temporary, path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  } finally {
    await unlink(temporary);
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

async function main(): Promise<void> {
  const service = process.argv[2];
  if (!services.has(service)) throw new Error('Specify a supported LazyCat service');

  for (const directory of ['config', 'data', 'profiles', `logs/${service}`]) {
    const path = join('/app', directory);
    await mkdir(path, { recursive: true });
    if (process.getuid?.() === 0) await chown(path, 1000, 1000);
  }
  // LazyCat creates bind roots as root. Initialize only these roots, then run
  // the entire supervisor and application as the unprivileged node user.
  if (process.getuid?.() === 0) {
    process.setgid!(1000);
    process.setuid!(1000);
  }

  const settingsPath = '/app/config/settings.json';
  await publishJson(settingsPath, {
    chatUrl: 'https://api.weibo.com/chat#/chat',
    captureDir: '/app/data/captures',
    pollIntervalMs: 15000,
    contactSyncIntervalMs: 900000,
    realtimeEnabled: true,
    historyScrollPages: 30,
    queryCount: 20,
    headless: true,
    chromiumArgs: ['--no-sandbox', '--disable-dev-shm-usage'],
    registrationEnabled: true,
    timezone: 'Asia/Shanghai',
    llm: {
      protocol: 'responses',
      requestTimeoutMs: 60000,
      maxResponseBytes: 2097152,
      maxMessages: 2000,
      maxInputCharacters: 1050000,
      maxOutputTokens: 384000,
      requestsPerWindow: 10,
      rateLimitWindowSeconds: 60,
      maxConcurrentRequests: 2,
      maxQueuedJobsPerUser: 8,
    },
  });

  let stopping = false;
  const controller = new AbortController();
  const stop = (signal: NodeJS.Signals): void => {
    stopping = true;
    controller.abort(signal);
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));

  const migrationMode = process.env.WEIBOGROUP_MIGRATION_MODE !== 'false';
  const marker = service === 'viewer' ? '/app/data/.viewer-ready' : '/app/data/.workers-ready';
  if (migrationMode && !(await exists(marker))) {
    console.log(`[${service}] Waiting for validated data migration`);
    const waitingServer = service === 'viewer' ? createServer((request, response) => {
      if (request.url === '/health/ready') {
        response.writeHead(503, { 'content-type': 'application/json' });
        response.end('{"ok":false,"migrationPending":true}');
        return;
      }
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      response.end('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>WeiboGroup</title><body><h1>WeiboGroup 已安装</h1><p>正在等待导入已有数据，导入完成后即可使用。</p></body></html>');
    }).listen(8787, '0.0.0.0') : undefined;
    while (!stopping && !(await exists(marker))) await delay(1000);
    await new Promise<void>((resolve) => waitingServer ? waitingServer.close(() => resolve()) : resolve());
  }
  if (stopping) return;

  const settings: Record<string, unknown> = JSON.parse(await readFile(settingsPath, 'utf8'));
  const savedEnvironment: Record<string, string> = await exists('/app/config/runtime-env.json')
    ? JSON.parse(await readFile('/app/config/runtime-env.json', 'utf8')) : {};
  const importedEnvironment = Object.fromEntries(Object.entries(savedEnvironment).filter(([key, value]) =>
    /^(LLM_|EMBEDDING_|SEMANTIC_SEARCH_ENABLED$|REGISTRATION_ENABLED$)/.test(key) && typeof value === 'string'));
  const password = process.env.PGPASSWORD;
  if (!password) throw new Error('Missing runtime database password');
  const config = {
    ...settings,
    llm: { protocol: 'responses', ...(settings.llm as Record<string, unknown> | undefined) },
    // Imported infrastructure endpoints and executable paths belong to the
    // old deployment. Preserve user options while rebinding these fields.
    databaseUrl: `postgresql://postgres:${encodeURIComponent(password)}@${process.env.PGHOST || 'postgres'}:5432/weibogroup`,
    redisUrl: process.env.REDIS_URL || 'redis://redis:6379',
    profilesRootDir: '/app/profiles',
    profileDir: '/app/profiles/legacy',
    captureDir: '/app/data/captures',
    webPort: 8787,
    headless: true,
    executablePath: '/usr/bin/google-chrome-stable',
    chromiumArgs: ['--no-sandbox', '--disable-dev-shm-usage'],
    publicBaseUrl: process.env.WEIBOGROUP_PUBLIC_BASE_URL || settings.publicBaseUrl,
  };
  const runtimePath = `/app/config/runtime-${service}.json`;
  await writeFile(runtimePath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  let databaseReady = false;
  while (!stopping && !databaseReady) {
    const probe = new Client({ connectionString: config.databaseUrl, connectionTimeoutMillis: 2000 });
    probe.on('error', () => undefined);
    try {
      await probe.connect();
      await probe.query('SELECT 1');
      databaseReady = true;
    } catch {
      await delay(2000);
    } finally {
      await probe.end().catch(() => undefined);
    }
  }
  if (stopping) return;
  await superviseChild({
    signal: controller.signal,
    launch: () => spawn(process.execPath, [`/app/dist/app/${service}.js`], {
      stdio: 'inherit',
      env: { ...process.env, ...importedEnvironment, WEIBO_CHAT_CONFIG: runtimePath, SERVICE_NAME: service, LOG_DIR: `/app/logs/${service}` },
    }),
    onRestart: (delayMs) => console.error(`[${service}] Application exited unexpectedly; restarting in ${delayMs}ms`),
  });
}

main().catch(() => {
  // Runtime configuration can contain credentials; never log its contents.
  console.error('LazyCat initialization failed; check service, mounts, settings.json, and database environment');
  process.exitCode = 1;
});
