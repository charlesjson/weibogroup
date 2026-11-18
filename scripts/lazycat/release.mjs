#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import yaml from 'js-yaml';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const { values } = parseArgs({
  options: {
    image: { type: 'string', default: 'cqys/weibogroup:1.0.0-lzc-20261001' },
    'skip-build': { type: 'boolean', default: false },
  },
});
const run = (program, args, capture = false) =>
  execFileSync(program, args, {
    cwd: root,
    encoding: 'utf8',
    stdio: capture ? ['ignore', 'pipe', 'inherit'] : 'inherit',
    maxBuffer: 32 * 1024 * 1024,
  });
function copyImage(source) {
  const output = run('lzc-cli', ['appstore', 'copy-image', source, '--trace-level', 'quiet'], true);
  const matches = output.match(/registry\.lazycat\.cloud\/[^\s'"`<>]+/g);
  if (!matches?.length) throw new Error(`copy-image returned no LazyCat address for ${source}`);
  const destination = matches.at(-1).replace(/[).,;]+$/, '');
  console.log(`${source} -> ${destination}`);
  return destination;
}

async function pushImage(image) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    console.log(`Uploading compiled runtime image to Docker Hub (attempt ${attempt}/3)`);
    try {
      const digest = execFileSync('docker', ['push', '--quiet', image], {
        cwd: root,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        maxBuffer: 4 * 1024 * 1024,
      });
      console.log(digest.trim());
      return;
    } catch {
      // Registry errors can include signed upload URLs. Keep them out of logs.
      if (attempt === 3)
        throw new Error(
          'Docker Hub upload failed after three attempts; rerun release to resume uploaded layers',
        );
      await delay(2000);
    }
  }
}

async function main() {
  const image = values.image;
  if (!/^[a-z0-9_.-]+\/[a-z0-9_.-]+:[a-zA-Z0-9_.-]+$/.test(image))
    throw new Error('Use a Docker Hub namespace/repository:tag');
  if (!values['skip-build'])
    run('docker', [
      'build',
      '--platform',
      'linux/amd64',
      '-f',
      'docker/lazycat.Dockerfile',
      '-t',
      image,
      '.',
    ]);
  run(process.execPath, ['scripts/lazycat/verify-image.mjs', image]);
  await pushImage(image);
  const images = {
    runtime: copyImage(image),
    postgres: copyImage('pgvector/pgvector:0.8.5-pg16-bookworm'),
    redis: copyImage('redis:7-alpine'),
  };
  const packageId = yaml.load(await readFile(join(root, 'package.yml'), 'utf8')).package;
  const commonEnvironment = [
    'HOME=/home/node',
    `PGHOST=postgres.${packageId}.lzcapp`,
    'PGPASSWORD={{ stable_secret "postgres" }}',
    `REDIS_URL=redis://redis.${packageId}.lzcapp:6379`,
    'WEIBOGROUP_PUBLIC_BASE_URL=https://{{ .S.AppDomain }}/',
    'WEIBOGROUP_MIGRATION_MODE={{ if .U.migration_mode }}true{{ else }}false{{ end }}',
  ];
  const services = {
    postgres: {
      image: images.postgres,
      environment: [
        'POSTGRES_DB=weibogroup',
        'POSTGRES_USER=postgres',
        'POSTGRES_PASSWORD={{ stable_secret "postgres" }}',
      ],
      binds: ['/lzcapp/var/postgres:/var/lib/postgresql/data'],
      shm_size: '256m',
      healthcheck: {
        test: ['CMD-SHELL', 'pg_isready -U postgres -d weibogroup'],
        interval: '5s',
        timeout: '5s',
        retries: 20,
      },
    },
    redis: {
      image: images.redis,
      command: 'redis-server --appendonly yes --appendfsync everysec --save 300 100 --save 60 10000',
      binds: ['/lzcapp/var/redis:/data'],
      healthcheck: { test: ['CMD', 'redis-cli', 'ping'], interval: '5s', timeout: '3s', retries: 10 },
    },
  };
  for (const service of ['collector', 'discord-worker']) {
    services[service] = {
      image: images.runtime,
      command: service,
      init: true,
      depends_on: ['postgres', 'redis'],
      environment: [
        ...commonEnvironment,
        ...(service === 'viewer'
          ? [
              'OIDC_CLIENT_ID=${LAZYCAT_AUTH_OIDC_CLIENT_ID}',
              'OIDC_CLIENT_SECRET=${LAZYCAT_AUTH_OIDC_CLIENT_SECRET}',
              'OIDC_ISSUER_URI=https://{{ .S.BoxDomain }}/sys/oauth',
            ]
          : []),
      ],
      binds: [
        '/lzcapp/var/config:/app/config',
        '/lzcapp/var/data:/app/data',
        '/lzcapp/var/profiles:/app/profiles',
        '/lzcapp/var/logs:/app/logs',
      ],
      ...(service === 'collector' ? { shm_size: '512m' } : {}),
    };
  }
  // The standalone matcher is built from its own scratch image by lzc-cli.
  const configured = yaml.load(await readFile(join(root, 'lzc-manifest.yml'), 'utf8')).services;
  for (const name of ['matcher', 'telegram-worker', 'analysis-worker']) services[name] = configured[name];
  services.viewer = { ...configured.viewer, image: images.runtime };
  const manifest = {
    usage:
      '全新安装：通过懒猫账号登录，首次由微服管理员初始化。迁移旧数据：安装时开启“先导入已有数据”，等待导入后用原账号关联。',
    application: {
      subdomain: 'weibogroup',
      background_task: true,
      multi_instance: false,
      oidc_redirect_path: '/auth/lazycat/callback',
      public_path: ['/api/v1/', '/api/docs/json'],
      routes: [`/=http://viewer.${packageId}.lzcapp:8787/`],
    },
    services,
  };
  await writeFile(join(root, 'lzc-manifest.yml'), yaml.dump(manifest, { lineWidth: -1, noRefs: true }));
  await writeFile(
    join(root, 'lazycat-images.json'),
    `${JSON.stringify({ source: image, ...images }, null, 2)}\n`,
  );
  await mkdir(join(root, 'release'), { recursive: true });
  const metadata = yaml.load(await readFile(join(root, 'package.yml'), 'utf8'));
  const output = `release/weibogroup-${metadata.version}.lpk`;
  run('lzc-cli', ['project', 'lint']);
  run('lzc-cli', ['project', 'release', '-o', output]);
  run('lzc-cli', ['lpk', 'info', output]);
  console.log(`LPK: ${join(root, output)}`);
  console.log(`Docker Hub: https://hub.docker.com/r/${image.split(':')[0]}/tags?name=${image.split(':')[1]}`);
}
main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
