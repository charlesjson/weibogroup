import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { database, sandbox } from '../pr2/support';
import { freePort, start } from '../pr3a/process';

test('the native 3c inventory is served by Go while later and unselected routes reach the legacy boundary', async (t) => {
  const inventory: { routes: { group: string; method: string; path: string }[] } = JSON.parse(
    readFileSync('contracts/pr3c/native-routes.json', 'utf8'),
  );
  const dir = sandbox(t, 'pr3c-routes-'),
    db = await database(t);
  let delegated = 0;
  const legacy = createServer((_req, res) => {
    delegated++;
    res.writeHead(418);
    res.end('legacy boundary');
  }).listen(0, '127.0.0.1');
  await once(legacy, 'listening');
  const address = legacy.address();
  assert.ok(address && typeof address === 'object');
  try {
    const groups = [...new Set(inventory.routes.map((route) => route.group))].join(',');
    const viewer = await start(
      t,
      'go',
      dir,
      dir,
      db.url,
      await freePort(),
      ['-groups', groups, '-legacy-url', 'http://127.0.0.1:' + address.port],
      { redisUrl: false },
    );
    for (const route of inventory.routes) {
      const path = route.path.replace(/\{[^}]+\}/g, '1');
      const result = await fetch(viewer.base + path, { method: route.method });
      assert.equal(result.status, 401, route.method + ' ' + route.path);
      await result.text();
    }
    assert.equal(delegated, 0);
    for (const path of ['/api/admin/channels', '/api/admin/export/jobs', '/api/ui/ai/models']) {
      const result = await fetch(viewer.base + path);
      assert.equal(result.status, 418);
      await result.text();
    }
    assert.equal(delegated, 3);
    await viewer.stop();
  } finally {
    await new Promise<void>((resolve) => legacy.close(() => resolve()));
  }
});
