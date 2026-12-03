import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import * as grpc from '@grpc/grpc-js';
import { loadSync } from '@grpc/proto-loader';
import JSZip from 'jszip';
import * as XLSX from 'xlsx';
import { createTestDatabase } from '../src/db/testing';
import { poolOf } from '../src/testing/collector-matcher';

test('Analysis.Submit and worker.sock speak the released protocols and write interoperable files', async () => {
  assert.ok(process.env.WEIBO_CHAT_TEST_DATABASE_URL, 'Set a dedicated PostgreSQL test URL');
  const db = await createTestDatabase();
  const dir = mkdtempSync(join(tmpdir(), 'analysis-contract-'));
  const service = join(dir, 'rpc/service.sock'),
    control = join(dir, 'rpc/worker.sock');
  // Hold the first provider call so the identical submission sees the queued/running job.
  const provider = createServer(() => {});
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  const authority = provider.address();
  assert.ok(authority && typeof authority === 'object');
  const config = join(dir, 'config.json');
  writeFileSync(
    config,
    JSON.stringify({
      databaseUrl: poolOf(db).options.connectionString,
      timezone: 'UTC',
      llm: {
        enabled: true,
        provider: 'openai',
        protocol: 'responses',
        baseUrl: 'http://127.0.0.1:' + authority.port,
        model: 'fixture',
        apiKey: 'fixture',
      },
    }),
  );
  const proc = spawn(resolve('dist/bin/weibogroup-analysis-worker'), [], {
    cwd: dir,
    env: {
      PATH: process.env.PATH,
      AI_ANALYSIS_SOCKET: service,
      WEIBO_CHAT_CONFIG: config,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  proc.stdout.on('data', (chunk) => {
    logs += chunk;
  });
  proc.stderr.on('data', (chunk) => {
    logs += chunk;
  });
  const exited = once(proc, 'exit');
  const client = new grpc.Client('unix:' + service, grpc.credentials.createInsecure());
  try {
    const deadline = Date.now() + 15000;
    while (!existsSync(control) && Date.now() < deadline && proc.exitCode === null) await delay(20);
    assert.ok(existsSync(control), logs);
    assert.equal(statSync(join(dir, 'rpc')).mode & 0o777, 0o700);
    for (const path of [service, control]) {
      assert.ok(statSync(path).isSocket());
      assert.equal(statSync(path).mode & 0o777, 0o600);
    }
    const frozen = loadSync('contracts/analysis/analysis.proto', { defaults: true });
    const declared = loadSync('rpc/analysis.proto', { defaults: true });
    for (const name of ['weibogroup.analysis.SubmitRequest', 'weibogroup.analysis.SubmitReply'])
      assert.deepEqual(declared[name].type, frozen[name].type, name);
    const method = (frozen['weibogroup.analysis.Analysis'] as grpc.ServiceDefinition).Submit;
    const submit = (body: object) =>
      new Promise<any>((ok, fail) =>
        client.makeUnaryRequest(
          method.path,
          method.requestSerialize,
          method.responseDeserialize,
          body,
          { deadline: Date.now() + 5000 },
          (err, res) => (err ? fail(err) : ok(res)),
        ),
      );
    const owner = await db.auth.register({
      username: 'fixture',
      passwordHash: 'unused',
      registrationEnabled: true,
    });
    await db.accounts.upsertAccount({ ownerUserId: owner.id, accountId: 'own', profileDir: '/fixture' });
    await db.groups.upsertGroup('own', 'shared', 'Archive');
    await db.messages.upsertMessage({
      accountId: 'own',
      groupId: 'shared',
      messageId: '9007199254740993',
      messageTime: 1700000000,
      content: '=formula, sample',
      senderUid: '7',
      rawJson: {},
    });
    const args = {
      ownerUserId: owner.id,
      accountId: 'own',
      groupId: 'shared',
      kind: 'ask',
      question: 'sample',
      from: '2023-11-14',
      to: '2023-11-14',
    };
    const error = await submit({});
    assert.deepEqual(error, {
      jobId: '',
      reused: false,
      statusCode: 400,
      code: 'INVALID_ANALYSIS_REQUEST',
      error: 'Incomplete analysis request',
    });
    const denied = await submit({ ...args, ownerUserId: 'other' });
    assert.deepEqual(denied, {
      jobId: '',
      reused: false,
      statusCode: 404,
      code: 'GROUP_NOT_FOUND',
      error: 'The requested group was not found',
    });
    const first = await submit(args);
    assert.match(first.jobId, /^[a-f0-9-]{36}$/);
    assert.deepEqual(first, { jobId: first.jobId, reused: false, statusCode: 0, code: '', error: '' });
    assert.deepEqual(await submit(args), { ...first, reused: true });

    const http = (method: string, path: string, body?: string) =>
      new Promise<{ status: number; type: string; body: any }>((ok, fail) => {
        const req = request(
          { socketPath: control, method, path, signal: AbortSignal.timeout(5000) },
          (res) => {
            let bytes = '';
            res.setEncoding('utf8').on('data', (s) => {
              bytes += s;
            });
            res.on('end', () =>
              ok({
                status: res.statusCode!,
                type: res.headers['content-type']!,
                body: res.headers['content-type'] === 'application/json' ? JSON.parse(bytes) : bytes,
              }),
            );
          },
        );
        req.on('error', fail);
        req.end(body);
      });
    const exchanges = [];
    for (const [verb, path, body] of [
      ['GET', '/health'],
      ['POST', '/health'],
      ['GET', '/semantic/status'],
      ['POST', '/semantic/run', '{}'],
      ['POST', '/semantic/reset', '{}'],
      ['POST', '/exports/messages', '{'],
      ['POST', '/exports/user', '{}'],
      ['GET', '/missing'],
    ]) {
      exchanges.push({ method: verb, path, ...(await http(verb, path, body)) });
    }
    const files: Record<string, unknown> = {};
    for (const timeZone of ['UTC', 'Asia/Shanghai']) {
      const artifacts: Record<string, unknown> = {};
      for (const format of ['csv', 'json', 'xlsx', 'zip', 'foreign']) {
        const outputPath = join(dir, timeZone.replace('/', '-') + '.' + format);
        const user = format === 'zip';
        const r = await http(
          'POST',
          user ? '/exports/user' : '/exports/messages',
          JSON.stringify({
            ownerUserId: format === 'foreign' ? 'other' : owner.id,
            accountId: 'own',
            groupId: 'shared',
            format: format === 'foreign' ? 'json' : format,
            senderUid: '7',
            senderName: 'Seven',
            groupName: 'Archive',
            stem: 'archive',
            locale: 'en',
            timeZone,
            outputPath,
          }),
        );
        assert.equal(r.status, 200, JSON.stringify(r));
        assert.equal(r.body.size, statSync(outputPath).size);
        assert.ok(!existsSync(outputPath + '.tmp'));
        const bytes = readFileSync(outputPath);
        const { size, ...metadata } = r.body;
        let contents: unknown = bytes.toString('utf8');
        if (format === 'xlsx') {
          const book = XLSX.read(bytes);
          contents = {
            sheets: book.SheetNames,
            rows: XLSX.utils.sheet_to_json(book.Sheets[book.SheetNames[0]], { header: 1 }),
          };
        } else if (user) {
          const zip = await JSZip.loadAsync(bytes);
          contents = {
            members: Object.keys(zip.files).sort(),
            markdown: await zip.file('archive.md')!.async('string'),
          };
        }
        artifacts[format] = { metadata, contents };
      }
      files[timeZone] = artifacts;
    }
    const actual = { exchanges, files };
    assert.deepEqual(actual, JSON.parse(readFileSync('contracts/analysis/control.json', 'utf8')));
  } finally {
    client.close();
    proc.kill('SIGTERM');
    provider.closeAllConnections();
    provider.close();
    try {
      const [code] = await Promise.race([exited, delay(5000, ['timeout'], { ref: false })]);
      assert.equal(code, 0, logs);
    } finally {
      proc.kill('SIGKILL');
      await db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});
