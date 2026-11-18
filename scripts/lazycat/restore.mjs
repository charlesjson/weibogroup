#!/usr/bin/env node
// Restore an empty database, or verify a pending restore before resuming files.
// Never overwrite a database with --clean.
import { execFileSync, spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { resolve, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { parseArgs } from 'node:util';
import { createGzip } from 'node:zlib';

const { values } = parseArgs({
  options: {
    backup: { type: 'string' },
    postgres: { type: 'string' },
    app: { type: 'string' },
    ssh: { type: 'string' },
    lzc: { type: 'boolean', default: false },
    'verify-existing-database': { type: 'boolean', default: false },
  },
});
if (!values.backup || !values.postgres)
  throw new Error(
    'Use --backup <directory> --postgres <exact-target-container> [--app <viewer-container>] [--lzc | --ssh <host>] [--verify-existing-database]',
  );
if (values.lzc && values.ssh) throw new Error('Choose either --lzc or --ssh');
const backup = resolve(values.backup);
const validContainer = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;
for (const id of [values.postgres, values.app].filter(Boolean))
  if (!validContainer.test(id)) throw new Error('Invalid container name');
if (values.ssh && !/^[a-zA-Z0-9][a-zA-Z0-9@_.-]*$/.test(values.ssh))
  throw new Error('Invalid SSH destination');
const shellQuote = (argument) => `'${argument.replaceAll("'", "'\\''")}'`;
function command(args) {
  if (values.lzc) return ['lzc-cli', ['docker', '--', ...args]];
  return values.ssh
    ? ['ssh', ['-T', values.ssh, ['docker', ...args].map(shellQuote).join(' ')]]
    : ['docker', args];
}
function run(...args) {
  const [program, argv] = command(args);
  return execFileSync(program, argv, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }).trim();
}
function sql(query) {
  return run(
    'exec',
    values.postgres,
    'psql',
    '-X',
    '-U',
    'postgres',
    '-d',
    'weibogroup',
    '-v',
    'ON_ERROR_STOP=1',
    '-At',
    '-c',
    query,
  );
}
const quoteIdentifier = (name) => `"${name.replaceAll('"', '""')}"`;
const quoteLiteral = (value) => `'${value.replaceAll("'", "''")}'`;
async function importStream(name, args, compress = false) {
  const path = join(backup, name);
  const total = (await stat(path)).size;
  console.log(`Transferring ${name} (${(total / 1048576).toFixed(1)} MiB)`);
  const [program, argv] = command(args);
  const child = spawn(program, argv, { stdio: ['pipe', 'inherit', 'inherit'] });
  const completed = new Promise((accept, reject) => {
    child.once('error', reject);
    child.once('close', (code) => (code === 0 ? accept() : reject(new Error(`Import failed (${code})`))));
  });
  try {
    let transferred = 0;
    let lastReport = Date.now();
    const input = createReadStream(path);
    input.on('data', (chunk) => {
      transferred += chunk.length;
      if (Date.now() - lastReport >= 30000) {
        console.log(`${name}: ${(transferred / 1048576).toFixed(1)} / ${(total / 1048576).toFixed(1)} MiB`);
        lastReport = Date.now();
      }
    });
    await Promise.all([
      pipeline(input, ...(compress ? [createGzip({ level: 1 })] : []), child.stdin),
      completed,
    ]);
    console.log(`Transferred ${name}`);
  } catch (error) {
    child.kill('SIGTERM');
    throw error;
  }
}
async function main() {
  const metadata = JSON.parse(await readFile(join(backup, 'snapshot.json'), 'utf8'));
  if (metadata.format !== 1 || metadata.database !== 'weibogroup')
    throw new Error('Unexpected backup format/database');
  if (values.app && !metadata.cutoverReady)
    throw new Error('App migration requires an offline final-cutover backup');
  for (const [name, expected] of Object.entries(metadata.sha256)) {
    if (!/^[a-zA-Z0-9_-]+\.(dump|json|tar)$/.test(name)) throw new Error('Invalid backup member');
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(join(backup, name))) hash.update(chunk);
    if (hash.digest('hex') !== expected) throw new Error(`Checksum mismatch: ${name}`);
  }
  if (!metadata.sha256['database.dump']) throw new Error('Missing database checksum');
  const targetTableCount = sql(
    "SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE c.relkind IN ('r','p') AND n.nspname NOT LIKE 'pg_%' AND n.nspname <> 'information_schema'",
  );
  if (targetTableCount !== '0' && !values['verify-existing-database']) {
    throw new Error('Target database is not empty; choose a new empty target instead of overwriting data');
  }
  if (values['verify-existing-database'] && !values.app)
    throw new Error('Resuming requires a gated target app container');
  if (values['verify-existing-database'] && Number(targetTableCount) !== metadata.tables.length) {
    throw new Error('Existing database table count differs from this snapshot');
  }
  if (values.app) {
    const appEnvironment = JSON.parse(run('inspect', values.app))[0].Config.Env;
    if (!appEnvironment.includes('WEIBOGROUP_MIGRATION_MODE=true'))
      throw new Error('Target application must wait in migration mode');
    if (
      run(
        'exec',
        values.app,
        'sh',
        '-c',
        'test ! -e /app/data/.viewer-ready && test ! -e /app/data/.workers-ready && echo waiting',
      ) !== 'waiting'
    ) {
      throw new Error('Target application has already been activated');
    }
    for (const name of ['data.tar', 'profiles.tar', 'settings.json', 'runtime-env.json']) {
      if (!metadata.sha256[name]) throw new Error(`Incomplete final backup: ${name}`);
    }
  }
  if (!values['verify-existing-database']) {
    console.log('Restoring into the empty target database in one transaction.');
    await importStream('database.dump', [
      'exec',
      '-i',
      values.postgres,
      'pg_restore',
      '-U',
      'postgres',
      '-d',
      'weibogroup',
      '--exit-on-error',
      '--single-transaction',
      '--no-owner',
      '--no-acl',
    ]);
  } else
    console.log('Checking the already restored database against every snapshot table before resuming files.');
  for (const table of metadata.tables) {
    const count = sql(
      `SELECT count(*)::text FROM ${quoteIdentifier(table.schema)}.${quoteIdentifier(table.name)}`,
    );
    if (count !== table.count)
      throw new Error(`Restored row count differs for ${table.schema}.${table.name}`);
  }
  for (const extension of metadata.extensions) {
    const version = sql(
      `SELECT extversion FROM pg_extension WHERE extname=${quoteLiteral(extension.extname)}`,
    );
    if (version !== extension.extversion) throw new Error(`Extension version differs: ${extension.extname}`);
  }
  console.log(`Verified exact row counts for ${metadata.tables.length} tables and all extension versions.`);
  if (values.app) {
    // Archives originate from docker cp; inspect them before extracting so a
    // corrupted/replaced backup cannot traverse outside the persistent roots.
    for (const name of ['data.tar', 'profiles.tar']) {
      const members = execFileSync('tar', ['-tf', join(backup, name)], {
        encoding: 'utf8',
        maxBuffer: 128 * 1024 * 1024,
      });
      for (const member of members.split('\n').filter(Boolean)) {
        if (member.startsWith('/') || member.split('/').includes('..'))
          throw new Error(`Unsafe archive: ${name}`);
      }
    }
    for (const [name, directory] of [
      ['data.tar', '/app/data'],
      ['profiles.tar', '/app/profiles'],
    ]) {
      await importStream(
        name,
        [
          'exec',
          '-i',
          '-u',
          '0',
          values.app,
          'tar',
          '-xzf',
          '-',
          '-C',
          directory,
          '--no-same-owner',
          '--exclude=Singleton*',
          '--exclude=*/Singleton*',
          '--exclude=DevToolsActivePort',
          '--exclude=*/DevToolsActivePort',
          '--exclude=.viewer-ready',
          '--exclude=.workers-ready',
        ],
        true,
      );
    }
    for (const name of ['settings.json', 'runtime-env.json']) {
      await importStream(name, [
        'exec',
        '-i',
        '-u',
        '0',
        values.app,
        'sh',
        '-c',
        `umask 077; cat > /app/config/${name}`,
      ]);
    }
    run(
      'exec',
      '-u',
      '0',
      values.app,
      'chown',
      '-R',
      '1000:1000',
      '/app/config',
      '/app/data',
      '/app/profiles',
    );
    run('exec', '-u', '1000', values.app, 'touch', '/app/data/.viewer-ready');
    console.log('Viewer released for review. Collectors and notification workers remain paused.');
    console.log(
      'Only create /app/data/.workers-ready after verifying the viewer and keeping the source services stopped.',
    );
  }
}
main().catch((error) => {
  console.error(`Restore stopped: ${error.message}`);
  console.error(
    'This command did not activate business workers. Keep the backup and inspect the target before proceeding.',
  );
  process.exitCode = 1;
});
