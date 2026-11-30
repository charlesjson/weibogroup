import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EXPORT_RETENTION_MS, ExportJobs, ExportQueueFullError } from './export-jobs.js';

async function waitForReady(jobs: ExportJobs, id: string): Promise<void> {
  for (let attempt: number = 0; attempt < 50; attempt++) {
    if ((await jobs.get(id, 'owner-a'))?.status === 'ready') return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail('export never became ready');
}

test('previously generated PDF artifacts remain downloadable after a restart', async () => {
  const directory: string = await mkdtemp(join(tmpdir(), 'weibogroup-legacy-pdf-'));
  const id = '12345678-1234-1234-1234-123456789abc' satisfies string;
  const body = '%PDF-1.4\nlegacy export' satisfies string;
  await writeFile(
    join(directory, `${id}.json`),
    JSON.stringify({
      id,
      ownerUserId: 'owner-a',
      kind: 'user',
      accountId: 'a',
      groupId: 'g',
      format: 'pdf',
      status: 'ready',
      createdAt: Date.now(),
      finishedAt: Date.now(),
      expiresAt: Date.now() + EXPORT_RETENTION_MS,
      filename: 'messages.pdf',
      contentType: 'application/pdf',
      size: Buffer.byteLength(body),
      errorCode: null,
    }),
  );
  await writeFile(join(directory, `${id}.bin`), body);
  const jobs: ExportJobs = new ExportJobs(directory);
  try {
    assert.equal((await jobs.list('owner-a'))[0].format, 'pdf');
    assert.equal(await jobs.open(id, 'owner-b'), null);
    const download: Awaited<ReturnType<typeof jobs.open>> = await jobs.open(id, 'owner-a');
    assert.ok(download);
    let downloaded: string = '';
    for await (const chunk of download.stream) downloaded += chunk.toString();
    assert.equal(downloaded, body);
  } finally {
    await jobs.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('export jobs persist, isolate owners, and remove expired files', async () => {
  const directory: string = await mkdtemp(join(tmpdir(), 'weibogroup-export-test-'));
  const jobs: ExportJobs = new ExportJobs(directory);
  try {
    const created: Awaited<ReturnType<typeof jobs.submit>> = await jobs.submit(
      'owner-a',
      {
        kind: 'messages',
        accountId: 'account-a',
        groupId: 'group-a',
        format: 'csv',
      },
      async () => ({
        body: 'message,hello\n',
        filename: 'messages.csv',
        contentType: 'text/csv',
        result: { messageCount: 1, rowLimit: 10, truncated: false },
      }),
    );
    await waitForReady(jobs, created.id);
    const ready: Awaited<ReturnType<typeof jobs.get>> = await jobs.get(created.id, 'owner-a');
    assert.equal(ready?.filename, 'messages.csv');
    assert.equal(ready?.expiresAt! - ready?.finishedAt!, EXPORT_RETENTION_MS);
    assert.equal(await jobs.get(created.id, 'owner-b'), null);
    assert.equal(await jobs.open(created.id, 'owner-b'), null);
    assert.equal((await jobs.open(created.id, 'owner-a'))?.job.size, 14);
    await jobs.close();

    const restored: ExportJobs = new ExportJobs(directory);
    try {
      assert.equal((await restored.get(created.id, 'owner-a'))?.status, 'ready');
      assert.deepEqual((await restored.get(created.id, 'owner-a'))?.result, {
        messageCount: 1,
        rowLimit: 10,
        truncated: false,
      });
      await restored.cleanup(ready!.expiresAt! + 1);
      assert.equal(await restored.get(created.id, 'owner-a'), null);
      assert.deepEqual(await readdir(directory), []);
    } finally {
      await restored.close();
    }
  } finally {
    await jobs.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('jobs interrupted by a restart are visible as failed', async () => {
  const directory: string = await mkdtemp(join(tmpdir(), 'weibogroup-export-interrupted-'));
  const jobs: ExportJobs = new ExportJobs(directory);
  try {
    const created: Awaited<ReturnType<typeof jobs.submit>> = await jobs.submit(
      'owner-a',
      {
        kind: 'user',
        accountId: 'account-a',
        groupId: 'group-a',
        format: 'pdf',
      },
      (signal) =>
        new Promise((_, reject) => {
          if (signal.aborted) {
            reject(signal.reason);
            return;
          }
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        }),
    );
    await jobs.close();
    const restored: ExportJobs = new ExportJobs(directory);
    try {
      const job: Awaited<ReturnType<typeof restored.get>> = await restored.get(created.id, 'owner-a');
      assert.equal(job?.status, 'failed');
      assert.ok(job?.expiresAt);
      assert.equal(await restored.open(created.id, 'owner-a'), null);
    } finally {
      await restored.close();
    }
  } finally {
    await jobs.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('the shared queue enforces its active/pending limit before starting more work', async () => {
  const directory: string = await mkdtemp(join(tmpdir(), 'weibogroup-export-quota-'));
  const jobs: ExportJobs = new ExportJobs(directory);
  try {
    const render = (signal: AbortSignal): Promise<never> =>
      new Promise((_, reject) => {
        if (signal.aborted) reject(signal.reason);
        else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    for (let index: number = 0; index < 6; index++) {
      await jobs.submit('owner-a', { kind: 'messages', accountId: 'a', groupId: 'g', format: 'csv' }, render);
    }
    await assert.rejects(
      jobs.submit('owner-b', { kind: 'messages', accountId: 'a', groupId: 'g', format: 'csv' }, render),
      (error) =>
        error instanceof ExportQueueFullError &&
        error.statusCode === 429 &&
        error.code === 'EXPORT_QUEUE_FULL',
    );
  } finally {
    await jobs.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('export jobs accept streamed file artifacts written directly to outputPath without Node buffering', async () => {
  const directory: string = await mkdtemp(join(tmpdir(), 'weibogroup-export-streamed-'));
  const jobs: ExportJobs = new ExportJobs(directory);
  try {
    const created: Awaited<ReturnType<typeof jobs.submit>> = await jobs.submit(
      'owner-a',
      {
        kind: 'messages',
        accountId: 'account-a',
        groupId: 'group-a',
        format: 'xlsx',
      },
      async (_signal, outputPath) => {
        const payload = 'streamed-xlsx-bytes' satisfies string;
        await writeFile(outputPath, payload);
        return {
          filePath: outputPath,
          size: Buffer.byteLength(payload),
          filename: 'messages.xlsx',
          contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          result: { messageCount: 2, rowLimit: 100, truncated: false },
        };
      },
    );
    await waitForReady(jobs, created.id);
    const ready: Awaited<ReturnType<typeof jobs.get>> = await jobs.get(created.id, 'owner-a');
    assert.equal(ready?.filename, 'messages.xlsx');
    assert.equal(ready?.size, 19);
    const download: Awaited<ReturnType<typeof jobs.open>> = await jobs.open(created.id, 'owner-a');
    assert.ok(download);
    let downloaded: string = '';
    for await (const chunk of download.stream) downloaded += chunk.toString();
    assert.equal(downloaded, 'streamed-xlsx-bytes');
  } finally {
    await jobs.close();
    await rm(directory, { recursive: true, force: true });
  }
});
