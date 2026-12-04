import assert from 'node:assert/strict';
import { commitGate } from './commit-gate';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { Pool } from 'pg';
import { chromium } from 'playwright';
import { database, sandbox, until } from '../pr2/support';
import { freePort, start, oldTree } from '../pr3a/process';
import { displayedPurge, request, check, cookie, password, groups } from './http';

test(
  'the purge journal follows the exact PG transaction across lost replies and restarts',
  { timeout: 90000 },
  async (t) => {
    const dir = sandbox(t, 'pr3b-commit-'),
      db = await database(t),
      p = new Pool({ connectionString: db.url }),
      gate = await commitGate(db.url),
      profiles = join(dir, 'profiles'),
      port = await freePort();
    mkdirSync(profiles);
    const boot = () =>
      start(t, 'go', dir, dir, gate.url, port, groups, {
        profilesRootDir: profiles,
        redisUrl: false,
      });
    let v = await boot().catch(async (error) => {
      await gate.close();
      await p.end();
      throw error;
    });
    try {
      const reg = await request(v.base, '/api/auth/register', 'POST', {
        username: 'owner',
        password: password(),
      });
      const owner = check(reg, 201).user.id,
        h = { cookie: cookie(reg) };
      const req = (url: string, method = 'GET', body?: unknown) => request(v.base, url, method, body, h);
      for (const outcome of ['aborted', 'committed'] as const)
        for (const retry of [false, true])
          await t.test(
            outcome + (retry ? ' with reconnect unavailable' : ' with immediate reconciliation'),
            async (sub) => {
              const id = outcome + Number(retry),
                path = join(profiles, id),
                route = '/api/admin/accounts/' + id;
              check(
                await req('/api/admin/accounts', 'POST', {
                  accountId: id,
                  profileDir: path,
                }),
                200,
              );
              mkdirSync(path);
              writeFileSync(join(path, 'original'), 'retained ' + id);
              check(await req(route + '/archive', 'POST'), 200);
              const confirmed = await displayedPurge(v.base, id, h);
              gate.arm(outcome);
              const response = request(v.base, route, 'DELETE', undefined, confirmed);
              await until(() => gate.pid() > 0, 'PG cut at purge COMMIT');
              await until(
                async () =>
                  !(await p.query('select 1 from pg_stat_activity where pid=$1', [gate.pid()])).rowCount,
                'cut PG session fully ended',
              );
              assert.equal(
                (await p.query('select count(*)::int n from accounts where account_id=$1', [id])).rows[0].n,
                outcome === 'committed' ? 0 : 1,
              );
              const hidden = readdirSync(profiles).find((f) => f.startsWith(id + '.deleting-'));
              assert.ok(hidden);
              assert.equal(readFileSync(join(profiles, hidden, 'original'), 'utf8'), 'retained ' + id);
              gate.disconnect(retry);
              const result = await response;
              sub.diagnostic(
                'HTTP ' + result.status + ' after PG ' + outcome + '; reconciliation offline=' + retry,
              );
              if (retry) {
                check(result, 503);
                assert.equal(result.data.code, 'PROFILE_RECOVERY_PENDING');
                assert.equal(existsSync(path), false);
                assert.ok(existsSync(join(profiles, hidden, 'original')));
                await v.stop();
                gate.online();
                v = await boot();
                if (outcome === 'committed') {
                  check(await request(v.base, route, 'DELETE', undefined, confirmed), 200);
                  assert.ok(!existsSync(join(profiles, hidden)));
                  check(
                    await req('/api/admin/accounts', 'POST', {
                      accountId: id,
                      profileDir: path,
                    }),
                    200,
                  );
                  mkdirSync(path);
                  writeFileSync(join(path, 'replacement'), 'new');
                  assert.ok(!existsSync(join(path, 'original')));
                } else {
                  // A conflicting live name must be preserved even for the original row.
                  mkdirSync(path);
                  writeFileSync(join(path, 'replacement'), 'new');
                  check(await req(route + '/restore', 'POST'), 503);
                  assert.equal(readFileSync(join(path, 'replacement'), 'utf8'), 'new');
                  assert.ok(existsSync(join(profiles, hidden, 'original')));
                  renameSync(path, path + '.moved');
                  check(await req(route + '/restore', 'POST'), 200);
                }
              } else if (outcome === 'committed') {
                check(result, 200);
                assert.equal(result.data.profileRemoved, true);
                assert.ok(!existsSync(path));
              } else {
                check(result, 500);
                assert.equal(readFileSync(join(path, 'original'), 'utf8'), 'retained ' + id);
                check(await req(route + '/restore', 'POST'), 200);
              }
              assert.ok(!existsSync(join(profiles, hidden)));
              if (outcome === 'aborted')
                assert.equal(readFileSync(join(path, 'original'), 'utf8'), 'retained ' + id);
            },
          );
      await t.test(
        'a reused account row never receives an aborted purge from an earlier generation',
        async () => {
          const id = 'reused',
            path = join(profiles, id),
            route = '/api/admin/accounts/' + id;
          check(
            await req('/api/admin/accounts', 'POST', {
              accountId: id,
              profileDir: path,
            }),
            200,
          );
          mkdirSync(path);
          writeFileSync(join(path, 'original'), 'first generation');
          check(await req(route + '/archive', 'POST'), 200);
          const confirmed = await displayedPurge(v.base, id, h);
          gate.arm('aborted');
          const late = request(v.base, route, 'DELETE', undefined, confirmed);
          await until(() => gate.pid() > 0, 'interrupted purge');
          await until(
            async () =>
              !(await p.query('select 1 from pg_stat_activity where pid=$1', [gate.pid()])).rowCount,
            'purge transaction ended',
          );
          // Another writer commits a different row with the very same owner, id and path.
          const c = await p.connect();
          try {
            await c.query('begin');
            await c.query('delete from accounts where account_id=$1', [id]);
            await c.query(
              'insert into accounts(account_id,owner_user_id,profile_dir,label,updated_at) values ($1,$2,$3,$4,1)',
              [id, owner, path, 'second generation'],
            );
            await c.query('commit');
          } finally {
            await c.query('rollback');
            c.release();
          }
          gate.disconnect(false);
          check(await late, 503);
          assert.equal(existsSync(path), false);
          const hidden = readdirSync(profiles).find((n) => n.startsWith(id + '.deleting-'));
          assert.ok(hidden);
          assert.equal(readFileSync(join(profiles, hidden, 'original'), 'utf8'), 'first generation');
          check(await req(route, 'PATCH', { enabled: true }), 503);
          const reservation = await req('/api/admin/accounts', 'POST', {
            accountId: 'other',
            profileDir: join(profiles, hidden),
          });
          check(reservation, 409);
          assert.equal(reservation.data.code, 'PROFILE_PATH_CONFLICT');
          assert.equal(
            (await p.query('select label from accounts where account_id=$1', [id])).rows[0].label,
            'second generation',
          );
        },
      );
      for (const writer of ['go', 'ts'] as const)
        await t.test(
          writer + ' recreates and archives the same binding before a DELETE retry',
          async (sub) => {
            const id = 'retry-' + writer,
              path = join(profiles, id),
              route = '/api/admin/accounts/' + id;
            check(
              await req('/api/admin/accounts', 'POST', {
                accountId: id,
                label: 'original',
                profileDir: path,
              }),
              200,
            );
            mkdirSync(path);
            writeFileSync(join(path, 'data'), 'original bytes');
            const seedMessages = async (mids: string[], content: string) => {
              await p.query("insert into groups(account_id,group_id,name,updated_at) values($1,'7',$2,1)", [
                id,
                content,
              ]);
              await p.query(
                "insert into messages(account_id,group_id,message_id,message_time,content,raw_json,inserted_at,updated_at) select $1,'7',mid,1,$2,'{}',1,1 from unnest($3::text[]) mid",
                [id, content, mids],
              );
            };
            await seedMessages(['9007199254740992', '9007199254740993'], 'original');
            check(await req(route + '/archive', 'POST'), 200);
            const confirmed = await displayedPurge(v.base, id, h);
            gate.arm('committed');
            const late = request(v.base, route, 'DELETE', undefined, confirmed);
            await until(() => gate.pid() > 0, 'purge commit acknowledged by PG');
            gate.disconnect(true);
            const pending = await late;
            check(pending, 503);
            const original = pending.headers.get('etag');
            assert.ok(original);
            await v.stop();
            const peer = await start(
              sub,
              writer,
              dir,
              writer === 'ts' ? oldTree(dir) : dir,
              db.url,
              await freePort(),
              writer === 'ts' ? [] : groups,
              { profilesRootDir: profiles, redisUrl: false },
            );
            try {
              check(
                await request(
                  peer.base,
                  '/api/admin/accounts',
                  'POST',
                  { accountId: id, label: 'replacement', profileDir: path },
                  h,
                ),
                200,
              );
              mkdirSync(path);
              writeFileSync(join(path, 'data'), 'replacement bytes');
              await seedMessages(['9007199254740994'], 'replacement');
              check(await request(peer.base, route + '/archive', 'POST', undefined, h), 200);
            } finally {
              await peer.stop();
            }
            const snapshot = async () =>
              (
                await p.query(
                  'select to_jsonb(a) account,i.instance_id from accounts a join viewer_account_instances i using(account_id) where account_id=$1',
                  [id],
                )
              ).rows;
            const before = await snapshot();
            assert.equal(before.length, 1);
            gate.online();
            v = await boot();
            for (let i = 0; i < 2; i++) {
              const ambiguous = await req(route, 'DELETE');
              check(ambiguous, 428);
              assert.equal(ambiguous.data.code, 'ACCOUNT_INSTANCE_REQUIRED');
              const replay = check(
                await request(v.base, route, 'DELETE', undefined, { ...h, 'If-Match': original }),
                200,
              );
              assert.equal(replay.result.accountId, id);
              assert.equal(replay.profileRemoved, true);
              assert.deepEqual(replay.result.deleted, {
                ruleHits: 0,
                alertEvents: 0,
                assets: 0,
                messages: 2,
                members: 0,
                historyJobs: 0,
                crawlSessions: 0,
                crawlCommands: 0,
                users: 0,
                groups: 1,
              });
              assert.deepEqual(
                (
                  await p.query(
                    'select m.message_id,m.content,g.name from messages m join groups g using(account_id,group_id) where m.account_id=$1',
                    [id],
                  )
                ).rows,
                [{ message_id: '9007199254740994', content: 'replacement', name: 'replacement' }],
              );
              assert.deepEqual(await snapshot(), before);
              assert.equal(readFileSync(join(path, 'data'), 'utf8'), 'replacement bytes');
            }
            const listed = check(await req('/api/admin/accounts?state=archived'), 200).accounts.find(
              (a: any) => a.accountId === id,
            );
            assert.equal(listed.purgeConfirmation, before[0].instance_id);
            if (writer === 'go') {
              const browser = await chromium.launch({ headless: true });
              try {
                const page = await browser.newPage();
                await page.route('**/*', (r) =>
                  new URL(r.request().url()).origin === v.base ? r.continue() : r.abort(),
                );
                await page
                  .context()
                  .addCookies([
                    { name: 'wg_session', value: h.cookie.slice('wg_session='.length), url: v.base },
                  ]);
                await page.goto(v.base + '/admin.html');
                await page.locator('.archived-accounts .account-card').filter({ hasText: id }).click();
                await page.getByRole('button', { name: '永久删除账号' }).click();
                await page.getByPlaceholder(id, { exact: true }).fill(id);
                const sent = page.waitForResponse(
                  (r) => new URL(r.url()).pathname === route && r.request().method() === 'DELETE',
                );
                await page.locator('button[form="admin-confirm-dialog-form"]').click();
                const response = await sent;
                assert.equal(response.status(), 200);
                assert.equal(
                  await response.request().headerValue('if-match'),
                  JSON.stringify(listed.purgeConfirmation),
                );
              } finally {
                await browser.close();
              }
            } else {
              check(
                await request(v.base, route, 'DELETE', undefined, {
                  ...h,
                  'If-Match': JSON.stringify(listed.purgeConfirmation),
                }),
                200,
              );
            }
            assert.deepEqual(await snapshot(), []);
            assert.equal(existsSync(path), false);
          },
        );
      await t.test(
        'a damaged pending PG record preserves the staged profile and unrelated writes',
        async () => {
          const id = 'damaged',
            path = join(profiles, id),
            route = '/api/admin/accounts/' + id;
          check(await req('/api/admin/accounts', 'POST', { accountId: id, profileDir: path }), 200);
          mkdirSync(path);
          writeFileSync(join(path, 'data'), 'retained bytes');
          check(await req(route + '/archive', 'POST'), 200);
          const confirmed = await displayedPurge(v.base, id, h);
          gate.arm('aborted');
          const reply = request(v.base, route, 'DELETE', undefined, confirmed);
          await until(() => gate.pid() > 0, 'rollback window');
          gate.disconnect(true);
          check(await reply, 503);
          await v.stop();
          const row = (
            await p.query(
              'select operation_id,stamp from viewer_account_purges where account_id=$1 and not settled',
              [id],
            )
          ).rows[0];
          const hidden = path + '.deleting-' + row.stamp + '-' + row.operation_id;
          // An operator can inspect the record and restore its correct value; recovery never guesses.
          gate.online();
          v = await boot();
          for (const stamp of [-1n, 0n, BigInt(row.stamp) + 1n]) {
            await p.query('update viewer_account_purges set stamp=$2 where operation_id=$1', [
              row.operation_id,
              String(stamp),
            ]);
            assert.equal(check(await req(route + '/restore', 'POST'), 503).code, 'PROFILE_RECOVERY_PENDING');
            assert.deepEqual(
              (
                await p.query(
                  'select p.settled,p.stamp,a.archived_at is not null as archived from viewer_account_purges p join accounts a using(account_id) where operation_id=$1',
                  [row.operation_id],
                )
              ).rows,
              [{ settled: false, stamp: String(stamp), archived: true }],
            );
            assert.equal(readFileSync(join(hidden, 'data'), 'utf8'), 'retained bytes');
            assert.equal(existsSync(path), false);
          }
          check(
            await req('/api/admin/accounts', 'POST', {
              accountId: 'unrelated',
              profileDir: join(profiles, 'unrelated'),
            }),
            200,
          );
          assert.equal(readFileSync(join(hidden, 'data'), 'utf8'), 'retained bytes');
          assert.equal(existsSync(path), false);
          await p.query('update viewer_account_purges set stamp=$2 where operation_id=$1', [
            row.operation_id,
            row.stamp,
          ]);
          check(await req(route + '/restore', 'POST'), 200);
          assert.equal(readFileSync(join(path, 'data'), 'utf8'), 'retained bytes');
        },
      );
      await t.test('late cleanup leaves a new binding and its files untouched', async () => {
        const id = 'rebinding',
          path = join(profiles, id),
          route = '/api/admin/accounts/' + id;
        check(
          await req('/api/admin/accounts', 'POST', {
            accountId: id,
            profileDir: path,
          }),
          200,
        );
        mkdirSync(path);
        writeFileSync(join(path, 'original'), 'old bytes');
        check(await req(route + '/archive', 'POST'), 200);
        const confirmed = await displayedPurge(v.base, id, h);
        gate.arm('committed');
        const late = request(v.base, route, 'DELETE', undefined, confirmed);
        await until(() => gate.pid() > 0, 'original purge committed, reply held');
        const other = await start(t, 'go', dir, dir, db.url, await freePort(), groups, {
          profilesRootDir: profiles,
          redisUrl: false,
        });
        try {
          check(
            await request(
              other.base,
              '/api/admin/accounts',
              'POST',
              { accountId: id, profileDir: path, label: 'replacement' },
              h,
            ),
            200,
          );
          mkdirSync(path);
          writeFileSync(join(path, 'new'), 'replacement bytes');
          gate.disconnect(false);
          check(await late, 200);
          assert.equal(readFileSync(join(path, 'new'), 'utf8'), 'replacement bytes');
          assert.ok(!existsSync(join(path, 'original')));
          assert.deepEqual(
            (await p.query('select owner_user_id,label from accounts where account_id=$1', [id])).rows,
            [{ owner_user_id: owner, label: 'replacement' }],
          );
        } finally {
          await other.stop();
        }
      });
    } finally {
      gate.online();
      try {
        await v.stop();
      } finally {
        await gate.close();
        await p.end();
      }
    }
  },
);
