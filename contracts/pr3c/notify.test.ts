import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Pool } from 'pg';
import { database, sandbox, child, until, success } from '../pr2/support';
import { freePort, oldTree, start } from '../pr3a/process';
import { request, check, cookie, password, groups } from '../pr3b/http';
test(
  'notification targets and rule transactions match old HTTP, retain worker rows and owner scopes',
  { timeout: 120000 },
  async (t) => {
    const dir = sandbox(t, 'pr3c-notify-'),
      old = oldTree(dir);
    for (const kind of ['ts', 'go'] as const)
      await t.test(kind, async (st) => {
        const db = await database(st),
          pool = new Pool({ connectionString: db.url });
        try {
          // Channels are served by the unchanged private legacy group in this slice.
          const legacy = await start(st, 'ts', dir, old, db.url, await freePort(), [], {
            profilesRootDir: dir,
            redisUrl: false,
          });
          const v =
            kind === 'ts'
              ? legacy
              : await start(
                  st,
                  'go',
                  dir,
                  dir,
                  db.url,
                  await freePort(),
                  [
                    '-groups',
                    groups[1] + ',notification-rules,notification-targets',
                    '-legacy-url',
                    legacy.base,
                  ],
                  { profilesRootDir: dir, redisUrl: false },
                );
          const pw = password();
          const user = async (username: string) => {
            const res = await request(v.base, '/api/auth/register', 'POST', { username, password: pw });
            check(res, 201);
            return { cookie: cookie(res) };
          };
          const a = await user('alice'),
            b = await user('bob');
          const req = (path: string, method = 'GET', body?: unknown, h = a) =>
            request(v.base, path, method, body, h);
          const channel = check(
            await req('/api/admin/channels', 'POST', {
              platform: 'telegram',
              botToken: 'synthetic',
              enabled: false,
            }),
            200,
          ).id;
          const other = check(
            await req(
              '/api/admin/channels',
              'POST',
              { platform: 'telegram', botToken: 'other', enabled: false },
              b,
            ),
            200,
          ).id;
          const createTarget = (chatId: string, ch = channel, h = a) =>
            req(
              '/api/admin/targets',
              'POST',
              {
                platform: 'telegram',
                channelConfigId: ch,
                chatId,
                chatType: 'channel',
                displayName: 'fixture',
              },
              h,
            );
          check(await createTarget('foreign', other), 404);
          const first = check(await createTarget('-100123456'), 200).id,
            second = check(await createTarget('-100987654'), 200).id;
          assert.equal(check(await createTarget('-100123456'), 200).id, first);
          check(
            await req('/api/admin/targets', 'POST', {
              platform: 'telegram',
              channelConfigId: channel,
              chatId: '-100123456',
              chatType: 'channel',
              displayName: 'fixture',
              source: '',
            }),
            200,
          );
          assert.equal(
            check(await req('/api/admin/targets'), 200).targets.find((entry: any) => entry.id === first)
              .source,
            '',
          );
          assert.equal(check(await req('/api/admin/targets'), 200).targets.length, 2);
          assert.equal(check(await req('/api/admin/targets', 'GET', undefined, b), 200).targets.length, 0);
          check(await req('/api/admin/targets/' + first, 'PATCH', { displayName: 'other' }, b), 404);
          check(await req('/api/admin/targets/' + first, 'PATCH', { displayName: 'renamed' }), 200);
          const rule = {
            platform: 'telegram',
            targetIds: [first, second],
            name: 'monitor',
            keywords: 'alpha,beta',
            matchType: 'contains',
            sourceAccounts: [],
            ingestSources: ['realtime'],
            template: 'initial',
          };
          const created = check(await req('/api/admin/rules', 'POST', rule), 200).id;
          const read = () => req('/api/admin/rules');
          const value = check(await read(), 200).rules[0];
          assert.equal(value.id, created);
          assert.deepEqual(value.keywords, ['alpha', 'beta']);
          assert.equal(value.destinations.length, 2);
          const destination = value.destinations.find((d: any) => d.targetId === first).id;
          check(await req('/api/admin/rules/' + created, 'PATCH', { keywords: null }), 500);
          assert.deepEqual(check(await read(), 200).rules[0].keywords, ['alpha', 'beta']);
          const invalidImport = check(
            await req('/api/admin/rules/import', 'POST', {
              rows: [
                {
                  platform: 'telegram',
                  channelConfigId: channel,
                  targetId: first,
                  keywords: 'gamma',
                  matchType: 7,
                },
              ],
              apply: true,
            }),
            400,
          );
          assert.equal(invalidImport.results[0].matchType, 'contains');
          assert.deepEqual(invalidImport.results[0].ingestSources, ['realtime', 'latest-poll']);
          check(
            await req('/api/admin/rules/' + created, 'PATCH', { targetIds: [first], template: 'updated' }),
            200,
          );
          const updated = check(await read(), 200).rules[0];
          assert.equal(updated.destinations.length, 1);
          assert.equal(updated.destinations[0].id, destination);
          assert.equal(updated.destinations[0].template, 'updated');
          check(await req('/api/admin/rules/' + created, 'PATCH', { enabled: false }, b), 404);
          check(await req('/api/admin/rules/' + created, 'PATCH', { sourceAccounts: ['foreign'] }), 400);
          const foreignTarget = check(await createTarget('other-target', other, b), 200).id;
          check(await req('/api/admin/rules/' + created, 'PATCH', { targetIds: [foreignTarget] }), 400);
          assert.equal(check(await read(), 200).rules[0].destinations[0].targetId, first);
          const input = {
            rows: [
              {
                platform: 'telegram',
                channelConfigId: channel,
                targetId: first,
                keywords: 'gamma',
                name: 'import',
              },
              { platform: 'telegram', channelConfigId: channel, targetId: foreignTarget, keywords: 'delta' },
            ],
            apply: true,
          };
          check(await req('/api/admin/rules/import', 'POST', input), 400);
          assert.equal(check(await read(), 200).rules.length, 1);
          input.rows.pop();
          const imported = check(await req('/api/admin/rules/import', 'POST', input), 200);
          assert.equal(imported.results[0].ok, true);
          assert.equal(check(await read(), 200).rules.length, 2);
          check(await req('/api/admin/rules/batch', 'POST', { action: 'disable', ids: [created] }), 200);
          assert.equal(check(await read(), 200).rules.find((r: any) => r.id === created).enabled, 0);
          check(await req('/api/admin/rules/' + created, 'DELETE'), 200);
          assert.equal(check(await read(), 200).rules.length, 1);
          check(await req('/api/admin/targets/' + second, 'DELETE'), 200);
          const parsed = check(
            await req('/api/admin/targets/parse', 'POST', {
              lines: 'https://t.me/channel_name\n-100123456\nhttps://t.me/+invite',
            }),
            200,
          );
          assert.deepEqual(parsed.targets, ['@channel_name', '-100123456']);
          if (kind === 'go') {
            let deliveries = 0;
            const provider = createServer((req, res) => {
              req.resume();
              res.setHeader('content-type', 'application/json');
              if (req.url?.endsWith('/sendMessage')) {
                deliveries++;
                res.end(JSON.stringify({ ok: true, result: { message_id: deliveries } }));
              } else if (req.url?.endsWith('/getMe'))
                res.end(
                  JSON.stringify({
                    ok: true,
                    result: { id: 1, is_bot: true, first_name: 'Fixture', username: 'fixture_bot' },
                  }),
                );
              else setTimeout(() => res.end(JSON.stringify({ ok: true, result: [] })), 30);
            }).listen(0, '127.0.0.1');
            await once(provider, 'listening');
            const address = provider.address();
            assert.ok(address && typeof address === 'object');
            const matcher = join(dir, 'matcher'),
              notify = join(dir, 'notify');
            execFileSync('go', ['-C', 'matcher', 'build', '-o', matcher, '.']);
            execFileSync('go', ['build', '-o', notify, './telegramworker']);
            const config = join(dir, 'workers.json');
            writeFileSync(
              config,
              JSON.stringify({
                databaseUrl: db.url,
                redisUrl: false,
                llm: { protocol: 'responses' },
                timezone: 'UTC',
                publicBaseUrl: v.base,
              }),
            );
            check(
              await req('/api/admin/channels/telegram/' + channel, 'PATCH', {
                enabled: true,
                apiRoot: 'http://127.0.0.1:' + address.port,
              }),
              200,
            );
            check(
              await req('/api/admin/accounts', 'POST', {
                accountId: '100',
                profileDir: dir + '/worker-profile',
              }),
              200,
            );
            await pool.query(
              "insert into groups(account_id,group_id,name,updated_at) values('100','200','fixture',1)",
            );
            await pool.query(
              "insert into messages(account_id,group_id,message_id,message_time,content,source,alert_eligible,raw_json,inserted_at,updated_at) values('100','200','9007199254740993',extract(epoch from now())::int,'gamma','realtime',1,'{}',1,1)",
            );
            const jobs = [
              child(matcher, [], dir, { WEIBO_CHAT_CONFIG: config }),
              child(notify, [], dir, {
                WEIBO_CHAT_CONFIG: config,
                AI_ANALYSIS_SOCKET: join(dir, 'absent.sock'),
              }),
            ];
            try {
              await until(
                async () =>
                  deliveries === 1 &&
                  (await pool.query("select count(*)::int n from push_jobs where status='sent'")).rows[0]
                    .n === 1,
                'native rule through existing matcher and notification worker',
                25000,
              );
              await pool.query("update alert_events set status='pending',claimed_at=null,processed_at=null");
              await until(
                async () =>
                  (await pool.query("select count(*)::int n from alert_events where status='done'")).rows[0]
                    .n === 1,
                'duplicate outbox event settled',
                15000,
              );
              assert.equal(deliveries, 1);
              assert.equal((await pool.query('select count(*)::int n from push_jobs')).rows[0].n, 1);
            } finally {
              for (const job of jobs) job.proc.kill('SIGTERM');
              await Promise.all(jobs.map(success));
              await new Promise<void>((resolve) => provider.close(() => resolve()));
            }
            await v.stop();
          }
          await legacy.stop();
        } finally {
          await pool.end();
        }
      });
  },
);
