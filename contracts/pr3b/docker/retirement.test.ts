import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync, spawn } from 'node:child_process';
import { writeFileSync, readFileSync, mkdirSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { Pool } from 'pg';
import { once } from 'node:events';
async function dockerText(args: string[]) {
  const child = spawn('docker', args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let text = '';
  child.stdout.on('data', (c) => (text += c));
  child.stderr.on('data', () => {});
  const [code] = await once(child, 'close');
  assert.equal(code, 0);
  return text;
}
import { until } from '../../pr2/support';
import { redisGate } from '../../pr3c/redis-gate';
import { mediaFixture } from './retirement-media';
import { handback, inspect, noLegacy, https, record } from './retirement-fixture';

test('a delayed initialization cannot reopen a completed handback', { timeout: 300000 }, async (t) => {
  const f = await mediaFixture(t),
    { ctx, raw, pg, master } = f;
  const gate = await redisGate(f.redisURL, f.bridge);
  try {
    writeFileSync(ctx.config, JSON.stringify({ ...f.cfg, redisUrl: gate.url }));
    const keys = await f.seed(),
      before = await f.digest();
    gate.setEvalDelay(12);
    gate.arm(
      (parts) =>
        parts[0]?.toString().toUpperCase() === 'EVAL' &&
        parts[1]?.toString().includes('prior.operation==ARGV[1]'),
    );
    const first = handback(ctx, [f.transport]);
    await until(() => gate.held, 'initialization held', 90000);
    const failed = await first.done;
    record(t, 'held initialization', failed);
    assert.equal(failed.code, 1);
    noLegacy(ctx);
    const resumed = await handback(ctx, [f.transport]).done;
    record(t, 'same operation retry', resumed);
    assert.equal(resumed.code, 0, resumed.text);
    const cp = await raw.get(master + ':retirement'),
      generation = await raw.get(master);
    assert.equal(JSON.parse(cp!).count, 3201);
    assert.equal(JSON.parse(cp!).complete, true);
    assert.equal(
      (await raw.mGet(keys.map((k) => 'proxy_cache_fence:' + k))).filter((v) => v === generation).length,
      3201,
    );
    assert.equal(await f.digest(), before);
    const base = 'http://' + ctx.run(f.guarded, 'port', 'viewer', '8787');
    f.green();
    assert.ok((await f.bytes(base, '100', true)).equals(f.colors[2]));
    await until(async () => {
      const v = await raw.get('proxy_cache:100:' + f.url);
      return !!v && Buffer.from(JSON.parse(v).d, 'base64').equals(f.colors[2]);
    }, 'TS green persisted');
    await f.relay.release();
    await gate.release();
    assert.equal(await raw.get(master), generation);
    assert.equal(await raw.get(master + ':retirement'), cp);
    for (let i = 0; i < 2; i++) assert.ok((await f.bytes(base, '100')).equals(f.colors[2]));
    assert.ok((await f.bytes(base, '300')).equals(f.colors[0]));
    assert.equal(f.calls(), 4);
    assert.equal(
      (
        await https(
          ctx.fixture,
          'GET',
          'https://' + ctx.run(f.guarded, 'port', 'nginx', '8443') + '/api/auth/me',
          f.h,
        )
      ).status,
      200,
    );
    t.diagnostic(
      'old initialization ACK after completion: master/checkpoint unchanged; HTTP=200 green twice, PG/L1 green, other account red, calls=4',
    );
  } finally {
    await gate.close();
  }
});

test(
  'PG changes during retirement reject admission and retain the original operation across replacement and restart',
  { timeout: 300000 },
  async (t) => {
    const f = await mediaFixture(t),
      { ctx, raw, pg, master } = f;
    await pg.query("update accounts set label='review-original' where account_id='100'");
    const pgID = ctx.run(f.native, 'ps', '-q', 'postgres'),
      dump = execFileSync('docker', ['exec', pgID, 'pg_dump', '-U', 'postgres', '-Fc', 'weibogroup'], {
        maxBuffer: 48 * 1024 * 1024,
      });
    await pg.query('create database review_copy template template0');
    execFileSync(
      'docker',
      ['exec', '-i', pgID, 'pg_restore', '-U', 'postgres', '--exit-on-error', '-d', 'review_copy'],
      { input: dump, stdio: 'pipe' },
    );
    const copy = new Pool({
      connectionString:
        'postgres://postgres:postgres@' + ctx.run(f.native, 'port', 'postgres', '5432') + '/review_copy',
    });
    try {
      await copy.query("update accounts set label='review-copy' where account_id='100'");
      const keys = await f.seed();
      const config = join(f.fixtures, 'switch.json'),
        overlay = join(ctx.dir, 'switch.yaml');
      writeFileSync(config, JSON.stringify(f.cfg));
      writeFileSync(
        overlay,
        'services:\n  viewer-rollback:\n    environment:\n      WEIBO_CHAT_CONFIG: /fixture/switch.json\n',
      );
      f.relay.setEvalDelay(12);
      const first = handback(ctx, [f.transport, overlay]);
      await until(
        async () => {
          const v = await raw.get(master + ':retirement');
          return !!v && JSON.parse(v).count >= 128 && !JSON.parse(v).complete;
        },
        'paged retirement',
        90000,
      );
      writeFileSync(
        config,
        JSON.stringify({ ...f.cfg, databaseUrl: f.cfg.databaseUrl.replace('/weibogroup', '/review_copy') }),
      );
      const failed = await first.done;
      record(t, 'TS PG changed during pages', failed);
      assert.equal(failed.code, 1);
      assert.match(failed.text, /PG identity\/schema differs/);
      noLegacy(ctx);
      const cp = JSON.parse((await raw.get(master + ':retirement'))!);
      assert.equal(cp.complete, true);
      const journalPath = join(ctx.fixture.env.WG_HANDBACK_STATE_DIR!, 'journal.json'),
        journal = JSON.parse(readFileSync(journalPath, 'utf8'));
      assert.equal(journal.original.instance, cp.operation);
      assert.equal(journal.accepted, false);
      const replacement = ctx.run(f.guarded, 'ps', '--all', '-q', 'viewer');
      assert.notEqual(replacement, f.nativeID);
      // Restart the replacement guard, regenerate its control instance, then stop
      // it cleanly. The durable operation must still refer to the original writer.
      await dockerText(['start', replacement]);
      await until(async () => {
        try {
          return (
            JSON.parse(
              await dockerText([
                'exec',
                replacement,
                '/app/bin/handback-viewer',
                '-handoff-status',
                '-handoff-dir',
                '/tmp/weibogroup-viewer-handoff',
              ]),
            ).phase === 'serving'
          );
        } catch {
          return false;
        }
      }, 'restarted guard');
      await f.arun([...f.guarded, f.transport, overlay], 'stop', '--timeout', '-1', 'viewer');
      assert.equal(inspect(replacement).State.ExitCode, 0);
      // Recover the protected native entry too, then drain it again. Its new
      // process identity must not replace the unaccepted operation's authority.
      await f.arun(
        [...f.native, f.transport],
        'up',
        '-d',
        '--pull',
        'never',
        '--no-build',
        '--force-recreate',
        '--wait',
        '--remove-orphans',
        'viewer',
        'nginx',
      );
      assert.equal(
        (
          await https(
            ctx.fixture,
            'GET',
            'https://' + ctx.run(f.native, 'port', 'nginx', '8443') + '/api/auth/me',
            f.h,
          )
        ).status,
        200,
      );
      await f.arun(f.native, 'stop', '--timeout', '-1', 'nginx', 'viewer');
      const refill = JSON.stringify({
        ct: 'image/png',
        d: f.colors[0].toString('base64'),
        p: true,
        proof: 'refill',
      });
      await raw.set('proxy_cache:' + keys[0], refill);
      writeFileSync(config, JSON.stringify(f.cfg));
      const retry = await handback(ctx, [f.transport, overlay]).done;
      record(t, 'retry after replacement restart', retry);
      assert.equal(retry.code, 0, retry.text);
      const after = JSON.parse((await raw.get(master + ':retirement'))!);
      assert.equal(after.operation, cp.operation);
      assert.equal(after.legacy, cp.legacy);
      assert.equal(await raw.get('proxy_cache:' + keys[0]), refill);
      const response = await https(
        ctx.fixture,
        'GET',
        'https://' + ctx.run(f.guarded, 'port', 'nginx', '8443') + '/api/admin/accounts',
        f.h,
      );
      assert.equal(response.status, 200);
      assert.equal(
        JSON.parse(response.text).accounts.find((a: any) => a.accountId === '100').label,
        'review-original',
      );
      assert.equal(
        (await copy.query("select label from accounts where account_id='100'")).rows[0].label,
        'review-copy',
      );
      assert.equal(JSON.parse(readFileSync(journalPath, 'utf8')).accepted, true);
      await f.relay.release();
      t.diagnostic(
        'final PG mismatch rejected; replacement guard restarted; same operation/fence generation and refilled L1 retained; public HTTP serves original, copy remains unchanged',
      );
    } finally {
      await copy.end();
    }
  },
);

test(
  'BEGIN has a transport deadline, releases its lease, and long paged retry completes',
  { timeout: 300000 },
  async (t) => {
    const f = await mediaFixture(t),
      { ctx, pg, raw, master } = f;
    const pgID = ctx.run(f.native, 'ps', '-q', 'postgres'),
      host = inspect(pgID).NetworkSettings.Networks[ctx.project + '_default'].IPAddress;
    const { pgBeginGate } = await import('../../pr3c/pg-begin-gate.js');
    const gate = await pgBeginGate(host, 5432, f.bridge);
    try {
      const url = new URL(f.cfg.databaseUrl);
      url.hostname = f.bridge;
      url.port = String(gate.port);
      url.searchParams.set('sslmode', 'disable');
      writeFileSync(
        ctx.config,
        JSON.stringify({ ...f.cfg, databaseUrl: url.toString(), redisConnectTimeoutMs: 2000 }),
      );
      const keys = await f.seed(),
        before = await f.digest();
      const first = handback(ctx, [f.transport]);
      await until(() => gate.held, 'BEGIN waiting for protocol reply', 90000);
      const backend = (
        await pg.query(
          "select pid,state from pg_stat_activity where application_name='weibogroup-viewer-media-handoff'",
        )
      ).rows[0];
      assert.equal(backend.state, 'idle in transaction');
      const pid = backend.pid;
      assert.ok(
        (await pg.query("select 1 from pg_locks where pid=$1 and locktype='advisory' and granted", [pid]))
          .rowCount,
      );
      const failed = await first.done,
        elapsed = Date.now() - gate.heldAt;
      record(t, 'bounded BEGIN', failed);
      assert.equal(failed.code, 1);
      assert.ok(elapsed >= 9000 && elapsed < 16000, 'BEGIN timeout including bounded cleanup: ' + elapsed);
      noLegacy(ctx);
      await until(
        async () => !(await pg.query('select 1 from pg_stat_activity where pid=$1', [pid])).rowCount,
        'retirement backend gone',
      );
      const probe = await pg.connect();
      try {
        assert.equal(
          (
            await probe.query(
              "select pg_try_advisory_lock(hashtextextended(current_database()||':'||current_schema()||':viewer-media-generation',739032)) ok",
            )
          ).rows[0].ok,
          true,
        );
        await probe.query('select pg_advisory_unlock_all()');
      } finally {
        probe.release();
      }
      assert.equal(await f.digest(), before);
      assert.equal(await raw.get(master + ':retirement'), null);
      // More than 30 seconds of deliberate EVAL latency, but every step is within
      // its own bound. BEGIN's watchdog must not kill the later transaction.
      f.relay.setEvalDelay(700);
      const started = Date.now(),
        retry = await handback(ctx, [f.transport]).done;
      record(t, 'long paged retry', retry);
      assert.equal(retry.code, 0, retry.text);
      assert.ok(Date.now() - started > 30000);
      const state = JSON.parse((await raw.get(master + ':retirement'))!);
      assert.equal(state.count, 3201);
      assert.equal(state.complete, true);
      assert.equal(
        (await raw.mGet(keys.map((k) => 'proxy_cache_fence:' + k))).filter((v) => v === state.legacy).length,
        3201,
      );
      assert.equal(await f.digest(), before);
      f.relay.setEvalDelay(12);
      const base = 'http://' + ctx.run(f.guarded, 'port', 'viewer', '8787');
      f.green();
      assert.ok((await f.bytes(base, '100', true)).equals(f.colors[2]));
      await until(async () => {
        const v = await raw.get('proxy_cache:100:' + f.url);
        return !!v && Buffer.from(JSON.parse(v).d, 'base64').equals(f.colors[2]);
      }, 'green L1');
      await f.relay.release();
      assert.ok((await f.bytes(base, '100')).equals(f.colors[2]));
      assert.equal(f.calls(), 4);
      t.diagnostic(
        'BEGIN canceled/transport closed in ' +
          elapsed +
          'ms; backend and lease released; unchanged 3201-row archive completed with >30s latency under independent step deadlines',
      );
    } finally {
      await gate.close();
    }
  },
);

for (const window of ['retire', 'writer'] as const)
  test(
    'approved snapshots survive mutable config changed at ' + window + ' execution',
    { timeout: 300000 },
    async (t) => {
      const f = await mediaFixture(t),
        { ctx, pg, raw, master } = f;
      await pg.query("update accounts set label='approved-original' where account_id='100'");
      const pgID = ctx.run(f.native, 'ps', '-q', 'postgres'),
        dump = execFileSync('docker', ['exec', pgID, 'pg_dump', '-U', 'postgres', '-Fc', 'weibogroup'], {
          maxBuffer: 48 * 1024 * 1024,
        });
      await pg.query('create database review_copy template template0');
      execFileSync(
        'docker',
        ['exec', '-i', pgID, 'pg_restore', '-U', 'postgres', '--exit-on-error', '-d', 'review_copy'],
        { input: dump, stdio: 'pipe' },
      );
      const copy = new Pool({
        connectionString:
          'postgres://postgres:postgres@' + ctx.run(f.native, 'port', 'postgres', '5432') + '/review_copy',
      });
      try {
        await copy.query("update accounts set label='must-not-serve-copy' where account_id='100'");
        await f.seed();
        f.relay.setEvalDelay(12);
        const originalDigest = await f.digest(),
          copyDigest = (
            await copy.query(
              "select md5(string_agg(to_jsonb(t)::text,'' order by cache_key)) d from proxy_cache t",
            )
          ).rows[0].d;
        const dir = join(ctx.dir, 'docker-wrapper');
        mkdirSync(dir);
        const marker = join(dir, 'changed'),
          real = execFileSync('which', ['docker'], { encoding: 'utf8' }).trim();
        writeFileSync(
          join(dir, 'docker'),
          '#!' +
            process.execPath +
            '\n' +
            `const fs=require('fs'),cp=require('child_process'),args=process.argv.slice(2);const hit=${JSON.stringify(window)}==='retire'?args.includes('-retire-media-generation'):args.includes('up')&&args.includes('viewer-rollback');if(hit&&!fs.existsSync(${JSON.stringify(marker)})){fs.writeFileSync(${JSON.stringify(ctx.config)},${JSON.stringify(JSON.stringify({ ...f.cfg, databaseUrl: f.cfg.databaseUrl.replace('/weibogroup', '/review_copy') }))});fs.writeFileSync(${JSON.stringify(marker)},'changed')}const result=cp.spawnSync(${JSON.stringify(real)},args,{stdio:'inherit'});process.exit(result.status??1);`,
        );
        chmodSync(join(dir, 'docker'), 0o755);
        ctx.fixture.env.PATH = dir + ':' + process.env.PATH;
        const result = await handback(ctx, [f.transport]).done;
        record(t, 'mutation immediately before ' + window, result);
        assert.equal(readFileSync(marker, 'utf8'), 'changed');
        const state = JSON.parse((await raw.get(master + ':retirement'))!);
        assert.equal(state.complete, true);
        assert.equal(state.count, 3201);
        assert.equal(await f.digest(), originalDigest);
        assert.equal(
          (
            await copy.query(
              "select md5(string_agg(to_jsonb(t)::text,'' order by cache_key)) d from proxy_cache t",
            )
          ).rows[0].d,
          copyDigest,
        );
        if (window === 'retire') {
          assert.equal(result.code, 1);
          assert.match(result.text, /PG identity\/schema differs/);
          noLegacy(ctx);
          writeFileSync(ctx.config, JSON.stringify(f.cfg));
          const retry = await handback(ctx, [f.transport]).done;
          assert.equal(retry.code, 0, retry.text);
          assert.equal(JSON.parse((await raw.get(master + ':retirement'))!).operation, state.operation);
        } else assert.equal(result.code, 0, result.text);
        const response = await https(
          ctx.fixture,
          'GET',
          'https://' + ctx.run(f.guarded, 'port', 'nginx', '8443') + '/api/admin/accounts',
          f.h,
        );
        assert.equal(response.status, 200);
        assert.equal(
          JSON.parse(response.text).accounts.find((a: any) => a.accountId === '100').label,
          'approved-original',
        );
        assert.equal(
          (await copy.query("select label from accounts where account_id='100'")).rows[0].label,
          'must-not-serve-copy',
        );
        if (window === 'writer') {
          await pg.query(
            "insert into groups(account_id,group_id,name,updated_at) values('100','200','export',1)",
          );
          await pg.query(
            "insert into messages(account_id,group_id,message_id,message_time,content,raw_json,inserted_at,updated_at) values('100','200','1',1,'approved export fixture','{}',1,1)",
          );
          const base = 'https://' + ctx.run(f.guarded, 'port', 'nginx', '8443');
          const submitted = await https(
            ctx.fixture,
            'POST',
            base + '/api/admin/export/jobs/messages',
            { ...f.h, 'content-type': 'application/json' },
            JSON.stringify({ accountId: '100', groupId: '200', format: 'csv', locale: 'en' }),
          );
          assert.equal(submitted.status, 202);
          const id = JSON.parse(submitted.text).job.id;
          await until(async () => {
            const result = await https(ctx.fixture, 'GET', base + '/api/admin/export/jobs', f.h);
            assert.equal(result.status, 200);
            const job = JSON.parse(result.text).jobs.find((job: any) => job.id === id);
            assert.ok(job);
            if (job.status === 'failed') assert.fail('approved export worker failed: ' + job.errorCode);
            return job.status === 'ready';
          }, 'real TS export through approved pool');
          const csv = await https(
            ctx.fixture,
            'GET',
            base + '/api/admin/export/jobs/' + id + '/download',
            f.h,
          );
          assert.equal(csv.status, 200);
          assert.match(csv.text, /approved export fixture/);
        }
        await f.relay.release();
        t.diagnostic(
          window +
            ': approved original PG was used; copy unchanged; public HTTP original; mutable file did not redirect retirement or startup',
        );
      } finally {
        await copy.end();
      }
    },
  );
