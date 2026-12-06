import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Pool } from 'pg';
import { database, sandbox } from '../pr2/support';
import { freePort, oldTree, start } from '../pr3a/process';
import { request, cookie, check, password, groups } from '../pr3b/http';
test(
  '3c read positions and history control match the released HTTP service and hand back durable jobs',
  { timeout: 120000 },
  async (t) => {
    const dir = sandbox(t, 'pr3c-collection-'),
      old = oldTree(dir);
    for (const kind of ['ts', 'go'] as const)
      await t.test(kind, async (st) => {
        const db = await database(st),
          pool = new Pool({ connectionString: db.url });
        try {
          const v = await start(
            st,
            kind,
            dir,
            kind === 'ts' ? old : dir,
            db.url,
            await freePort(),
            kind === 'go' ? ['-groups', groups[1] + ',read-state,history-control,message-management'] : [],
            { redisUrl: false, profilesRootDir: dir },
          );
          const pw = password();
          const register = async (username: string) => {
            const r = await request(v.base, '/api/auth/register', 'POST', { username, password: pw });
            return { id: check(r, 201).user.id, h: { cookie: cookie(r) } };
          };
          const a = await register('alice'),
            b = await register('bob');
          const req = (path: string, body?: unknown, h = a.h, method = 'POST') =>
            request(v.base, path, method, body, h);
          check(
            await req('/api/admin/accounts', { accountId: '100', profileDir: dir + '/profile-' + kind }),
            200,
          );
          await pool.query(
            "insert into groups(account_id,group_id,name,updated_at) values('100','200','fixture',1)",
          );
          await pool.query(
            "insert into messages(account_id,group_id,message_id,message_time,content,raw_json,inserted_at,updated_at) values('100','200','9007199254740993',100,'one','{}',1,1),('100','200','9007199254740994',100,'two','{}',1,1)",
          );
          const read = '/api/ui/accounts/100/groups/200/read-position';
          check(await req(read, { messageId: '9007199254740993' }, b.h), 404);
          const first = check(await req(read, { messageId: '9007199254740993' }), 200);
          assert.equal(first.readMessageId, '9007199254740993');
          assert.equal(first.unreadCount, 1);
          const outcomes = await Promise.all(
            ['9007199254740994', '9007199254740993'].map((messageId) => req(read, { messageId })),
          );
          outcomes.forEach((r) => check(r, 200));
          assert.equal(
            check(await req(read, { messageId: '9007199254740993' }), 200).readMessageId,
            '9007199254740994',
          );
          const token = check(
            await req('/api/admin/api-tokens', { name: 'write', scopes: ['api:write'] }),
            201,
          ).token;
          check(
            await req(read.replace('/ui/', '/v1/'), { messageId: '9007199254740994' }, {
              authorization: 'Bearer ' + token,
            } as any),
            200,
          );
          const readToken = check(
            await req('/api/admin/api-tokens', { name: 'read', scopes: ['api:read'] }),
            201,
          ).token;
          assert.equal(
            check(
              await req(read.replace('/ui/', '/v1/'), { messageId: '9007199254740994' }, {
                authorization: 'Bearer ' + readToken,
              } as any),
              403,
            ).code,
            'API_TOKEN_SCOPE_REQUIRED',
          );
          const create = '/api/ui/history/jobs',
            body = { accountId: '100', groupId: '200', count: 20, pages: 2 };
          check(await req(create, body, b.h), 404);
          const jobs = await Promise.all([req(create, body), req(create, body)]);
          const job = check(jobs[0], 200).job;
          assert.equal(job.id, check(jobs[1], 200).job.id);
          assert.equal(job.cursorMid, '0');
          const control = '/api/admin/history/jobs/' + job.id;
          check(await req(control + '/pause', undefined, b.h), 404);
          assert.equal(check(await req(control + '/pause'), 200).job.status, 'paused');
          check(await req(control + '/pause'), 409);
          assert.equal(check(await req(control + '/resume'), 200).job.status, 'queued');
          await pool.query(
            "update history_jobs set status='running',lease_owner='fixture',lease_expires_at=2147483647 where id=$1",
            [job.id],
          );
          assert.equal(check(await req(control + '/cancel'), 200).job.status, 'canceling');
          await pool.query(
            "update history_jobs set status='failed',lease_owner=null,lease_expires_at=null,cursor_mid='9007199254740993',fetched_count=7,pages_done=1 where id=$1",
            [job.id],
          );
          const retry = check(await req(control + '/retry'), 200).job;
          assert.equal(retry.retryOfJobId, job.id);
          assert.equal(retry.cursorMid, '9007199254740993');
          assert.equal(retry.fetchedCount, 7);
          check(await req(control + '/retry'), 409);
          assert.equal(
            check(await req('/api/admin/history/jobs/' + retry.id + '/cancel'), 200).job.status,
            'canceled',
          );
          const back = check(
            await req('/api/v1/history-jobs/backfill', { ...body, durationMinutes: 2, pages: undefined }, {
              authorization: 'Bearer ' + token,
            } as any),
            200,
          ).job;
          assert.equal(back.durationSeconds, 120);
          assert.equal(back.requestedPages, 0);
          assert.equal(back.payloadJson, undefined);
          const profile = '/api/admin/accounts/100/groups/200/profile-sync';
          const pjob = check(await req(profile), 200).job;
          assert.equal(pjob.jobKind, 'profile-sync');
          assert.equal(pjob.nextRunAt, 0);
          assert.equal(check(await req(profile), 200).job.id, pjob.id);
          const historyPage = check(await req('/api/admin/history-jobs', undefined, a.h, 'GET'), 200);
          assert.ok(historyPage.jobs.some((entry: any) => entry.id === back.id));
          assert.equal(
            check(await req('/api/admin/accounts/100/messages', undefined, b.h, 'DELETE'), 200).deleted,
            0,
          );
          assert.equal(
            check(await req('/api/admin/accounts/100/messages', undefined, a.h, 'DELETE'), 200).deleted,
            2,
          );
          const trash = check(await req('/api/admin/messages/trash', undefined, a.h, 'GET'), 200);
          assert.equal(trash.total, 2);
          check(await req('/api/admin/messages/trash/restore', {}), 400);
          assert.equal(
            check(
              await req('/api/admin/messages/trash/restore', {
                keys: [{ accountId: '100', groupId: '200', messageId: '9007199254740993' }],
              }),
              200,
            ).restored,
            1,
          );
          assert.deepEqual(
            check(await req('/api/admin/messages/trash/purge', { accountId: '100' }), 200).deleted,
            { messages: 1, assets: 0 },
          );
          await v.stop();
          const peer = await start(
            st,
            kind === 'go' ? 'ts' : 'go',
            dir,
            kind === 'go' ? old : dir,
            db.url,
            await freePort(),
            kind === 'go' ? [] : ['-groups', groups[1] + ',read-state,history-control,message-management'],
            { redisUrl: false, profilesRootDir: dir },
          );
          assert.equal(
            check(await request(peer.base, '/api/ui/history/jobs/' + back.id, 'GET', undefined, a.h), 200).job
              .status,
            'queued',
          );
          await peer.stop();
        } finally {
          await pool.end();
        }
      });
  },
);
