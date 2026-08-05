import { build, context } from 'esbuild';
import { readdir, mkdir, cp } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';

const ENTRY_POINTS = [
  'src/app/collector.ts',
  'src/app/viewer.ts',
  'src/app/matcher.ts',
  'src/app/mcp.ts',
  'src/app/telegram-worker.ts',
  'src/app/discord-worker.ts',
  'src/tools/history-crawl.ts',
  'src/tools/verify-range-cookies.ts',
  'src/tools/verify-range.ts',
  'src/tools/research.ts',
];

const EXTERNAL = [
  'playwright',
  'playwright-core',
  'pg',
  'pg-native',
  'pg-pool',
  'discord.js',
  'tedious',
  'mysql2',
  'sharp',
  'canvas',
  'pino-pretty',
];

const sharedOptions = {
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  sourcemap: true,
  sourcesContent: false,
  logLevel: 'info',
  external: EXTERNAL,
  define: {
    'import.meta.url': JSON.stringify('file://' + path.resolve('dist')),
  },
};

async function main() {
  const outdir = 'dist';
  if (!existsSync(outdir)) await mkdir(outdir, { recursive: true });

  const isWatch = process.argv.includes('--watch');

  const entries = {};
  for (const entry of ENTRY_POINTS) {
    const name = entry.replace(/^src\//, '').replace(/\.ts$/, '');
    entries[entry] = path.join(outdir, name + '.js');
  }

  const ctx = await context({
    ...sharedOptions,
    entryPoints: ENTRY_POINTS,
    outdir,
    outExtension: { '.js': '.js' },
    entryNames: '[name]',
  });

  if (isWatch) {
    await ctx.watch();
    console.log('watching for changes...');
  } else {
    await ctx.rebuild();
    await ctx.dispose();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
