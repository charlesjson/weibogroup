import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { symlinkSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import type { TestContext } from 'node:test';
import { child, reference, until } from '../pr2/support';
export const releaseSha = '4562a69811a357ccfaeed47022d85ceba522f381';
export async function freePort() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  await new Promise<void>((ok) => server.close(() => ok()));
  return address.port;
}
export function oldTree(dir: string) {
  const root = reference(dir, releaseSha);
  symlinkSync(resolve('public'), join(root, 'public'));
  return root;
}
export function launch(
  kind: 'ts' | 'go',
  file: string,
  root: string,
  args: string[] = [],
  extraEnv: NodeJS.ProcessEnv = {},
) {
  const env = { WEIBO_CHAT_CONFIG: file, WEIBOGROUP_EDITION: 'standalone', LOG_LEVEL: 'info', ...extraEnv };
  if (kind === 'ts')
    return child(
      process.execPath,
      ['--require', resolve('contracts/support/loopback-listen.cjs'), '--import', 'tsx', 'src/app/viewer.ts'],
      root,
      env,
    );
  return child(
    resolve(
      extraEnv.WEIBO_CHAT_TEST_VIEWER_BIN ||
        process.env.WEIBO_CHAT_TEST_VIEWER_BIN ||
        'dist/bin/weibogroup-viewer',
    ),
    ['-config', file, '-public', resolve('public'), '-docs', resolve('dist/viewer-docs'), ...args],
    root,
    { ...env, PATH: extraEnv.WEIBO_CHAT_TEST_PATH ?? '/nonexistent' },
  );
}
export async function start(
  t: TestContext,
  kind: 'ts' | 'go',
  dir: string,
  root: string,
  dsn: string,
  port: number,
  args: string[] = [],
  extraConfig: Record<string, unknown> = {},
  extraEnv: NodeJS.ProcessEnv = {},
) {
  const file = join(dir, kind + '-' + port + '.json');
  writeFileSync(
    file,
    JSON.stringify({
      webPort: port,
      databaseUrl: dsn,
      llm: { protocol: 'responses' },
      registrationEnabled: true,
      publicBaseUrl: 'https://archive.example.test/base',
      redisUrl: process.env.WEIBO_CHAT_TEST_REDIS_URL,
      ...extraConfig,
    }),
  );
  const p = launch(kind, file, root, args, extraEnv);
  const stop = async () => {
    if (p.proc.exitCode === null && p.proc.signalCode === null) p.proc.kill('SIGTERM');
    const res = await p.done;
    assert.equal(res.code, 0, res.stderr);
  };
  t.after(async () => {
    if (p.proc.exitCode === null && p.proc.signalCode === null) p.proc.kill('SIGKILL');
    await p.done;
  });
  await until(
    () => p.proc.exitCode !== null || (p.stdout() + p.stderr()).includes('viewer listening'),
    'start ' + kind,
    20000,
  );
  assert.equal(p.proc.exitCode, null, p.stderr() + p.stdout());
  return { base: 'http://127.0.0.1:' + port, stop, proc: p.proc };
}
