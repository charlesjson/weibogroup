import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, chmodSync, existsSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { mediaFixture } from './retirement-media';
import { handback, inspect, https, record } from './retirement-fixture';
import { until } from '../../pr2/support';

test(
  'retry after verified TS publishes and before the coordinator records acceptance',
  { timeout: 300000 },
  async (t) => {
    const f = await mediaFixture(t),
      { ctx, pg, raw } = f;
    const wrapper = join(ctx.dir, 'journal-window'),
      started = join(ctx.dir, 'started'),
      proceed = join(ctx.dir, 'proceed');
    const journalPath = join(ctx.fixture.env.WG_HANDBACK_STATE_DIR!, 'journal.json');
    const originalPATH = ctx.fixture.env.PATH;
    mkdirSync(wrapper);
    const real = execFileSync('which', ['docker'], { encoding: 'utf8' }).trim();
    const step =
      "const fs=require('fs'),cp=require('child_process'),a=process.argv.slice(2);const r=cp.spawnSync(" +
      JSON.stringify(real) +
      ",a,{stdio:'inherit'});if(r.status===0&&a.includes('up')&&a.at(-1)==='viewer-rollback'&&!fs.existsSync(" +
      JSON.stringify(started) +
      ')){fs.writeFileSync(' +
      JSON.stringify(started) +
      ",'started');let wait=0;while(!fs.existsSync(" +
      JSON.stringify(proceed) +
      ")&&++wait<1200){Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,50)}process.kill(process.ppid,'SIGKILL')}process.exit(r.status??1)";
    writeFileSync(join(wrapper, 'docker'), '#!' + process.execPath + '\n' + step);
    chmodSync(join(wrapper, 'docker'), 0o755);
    ctx.fixture.env.PATH = wrapper + ':' + originalPATH;
    const attempt = handback(ctx, [f.transport]);
    try {
      await until(() => existsSync(started), 'writer healthy before handoff finalization', 95000);
      const j = JSON.parse(readFileSync(journalPath, 'utf8'));
      assert.equal(j.accepted, false);
      const base = 'http://' + ctx.run(f.guarded, 'port', 'viewer', '8787');
      f.green();
      assert.ok((await f.bytes(base, '100', true)).equals(f.colors[2]));
      await f.relay.release();
      const key = '100:' + f.url,
        cache = 'proxy_cache:' + key,
        fence = 'proxy_cache_fence:' + key;
      const previous = await raw.get(cache),
        beforeFence = await raw.get(fence);
      assert.ok(previous && Buffer.from(JSON.parse(previous).d, 'base64').equals(f.colors[2]));
      assert.ok(beforeFence?.includes('|'));
      writeFileSync(proceed, 'go');
      const ended = await attempt.done;
      assert.notEqual(ended.code, 0);
      ctx.fixture.env.PATH = originalPATH;
      const same = await handback(ctx, [f.transport]).done;
      record(t, 'resume with active approved writer after coordinator exited', same);
      assert.equal(same.code, 0, same.text);
      const l1 = await raw.get(cache),
        newFence = await raw.get(fence),
        j2 = JSON.parse(readFileSync(journalPath, 'utf8'));
      const pgrow = (await pg.query('select data from proxy_cache where cache_key=$1', [key])).rows[0].data;
      const newBase = 'http://' + ctx.run(f.guarded, 'port', 'viewer', '8787');
      assert.equal(l1, previous);
      assert.equal(newFence, beforeFence);
      assert.equal(j2.original.instance, j.original.instance);
      assert.equal(j2.accepted, true);
      const read = await fetch(newBase + f.path('100'), { headers: f.h });
      const readback = Buffer.from(await read.arrayBuffer());
      if (read.status !== 200)
        t.diagnostic(
          JSON.stringify({
            status: read.status,
            error: readback.toString(),
            master: await raw.get(f.master),
            fence: await raw.get(fence),
            cacheRetained: (await raw.get(cache)) === previous,
            clients: (await raw.clientList())
              .filter((c) => c.name === 'weibogroup-approved-media')
              .map((c) => ({ id: c.id, db: c.db })),
          }),
        );
      assert.equal(read.status, 200);
      assert.ok(readback.equals(f.colors[2]));
      assert.equal(f.calls(), 4);
      t.diagnostic(
        JSON.stringify({
          interrupted: true,
          retryExit: same.code,
          originalOperation: j.original.instance,
          sameOperation: j2.original.instance === j.original.instance,
          accepted: j2.accepted,
          fenceBefore: beforeFence,
          fenceAfter: newFence,
          l1Retained: l1 === previous,
          pgGreen: pgrow.equals(f.colors[2]),
          firstPublicReadGreen: readback.equals(f.colors[2]),
          afterReadRepaired: !!(await raw.get(cache)),
          sourceCalls: f.calls(),
          otherApp: await raw.get('unrelated:business'),
        }),
      );
    } finally {
      if (!existsSync(proceed)) writeFileSync(proceed, 'go');
      await attempt.done;
    }
  },
);
