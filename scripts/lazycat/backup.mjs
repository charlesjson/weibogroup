#!/usr/bin/env node
// Export the exact Compose project's database, never the first postgres found.
import { execFileSync, spawn } from 'node:child_process';
import { createReadStream, createWriteStream } from 'node:fs';
import { chmod, mkdir, rename, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pipeline } from 'node:stream/promises';
import { parseArgs } from 'node:util';
import pg from 'pg';
import yaml from 'js-yaml';

const project = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const { values } = parseArgs({
  options: {
    output: { type: 'string' },
    'include-files': { type: 'boolean', default: false },
    quiesce: { type: 'boolean', default: false },
  },
});
process.umask(0o077);
const docker = (...args) =>
  execFileSync('docker', args, { cwd: project, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }).trim();
const composeId = (service) => {
  const ids = docker('compose', 'ps', '--all', '--quiet', service).split(/\s+/).filter(Boolean);
  if (ids.length !== 1) throw new Error(`Expected one Compose ${service} container`);
  return ids[0];
};
const environment = (container) =>
  Object.fromEntries(
    JSON.parse(docker('inspect', container))[0].Config.Env.map((entry) => {
      const split = entry.indexOf('=');
      return [entry.slice(0, split), entry.slice(split + 1)];
    }),
  );
const quoteIdentifier = (name) => `"${name.replaceAll('"', '""')}"`;

