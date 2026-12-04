import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { Pool } from 'pg';
import { chromium, type Page } from 'playwright';
import { reference, sandbox, database, until } from '../pr2/support';
import { freePort, launch, start, releaseSha } from '../pr3a/process';
import { commitGate } from './commit-gate';
import { check, request, cookie, password, groups, displayedPurge } from './http';

const rollbackSha = 'e50600671d26e08c05d641b648349a516f70cb0e';
function extract(sha: string, root: string, files: string[]) {
  const archive = execFileSync('git', ['archive', sha, ...files], { maxBuffer: 64 << 20 });
  execFileSync('tar', ['-xf', '-', '-C', root], { input: archive });
}

async function openDialog(page: Page, base: string, id: string) {
  await page.goto(base + '/admin.html');
  await page.locator('.archived-accounts .account-card').filter({ hasText: id }).click();
  await page.getByRole('button', { name: '永久删除账号' }).click();
  await page.getByPlaceholder(id, { exact: true }).fill(id);
}
async function submit(page: Page, path: string, expected: number, tag: string | null) {
  const sent = page.waitForResponse(
    (r) => new URL(r.url()).pathname === path && r.request().method() === 'DELETE',
  );
  await page.locator('button[form="admin-confirm-dialog-form"]').click();
  const reply = await sent;
  assert.equal(reply.status(), expected);
  assert.equal(await reply.request().headerValue('if-match'), tag);
}

