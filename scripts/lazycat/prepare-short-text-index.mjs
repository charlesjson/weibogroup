#!/usr/bin/env node
// Prebuild the additive search index without blocking live ingestion writes.
// Startup migration then uses CREATE INDEX IF NOT EXISTS and records its hash.
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';
const root = fileURLToPath(new URL('../../', import.meta.url));
const metadata = yaml.load(await readFile(resolve(root, 'package.yml'), 'utf8'));
const prefix = metadata.package.replace(/[^a-z0-9]/g, '');
const names = execFileSync('lzc-cli', ['docker', '--', 'ps', '--format', '{{.Names}}'], {
  cwd: root,
  encoding: 'utf8',
})
  .trim()
  .split('\n');
const matches = names.filter((name) => name === `${prefix}-postgres-1`);
if (matches.length !== 1)
  throw Error('Expected exactly one running PostgreSQL container for this application');
const migration = await readFile(resolve(root, 'drizzle-pg/0077_short_text_search.sql'), 'utf8');
const online = migration.replace('CREATE INDEX IF NOT EXISTS', 'CREATE INDEX CONCURRENTLY IF NOT EXISTS');
const sql = `SET lock_timeout='5s';\nSET statement_timeout='10min';\n${online}\nANALYZE messages;\n`;
execFileSync(
  'lzc-cli',
  [
    'docker',
    '--',
    'exec',
    '-i',
    matches[0],
    'psql',
    '-X',
    '-v',
    'ON_ERROR_STOP=1',
    '-U',
    'postgres',
    '-d',
    'weibogroup',
    '-f',
    '-',
  ],
  { cwd: root, input: sql, stdio: ['pipe', 'inherit', 'inherit'], maxBuffer: 1024 * 1024 },
);
console.log('Prepared short-text GIN index concurrently; archived rows were not rewritten.');