async function exportStream(container, args, destination) {
  const temporary = `${destination}.partial`;
  const child = spawn('docker', ['exec', container, ...args], {
    cwd: project,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const completed = new Promise((accept, reject) => {
    child.once('error', reject);
    child.once('close', (code) => (code === 0 ? accept() : reject(new Error(`Export failed (${code})`))));
  });
  try {
    await Promise.all([
      pipeline(child.stdout, createWriteStream(temporary, { flags: 'wx', mode: 0o600 })),
      completed,
    ]);
    await rename(temporary, destination);
  } catch (error) {
    child.kill('SIGTERM');
    throw error;
  }
}

async function sha256(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

async function main() {
  const postgres = composeId('postgres');
  const viewer = composeId('viewer');
  const collector = composeId('collector');
  const pgEnv = environment(postgres);
  const viewerEnv = environment(viewer);
  const configPath = viewerEnv.WEIBO_CHAT_CONFIG || '/app/config/config.yaml';
  const rawConfig = docker('exec', viewer, 'cat', configPath);
  const settings = configPath.endsWith('.json') ? JSON.parse(rawConfig) : yaml.load(rawConfig);
  if (!settings || typeof settings !== 'object' || Array.isArray(settings))
    throw new Error('Invalid source configuration');

  const output = resolve(
    values.output || join(project, 'backups/lazycat', new Date().toISOString().replaceAll(/[:.]/g, '-')),
  );
  await mkdir(dirname(output), { recursive: true });
  await mkdir(output, { mode: 0o700 }); // Refuse to overwrite any existing backup.
  const pgPort = docker('compose', 'port', 'postgres', '5432').split('\n')[0];
  const port = Number(pgPort.slice(pgPort.lastIndexOf(':') + 1));
  if (!port) throw new Error('Source PostgreSQL must have a loopback published port');

  if (values.quiesce) {
    console.log('Stopping the five source business services for final cutover; they will remain stopped.');
    docker(
      'compose',
      'stop',
      '--timeout',
      '35',
      'viewer',
      'collector',
      'matcher',
      'analysis-worker',
      'telegram-worker',
      'discord-worker',
    );
  }

  const client = new pg.Client({
    host: '127.0.0.1',
    port,
    user: pgEnv.POSTGRES_USER || 'postgres',
    password: pgEnv.POSTGRES_PASSWORD,
    database: pgEnv.POSTGRES_DB || 'weibogroup',
    connectionTimeoutMillis: 10000,
  });
  await client.connect();
  const files = ['database.dump', 'settings.json', 'runtime-env.json'];
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    // The production container has a small /dev/shm. Sequential counting
    // avoids allocating large parallel-worker shared-memory segments.
    await client.query('SET LOCAL max_parallel_workers_per_gather = 0');
    const snapshot = (await client.query('SELECT pg_export_snapshot() AS id')).rows[0].id;
    const tables = (
      await client.query(`SELECT n.nspname AS schema, c.relname AS name
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE c.relkind IN ('r','p') AND n.nspname NOT LIKE 'pg_%'
        AND n.nspname NOT LIKE 'test_%'
        AND n.nspname <> 'information_schema' ORDER BY 1,2`)
    ).rows;
    const metadata = {
      format: 1,
      createdAt: new Date().toISOString(),
      cutoverReady: values.quiesce && values['include-files'],
      database: pgEnv.POSTGRES_DB || 'weibogroup',
      snapshot,
      postgresVersion: (await client.query('SHOW server_version')).rows[0].server_version,
      extensions: (await client.query('SELECT extname,extversion FROM pg_extension ORDER BY extname')).rows,
      tables: [],
      profiles: (await client.query('SELECT profile_dir FROM public.accounts ORDER BY profile_dir')).rows,
    };
    console.log('Exporting PostgreSQL with a shared, read-only snapshot.');
    // pg_dump and every count use the same snapshot, even while the live
    // source continues collecting new messages.
    await exportStream(
      postgres,
      [
        'pg_dump',
        '-U',
        client.user,
        '-d',
        client.database,
        '--format=custom',
        '--no-owner',
        '--no-acl',
        '--exclude-schema=test_*',
        `--snapshot=${snapshot}`,
      ],
      join(output, 'database.dump'),
    );
    for (const table of tables) {
      const result = await client.query(
        `SELECT count(*)::text AS count FROM ${quoteIdentifier(table.schema)}.${quoteIdentifier(table.name)}`,
      );
      metadata.tables.push({ ...table, count: result.rows[0].count });
    }
    await client.query('COMMIT');

    // Rebind infrastructure on the target; keep all user/service settings.
    for (const key of [
      'databaseUrl',
      'redisUrl',
      'publicBaseUrl',
      'executablePath',
      'profilesRootDir',
      'profileDir',
    ])
      delete settings[key];
    await writeFile(join(output, 'settings.json'), `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
    const runtimeEnv = Object.fromEntries(
      Object.entries(viewerEnv).filter(([key]) =>
        /^(LLM_|EMBEDDING_|SEMANTIC_SEARCH_ENABLED$|REGISTRATION_ENABLED$)/.test(key),
      ),
    );
    await writeFile(join(output, 'runtime-env.json'), `${JSON.stringify(runtimeEnv, null, 2)}\n`, {
      mode: 0o600,
    });

    if (values['include-files']) {
      if (!values.quiesce)
        console.log('Online filesystem copy is for rehearsal only; final cutover requires --quiesce.');
      // docker cp works for stopped containers and named volumes alike.
      for (const [name, container, path] of [
        ['data.tar', viewer, '/app/data/.'],
        ['profiles.tar', collector, '/app/profiles/.'],
      ]) {
        const temporary = join(output, `${name}.partial`);
        const child = spawn('docker', ['cp', `${container}:${path}`, '-'], {
          cwd: project,
          stdio: ['ignore', 'pipe', 'inherit'],
        });
        const done = new Promise((accept, reject) => {
          child.once('error', reject);
          child.once('close', (code) =>
            code === 0 ? accept() : reject(new Error(`Filesystem export failed (${code})`)),
          );
        });
        await Promise.all([
          pipeline(child.stdout, createWriteStream(temporary, { flags: 'wx', mode: 0o600 })),
          done,
        ]);
        await rename(temporary, join(output, name));
        files.push(name);
      }
    }
    // Metadata is written last; absent metadata means an incomplete backup.
    metadata.sha256 = Object.fromEntries(
      await Promise.all(files.map(async (name) => [name, await sha256(join(output, name))])),
    );
    await writeFile(join(output, 'snapshot.json'), `${JSON.stringify(metadata, null, 2)}\n`, { mode: 0o600 });
    await chmod(output, 0o700);
    console.log(`Backup complete: ${output}`);
    console.log(
      `Exact snapshot messages: ${metadata.tables.find((table) => table.schema === 'public' && table.name === 'messages')?.count}`,
    );
    console.log(`Final-cutover backup: ${metadata.cutoverReady}`);
  } finally {
    await client.end();
  }
}

main().catch((error) => {
  console.error('Backup failed. No completed snapshot.json means the backup must not be imported.');
  console.error(`Failure type: ${error.name}; code: ${error.code || 'none'}`);
  if (error.code === '53200') console.error(error.message);
  if (values.quiesce)
    console.error('Source services remain stopped; use docker compose start to roll back the cutover.');
  process.exitCode = 1;
});
