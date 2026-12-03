import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { createTestDatabase } from '../src/db/testing';
import { BOOTSTRAP_OWNER_ID } from '../src/db/ownership';
import { poolOf } from '../src/testing/collector-matcher';

test('released CLI exit codes, streams, signals and verify-range report files', async () => {
  assert.ok(process.env.WEIBO_CHAT_TEST_DATABASE_URL, 'Set a dedicated PostgreSQL test URL');
  const db = await createTestDatabase();
  const dir = mkdtempSync(join(tmpdir(), 'cli-contract-'));
  let mode = 'complete',
    interrupt: (() => void) | undefined;
  const mid = '9007199254740993',
    epoch = 1700000000;
  const server = createServer((req, res) => {
    const path = new URL(req.url!, 'http://fixture').pathname;
    if (path.endsWith('query_primary_info.json'))
      return res.end(JSON.stringify({ profile: { id: '10001', screen_name: 'fixture' } }));
    if (path.endsWith('contacts.json'))
      return res.end(JSON.stringify({ contacts: [{ user: { id: '7', type: 2, name: 'Archive' } }] }));
    if (path.endsWith('query_messages.json')) {
      const messages =
        mode === 'insufficient'
          ? []
          : [{ id: mid, time: epoch, content: 'fixture', gid: '7', from_uid: '7', type: 321, media_type: 0 }];
      if (mode === 'interrupt') interrupt?.();
      else if (messages.length)
        messages.push({
          id: '100',
          time: epoch - 86400,
          content: 'older',
          gid: '7',
          from_uid: '7',
          type: 321,
          media_type: 0,
        });
      return res.end(JSON.stringify({ result: true, messages }));
    }
    res.writeHead(404).end();
  });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const binary = join(dir, 'api.test');
    execFileSync('go', ['test', '-c', '-o', binary, './collectorapi']);
    symlinkSync(resolve('drizzle-pg'), join(dir, 'drizzle-pg'));
    const config = join(dir, 'config.json');
    writeFileSync(
      config,
      JSON.stringify({
        timezone: 'UTC',
        llm: { protocol: 'responses' },
        redisUrl: process.env.WEIBO_CHAT_TEST_REDIS_URL,
      }),
    );
    const run = async (entry: string, args: string[], database = db) => {
      const child = spawn(process.execPath, [resolve('dist', entry), ...args], {
        cwd: dir,
        env: {
          PATH: process.env.PATH,
          WEIBO_CHAT_DB_URL: poolOf(database).options.connectionString,
          WEIBO_CHAT_CONFIG: config,
          WEIBO_COLLECTOR_API: binary,
          WEIBOGROUP_TEST_UPSTREAM: '127.0.0.1:' + addr.port,
          LOG_DIR: dir,
          LOG_LEVEL: 'info',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 30000,
      });
      let stdout = '',
        stderr = '';
      child.stdout.on('data', (s) => {
        stdout += s;
      });
      child.stderr.on('data', (s) => {
        stderr += s;
      });
      interrupt = () => child.kill('SIGINT');
      const [code, signal] = await once(child, 'close');
      assert.equal(signal, null, stderr);
      return { code, stdout, stderr };
    };
    const collector = () => run('app/collector.js', ['--once', '--no-history']);
    const empty = await collector();
    assert.equal(empty.code, 2, empty.stdout + empty.stderr);
    assert.match(empty.stdout, /--no-history is deprecated and is now a no-op/);
    const account = { ownerUserId: BOOTSTRAP_OWNER_ID, accountId: '10001', uid: '10001', profileDir: dir };
    await db.accounts.upsertAccount(account);
    await db.accounts.updateAccountCookies(account.accountId, [
      { name: 'fixture', value: 'local', domain: '.weibo.com', path: '/', secure: true, expires: -1 },
    ]);
    await db.groups.upsertGroup('10001', '7', 'Archive');
    const verify = 'tools/verify-range-cookies.js';
    const fatal = await run(verify, []);
    assert.equal(fatal.code, 1);
    assert.match(fatal.stderr, /Usage: tsx/);
    assert.equal(fatal.stdout, '');
    const args = [
      '--from',
      '2023-11-14',
      '--to=2023-11-14',
      '--account',
      '10001',
      '--group',
      '7',
      '--min-delay',
      '0.01',
      '--max-delay',
      '0.01',
    ];
    const filename = 'verify-range-2023-11-14-2023-11-14-account-10001-group-7.json';
    const reports: Record<string, unknown> = {};
    for (const [scenario, code] of [
      ['gap', 2],
      ['complete', 0],
      ['insufficient', 3],
      ['interrupt', 130],
    ] as const) {
      mode = scenario;
      if (scenario === 'complete')
        await db.messages.upsertMessage({
          accountId: '10001',
          groupId: '7',
          messageId: mid,
          messageTime: epoch,
          content: 'fixture',
          rawJson: {},
        });
      const result = await run(verify, args);
      assert.equal(result.code, code, result.stderr + result.stdout);
      assert.match(result.stdout, /Range: 2023-11-14 -> 2023-11-14/);
      assert.ok(result.stdout.includes('Saved: ' + filename));

      if (code === 130) assert.match(result.stderr, /Received SIGINT/);
      if (code === 3 || code === 130) assert.match(result.stderr, /inconclusive/);
      else assert.equal(result.stderr, '');
      const { checkedAt, checkedAtEpoch, ...report } = JSON.parse(readFileSync(join(dir, filename), 'utf8'));
      assert.ok(Number.isSafeInteger(checkedAtEpoch));
      assert.match(checkedAt, /^\d{4}-\d\d-\d\d/);
      const expectedMissing = scenario === 'gap' ? 1 : 0;
      assert.deepEqual(
        result.stdout.split(/\r?\n/).filter((line) => line.startsWith('Total missing:')),
        [`Total missing: ${expectedMissing}`],
      );
      assert.equal(
        report.results.reduce(
          (count: number, group: { missingCount: number }) => count + group.missingCount,
          0,
        ),
        expectedMissing,
      );
      reports[scenario] = report;
      rmSync(join(dir, filename));
      assert.ok(!readdirSync(dir).some((f) => f.startsWith(filename + '.tmp-')));
    }
    assert.deepEqual(reports, JSON.parse(readFileSync('contracts/cli/verify-range.json', 'utf8')));
    mode = 'complete';
    for (const args of [['--once'], ['--once', '--no-history']]) {
      const fresh = await createTestDatabase();
      try {
        await fresh.accounts.upsertAccount(account);
        await fresh.accounts.updateAccountCookies(account.accountId, [
          { name: 'fixture', value: 'local', domain: '.weibo.com', path: '/', secure: true, expires: -1 },
        ]);
        await fresh.groups.upsertGroup('10001', '7', 'Archive');
        const collected = await run('app/collector.js', args, fresh);
        assert.equal(collected.code, 0, collected.stdout + collected.stderr);
        assert.match(collected.stdout, /"outcome":"collected"/);
        const pool = poolOf(fresh);
        const messages = await pool.query(
          'select account_id,group_id,message_id,message_time,content from messages order by message_time,message_id',
        );
        const jobs = await pool.query(
          'select account_id,group_id,job_kind,status,request_count,requested_pages,cursor_mid,target_mid,payload_json from history_jobs order by job_kind',
        );
        const ranges = await pool.query(
          'select account_id,group_id,session_oldest,session_newest from crawl_sessions order by session_oldest',
        );
        const saved = { messages: messages.rows, jobs: jobs.rows, ranges: ranges.rows };
        assert.deepEqual(saved, JSON.parse(readFileSync('contracts/cli/once.json', 'utf8')), args.join(' '));
      } finally {
        await fresh.close();
      }
    }
    await db.accounts.updateAccountCookies(account.accountId, []);
    const invalid = await collector();
    assert.equal(invalid.code, 1, invalid.stdout + invalid.stderr);
    assert.match(invalid.stdout, /"outcome":"needs-login"/);
  } finally {
    server.closeAllConnections();
    server.close();
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
