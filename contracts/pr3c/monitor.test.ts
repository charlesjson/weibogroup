import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Pool } from 'pg';
import { database, sandbox } from '../pr2/support';
import { start, freePort, oldTree } from '../pr3a/process';
import { request, check, cookie, password, groups } from '../pr3b/http';

test(
  'all eight monitor routes execute without a legacy upstream and match scoped public contracts',
  { timeout: 120000 },
  async (t) => {
    const dir = sandbox(t, 'pr3c-monitor-'),
      old = oldTree(dir);
    for (const kind of ['ts', 'go'] as const)
      await t.test(kind, async (st) => {
        const db = await database(st),
          pool = new Pool({ connectionString: db.url });
        try {
          let v = await start(st, 'ts', dir, old, db.url, await freePort(), [], { redisUrl: false });
          const pw = password();
          const user = async (username: string) => {
            const r = await request(v.base, '/api/auth/register', 'POST', { username, password: pw });
            const id = check(r, 201).user.id;
            const h = { cookie: cookie(r) };
            const token = check(
              await request(
                v.base,
                '/api/admin/api-tokens',
                'POST',
                { name: 'monitor', scopes: ['api:read', 'api:write'] },
                h,
              ),
              201,
            ).token;
            return { id, h, auth: { authorization: 'Bearer ' + token } };
          };
          const a = await user('alice'),
            b = await user('bob');
          const channel = check(
            await request(
              v.base,
              '/api/admin/channels',
              'POST',
              { botToken: 'fixture', enabled: false },
              a.h,
            ),
            200,
          ).id;
          const target = check(
            await request(
              v.base,
              '/api/admin/targets',
              'POST',
              { channelId: channel, chatId: '-1001', chatType: 'channel', displayName: 'fixture' },
              a.h,
            ),
            200,
          ).id;
          const read = check(
            await request(
              v.base,
              '/api/admin/api-tokens',
              'POST',
              { name: 'read', scopes: ['api:read'] },
              a.h,
            ),
            201,
          ).token;
          await v.stop();
          v = await start(
            st,
            kind,
            dir,
            kind === 'ts' ? old : dir,
            db.url,
            await freePort(),
            kind === 'go' ? ['-groups', groups[1] + ',notification-rules,notification-targets'] : [],
            { redisUrl: false },
          );
          const req = (path: string, method = 'GET', body?: unknown, auth = a.auth) =>
            request(v.base, '/api/v1' + path, method, body, auth);
          const targets = check(await req('/notification-targets'), 200);
          assert.deepEqual(
            Object.keys(targets.targets[0]).sort(),
            ['id', 'platform', 'channelConfigId', 'chatId', 'displayName', 'username', 'enabled'].sort(),
          );
          assert.equal(
            check(await req('/notification-targets', 'GET', undefined, b.auth), 200).targets.length,
            0,
          );
          const input = {
            platform: 'telegram',
            destinations: [{ targetId: target }],
            keywords: ['alpha'],
            name: 'monitor',
          };
          check(await req('/monitor-rules', 'POST', input, { authorization: 'Bearer ' + read }), 403);
          const rule = check(await req('/monitor-rules', 'POST', input), 201).rule;
          assert.equal(rule.ownerUserId, undefined);
          assert.equal(rule.createdBy, undefined);
          assert.equal(
            (await pool.query('select created_by from monitor_rules where id=$1', [rule.id])).rows[0]
              .created_by,
            'api',
          );
          const path = '/monitor-rules/' + rule.id;
          assert.equal(check(await req(path), 200).rule.id, rule.id);
          for (const endpoint of [
            '/notification-targets',
            '/monitor-rules',
            path,
            path + '/hits',
            path + '/push-jobs',
          ]) {
            const head = await fetch(v.base + '/api/v1' + endpoint, { method: 'HEAD', headers: a.auth });
            assert.equal(head.status, 200);
            assert.equal(await head.text(), '');
          }

          for (const suffix of ['', '/hits', '/push-jobs'])
            check(await req(path + suffix, 'GET', undefined, b.auth), 404);
          check(await req(path, 'PATCH', { enabled: false }, b.auth), 404);
          check(await req(path, 'DELETE', undefined, b.auth), 404);
          check(await req('/monitor-rules', 'POST', { ...input, matchType: 'regex', keywords: ['['] }), 400);
          check(
            await req('/monitor-rules', 'POST', { ...input, matchType: 'regex', keywords: ['(?<=a)b'] }),
            201,
          );
          check(
            await req('/monitor-rules', 'POST', { ...input, matchType: 'regex', keywords: ['a\u2028b'] }),
            201,
          );
          assert.equal(check(await req(path, 'PATCH', { keywords: [] }), 400).code, 'INVALID_MONITOR_RULE');
          assert.equal(
            check(
              await req(path, 'PATCH', { destinations: [{ targetId: target }, { targetId: target }] }),
              400,
            ).code,
            'DUPLICATE_MONITOR_TARGET',
          );
          assert.equal(
            check(
              await req(path, 'PATCH', {
                destinations: [{ targetId: target, pushStrategy: { silentFrom: '01:00' } }],
              }),
              400,
            ).code,
            'INVALID_MONITOR_POLICY',
          );
          assert.equal(check(await req(path, 'PATCH', { enabled: false }), 200).rule.enabled, 0);
          const listed = check(await req('/monitor-rules?limit=1'), 200);
          assert.equal(listed.rules.length, 1);
          assert.equal(listed.pagination.nextOffset, 1);
          await pool.query(
            "insert into accounts(account_id,owner_user_id,profile_dir,enabled,updated_at) values('a',$1,$2,0,1)",
            [a.id, dir + '/fixture'],
          );
          await pool.query(
            "insert into groups(account_id,group_id,name,updated_at) values('a','g','fixture',1)",
          );
          await pool.query(
            "insert into messages(account_id,group_id,message_id,message_time,raw_json,inserted_at,updated_at) values('a','g','9007199254740993',1,'{}',1,1),('a','g','9007199254740994',2,'{}',1,1)",
          );
          await pool.query(
            "insert into rule_hits(rule_id,account_id,group_id,message_id,matched_keyword,created_at) values($1,'a','g','9007199254740993','alpha',1),($1,'a','g','9007199254740994','alpha',2)",
            [rule.id],
          );
          const hits = check(await req(path + '/hits?limit=1'), 200);
          assert.equal(hits.hits[0].messageId, '9007199254740994');
          assert.equal(hits.pagination.truncated, true);
          await pool.query(
            "insert into push_jobs(owner_user_id,rule_id,destination_id,platform,channel_config_id,target_chat,alert_json,last_error,created_at,updated_at) values($1,$2,$3,'telegram',$4,'-1001','{}','private provider failure',1,1)",
            [a.id, rule.id, rule.destinations[0].id, channel],
          );
          const jobs = check(await req(path + '/push-jobs'), 200).jobs;
          assert.equal(jobs.length, 1);
          assert.equal(jobs[0].payloadJson, undefined);
          assert.equal(jobs[0].error, undefined);
          check(await req(path, 'DELETE'), 200);
          check(await req(path), 404);
          assert.equal((await pool.query('select rule_id from push_jobs')).rows[0].rule_id, null);
          await v.stop();
        } finally {
          await pool.end();
        }
      });
  },
);
