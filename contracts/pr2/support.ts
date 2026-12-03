import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { TestContext } from 'node:test';
import { Pool } from 'pg';

export function testUrl() {
  const url = process.env.WEIBO_CHAT_TEST_DATABASE_URL;
  assert.ok(url, 'Set WEIBO_CHAT_TEST_DATABASE_URL to a dedicated PG16/pgvector instance with CREATEDB');
  return url;
}
export function sandbox(t: TestContext, prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
export function reference(dir: string, sha: string) {
  const dest = join(dir, sha);
  mkdirSync(dest);
  const archive = execFileSync('git', ['archive', sha, 'src', 'drizzle-pg', 'package.json'], {
    maxBuffer: 64 * 1024 * 1024,
  });
  execFileSync('tar', ['-xf', '-', '-C', dest], { input: archive });
  symlinkSync(resolve('node_modules'), join(dest, 'node_modules'));
  return dest;
}
export function binary(dir: string, name: string, pkg: string) {
  const bin = join(dir, name);
  execFileSync('go', ['build', '-trimpath', '-o', bin, pkg]);
  return bin;
}
export function config(dir: string, url: string, extra: object = {}) {
  const file = join(dir, randomUUID() + '.json');
  writeFileSync(file, JSON.stringify({ databaseUrl: url, llm: { protocol: 'responses' }, ...extra }), {
    mode: 0o600,
  });
  return file;
}
export function child(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) {
  const proc = spawn(command, args, {
    cwd,
    env: { PATH: process.env.PATH, PG_POOL_MAX: '1', LOG_LEVEL: 'silent', ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '',
    stderr = '';
  proc.stdout.on('data', (c) => {
    stdout += c;
  });
  proc.stderr.on('data', (c) => {
    stderr += c;
  });
  const done = once(proc, 'close').then(([code, signal]) => ({ code, signal, stdout, stderr }));
  return { proc, done, stdout: () => stdout, stderr: () => stderr };
}
export type Child = ReturnType<typeof child>;
export async function success(p: Child) {
  const timer = setTimeout(() => p.proc.kill('SIGKILL'), 30000);
  let res;
  try {
    res = await p.done;
  } finally {
    clearTimeout(timer);
  }
  assert.equal(res.code, 0, res.stderr + ' ' + res.stdout);
  return res.stdout;
}
export async function until(check: () => Promise<boolean> | boolean, label: string, ms = 15000) {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for ' + label);
    await delay(30);
  }
}
export async function database(t: TestContext, template?: string) {
  const admin = new Pool({ connectionString: testUrl(), max: 1 });
  const name = 'contract_' + randomUUID().replaceAll('-', '');
  try {
    if (template) assert.match(template, /^[a-z0-9_]+$/);
    await admin.query(
      'CREATE DATABASE ' + name + (template ? ' TEMPLATE ' + template : ' TEMPLATE template0'),
    );
  } finally {
    await admin.end();
  }
  t.after(async () => {
    const cleanup = new Pool({ connectionString: testUrl(), max: 1 });
    try {
      await cleanup.query('DROP DATABASE ' + name + ' WITH (FORCE)');
    } finally {
      await cleanup.end();
    }
  });
  const dsn = new URL(testUrl());
  dsn.pathname = '/' + name;
  dsn.searchParams.delete('options');
  return { name, url: dsn.toString() };
}
