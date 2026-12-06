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

test(
  'current unsettled receipt blocks a recovered native before stopping',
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

      writeFileSync(config, JSON.stringify(f.cfg));
      const liveID = ctx.run(f.native, 'ps', '-q', 'viewer'),
        nginxID = ctx.run(f.native, 'ps', '-q', 'nginx');
      const sql =
        "insert into viewer_send_receipts(owner_user_id,request_key,account_id,group_id,request_hash,operation,state,created_at,updated_at) select owner_user_id,'review-recovery-receipt',account_id,'200','fixture-hash','text','unknown',1,1 from accounts where account_id='100'";
      await pg.query(sql);
      const ctl = JSON.parse(
        await dockerText([
          'exec',
          liveID,
          '/app/bin/native-viewer',
          '-handoff-status',
          '-handoff-dir',
          '/tmp/weibogroup-viewer-handoff',
        ]),
      );
      assert.equal(ctl.unsettled, 1);
      assert.equal(ctl.sendUnsettled, 1);
      const same = await handback(ctx, [f.transport, overlay]).done;
      record(t, 'preexisting unsettled in recovered native', same);
      assert.equal(same.code, 1);
      noLegacy(ctx);
      assert.match(same.text, /preflight: unsettled=1/);
      assert.doesNotMatch(same.text, /draining:/);
      assert.equal(inspect(liveID).State.Running, true);
      assert.equal(inspect(nginxID).State.Running, true);
      const state = async () =>
        (await pg.query("select state from viewer_send_receipts where request_key='review-recovery-receipt'"))
          .rows[0].state;
      assert.equal(await state(), 'unknown');
      const result = {
        liveUnsettled: ctl.unsettled,
        savedOriginalUnsettled: journal.original.unsettled,
        preflight: same.text.match(/preflight: unsettled=(\d+)/)?.[1],
        final: same.text.match(/final: unsettled=(\d+)/)?.[1],
        viewer: inspect(liveID).State.Status,
        nginx: inspect(nginxID).State.Status,
        privateRunning: false,
        receipt: await state(),
        opUnchanged: JSON.parse((await raw.get(master + ':retirement'))!).operation === cp.operation,
      };
      t.diagnostic(JSON.stringify(result));
      // Resume exactly these native services and demonstrate that the pending receipt still exists.
      assert.equal(inspect(liveID).State.Running, true);
      const tls = 'https://' + ctx.run(f.native, 'port', 'nginx', '8443');
      await until(async () => {
        try {
          return (await https(ctx.fixture, 'GET', tls + '/api/auth/me', f.h)).status === 200;
        } catch {
          return false;
        }
      }, 'native session back');
      record(t, 'HTTPS session back; synthetic receipt retained', {
        code: 0,
        text: 'original session=200; unknown receipt present=' + String((await state()) === 'unknown'),
      });
      await f.relay.release();
    } finally {
      await copy.end();
    }
  },
);