test(
  'public handback keeps both old binaries behind the purge guard and binds already-open dialogs',
  { timeout: 180000 },
  async (t) => {
    const dir = sandbox(t, 'pr3b-rollback-'),
      old = reference(dir, releaseSha),
      rollback = join(dir, 'rollback');
    // Build the shipped admin bundle in its own tree: it sends an unconditional DELETE.
    extract(releaseSha, old, ['frontend', 'vite.config.ts', 'package.yml']);
    execFileSync(process.execPath, [resolve('node_modules/vite/bin/vite.js'), 'build'], {
      cwd: old,
      stdio: 'pipe',
    });
    mkdirSync(rollback);
    extract(rollbackSha, rollback, ['cmd/weibogroup-viewer', 'internal', 'drizzle-pg', 'go.mod', 'go.sum']);
    const rollbackBin = join(rollback, 'viewer');
    execFileSync('go', ['build', '-o', rollbackBin, './cmd/weibogroup-viewer'], { cwd: rollback });
    const target = await database(t),
      pg = new Pool({ connectionString: target.url }),
      gate = await commitGate(target.url);
    const port = await freePort(),
      profiles = join(dir, 'profiles'),
      cfg = { profilesRootDir: profiles, redisUrl: false };
    mkdirSync(profiles);
    const ts = await start(t, 'ts', dir, old, target.url, await freePort(), [], cfg);
    const oldGo = await start(
      t,
      'go',
      dir,
      dir,
      target.url,
      await freePort(),
      ['-groups', 'legacy', '-legacy-url', ts.base],
      cfg,
      { WEIBO_CHAT_TEST_VIEWER_BIN: rollbackBin },
    );
    const boot = (args: string[]) => start(t, 'go', dir, dir, gate.url, port, args, cfg);
    let front = await boot(groups);
    const reg = async (username: string) => {
      const r = await request(front.base, '/api/auth/register', 'POST', { username, password: password() });
      check(r, 201);
      return { cookie: cookie(r) };
    };
    const h = await reg('owner'),
      other = await reg('other');
    const route = (id: string) => '/api/admin/accounts/' + id;
    const create = async (base: string, id: string, label: string, cred = h) => {
      const path = join(profiles, id);
      check(
        await request(base, '/api/admin/accounts', 'POST', { accountId: id, label, profileDir: path }, cred),
        200,
      );
      mkdirSync(path);
      writeFileSync(join(path, 'fixture'), label);
      if (cred === h) {
        await pg.query("insert into groups(account_id,group_id,name,updated_at) values($1,'7',$2,1)", [
          id,
          label,
        ]);
        await pg.query(
          "insert into messages(account_id,group_id,message_id,message_time,content,raw_json,inserted_at,updated_at) values($1,'7','9007199254740993',1,$2,'{}',1,1)",
          [id, label],
        );
        check(await request(base, route(id) + '/archive', 'POST', undefined, h), 200);
      }
    };
    const snapshot = async (id: string) => ({
      rows: (
        await pg.query(
          `select to_jsonb(a) as account,i.instance_id,m.message_id,m.content,g.name from accounts a
   join viewer_account_instances i using(account_id) join groups g using(account_id) join messages m using(account_id,group_id) where a.account_id=$1`,
          [id],
        )
      ).rows,
      bytes: readFileSync(join(profiles, id, 'fixture'), 'utf8'),
    });
    const receipts = async (id: string) =>
      (
        await pg.query(
          'select result is not null as committed,settled from viewer_account_purges where account_id=$1',
          [id],
        )
      ).rows;
    const browser = await chromium.launch();
    const browserContext = await browser.newContext();
    await browserContext.route('**/*', (r) =>
      new URL(r.request().url()).origin === front.base ? r.continue() : r.abort(),
    );
    await browserContext.addCookies([
      { name: 'wg_session', value: h.cookie.slice('wg_session='.length), url: front.base },
    ]);
    try {
      for (const id of ['settled', 'pending', 'fresh']) await create(front.base, id, 'first ' + id);
      await create(front.base, 'control', 'other owner', other);
      const tags: Record<string, Record<string, string>> = {};
      for (const id of ['settled', 'pending', 'fresh']) tags[id] = await displayedPurge(front.base, id, h);
      const bare = await request(front.base, route('fresh'), 'DELETE', undefined, h);
      check(bare, 428);
      assert.deepEqual(await receipts('fresh'), []);
      const stalePage = await browserContext.newPage();
      await openDialog(stalePage, front.base, 'fresh');
      check(await request(front.base, route('settled'), 'DELETE', undefined, tags.settled), 200);
      assert.deepEqual(await receipts('settled'), [{ committed: true, settled: true }]);
      gate.arm('committed');
      const pending = request(front.base, route('pending'), 'DELETE', undefined, tags.pending);
      await until(() => gate.pid() > 0, 'server committed purge');
      gate.disconnect(true);
      check(await pending, 503);
      assert.deepEqual(await receipts('pending'), [{ committed: true, settled: false }]);
      await front.stop();
      gate.online();

      // The fallback binary cannot accidentally become the public handback guard.
      const file = join(dir, 'rollback-config.json');
      writeFileSync(
        file,
        JSON.stringify({ databaseUrl: target.url, webPort: port, llm: { protocol: 'responses' } }),
      );
      const unsupported = launch('go', file, dir, ['-handback', '-legacy-url', ts.base], {
        WEIBO_CHAT_TEST_VIEWER_BIN: rollbackBin,
      });
      assert.equal((await unsupported.done).code, 2);
      await assert.rejects(fetch(front.base + '/health/live'));

      // Only the private fixture intentionally retires the original. Its user-facing
      // address remains the same guarded port across all three route selections.
      front = await boot(['-handback', '-legacy-url', ts.base]);
      check(await request(ts.base, route('fresh'), 'DELETE', undefined, h), 200);
      for (const id of ['settled', 'pending', 'fresh']) await create(ts.base, id, 'replacement ' + id);
      const saved = new Map<string, Awaited<ReturnType<typeof snapshot>>>();
      for (const id of ['settled', 'pending', 'fresh']) {
        const data = await snapshot(id);
        assert.equal(data.rows.length, 1);
        assert.equal(data.bytes, 'replacement ' + id);
        assert.notEqual(JSON.stringify(data.rows[0].instance_id), tags[id]['If-Match']);
        saved.set(id, data);
      }
      const legacyDialog = await browserContext.newPage();
      await openDialog(legacyDialog, front.base, 'fresh');
      for (const [mode, upstream] of [
        ['-handback', ts.base],
        ['legacy', oldGo.base],
        ['identity', ts.base],
      ]) {
        if (mode !== '-handback') {
          await front.stop();
          front = await boot(['-groups', mode, '-legacy-url', upstream]);
        }
        for (const id of ['settled', 'pending', 'fresh'])
          for (const cred of [h, tags[id]]) {
            const reply = await request(front.base, route(id), 'DELETE', undefined, cred);
            assert.equal(check(reply, 503).code, 'ACCOUNT_PURGE_UNAVAILABLE');
            assert.deepEqual(await snapshot(id), saved.get(id));
          }
        check(await request(front.base, '/api/auth/me', 'GET', undefined, other), 200);
        check(await request(front.base, route('control'), 'PATCH', { label: mode }, other), 200);
        assert.equal(
          (await pg.query("select label from accounts where account_id='control'")).rows[0].label,
          mode,
        );
        assert.deepEqual(await receipts('settled'), [{ committed: true, settled: true }]);
        assert.deepEqual(await receipts('pending'), [{ committed: true, settled: false }]);
        t.diagnostic(
          mode + ': tagged/bare DELETE 503, replacement rows and bytes preserved; other owner PATCH 200',
        );
      }
      await front.stop();
      front = await boot(groups);
      await submit(legacyDialog, route('fresh'), 428, null);
      await submit(stalePage, route('fresh'), 412, tags.fresh['If-Match']);
      assert.deepEqual(await snapshot('fresh'), saved.get('fresh'));
      for (const id of ['settled', 'pending']) {
        const replay = check(await request(front.base, route(id), 'DELETE', undefined, tags[id]), 200);
        assert.equal(replay.result.deleted.groups, 1);
        assert.equal(replay.result.deleted.messages, 1);
        assert.deepEqual(await receipts(id), [{ committed: true, settled: true }]);
        assert.deepEqual(await snapshot(id), saved.get(id));
        check(
          await request(front.base, route(id), 'DELETE', undefined, {
            ...other,
            'If-Match': tags[id]['If-Match'],
          }),
          404,
        );
      }
      const current = await displayedPurge(front.base, 'fresh', h);
      await openDialog(stalePage, front.base, 'fresh');
      await submit(stalePage, route('fresh'), 200, current['If-Match']);
      assert.equal(existsSync(join(profiles, 'fresh')), false);
      for (const table of ['accounts', 'groups', 'messages'])
        assert.equal(
          (await pg.query('select count(*)::int n from ' + table + " where account_id='fresh'")).rows[0].n,
          0,
        );
    } finally {
      await browser.close();
      await front.stop();
      await oldGo.stop();
      await ts.stop();
      await gate.close();
      await pg.end();
    }
  },
);
