import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, copyFileSync, readFileSync, writeFileSync, existsSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { once } from 'node:events';
import { Pool } from 'pg';
import WebSocket from 'ws';
import { database, sandbox, until } from '../pr2/support';
import { oldTree, start, freePort } from '../pr3a/process';
import { request, check, cookie, password, groups } from '../pr3b/http';

test(
  'native jobs WS reads durable TS export transitions, isolates owners and survives reconnect/cleanup',
  { timeout: 120000 },
  async (t) => {
    const dir = sandbox(t, 'pr3c-export-'),
      old = oldTree(dir),
      db = await database(t),
      pool = new Pool({ connectionString: db.url });
    const sockets: WebSocket[] = [];
    const open = async (base: string, h: Record<string, string>) => {
      const ws = new WebSocket(base.replace('http:', 'ws:') + '/ws?live=1&jobs=1', {
        headers: { ...h, origin: base },
      });
      sockets.push(ws);
      const frames: any[] = [];
      ws.on('message', (body) => frames.push(JSON.parse(body.toString())));
      await once(ws, 'open');
      await until(() => frames.some((x) => x.type === 'ready'), 'ready');
      return { ws, frames };
    };
    const statuses = (frames: any[], id: string) =>
      frames.filter((x) => x.task === 'export' && x.id === id).map((x) => x.status);
    try {
      const gateFile = join(dir, 'hold-export-running'),
        preload = join(dir, 'hold-export.cjs');
      writeFileSync(
        preload,
        `const fs=require('node:fs');const p=require('node:fs/promises');const rename=p.rename;p.rename=async(from,to)=>{if(String(to).endsWith('.json')&&fs.existsSync(process.env.EXPORT_GATE)&&JSON.parse(fs.readFileSync(from,'utf8')).status==='running'){while(fs.existsSync(process.env.EXPORT_GATE))await new Promise(r=>setTimeout(r,20))}return rename(from,to)}`,
      );
      const port = await freePort(),
        cfg = { redisUrl: false, profilesRootDir: dir };
      let legacy = await start(t, 'ts', dir, old, db.url, port, [], cfg, {
        PG_POOL_MAX: '5',
        NODE_OPTIONS: '--require ' + preload,
        EXPORT_GATE: gateFile,
      });
      const user = async (username: string) => {
        const res = await request(legacy.base, '/api/auth/register', 'POST', {
          username,
          password: password(),
        });
        check(res, 201);
        return { cookie: cookie(res) };
      };
      const a = await user('alice'),
        b = await user('bob');
      check(
        await request(
          legacy.base,
          '/api/admin/accounts',
          'POST',
          { accountId: '100', profileDir: dir + '/account' },
          a,
        ),
        200,
      );
      await pool.query(
        "insert into groups(account_id,group_id,name,updated_at) values('100','200','fixture',1)",
      );
      await pool.query(
        "insert into messages(account_id,group_id,message_id,message_time,content,raw_json,inserted_at,updated_at) values('100','200','1',100,'export fixture','{}',1,1)",
      );
      const exportDir = join(old, 'data', 'exports');
      const before = await open(legacy.base, a);
      const body = { accountId: '100', groupId: '200', format: 'csv', locale: 'en' };
      const original = check(
        await request(legacy.base, '/api/admin/export/jobs/messages', 'POST', body, a),
        202,
      ).job;
      await until(() => statuses(before.frames, original.id).includes('ready'), 'frozen export completed');
      assert.deepEqual(statuses(before.frames, original.id), ['queued', 'running', 'ready']);
      const download = async (base: string, id: string) => {
        const r = await fetch(base + '/api/admin/export/jobs/' + id + '/download', { headers: a });
        assert.equal(r.status, 200);
        return Buffer.from(await r.arrayBuffer());
      };
      const originalCSV = await download(legacy.base, original.id);
      assert.match(originalCSV.toString('utf8'), /export fixture/);
      // Pause the frozen process at its actual atomic queued->running rename.
      // Source remains 4562a69; the I/O gate is removed before rendering/download.
      const frozenGo = await start(
        t,
        'go',
        dir,
        dir,
        db.url,
        await freePort(),
        ['-groups', groups[1] + ',realtime', '-legacy-url', legacy.base, '-legacy-export-dir', exportDir],
        cfg,
      );
      const frozenNative = await open(frozenGo.base, a),
        frozenForeign = await open(frozenGo.base, b);
      writeFileSync(gateFile, 'hold');
      let queued: any;
      try {
        queued = check(
          await request(frozenGo.base, '/api/admin/export/jobs/messages', 'POST', body, a),
          202,
        ).job;
        await until(
          () => statuses(frozenNative.frames, queued.id).includes('queued'),
          'native observes frozen queued',
        );
        assert.equal(
          JSON.parse(readFileSync(join(exportDir, queued.id + '.json'), 'utf8')).realtimeTransitions,
          undefined,
        );
        await new Promise((r) => setTimeout(r, 2300));
        assert.deepEqual(statuses(frozenNative.frames, queued.id), ['queued']);
      } finally {
        unlinkSync(gateFile);
      }
      await until(() => statuses(before.frames, queued.id).includes('ready'), 'frozen queue finishes');
      await until(
        () => statuses(frozenNative.frames, queued.id).includes('ready'),
        'native observes frozen terminal without reconnect',
      );
      const observed = statuses(frozenNative.frames, queued.id);
      assert.equal(observed[0], 'queued');
      assert.equal(observed.at(-1), 'ready');
      assert.equal(new Set(observed).size, observed.length);
      assert.equal(statuses(frozenForeign.frames, queued.id).length, 0);
      assert.ok((await download(frozenGo.base, queued.id)).equals(originalCSV));
      await new Promise((r) => setTimeout(r, 2300));
      assert.deepEqual(statuses(frozenNative.frames, queued.id), observed);
      await frozenGo.stop();
      await legacy.stop();
      // Only the persistence adapter is added to the frozen TS executor. Rendering,
      // request handling and its actual entry remain the released implementation.
      copyFileSync(
        resolve('src/viewer/services/export-jobs.ts'),
        join(old, 'src/viewer/services/export-jobs.ts'),
      );
      legacy = await start(t, 'ts', dir, old, db.url, port, [], cfg, { PG_POOL_MAX: '5' });
      assert.ok(existsSync(exportDir));
      const extra = process.env.WEIBO_3C_BASELINE ? [] : ['-legacy-export-dir', exportDir];
      let go = await start(
        t,
        'go',
        dir,
        dir,
        db.url,
        await freePort(),
        ['-groups', groups[1] + ',realtime', '-legacy-url', legacy.base, ...extra],
        cfg,
      );
      const ts = await open(legacy.base, a),
        native = await open(go.base, a),
        foreign = await open(go.base, b);
      const job = check(await request(go.base, '/api/admin/export/jobs/messages', 'POST', body, a), 202).job;
      await until(() => statuses(ts.frames, job.id).includes('ready'), 'TS progress');
      await until(() => statuses(native.frames, job.id).includes('ready'), 'native durable progress');
      assert.deepEqual(statuses(native.frames, job.id), statuses(ts.frames, job.id));
      assert.deepEqual(statuses(native.frames, job.id), ['queued', 'running', 'ready']);
      assert.equal(statuses(foreign.frames, job.id).length, 0);
      assert.ok((await download(go.base, job.id)).equals(originalCSV));
      const listed = check(await request(go.base, '/api/admin/export/jobs', 'GET', undefined, a), 200);
      assert.equal(JSON.stringify(listed).includes('realtimeTransitions'), false);
      await go.stop();
      go = await start(
        t,
        'go',
        dir,
        dir,
        db.url,
        await freePort(),
        ['-groups', groups[1] + ',realtime', '-legacy-url', legacy.base, ...extra],
        cfg,
      );
      const resumed = await open(go.base, a);
      await until(() => statuses(resumed.frames, job.id).includes('ready'), 'reconnected current state');
      assert.deepEqual(statuses(resumed.frames, job.id), ['ready']);
      await legacy.stop();
      for (const id of [original.id, queued.id, job.id]) {
        const file = join(exportDir, id + '.json');
        const record = JSON.parse(readFileSync(file, 'utf8'));
        record.expiresAt = 1;
        writeFileSync(file, JSON.stringify(record));
      }
      legacy = await start(t, 'ts', dir, old, db.url, port, [], cfg, { PG_POOL_MAX: '5' });
      await until(
        () => !existsSync(join(exportDir, job.id + '.json')) && !existsSync(join(exportDir, job.id + '.bin')),
        'legacy cleanup',
      );
      const clean = await open(go.base, a);
      await new Promise((r) => setTimeout(r, 2300));
      assert.equal(clean.frames.filter((x) => x.task === 'export').length, 0);
      await go.stop();
      await legacy.stop();
    } finally {
      for (const ws of sockets) ws.terminate();
      await pool.end();
    }
  },
);
