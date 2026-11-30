import assert from 'node:assert/strict';
import { execFileSync, spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const projectRoot: string = path.resolve('.');
const scriptPath: string = path.join(projectRoot, 'scripts', 'export-latest-schema.sh');
const journalPath: string = path.join(projectRoot, 'drizzle-pg', 'meta', '_journal.json');

test('schema export rebuilds every migration and writes a restorable Drizzle baseline', () => {
  const tempRoot: string = mkdtempSync(path.join(tmpdir(), 'weibogroup-schema-export-'));
  try {
    const fakeBin: string = path.join(tempRoot, 'bin');
    const dockerPath: string = path.join(fakeBin, 'docker');
    const dockerLog: string = path.join(tempRoot, 'docker.log');
    const outputPath: string = path.join(tempRoot, 'schema export.sql');
    mkdirSync(fakeBin, { recursive: true });
    writeFileSync(
      dockerPath,
      `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "$DOCKER_LOG"
if [ "\${1:-}" = "compose" ]; then
  printf '%s\\n' 'fake-postgres'
  exit 0
fi
if [ "\${1:-}" = "inspect" ]; then
  printf '%s\\n' 'true'
  exit 0
fi
if [ "\${1:-}" = "exec" ]; then
  shift
  if [ "\${1:-}" = "-i" ]; then shift; fi
  shift
  case "\${1:-}" in
    psql)
      while IFS= read -r _line; do :; done
      ;;
    pg_dump)
      printf '%s\\n' '-- fake schema dump' 'CREATE TABLE public.accounts (' '    account_id text NOT NULL' ');'
      ;;
    createdb|dropdb)
      ;;
    *)
      printf 'unexpected docker exec command: %s\\n' "\${1:-}" >&2
      exit 1
      ;;
  esac
  exit 0
fi
printf 'unexpected docker command: %s\\n' "$*" >&2
exit 1
`,
    );
    chmodSync(dockerPath, 0o755);

    const stdout: string = execFileSync('bash', [scriptPath, outputPath], {
      cwd: projectRoot,
      env: {
        ...process.env,
        PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
        DOCKER_LOG: dockerLog,
      },
      encoding: 'utf8',
      stdio: 'pipe',
    });

    const journal = JSON.parse(readFileSync(journalPath, 'utf8')) as {
      entries: Array<{ when: number }>;
    };
    const output: string = readFileSync(outputPath, 'utf8');
    assert.match(output, /^\\set ON_ERROR_STOP on\n/);
    assert.match(output, /CREATE TABLE public\.accounts/);
    assert.match(
      output,
      new RegExp(`INSERT INTO public\\.__drizzle_migrations .* ${journal.entries.at(-1)!.when}\\);`),
    );
    assert.match(stdout, /psql -X -v ON_ERROR_STOP=1/);

    const dockerCalls: string[] = readFileSync(dockerLog, 'utf8').trim().split('\n');
    const psqlCalls: string[] = dockerCalls.filter((line) =>
      / exec (?:-i )?fake-postgres psql /.test(` ${line} `),
    );
    assert.equal(psqlCalls.length, journal.entries.length + 1);
    assert.ok(dockerCalls.some((line) => line.includes('createdb -U postgres')));
    assert.ok(dockerCalls.some((line) => line.includes('dropdb -U postgres --if-exists --force')));
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('schema export never drops a database when temporary database creation fails', () => {
  const tempRoot: string = mkdtempSync(path.join(tmpdir(), 'weibogroup-schema-export-failure-'));
  try {
    const fakeBin: string = path.join(tempRoot, 'bin');
    const dockerPath: string = path.join(fakeBin, 'docker');
    const dockerLog: string = path.join(tempRoot, 'docker.log');
    mkdirSync(fakeBin, { recursive: true });
    writeFileSync(
      dockerPath,
      `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "$DOCKER_LOG"
if [ "\${1:-}" = "compose" ]; then printf '%s\\n' 'fake-postgres'; exit 0; fi
if [ "\${1:-}" = "inspect" ]; then printf '%s\\n' 'true'; exit 0; fi
if [ "\${1:-}" = "exec" ] && [ "\${3:-}" = "createdb" ]; then exit 9; fi
exit 0
`,
    );
    chmodSync(dockerPath, 0o755);

    const result: SpawnSyncReturns<string> = spawnSync(
      'bash',
      [scriptPath, path.join(tempRoot, 'schema.sql')],
      {
        cwd: projectRoot,
        env: {
          ...process.env,
          PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
          DOCKER_LOG: dockerLog,
        },
        encoding: 'utf8',
      },
    );

    assert.notEqual(result.status, 0);
    assert.doesNotMatch(readFileSync(dockerLog, 'utf8'), /dropdb/);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
