// Real opt-in Compose handback. Each project owns its PG, Redis, volumes,
// certificates and loopback-only ports. The in-place test drives the actual
// docker/handback.sh flow against a running native Viewer and nginx; the
// cold-start test boots the overlay from scratch. Run after building the
// static Viewer.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { type IncomingHttpHeaders } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { join, dirname, resolve } from 'node:path';
import { type TestContext } from 'node:test';
import { sandbox } from '../../pr2/support';

interface HttpsReply {
  status: number | undefined;
  headers: IncomingHttpHeaders;
  cookies: string[];
  text: string;
}

interface Fixture {
  cert: string;
  image: string;
  binary: string;
  env: NodeJS.ProcessEnv;
}

export function buildFixture(
  t: TestContext,
  sourceRoot = resolve('.'),
  nativeBinary?: string,
  namedProfiles = false,
  httpsPort = '',
) {
  // Compose must tear down before the shared sandbox removes the fixtures:
  // this hook is registered before sandbox() registers its own removal.
  let teardown: (() => void) | undefined;
  t.after(() => teardown?.());
  const dir = sandbox(t, 'pr3b-compose-'),
    project = 'wg-test-' + randomUUID().slice(0, 8),
    certs = join(dir, 'certs'),
    profiles = join(dir, 'profiles');
  mkdirSync(certs);
  mkdirSync(profiles);
  for (const name of ['config', 'data', 'logs']) mkdirSync(join(dir, name));
  const cert = join(certs, 'server.crt');
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-subj',
      '/CN=127.0.0.1',
      '-addext',
      'subjectAltName=IP:127.0.0.1',
      '-keyout',
      join(certs, 'server.key'),
      '-out',
      cert,
    ],
    { stdio: 'pipe' },
  );
  const image = process.env.WG_ROLLBACK_VIEWER_IMAGE || 'weibogroup-viewer:go-api-4562a69811a3';
  const binary = resolve(
    nativeBinary || process.env.WEIBO_CHAT_TEST_STATIC_VIEWER_BIN || 'dist/bin/weibogroup-viewer-static',
  );
  const fixture: Fixture = {
    cert,
    image,
    binary,
    env: {
      ...process.env,
      WG_HANDBACK_STATE_DIR: join(dir, 'handoff-state'),
      WG_HANDBACK_BINARY: binary,
      WG_ROLLBACK_VIEWER_IMAGE: image,
      WG_VIEWER_RUNTIME_IMAGE: image,
      WG_VIEWER_UID: String(process.getuid!()),
      WG_VIEWER_GID: String(process.getgid!()),
      WG_VIEWER_CONFIG_DIR: join(dir, 'config'),
      WG_VIEWER_DATA_DIR: join(dir, 'data'),
      WG_VIEWER_LOG_DIR: join(dir, 'logs'),
      WG_VIEWER_PUBLIC_DIR: join(sourceRoot, 'public'),
      WG_VIEWER_DOCS_DIR: join(sourceRoot, 'dist/viewer-docs'),
    },
  };
  const config = join(dir, 'config', 'config.yaml'),
    yaml = join(dir, 'handback.yaml');
  const mounts = namedProfiles ? [] : [profiles + ':' + profiles];
  const profilesRootDir = namedProfiles ? '/app/profiles' : profiles;
  const settings = {
    WEIBOGROUP_EDITION: 'standalone',
    WEIBO_PROFILES_DIR: profilesRootDir,
    LOG_DIR: '/tmp/logs',
    REGISTRATION_ENABLED: 'true',
    WG_HANDOFF_LITERAL: 'before$$after',
  };
  // Resource overrides only: the shipped overlays own process and asset setup.
  writeFileSync(
    yaml,
    `services:
  postgres:
    ports: !override ["127.0.0.1::5432"]
  redis:
    image: redis:7.4-alpine
  viewer:
    ports: !override ["127.0.0.1::8787"]
    volumes: ${JSON.stringify(mounts)}
    environment: ${JSON.stringify(settings)}
  viewer-rollback:
    image: \${WG_ROLLBACK_VIEWER_IMAGE}
    build: !reset null
    ports: !reset []
    volumes: ${JSON.stringify(mounts)}
    environment: ${JSON.stringify(settings)}
  nginx:
    ports: !override ["127.0.0.1:${httpsPort}:8443"]
    volumes: !override ${JSON.stringify([join(sourceRoot, 'nginx/nginx.conf') + ':/etc/nginx/conf.d/default.conf:ro', certs + ':/etc/nginx/certs:ro'])}
`,
  );
  writeFileSync(
    config,
    JSON.stringify({
      webPort: 8787,
      databaseUrl: 'postgres://postgres:postgres@postgres:5432/weibogroup',
      redisUrl: 'redis://redis:6379',
      profilesRootDir,
      llm: { protocol: 'responses' },
      registrationEnabled: true,
    }),
  );
  const run = (files: string[], ...args: string[]) =>
    execFileSync('docker', ['compose', '-p', project, ...files.flatMap((f) => ['-f', f]), ...args], {
      env: fixture.env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  const root = join(sourceRoot, 'docker-compose.yml');
  const overlay = join(sourceRoot, 'docker/compose.viewer-handback.yaml');
  // Include the overlay so its dedicated network is always removed too.
  teardown = () => run([root, overlay, yaml], 'down', '--volumes', '--remove-orphans', '--timeout', '15');
  return {
    project,
    profiles,
    cert,
    fixture,
    native: [join(sourceRoot, 'docker/compose.viewer-native.yaml'), yaml],
    yaml,
    run,
    root,
    overlay,
    dir,
    config,
  };
}

// Attribute order in Set-Cookie is not fixed; match the Secure attribute itself.
export const https = (
  fixture: Fixture,
  method: string,
  url: string,
  headers: Record<string, string>,
  body?: string,
) =>
  new Promise<HttpsReply>((resolve, reject) => {
    const req = httpsRequest(new URL(url), { method, headers, ca: readFileSync(fixture.cert) }, (res) => {
      let text = '';
      res.on('data', (s: string) => (text += s));
      res.on('end', () => {
        const setCookies = res.headers['set-cookie'] ?? [];
        resolve({ status: res.statusCode, headers: res.headers, cookies: setCookies, text });
      });
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });

interface ComposeFixture {
  project: string;
  profiles: string;
  cert: string;
  fixture: Fixture;
  native: string[];
  yaml: string;
  root: string;
  overlay: string;
  dir: string;
  config: string;
  run: (files: string[], ...args: string[]) => string;
}
interface HandbackResult {
  code: number | null;
  text: string;
}
interface HandbackJob {
  done: Promise<HandbackResult>;
  text: () => string;
}
export function handback(ctx: ComposeFixture, extraFiles: string[] = []): HandbackJob {
  const proc = spawn('sh', [join(dirname(ctx.root), 'docker/handback.sh')], {
    cwd: dirname(ctx.root),
    env: {
      ...ctx.fixture.env,
      COMPOSE_PROJECT_NAME: ctx.project,
      COMPOSE_FILE: [ctx.root, ctx.overlay, ctx.yaml, ...extraFiles].join(':'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let text = '';
  proc.stdout.on('data', (s) => {
    text += s;
  });
  proc.stderr.on('data', (s) => {
    text += s;
  });
  const done = (async () => {
    const [code]: unknown[] = await once(proc, 'exit');
    assert.ok(code === null || typeof code === 'number');
    return { code, text };
  })();
  return { done, text: () => text };
}

export const inspect = (id: string) =>
  JSON.parse(execFileSync('docker', ['inspect', id], { encoding: 'utf8' }))[0];
export const noLegacy = (ctx: ComposeFixture) => {
  const ids = ctx.run([ctx.root, ctx.overlay, ctx.yaml], 'ps', '--all', '-q', 'viewer-rollback');
  if (ids) assert.equal(inspect(ids).State.Running, false, 'private writer must not be active');
};
export function record(t: TestContext, label: string, result: { code: number | null; text: string }) {
  assert.ok(
    !result.text.includes('postgres://') && !result.text.includes('postgresql://'),
    'no DSN in handback logs',
  );
  t.diagnostic(label + ': exit=' + result.code + '\n' + result.text);
}
