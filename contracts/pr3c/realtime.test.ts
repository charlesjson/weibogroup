import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer, connect } from 'node:net';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { Pool } from 'pg';
import WebSocket from 'ws';
import { createClient } from 'redis';
import { database, sandbox, until } from '../pr2/support';
import { freePort, start, oldTree } from '../pr3a/process';
import { request, check, cookie, password, groups } from '../pr3b/http';
test(
  'native browser and token sockets isolate owners, deduplicate Redis hints, reconcile PG, revoke and close',
  { timeout: 60000 },
  async (t) => {
    assert.ok(process.env.WEIBO_CHAT_TEST_REDIS_URL, 'dedicated Redis required');
    const dir = sandbox(t, 'pr3c-ws-'),
      db = await database(t),
      pool = new Pool({ connectionString: db.url });
    const channel = 'pr3c-' + db.name,
      redis = createClient({ url: process.env.WEIBO_CHAT_TEST_REDIS_URL });
    await redis.connect();
    const upstreamURL = new URL(process.env.WEIBO_CHAT_TEST_REDIS_URL!);
    let relayOnline = true;
    const relaySockets = new Set<import('node:net').Socket>();
    const relay = createServer((client) => {
      if (!relayOnline) {
        client.destroy();
        return;
      }
      const remote = connect(Number(upstreamURL.port || 6379), upstreamURL.hostname);
      relaySockets.add(client);
      relaySockets.add(remote);
      client.pipe(remote);
      remote.pipe(client);
      client.on('error', () => remote.destroy());
      remote.on('error', () => client.destroy());
      client.on('close', () => {
        remote.destroy();
        relaySockets.delete(client);
      });
      remote.on('close', () => {
        client.destroy();
        relaySockets.delete(remote);
      });
    }).listen(0, '127.0.0.1');
    await once(relay, 'listening');
    const relayAddress = relay.address();
    assert.ok(relayAddress && typeof relayAddress === 'object');
    const viewerRedis = new URL(upstreamURL);
    viewerRedis.hostname = '127.0.0.1';
    viewerRedis.port = String(relayAddress.port);
    const sockets: WebSocket[] = [];
    try {
      const v = await start(
        t,
        'go',
        dir,
        dir,
        db.url,
        await freePort(),
        ['-groups', groups[1] + ',read-state,history-control,realtime'],
        { profilesRootDir: dir, redisChannel: channel, redisUrl: viewerRedis.toString() },
      );
      const pw = password();
      const user = async (username: string, id: string) => {
        const res = await request(v.base, '/api/auth/register', 'POST', { username, password: pw });
        check(res, 201);
        const h = { cookie: cookie(res) };
        check(
          await request(
            v.base,
            '/api/admin/accounts',
            'POST',
            { accountId: id, profileDir: dir + '/' + id },
            h,
          ),
          200,
        );
        await pool.query(
          "insert into groups(account_id,group_id,name,updated_at) values($1,'200','fixture',1)",
          [id],
        );
        return h;
      };
      const a = await user('alice', '100'),
        b = await user('bob', '300');
      const tokenRes = check(
        await request(v.base, '/api/admin/api-tokens', 'POST', { name: 'socket', scopes: ['api:read'] }, a),
        201,
      );
      async function open(path: string, headers: Record<string, string>, base = v.base) {
        const ws = new WebSocket(base.replace('http:', 'ws:') + path, { headers });
        sockets.push(ws);
        const frames: any[] = [];
        ws.on('message', (b) => frames.push(JSON.parse(b.toString())));
        const close = once(ws, 'close');
        await once(ws, 'open');
        await until(() => frames.length > 0, 'ready');
        assert.equal(frames[0].type, 'ready');
        return { ws, frames, close };
      }
      const aa = await open('/ws?live=1&accountId=100&groupId=200', { ...a, origin: v.base });
      const bb = await open('/ws?live=1&accountId=100&groupId=200', { ...b, origin: v.base });
      const tok = await open('/api/v1/chat/ws', { authorization: 'Bearer ' + tokenRes.token });
      await pool.query(
        "insert into messages(account_id,group_id,message_id,message_time,content,raw_json,inserted_at,updated_at) values('100','200','9007199254740993',100,'one','{}',1,1)",
      );
      for (let i = 0; i < 5; i++)
        await redis.publish(
          channel,
          JSON.stringify({ type: 'group-updated', accountId: '100', groupId: '200', source: 'fixture' }),
        );
      await until(() => aa.frames.length > 1 && tok.frames.length > 1, 'owner frames');
      assert.equal(aa.frames[1].window.messages[0].messageId, '9007199254740993');
      assert.equal(tok.frames[1].window, undefined);
      await delay(2300);
      assert.equal(aa.frames.length, 2);
      assert.equal(bb.frames.length, 1);
      assert.equal(tok.frames.length, 2);
      check(
        await request(
          v.base,
          '/api/ui/accounts/100/groups/200/read-position',
          'POST',
          { messageId: '9007199254740993' },
          a,
        ),
        200,
      );
      await until(() => aa.frames.some((f) => f.source === 'read-position'), 'read position');
      assert.equal(aa.frames.at(-1).unreadCount, 0);
      await pool.query("update messages set content='edited',updated_at=2 where account_id='100'");
      await pool.query("update groups set quote_revision=quote_revision+1 where account_id='100'");
      await until(() => aa.frames.length === 4, 'PG reconcile without hint');
      assert.equal(aa.frames[3].window.messages[0].content, 'edited');
      assert.equal(aa.frames[3].source, 'quote-repair');
      await pool.query(
        "with recalled as(update messages set is_recalled=1 where account_id='100' returning message_id) insert into messages(account_id,group_id,message_id,message_time,content,raw_json,inserted_at,updated_at) select '100','200','9007199254740994',101,'new with recall','{}',1,1 from recalled limit 1",
      );
      await until(
        () => aa.frames.some((frame) => frame.window?.messages.some((message: any) => message.isRecalled)),
        'same-MID recall reconciles without a hint or quote revision',
      );
      const beforeAsset = aa.frames.length;
      await pool.query(
        "insert into message_assets(account_id,group_id,message_id,asset_type,asset_key,url,raw_json,updated_at) values('100','200','9007199254740993','image','repaired','https://fixture.sinaimg.cn/repair.png','{}',1)",
      );
      for (let i = 0; i < 5; i++)
        await redis.publish(
          channel,
          JSON.stringify({ type: 'group-updated', accountId: '100', groupId: '200', source: 'fid-repair' }),
        );
      await until(
        () =>
          aa.frames.some((frame) =>
            frame.window?.messages.some((message: any) =>
              message.assets?.some((asset: any) => asset.assetKey === 'repaired'),
            ),
          ),
        'same-MID asset repair reaches the live window',
      );
      await delay(2300);
      assert.equal(aa.frames.length, beforeAsset + 1);

      relayOnline = false;
      for (const socket of relaySockets) socket.destroy();
      await until(
        async () => Number(((await redis.sendCommand(['PUBSUB', 'NUMSUB', channel])) as any[])[1]) === 0,
        'Redis disconnection',
      );
      await pool.query(
        "insert into messages(account_id,group_id,message_id,message_time,content,raw_json,inserted_at,updated_at) values('100','200','9007199254740995',102,'offline','{}',2,2)",
      );
      await until(
        () => aa.frames.some((f) => f.newestMessageId === '9007199254740995'),
        'PG frame with Redis offline',
      );
      assert.equal(bb.frames.length, 1);
      relayOnline = true;
      await until(
        async () => Number(((await redis.sendCommand(['PUBSUB', 'NUMSUB', channel])) as any[])[1]) > 0,
        'Redis resubscription',
      );
      await redis.publish(
        channel,
        JSON.stringify({ type: 'account-status', accountId: '100', online: true }),
      );
      await until(
        () => aa.frames.some((f) => f.type === 'account-status' && f.online === true),
        'Redis event after reconnect',
      );
      check(
        await request(
          v.base,
          '/api/admin/api-tokens/' + tokenRes.record.id + '/revoke',
          'POST',
          undefined,
          a,
        ),
        200,
      );
      assert.equal((await tok.close)[0], 1008);
      check(await request(v.base, '/api/auth/logout', 'POST', undefined, a), 200);
      assert.equal((await aa.close)[0], 1008);
      await v.stop();
      assert.equal((await bb.close)[0], 1001);
      const legacy = await start(t, 'ts', dir, oldTree(dir), db.url, Number(new URL(v.base).port), [], {
        profilesRootDir: dir,
        redisUrl: process.env.WEIBO_CHAT_TEST_REDIS_URL,
        redisChannel: channel,
      });
      const reconnected = await open(
        '/ws?live=1&accountId=300&groupId=200',
        { ...b, origin: legacy.base },
        legacy.base,
      );
      await pool.query(
        "insert into messages(account_id,group_id,message_id,message_time,content,raw_json,inserted_at,updated_at) values('300','200','1',100,'legacy reconnect','{}',1,1)",
      );
      await until(
        () => reconnected.frames.some((frame) => frame.type === 'group-updated' && frame.accountId === '300'),
        'released service frame after handback',
      );
      const writer = await start(
        t,
        'go',
        dir,
        dir,
        db.url,
        await freePort(),
        ['-groups', 'health,read-state,history-control', '-legacy-url', legacy.base],
        { profilesRootDir: dir, redisUrl: process.env.WEIBO_CHAT_TEST_REDIS_URL, redisChannel: channel },
      );
      check(
        await request(
          writer.base,
          '/api/ui/accounts/300/groups/200/read-position',
          'POST',
          { messageId: '1' },
          b,
        ),
        200,
      );
      await until(
        () =>
          reconnected.frames.some((frame) => frame.source === 'read-position' && frame.readMessageId === '1'),
        'Go read write reaches released WS owner',
      );
      const history = check(
        await request(writer.base, '/api/ui/history/jobs', 'POST', { accountId: '300', groupId: '200' }, b),
        200,
      ).job;
      await until(
        () =>
          reconnected.frames.some((frame) => frame.type === 'history-job-updated' && frame.id === history.id),
        'Go history write reaches released WS owner',
      );
      await writer.stop();
      await legacy.stop();
    } finally {
      for (const ws of sockets) ws.terminate();
      await redis.quit();
      await pool.end();
      for (const socket of relaySockets) socket.destroy();
      await new Promise<void>((resolve) => relay.close(() => resolve()));
    }
  },
);
