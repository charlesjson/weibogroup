import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { build } from 'esbuild';
import { EXTERNAL, ENTRY_POINTS, sharedOptions } from './build-server.mjs';

test('Telegram runtime dependencies stay external in the production server bundle', () => {
  assert.ok(ENTRY_POINTS.includes('src/app/telegram-worker.ts'));
  for (const dependency of ['telegraf', 'node-fetch', 'abort-controller']) {
    assert.ok(EXTERNAL.includes(dependency), `${dependency} must resolve from pruned node_modules`);
    assert.ok(sharedOptions.external.includes(dependency));
  }
});

test('externalized node-fetch and abort-controller share a compatible AbortSignal', async () => {
  const result = await build({
    ...sharedOptions,
    stdin: {
      contents: [
        "import { AbortController, AbortSignal } from 'abort-controller';",
        "import { Request } from 'node-fetch';",
        'const controller = new AbortController();',
        "const request = new Request('https://example.com', { signal: controller.signal });",
        "if (!(request.signal instanceof AbortSignal)) throw new Error('signal mismatch');",
        'module.exports = { ok: true };',
      ].join('\n'),
      resolveDir: process.cwd(),
      sourcefile: 'abort-signal-fixture.js',
      loader: 'js',
    },
    write: false,
    sourcemap: false,
    logLevel: 'silent',
  });

  const output = result.outputFiles.find((file) => !file.path.endsWith('.map'))?.text;
  assert.ok(output, 'esbuild should return a JavaScript output');
  assert.doesNotMatch(output, /node_modules[\\/]abort-controller[\\/]dist/u);
  assert.doesNotMatch(output, /Expected signal to be an instanceof AbortSignal/u);

  const require = createRequire(import.meta.url);
  const module = { exports: {} };
  new Function('require', 'module', 'exports', output)(require, module, module.exports);
  assert.deepEqual(module.exports, { ok: true });
});
