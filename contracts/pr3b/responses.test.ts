import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Pool } from 'pg';
import { join } from 'node:path';
import { readFileSync, existsSync, mkdirSync, writeFileSync, readdirSync } from 'node:fs';
import { database, sandbox, child, success } from '../pr2/support';
import { oldTree, freePort, start } from '../pr3a/process';
import { cookie, request, groups, check, password, displayedPurge } from './http';
test('released and candidate management endpoints preserve write outcomes and access accounting', async (t) => {
  const dir = sandbox(t, 'pr3b-results-'),
    release = oldTree(dir);
  for (const kind of ['ts', 'go'] as const)
    await t.test(kind, async (run) => {
      const db = await database(run),
        p = new Pool({ connectionString: db.url }),
        profiles = join(dir, 'profiles-' + kind);
      mkdirSync(profiles);
      const v = await start(
        run,
        kind,
        dir,
        kind === 'ts' ? release : dir,
        db.url,
        await freePort(),
        kind === 'go' ? groups : [],
        { profilesRootDir: profiles, redisUrl: false },
      );
      try {
        const sign = async (username: string) => {
          const r = await request(v.base, '/api/auth/register', 'POST', {
            username,
            password: password(),
          });
          return { user: check(r, 201).user, h: { cookie: cookie(r) } };
        };
        const users = await Promise.all(['first', 'second', 'third'].map(sign));
        const admin = users.find((x) => x.user.role === 'admin')!;
        assert.ok(admin);
        const h = admin.h;
        const get = (path: string) => request(v.base, path, 'GET', undefined, h);
        const post = (path: string, body?: unknown) => request(v.base, path, 'POST', body, h);
        const account = '91001',
          profile = join(profiles, account);
        check(
          await post('/api/admin/accounts', {
            accountId: account,
            profileDir: profile,
            label: 'fixture',
          }),
          200,
        );
        mkdirSync(profile);
        writeFileSync(join(profile, 'marker'), 'original fixture bytes');
        await run.test('register audit uses the role awarded under the bootstrap lock', async () => {
          const events = check(await get('/api/admin/security-audit'), 200).events.filter(
            (e: any) => e.action === 'user.register',
          );
          const later = await sign('later');
          assert.equal(later.user.role, 'user');
          assert.equal(events.length, 3);
          for (const u of [...users, later]) {
            const persisted = (await p.query('select role from app_users where id=$1', [u.user.id])).rows[0];
            assert.equal(persisted.role, u.user.role);
            const audit = (
              await p.query(
                "select detail_json,actor_user_id,target_user_id from security_audit_events where action='user.register' and actor_user_id=$1",
                [u.user.id],
              )
            ).rows;
            assert.deepEqual(audit, [
              {
                detail_json: { role: u.user.role },
                actor_user_id: u.user.id,
                target_user_id: u.user.id,
              },
            ]);
          }
          assert.deepEqual(events.map((e: any) => e.detailJson.role).sort(), ['admin', 'user', 'user']);
        });
        await run.test(
          'HEAD lists have GET headers, no payload or business mutations, and normal accounting',
          async (headTests) => {
            const token = check(
              await post('/api/admin/api-tokens', {
                name: 'list',
                scopes: ['api:read'],
              }),
              201,
            );
            await p.query(`create table list_business_writes (target text, op text);
              create function record_list_write() returns trigger language plpgsql as $$begin insert into list_business_writes values(tg_table_name,tg_op);return null;end$$`);
            for (const table of ['api_tokens', 'app_users', 'security_audit_events', 'accounts']) {
              await p.query(
                'create trigger list_write after insert or update or delete on ' +
                  table +
                  ' for each row execute function record_list_write()',
              );
            }
            const counts = async () =>
              (
                await p.query(
                  `select (select count(*) from api_tokens) tokens,(select count(*) from app_users) users,(select count(*) from security_audit_events) events,(select count(*) from accounts) accounts`,
                )
              ).rows[0];
            const before = await counts();
            for (const path of [
              '/api/admin/api-tokens',
              '/api/admin/api-tokens/' + token.record.id + '/audit',
              '/api/admin/application-users',
              '/api/admin/security-audit',
              '/api/admin/accounts',
              '/api/admin/stats',
              '/api/admin/crawler/status',
              '/api/auth/status',
              '/api/auth/me',
            ]) {
              await headTests.test(path, async () => {
                const a = await fetch(v.base + path, { headers: h });
                const bytes = await a.arrayBuffer();
                assert.equal(a.status, 200, path);
                await p.query('update user_sessions set last_seen_at=1 where user_id=$1', [admin.user.id]);
                const b = await fetch(v.base + path, {
                  method: 'HEAD',
                  headers: h,
                });
                assert.equal(b.status, a.status, path);
                assert.equal((await b.arrayBuffer()).byteLength, 0, path);
                for (const key of ['content-type', 'cache-control', 'content-length'])
                  assert.equal(b.headers.get(key), a.headers.get(key), path + ' ' + key);
                assert.equal(Number(b.headers.get('content-length')), bytes.byteLength, path);
                if (path !== '/api/auth/status')
                  assert.ok(
                    Number(
                      (
                        await p.query('select max(last_seen_at) n from user_sessions where user_id=$1', [
                          admin.user.id,
                        ])
                      ).rows[0].n,
                    ) > 1,
                  );
              });
            }
            assert.deepEqual(await counts(), before);
            assert.deepEqual((await p.query('select * from list_business_writes')).rows, []);
            const b = await fetch(v.base + '/api/v1/collection/status', {
              method: 'HEAD',
              headers: { authorization: 'Bearer ' + token.token },
            });
            assert.equal(b.status, 200);
            await b.arrayBuffer();
            const audit = await p.query(
              'select method,status_code from api_token_audit_logs where token_id=$1',
              [token.record.id],
            );
            // The released onResponse hook runs after sending the body.
            if (!audit.rowCount) {
              await new Promise((ok) => setTimeout(ok, 100));
            }
            assert.deepEqual(
              (
                await p.query('select method,status_code from api_token_audit_logs where token_id=$1', [
                  token.record.id,
                ])
              ).rows,
              [{ method: 'HEAD', status_code: 200 }],
            );
          },
        );
        await run.test(
          'initial backfill retains zero due time and wins the released collector claim',
          async () => {
            await p.query(
              "insert into groups(account_id,group_id,name,tracked,updated_at) values($1,'ongoing','Earlier',1,1),($1,'new','New',0,1)",
              [account],
            );
            await p.query(
              "insert into history_jobs(account_id,group_id,job_kind,status,request_count,requested_pages,next_run_at,created_at,updated_at) values($1,'ongoing','initial-backfill','queued',20,1,1,1,1)",
              [account],
            );
            const time = async () =>
              Number((await p.query('select extract(epoch from now())::int n')).rows[0].n);
            const before = await time();
            check(
              await request(
                v.base,
                '/api/admin/accounts/' + account + '/groups/new',
                'PATCH',
                { tracked: true },
                h,
              ),
              200,
            );
            const rows = (
              await p.query(
                "select job_kind,next_run_at,interval_seconds from history_jobs where group_id='new' order by job_kind",
              )
            ).rows;
            const oldest = check(await get('/api/admin/crawler/status'), 200).accounts.find(
              (a: any) => a.accountId === account,
            ).oldestDueAt;
            const script =
              "(async()=>{const db=await require('./src/db/index.ts').ChatDatabase.open(process.env.WEIBO_CHAT_DB_URL);try{const j=await db.groups.claimDueHistoryJob('91001','fixture',60);console.log(JSON.stringify([j.jobKind,j.groupId]));}finally{await db.close()}})().catch(()=>process.exitCode=1)";
            const claimed = JSON.parse(
              await success(
                child(process.execPath, ['--import', 'tsx', '-e', script], release, {
                  WEIBO_CHAT_DB_URL: db.url,
                }),
              ),
            );
            run.diagnostic(
              'initial due=' +
                rows[0].next_run_at +
                ', oldestDueAt=' +
                oldest +
                ', collector claimed=' +
                claimed.join('/'),
            );
            assert.equal(rows.length, 2);
            assert.equal(rows[0].next_run_at, 0);
            assert.equal(rows[1].job_kind, 'profile-sync');
            assert.equal(rows[1].interval_seconds, 86400);
            assert.ok(rows[1].next_run_at >= before && rows[1].next_run_at <= (await time()));
            assert.equal(oldest, 0);
            assert.deepEqual(claimed, ['initial-backfill', 'new']);
          },
        );
        await run.test(
          'a deferred constraint rejects COMMIT and leaves the restored account profile usable',
          async () => {
            check(await post('/api/admin/accounts/' + account + '/archive'), 200);
            await p.query(
              "create function reject_commit() returns trigger language plpgsql as $$begin raise exception 'fixture deferred rejection' using errcode='23514';end$$;create constraint trigger stop_purge after delete on accounts deferrable initially deferred for each row execute function reject_commit()",
            );
            check(
              await request(
                v.base,
                '/api/admin/accounts/' + account,
                'DELETE',
                undefined,
                kind === 'go' ? await displayedPurge(v.base, account, h) : h,
              ),
              500,
            );
            assert.deepEqual(
              (
                await p.query(
                  'select profile_dir,archived_at is not null archived from accounts where account_id=$1',
                  [account],
                )
              ).rows,
              [{ profile_dir: profile, archived: true }],
            );
            const names = readdirSync(profiles),
              stored = existsSync(join(profile, 'marker'))
                ? readFileSync(join(profile, 'marker'), 'utf8')
                : null;
            run.diagnostic(
              'rejected COMMIT: DELETE 500, archived row retained, file at original path=' +
                (stored !== null) +
                ', staged folders=' +
                names.filter((n) => n.includes('.deleting-')).length,
            );
            check(await post('/api/admin/accounts/' + account + '/restore'), 200);
            check(
              await request(v.base, '/api/admin/accounts/' + account, 'PATCH', { enabled: true }, h),
              200,
            );
            const live = check(await get('/api/admin/accounts'), 200).accounts.find(
              (a: any) => a.accountId === account,
            );
            assert.equal(live.enabled, true);
            assert.equal(stored, 'original fixture bytes');
            assert.deepEqual(names, [account]);
            assert.equal(readFileSync(join(live.profileDir, 'marker'), 'utf8'), 'original fixture bytes');
          },
        );
        await run.test(
          'declared JSON is parsed after authentication and before any schema-less write',
          async () => {
            const raw = (path: string, body: string, cred: Record<string, string> = h) =>
              fetch(v.base + path, {
                method: 'POST',
                body: Buffer.from(body),
                headers: { ...cred, 'Content-Type': 'application/json' },
              });
            for (const [body, code] of [
              ['', 'FST_ERR_CTP_EMPTY_JSON_BODY'],
              ['{', 'FST_ERR_CTP_INVALID_JSON_BODY'],
              ['\ufeff{', 'FST_ERR_CTP_INVALID_JSON_BODY'],
            ]) {
              const r = await raw('/api/auth/logout', body);
              const reply = await r.json();
              const me = await get('/api/auth/me');
              if (body === '')
                run.diagnostic('declared empty JSON logout=' + r.status + ', subsequent /me=' + me.status);
              assert.equal(r.status, 400);
              assert.equal(reply.code, code);
              check(me, 200);
            }
            const anon = await raw('/api/auth/logout', '', {});
            assert.equal(anon.status, 401);
            assert.equal((await anon.json()).code, 'AUTHENTICATION_REQUIRED');
            const path = '/api/admin/accounts/' + account + '/archive';
            assert.equal((await raw(path, '{')).status, 400);
            assert.equal(
              (await p.query('select archived_at from accounts where account_id=$1', [account])).rows[0]
                .archived_at,
              null,
            );
            const ok = await raw(path, '\ufeff{}');
            assert.equal(ok.status, 200);
            await ok.arrayBuffer();
            check(await post('/api/auth/logout'), 200);
            check(await get('/api/auth/me'), 401);
          },
        );
      } finally {
        await v.stop();
        await p.end();
      }
    });
});
