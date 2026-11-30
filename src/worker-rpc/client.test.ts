import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { WorkerRpcClient, WorkerRpcUnavailableError } from './client.js';

test('WorkerRpcClient communicates over Unix socket and throws WorkerRpcUnavailableError when absent', async () => {
  const dir: string = await mkdtemp(join(tmpdir(), 'weibogroup-worker-rpc-'));
  const socketPath: string = join(dir, 'worker.sock');
  const absentClient: WorkerRpcClient = new WorkerRpcClient(socketPath);
  assert.equal(absentClient.isAvailable(), false);
  await assert.rejects(absentClient.semanticStatus(), WorkerRpcUnavailableError);

  const calls: Array<{ method: string; url: string; body: string }> = [];
  const server: http.Server<typeof http.IncomingMessage, typeof http.ServerResponse> = http.createServer(
    (req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const body: string = Buffer.concat(chunks).toString('utf8');
        calls.push({ method: req.method ?? '', url: req.url ?? '', body });
        res.setHeader('content-type', 'application/json');
        if (req.url === '/semantic/status') {
          res.end(
            JSON.stringify({
              enabled: true,
              configured: true,
              model: 'text-embedding-3-small',
              dimensions: 1536,
              lastRunAt: 1700000000,
              lastIndexedCount: 12,
              lastError: null,
            }),
          );
          return;
        }
        if (req.url === '/semantic/run') {
          res.end(
            JSON.stringify({
              indexed: 5,
              status: {
                enabled: true,
                configured: true,
                model: 'm',
                dimensions: 1536,
                lastRunAt: 1700000001,
                lastIndexedCount: 5,
                lastError: null,
              },
            }),
          );
          return;
        }
        if (req.url === '/semantic/reset') {
          res.end(JSON.stringify({ reset: 42 }));
          return;
        }
        if (req.url === '/exports/messages') {
          res.end(JSON.stringify({ rowCount: 10, truncated: false, limit: 100000, size: 512 }));
          return;
        }
        if (req.url === '/exports/user') {
          res.end(
            JSON.stringify({
              rowCount: 3,
              truncated: false,
              limit: 100000,
              assets: { total: 2, downloaded: 2, failed: 0, skipped: 0 },
              size: 4096,
            }),
          );
          return;
        }
        res.statusCode = 404;
        res.end(JSON.stringify({ error: 'not found' }));
      });
    },
  );

  try {
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    const client: WorkerRpcClient = new WorkerRpcClient(socketPath);
    assert.equal(client.isAvailable(), true);

    const status: Awaited<ReturnType<typeof client.semanticStatus>> = await client.semanticStatus();
    assert.equal(status.lastIndexedCount, 12);

    const run: Awaited<ReturnType<typeof client.semanticRun>> = await client.semanticRun();
    assert.equal(run.indexed, 5);

    const reset: Awaited<ReturnType<typeof client.semanticReset>> = await client.semanticReset();
    assert.equal(reset.reset, 42);

    const msgExp: Awaited<ReturnType<typeof client.exportMessages>> = await client.exportMessages({
      ownerUserId: 'u1',
      accountId: 'a1',
      groupId: 'g1',
      format: 'xlsx',
      locale: 'zh-CN',
      timeZone: 'Asia/Shanghai',
      outputPath: '/tmp/out.xlsx',
    });
    assert.equal(msgExp.rowCount, 10);
    assert.equal(msgExp.size, 512);

    const userExp: Awaited<ReturnType<typeof client.exportUser>> = await client.exportUser({
      ownerUserId: 'u1',
      accountId: 'a1',
      groupId: 'g1',
      senderUid: 's1',
      locale: 'zh-CN',
      timeZone: 'Asia/Shanghai',
      stem: 'user_s1',
      outputPath: '/tmp/out.zip',
    });
    assert.equal(userExp.assets.downloaded, 2);
    assert.equal(calls.length, 5);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});
