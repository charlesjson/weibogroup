import { execFileSync } from 'node:child_process';
import { build, context } from 'esbuild';
import { mkdir, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ENTRY_POINTS = [
  'src/exports/message-worker.ts',
  'src/exports/user-worker.ts',
  'src/app/collector.ts',
  'src/app/viewer.ts',
  'src/app/discord-worker.ts',
  'src/app/lazycat-init.ts',
  'src/tools/history-crawl.ts',
  'src/tools/verify-range-cookies.ts',
  'src/tools/research.ts',
];

export const EXTERNAL = [
  // Plugins that resolve their own assets via __dirname (swagger-ui serves
  // logo.svg etc.) must stay in node_modules — bundling them breaks the paths.
  '@fastify/static',
  '@fastify/multipart',
  '@fastify/swagger',
  '@fastify/swagger-ui',
  '@fastify/websocket',
  'playwright',
  'playwright-core',
  'pg',
  'pg-native',
  '@grpc/grpc-js',
  '@grpc/proto-loader',
  'pg-pool',
  'discord.js',
  'tedious',
  'mysql2',
  'sharp',
  'canvas',
  'pino-pretty',
  // Telegram's polling stack currently reaches node-fetch v2 and its
  // abort-controller polyfill. Keep all three packages in node_modules so
  // npm prune in the worker image preserves the runtime resolution boundary.
  'telegraf',
  'node-fetch',
  'abort-controller',
];

export const sharedOptions = {
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  sourcemap: process.env.RELEASE_BUILD !== '1',
  sourcesContent: false,
  minify: process.env.RELEASE_BUILD === '1',
  legalComments: process.env.RELEASE_BUILD === '1' ? 'none' : 'eof',
  logLevel: 'info',
  external: EXTERNAL,
  define: {
    'process.env.WEIBOGROUP_EDITION': JSON.stringify(process.env.WEIBOGROUP_EDITION || 'default'),
    'import.meta.url': JSON.stringify('file://' + path.resolve('dist')),
  },
};

async function main() {
  const outdir = 'dist';
  if (!existsSync(outdir)) await mkdir(outdir, { recursive: true });

  // Docker builds the native worker in its own Go stage.
  if (existsSync('collectorapi/main.go')) {
    execFileSync('go', ['build', '-trimpath', '-o', 'dist/bin/weibogroup-collector-api', './collectorapi'], {
      stdio: 'inherit',
    });
  }
  if (existsSync('matcher/main.go')) {
    execFileSync('go', ['-C', 'matcher', 'build', '-trimpath', '-o', '../dist/bin/weibogroup-matcher', '.'], {
      stdio: 'inherit',
    });
  }

  if (existsSync('telegramworker/main.go')) {
    execFileSync(
      'go',
      ['build', '-trimpath', '-o', 'dist/bin/weibogroup-telegram-worker', './telegramworker'],
      { stdio: 'inherit' },
    );
  }

  if (existsSync('analysisworker/main.go')) {
    execFileSync(
      'go',
      ['build', '-trimpath', '-o', 'dist/bin/weibogroup-analysis-worker', './analysisworker'],
      { stdio: 'inherit' },
    );
  }

  const isWatch = process.argv.includes('--watch');

  // Skip entry points whose source files are absent (e.g. src/tools is
  // excluded from Docker build contexts).
  const presentEntries = [];
  for (const entry of ENTRY_POINTS) {
    try {
      await stat(entry);
      presentEntries.push(entry);
    } catch {
      console.log(`skipping missing entry: ${entry}`);
    }
  }

  const ctx = await context({
    ...sharedOptions,
    entryPoints: presentEntries,
    outdir,
    // Entry points live under src/; keep dist/ output at dist/app/*, dist/tools/*
    // even when a subdirectory is missing from the build context (Docker).
    outbase: 'src',
    outExtension: { '.js': '.js' },
    // Preserve the src/app, src/tools directory structure under dist/.
    entryNames: '[dir]/[name]',
  });

  if (isWatch) {
    await ctx.watch();
    console.log('watching for changes...');
  } else {
    await ctx.rebuild();
    await ctx.dispose();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
