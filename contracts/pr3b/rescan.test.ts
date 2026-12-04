import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { join } from 'node:path';
import { writeFileSync, mkdirSync, readFileSync, existsSync } from 'node:fs';
import { Pool } from 'pg';
import { chromium } from 'playwright';
import { database, sandbox, child, success, until } from '../pr2/support';
import { freePort, oldTree, start } from '../pr3a/process';
import { commitGate } from './commit-gate';
import { displayedPurge, request, cookie, check, password, groups } from './http';

test(
  'the account card starts a targeted Go attempt and the shipped collector fences late, mismatched and expired confirmations',
  { timeout: 150000 },
  async (t) => {
    const dir = sandbox(t, 'pr3b-qr-'),
      release = oldTree(dir),
      db = await database(t),
      profiles = join(dir, 'profiles'),
      port = await freePort();
    mkdirSync(profiles);
    const pool = new Pool({ connectionString: db.url });
    const pending: ServerResponse[] = [];
    const origin = createServer((req, res) => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/qr-start')
        res.end(JSON.stringify({ state: 'awaiting_scan', image: 'data:image/png;base64,iVBORw0KGgo=' }));
      else if (req.url === '/qr-check') pending.push(res);
      else res.writeHead(404).end();
    });
    origin.listen(0, '127.0.0.1');
    await once(origin, 'listening');
    const addr = origin.address();
    assert.ok(addr && typeof addr === 'object');
    // Only the upstream QR transport is synthetic. GoSession, the collector
    // loop, completeQr and generation-conditional writes run from the released tree.
    const bridge = join(dir, 'qr-transport.cjs');
    writeFileSync(
      bridge,
      `#!/usr/bin/env node
 const lines=require('node:readline').createInterface({input:process.stdin});
 lines.on('line',async line=>{const {id,op}=JSON.parse(line);if(!['qr-check','qr-start'].includes(op))process.exit(2);
 const result=await (await fetch(process.env.QR_PEER+'/'+op)).json();process.stdout.write(JSON.stringify({id,result})+'\\n')});`,
      { mode: 0o700 },
    );
    const config = { profilesRootDir: profiles, redisUrl: false };
    let v = await start(t, 'ts', dir, release, db.url, port, [], config);
    const reg = async (username: string) => {
      const res = await request(v.base, '/api/auth/register', 'POST', { username, password: password() });
      return { id: check(res, 201).user.id, h: { cookie: cookie(res) } };
    };
    const admin = await reg('admin'),
      own = await reg('owner');
    const req = (path: string, method = 'GET', body?: unknown, h: Record<string, string> = own.h) =>
      request(v.base, path, method, body, h);
    for (const [id, label] of [
      ['a', 'First'],
      ['b', 'Second'],
    ])
      check(
        await req('/api/admin/accounts', 'POST', { accountId: id, label, profileDir: join(profiles, id) }),
        200,
      );
    await pool.query(
      "update accounts set uid=case account_id when 'a' then '10001' else '10002' end,cookies_json='[]',session_status='needs-login' where owner_user_id=$1",
      [own.id],
    );
    await v.stop();
    const gate = await commitGate(db.url);
    const go = () => start(t, 'go', dir, dir, gate.url, port, groups, config);
    v = await go();
    const prefix = '/api/admin/onboarding';
    const create = async (id: string) =>
      check(await req(prefix, 'POST', { mode: 'qr', targetAccountId: id }), 200).session.id as number;
    check(await req(prefix, 'POST', { mode: 'qr', targetAccountId: 'a' }, admin.h), 404);
    check(await req(prefix, 'POST', { mode: 'sms' }), 400);
    const concurrent = await Promise.all([create('a'), create('b')]);
    assert.equal(concurrent.length, 2);
    const counts = (
      await pool.query(
        'select status,count(*)::int n from account_onboarding_sessions group by status order by status',
      )
    ).rows;
    assert.deepEqual(counts, [
      { status: 'canceled', n: 1 },
      { status: 'pending', n: 1 },
    ]);
    for (const id of concurrent) check(await req(prefix + '/' + id + '/cancel', 'POST'), 200);
    const legacy = child(
      process.execPath,
      [
        '--import',
        'tsx',
        '-e',
        `(async()=>{const db=await require('./src/db/index.ts').ChatDatabase.open(process.env.WEIBO_CHAT_DB_URL);
 let stop=false;process.on('SIGTERM',()=>stop=true);console.log('ready');try{await require('./src/services/collector/onboarding.ts').runOnboardingLoop(db,{profilesRootDir:process.env.PROFILES},()=>{},()=>stop)}finally{await db.close()}})().catch(()=>{process.exitCode=1})`,
      ],
      release,
      {
        WEIBO_CHAT_DB_URL: db.url,
        WEIBO_COLLECTOR_API: bridge,
        QR_PEER: 'http://127.0.0.1:' + addr.port,
        PROFILES: profiles,
      },
    );
    const state = async (id: number) => check(await req(prefix + '/' + id), 200).session;
    const claim = async (id: number) => {
      await until(
        async () => (await state(id)).status === 'awaiting_scan',
        'released collector claimed QR',
        12000,
      );
      const s = await state(id),
        raw = (
          await pool.query(
            'select qr_expires_at,created_at,updated_at from account_onboarding_sessions where id=$1',
            [id],
          )
        ).rows[0];
      assert.deepEqual(
        [s.qrExpiresAt, s.createdAt, s.updatedAt],
        [raw.qr_expires_at, raw.created_at, raw.updated_at],
      );
      assert.ok(s.qrExpiresAt > Date.now() / 1000 && s.qrExpiresAt < Date.now() / 1000 + 92);
      assert.ok(s.qrImage);
      await until(() => pending.length > 0, 'waiting upstream QR check', 8000);
    };
    const confirm = (uid: string) =>
      pending.shift()!.end(
        JSON.stringify({
          state: 'confirmed',
          primary: { profile: { id: uid, screen_name: 'fixture' } },
          cookies: [{ name: 'fixture', value: 'synthetic-' + uid }],
        }),
      );
    const inspect = async (id: string) =>
      (
        await pool.query(
          'select session_generation g,session_status s,uid,label,profile_dir from accounts where account_id=$1',
          [id],
        )
      ).rows[0];
    try {
      await until(() => legacy.stdout().includes('ready'), 'old collector startup');
      const browser = await chromium.launch({ headless: true });
      try {
        const page = await browser.newPage();
        await page.route('**/*', (route) =>
          new URL(route.request().url()).origin === v.base ? route.continue() : route.abort(),
        );
        await page.context().addCookies([{ name: 'wg_session', value: own.h.cookie.slice(11), url: v.base }]);
        await page.goto(v.base + '/admin.html');
        await page.getByRole('button', { name: '重新扫码 · First' }).click();
        const dialog = page.getByRole('dialog', { name: '重新扫码' });
        const response = page.waitForResponse(
          (res) => res.url() === v.base + prefix && res.request().method() === 'POST',
        );
        await dialog.getByRole('button', { name: /扫码登录/ }).click();
        const res = await response;
        assert.deepEqual(res.request().postDataJSON(), { mode: 'qr', targetAccountId: 'a' });
        const dto = (await res.json()).session;
        await claim(dto.id);
        check(await req(prefix + '/' + dto.id + '/cancel', 'POST', undefined, admin.h), 404);
        const cancel = page.waitForResponse(
          (res) => res.url() === v.base + prefix + '/' + dto.id + '/cancel',
        );
        await dialog.getByRole('button', { name: '关闭' }).click();
        assert.equal((await (await cancel).json()).session.status, 'canceled');
        confirm('10001');
        assert.equal((await state(dto.id)).status, 'canceled');
      } finally {
        await browser.close();
      }
      const wrong = await create('b');
      await claim(wrong);
      confirm('10001');
      await until(async () => (await state(wrong)).status === 'failed', 'wrong identity');
      assert.equal((await state(wrong)).error, 'UID_MISMATCH');
      const expired = await create('a');
      await claim(expired);
      await pool.query('update account_onboarding_sessions set qr_expires_at=1 where id=$1', [expired]);
      assert.equal((await state(expired)).qrImage, null);
      confirm('10001');
      await until(async () => (await state(expired)).status === 'expired', 'expired confirmation');
      assert.equal((await inspect('a')).g, 0);
      assert.equal((await inspect('b')).g, 0);
      for (const [id, uid, label] of [
        ['a', '10001', 'First'],
        ['b', '10002', 'Second'],
      ]) {
        const qr = await create(id);
        await claim(qr);
        if (id === 'a') {
          const path = join(profiles, id),
            route = '/api/admin/accounts/' + id;
          mkdirSync(path, { recursive: true });
          writeFileSync(join(path, 'retained'), 'original profile');
          check(await req(route + '/archive', 'POST'), 200);
          const identity = async () =>
            (
              await pool.query(
                'select a.xmin::text ver,i.instance_id,a.session_generation generation from accounts a join viewer_account_instances i using(account_id) where account_id=$1',
                [id],
              )
            ).rows[0];
          const before = await identity();
          const confirmed = await displayedPurge(v.base, id, own.h);
          gate.arm('aborted');
          const purge = request(v.base, route, 'DELETE', undefined, confirmed);
          await until(() => gate.pid() > 0, 'purge transaction disconnected before commit');
          gate.disconnect(true);
          check(await purge, 503);
          await v.stop();
          assert.equal(existsSync(path), false);
          confirm(uid);
          await until(
            async () => (await identity()).generation === 1,
            'released collector completed original rescan while Go stopped',
          );
          const after = await identity();
          assert.notEqual(before.ver, after.ver);
          assert.equal(before.instance_id, after.instance_id);
          gate.online();
          v = await go();
          check(await req(route + '/restore', 'POST'), 200);
          assert.equal(readFileSync(join(path, 'retained'), 'utf8'), 'original profile');
        } else {
          confirm(uid);
        }
        await until(
          async () => (await state(qr)).status === 'success',
          'old collector completed targeted attempt',
        );
        assert.deepEqual(await inspect(id), {
          g: 1,
          s: 'active',
          uid,
          label,
          profile_dir: join(profiles, id),
        });
        assert.equal(check(await req(prefix + '/' + qr + '/cancel', 'POST'), 200).session.status, 'success');
      }
      const fence = `(async()=>{const db=await require('./src/db/index.ts').ChatDatabase.open(process.env.WEIBO_CHAT_DB_URL);try{const account=await db.accounts.getAccount('a');const rotated=await db.accounts.rotateCookies('a',account.ownerUserId,account.cookiesJson,'[]',0);await db.accounts.updateSessionStatus('a','needs-login',undefined,0);console.log(rotated)}finally{await db.close()}})()`;
      assert.equal(
        (
          await success(
            child(process.execPath, ['--import', 'tsx', '-e', fence], release, { WEIBO_CHAT_DB_URL: db.url }),
          )
        ).trim(),
        'false',
      );
      assert.equal((await inspect('a')).s, 'active');
      await v.stop();
      v = await start(t, 'ts', dir, release, db.url, port, [], config);
      check(await req('/api/auth/me'), 200);
      assert.deepEqual(
        check(await req('/api/admin/accounts'), 200).accounts.map((a: any) => a.sessionStatus),
        ['active', 'active'],
      );
    } finally {
      for (const res of pending.splice(0)) res.end('{"state":"expired"}');
      legacy.proc.kill('SIGTERM');
      try {
        await success(legacy);
      } finally {
        await v.stop();
        await gate.close();
        await pool.end();
        origin.close();
        await once(origin, 'close');
      }
    }
  },
);
