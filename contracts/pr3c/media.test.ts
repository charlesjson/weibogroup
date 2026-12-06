import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { writeFileSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createServer as httpsServer } from 'node:https';
import { createServer, request as httpRequest } from 'node:http';
import { chromium } from 'playwright';
import { connect } from 'node:net';
import { once } from 'node:events';
import { Pool } from 'pg';
import { database, sandbox, until, child, success } from '../pr2/support';
import { freePort, oldTree, start } from '../pr3a/process';
import { request, check, cookie, password, groups } from '../pr3b/http';
test(
  'released TS and native Go media HTTP preserve cold/hot cache, Range, visibility and audio conversion',
  { timeout: 120000 },
  async (t) => {
    const dir = sandbox(t, 'pr3c-media-'),
      old = oldTree(dir),
      certificateKey = join(dir, 'key.pem'),
      cert = join(dir, 'cert.pem');
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-keyout',
        certificateKey,
        '-out',
        cert,
        '-days',
        '1',
        '-subj',
        '/CN=fixture.sinaimg.cn',
        '-addext',
        'subjectAltName=DNS:fixture.sinaimg.cn,DNS:upload.api.weibo.com,DNS:weibo.com,DNS:api.weibo.com,DNS:web.im.weibo.com,DNS:up.video.weibocdn.com,DNS:img.t.sinajs.cn',
      ],
      { stdio: 'ignore' },
    );
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a1ioAAAAASUVORK5CYII=',
      'base64',
    );
    const clipPath = join(dir, 'clip.mp4');
    execFileSync('ffmpeg', [
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'color=black:s=16x16:d=0.2',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-movflags',
      '+faststart',
      clipPath,
    ]);
    const clip = readFileSync(clipPath);
    const amr = Buffer.concat([
      Buffer.from('#!AMR\n'),
      ...Array.from({ length: 50 }, () => Buffer.concat([Buffer.from([4]), Buffer.alloc(12)])),
    ]);
    let calls = 0,
      sends = 0,
      collectorCalls = 0,
      providerCalls = 0;
    const upstream = httpsServer(
      { key: readFileSync(certificateKey), cert: readFileSync(cert) },
      (req, res) => {
        calls++;
        if (/\/im\/handshake|\/(?:init|uploadx|upload|send_message|recall)\.json/.test(req.url!))
          providerCalls++;
        if (req.url === '/oversize.png') {
          res.setHeader('content-type', 'image/png');
          res.setHeader('content-length', 20 * 1024 * 1024 + 1);
          res.end();
          return;
        }
        if (req.url === '/collector') {
          collectorCalls++;
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ messages: [] }));
          return;
        }
        if (req.url === '/im/handshake') {
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify([{ successful: true, clientId: 'fixture-client' }]));
          return;
        }
        if (req.url?.includes('/init.json')) {
          res.setHeader('content-type', 'application/json');
          res.end(
            JSON.stringify({ fileToken: 'fixture-token', auth: 'fixture-auth', pieceSplitLength: 512 }),
          );
          return;
        }
        if (req.url?.includes('/uploadx.json') || req.url?.includes('/upload.json')) {
          req.resume();
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ fid: 'fixture-fid' }));
          return;
        }
        if (req.url?.includes('/send_message.json')) {
          let body = '';
          req.on('data', (b) => (body += b));
          req.on('end', () => {
            sends++;
            if (new URLSearchParams(body).get('content') === 'hello world')
              assert.match(body, /content=hello%20world/);
            if (new URLSearchParams(body).get('content') === 'unknown') {
              res.destroy();
              return;
            }
            res.setHeader('content-type', 'application/json');
            const complete = () =>
              res.end(
                JSON.stringify({
                  mid:
                    new URLSearchParams(body).get('content') === 'legacy to native'
                      ? '9007199254740990'
                      : new URLSearchParams(body).get('content') === 'new after handoff'
                        ? '9007199254740991'
                        : new URLSearchParams(body).get('content') === 'lost success legacy'
                          ? '9007199254740996'
                          : new URLSearchParams(body).get('content') === 'lost success mixed'
                            ? '9007199254740997'
                            : '9007199254740993',
                }),
              );
            if (new URLSearchParams(body).get('content') === 'slow') setTimeout(complete, 500);
            else complete();
          });
          return;
        }
        if (req.url?.includes('/recall.json')) {
          res.setHeader('content-type', 'application/json');
          res.end('{}');
          return;
        }
        if (req.url === '/voice.amr') {
          res.setHeader('content-type', 'audio/amr');
          res.end(amr);
          return;
        }
        if (req.url === '/video.mp4') {
          assert.equal(req.headers.range, 'bytes=2-4');
          res.setHeader('content-type', 'video/mp4');
          res.setHeader('content-range', 'bytes 2-4/10');
          res.end('234');
          return;
        }
        if (req.url?.startsWith('/tv/api/component')) {
          res.setHeader('content-type', 'application/json');
          res.end(
            JSON.stringify({
              code: 100000,
              data: {
                Component_Play_Playinfo: {
                  urls: { '720p': 'https://fixture.sinaimg.cn/video.mp4' },
                  title: 'test',
                  duration: 1,
                },
              },
            }),
          );
          return;
        }
        res.setHeader('content-type', 'image/png');
        res.end(png);
      },
    ).listen(0, '127.0.0.1');
    await once(upstream, 'listening');
    const addr = upstream.address();
    assert.ok(addr && typeof addr === 'object');
    upstream.on('tlsClientError', (e) => console.error('fixture TLS', e.message));
    const tunnels = new Set<import('node:stream').Duplex>();
    const proxy = createServer();
    proxy.on('connect', (req, client, head) => {
      assert.ok(
        [
          'fixture.sinaimg.cn:443',
          'upload.api.weibo.com:443',
          'weibo.com:443',
          'api.weibo.com:443',
          'web.im.weibo.com:443',
          'up.video.weibocdn.com:443',
          'img.t.sinajs.cn:443',
        ].includes(req.url!),
        'unexpected upstream',
      );
      const remote = connect(addr.port, '127.0.0.1');
      tunnels.add(remote);
      tunnels.add(client);
      remote.on('connect', () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) remote.write(head);
        client.pipe(remote);
        remote.pipe(client);
      });
      remote.on('error', () => client.destroy());
      client.on('error', () => remote.destroy());
      remote.on('close', () => {
        client.destroy();
        tunnels.delete(remote);
      });
      client.on('close', () => {
        remote.destroy();
        tunnels.delete(client);
      });
    });
    proxy.listen(0, '127.0.0.1');
    await once(proxy, 'listening');
    const pa = proxy.address();
    assert.ok(pa && typeof pa === 'object');
    const proxyURL = 'http://127.0.0.1:' + pa.port,
      preload = join(dir, 'proxy.cjs');
    writeFileSync(
      preload,
      `const u=require(${JSON.stringify(resolve('node_modules/undici'))});const agent=new u.ProxyAgent({uri:process.env.HTTPS_PROXY,requestTls:{ca:require('fs').readFileSync(process.env.SSL_CERT_FILE)}});const original=u.fetch;u.fetch=(url,options)=>original(url,{...options,dispatcher:agent});globalThis.fetch=u.fetch;u.setGlobalDispatcher(agent);`,
    );
    try {
      for (const kind of ['ts', 'go'] as const)
        await t.test(kind, async (st) => {
          const db = await database(st),
            pool = new Pool({ connectionString: db.url }),
            budgetStart = providerCalls;
          try {
            const legacyForGo =
              kind === 'go'
                ? await start(
                    st,
                    'ts',
                    dir,
                    old,
                    db.url,
                    await freePort(),
                    [],
                    { profilesRootDir: dir, redisUrl: false },
                    {
                      SSL_CERT_FILE: cert,
                      HTTPS_PROXY: proxyURL,
                      CRAWL_COMMAND_WAIT_TIMEOUT_MS: '30000',
                      NODE_EXTRA_CA_CERTS: cert,
                      NODE_OPTIONS: '--require ' + preload,
                    },
                  )
                : undefined;
            const v = await start(
              st,
              kind,
              dir,
              kind === 'ts' ? old : dir,
              db.url,
              await freePort(),
              kind === 'go'
                ? [
                    '-groups',
                    groups[1] + ',media,chat-write,read-state,history-control,realtime',
                    '-trusted-ingress',
                    '127.0.0.1',
                    '-legacy-url',
                    legacyForGo!.base,
                  ]
                : [],
              { profilesRootDir: dir, redisUrl: false },
              {
                SSL_CERT_FILE: cert,
                HTTPS_PROXY: proxyURL,
                CRAWL_COMMAND_WAIT_TIMEOUT_MS: '30000',
                NODE_EXTRA_CA_CERTS: cert,
                NODE_OPTIONS: kind === 'ts' ? '--require ' + preload : undefined,
                WEIBO_CHAT_TEST_PATH: process.env.PATH,
              },
            );
            const pw = password();
            const a = await request(v.base, '/api/auth/register', 'POST', {
              username: 'alice',
              password: pw,
            });
            check(a, 201);
            const h = { cookie: cookie(a) };
            const b = await request(v.base, '/api/auth/register', 'POST', { username: 'bob', password: pw });
            check(b, 201);
            const foreign = { cookie: cookie(b) };
            check(
              await request(
                v.base,
                '/api/admin/accounts',
                'POST',
                { accountId: '100', profileDir: dir + '/profile-' + kind },
                h,
              ),
              200,
            );
            if (kind === 'go') {
              const beforeLocal = providerCalls;
              check(
                await request(
                  v.base,
                  '/api/ui/accounts/100/groups/200/messages',
                  'POST',
                  { content: 'hello world' },
                  { ...h, 'Idempotency-Key': 'stable-send-go' },
                ),
                500,
              );
              assert.equal(providerCalls, beforeLocal);
              assert.equal(
                (await pool.query('select count(*)::int n from viewer_send_receipts')).rows[0].n,
                0,
              );
            }
            await pool.query(
              "update accounts set cookies_json=$1,config_id='cfg-100' where account_id='100'",
              [JSON.stringify([{ name: 'synthetic', value: 'test', domain: '.weibo.com', path: '/' }])],
            );
            const proxyPath = (url: string, extra: Record<string, string> = {}) =>
              '/api/ui/assets/proxy?' + new URLSearchParams({ accountId: '100', url, ...extra });
            const image = proxyPath('https://fixture.sinaimg.cn/image.png');
            check(await request(v.base, image, 'GET', undefined, foreign), 404);
            assert.equal(calls, kind === 'ts' ? 0 : calls);
            const before = calls;
            const cold = await fetch(v.base + image, { headers: h });
            assert.equal(cold.status, 200, cold.status === 200 ? '' : await cold.text());
            assert.equal(cold.headers.get('content-type'), 'image/png');
            assert.equal((await cold.arrayBuffer()).byteLength, png.length);
            assert.equal(calls, before + 1);
            const hot = await fetch(v.base + image, { headers: { ...h, range: 'bytes=0-1' } });
            assert.equal(hot.status, 200);
            assert.equal((await hot.arrayBuffer()).byteLength, png.length);
            assert.equal(calls, before + 1);
            const refresh = await fetch(v.base + image + '&refresh=1', { headers: h });
            assert.equal(refresh.status, 200);
            await refresh.arrayBuffer();
            assert.equal(calls, before + 2);
            const ranged = await fetch(v.base + proxyPath('https://fixture.sinaimg.cn/video.mp4'), {
              headers: { ...h, range: 'bytes=2-4' },
            });
            assert.equal(ranged.status, 206);
            assert.equal(ranged.headers.get('content-range'), 'bytes 2-4/10');
            assert.equal(await ranged.text(), '234');
            const audio = await fetch(
              v.base + proxyPath('https://fixture.sinaimg.cn/voice.amr', { transcode: 'mp3' }),
              { headers: h },
            );
            assert.equal(
              audio.status,
              200,
              await (audio.status !== 200 ? audio.text() : Promise.resolve('')),
            );
            assert.equal(audio.headers.get('content-type'), 'audio/mpeg');
            assert.ok((await audio.arrayBuffer()).byteLength > 100);
            const video = check(
              await request(
                v.base,
                '/api/ui/assets/video?' +
                  new URLSearchParams({
                    accountId: '100',
                    url: 'https://weibo.com/tv/show/1034:1234567890123',
                  }),
                'GET',
                undefined,
                h,
              ),
              200,
            );
            assert.equal(video.videoUrl, 'https://fixture.sinaimg.cn/video.mp4');
            check(
              await request(v.base, proxyPath('https://foreign.invalid/image'), 'GET', undefined, h),
              400,
            );
            assert.equal((await pool.query('select count(*)::int n from proxy_cache')).rows[0].n, 1);
            await pool.query(
              "insert into groups(account_id,group_id,name,updated_at) values('100','200','fixture',1)",
            );
            const emojiPath = '/api/ui/emojis/ee9092.png';
            const emojiBefore = calls;
            const emojiRequests = await Promise.all([
              fetch(v.base + emojiPath, { headers: h }),
              fetch(v.base + emojiPath, { headers: h }),
            ]);
            for (const response of emojiRequests) {
              assert.equal(response.status, 200);
              assert.equal(response.headers.get('cache-control'), 'public, max-age=31536000, immutable');
              assert.ok(Buffer.from(await response.arrayBuffer()).equals(png));
            }
            assert.equal(calls, emojiBefore + 1);
            assert.equal((await pool.query('select count(*)::int n from weibo_emoji_assets')).rows[0].n, 1);
            const imageToken = check(
              await request(
                v.base,
                '/api/admin/api-tokens',
                'POST',
                { name: 'image-reader', scopes: ['api:read'] },
                h,
              ),
              201,
            ).token;
            const foreignToken = check(
              await request(
                v.base,
                '/api/admin/api-tokens',
                'POST',
                { name: 'foreign-reader', scopes: ['api:read'] },
                foreign,
              ),
              201,
            ).token;
            await pool.query(
              "insert into messages(account_id,group_id,message_id,message_time,content,raw_json,inserted_at,updated_at) values('100','200','9007199254740992',99,'private image','{}',1,1)",
            );
            await pool.query(
              "insert into message_assets(account_id,group_id,message_id,asset_type,asset_key,url,raw_json,updated_at) values('100','200','9007199254740992','image','first','https://fixture.sinaimg.cn/image.png','{}',1),('100','200','9007199254740992','image','oversize','https://fixture.sinaimg.cn/oversize.png','{}',1)",
            );
            const selector = {
              accountId: '100',
              groupId: '200',
              messageId: '9007199254740992',
              assetType: 'image',
              assetKey: 'first',
            };
            const boundImage = '/api/v1/messages/image?' + new URLSearchParams(selector);
            check(
              await request(v.base, boundImage, 'GET', undefined, {
                authorization: 'Bearer ' + foreignToken,
              }),
              404,
            );
            const binary = await fetch(v.base + boundImage, {
              headers: { authorization: 'Bearer ' + imageToken },
            });
            assert.equal(binary.status, 200);
            assert.equal(binary.headers.get('content-type'), 'image/png');
            assert.equal(
              binary.headers.get('x-weibogroup-image-binding'),
              createHash('sha256')
                .update(JSON.stringify([...Object.values(selector), 0]))
                .digest('hex'),
            );
            assert.equal(
              binary.headers.get('x-weibogroup-image-sha256'),
              createHash('sha256').update(png).digest('hex'),
            );
            assert.equal(binary.headers.get('x-weibogroup-image-count'), '1');
            assert.equal(binary.headers.get('x-weibogroup-image-preview'), '0');
            assert.ok(Buffer.from(await binary.arrayBuffer()).equals(png));
            check(
              await request(v.base, boundImage + '&imageIndex=1', 'GET', undefined, {
                authorization: 'Bearer ' + imageToken,
              }),
              404,
            );
            check(
              await request(
                v.base,
                boundImage.replace('assetKey=first', 'assetKey=oversize'),
                'GET',
                undefined,
                { authorization: 'Bearer ' + imageToken },
              ),
              413,
            );
            await pool.query(
              "update messages set is_deleted=1 where account_id='100' and message_id='9007199254740992'",
            );
            check(
              await request(v.base, boundImage, 'GET', undefined, { authorization: 'Bearer ' + imageToken }),
              404,
            );
            let runCollector: ((expectedProcessed?: boolean) => Promise<void>) | undefined;
            const send = '/api/ui/accounts/100/groups/200/messages';
            const key = 'stable-send-' + kind;
            const budget = async () =>
              assert.equal(
                (
                  await pool.query(
                    "select external_requests_pending from worker_heartbeats where worker_key='cfg-100'",
                  )
                ).rows[0].external_requests_pending,
                providerCalls - budgetStart,
              );
            const beforeSend = sends;
            const receipt = check(
              await request(
                v.base,
                send,
                'POST',
                { content: 'hello world' },
                { ...h, 'Idempotency-Key': key },
              ),
              200,
            );
            assert.equal(receipt.event.source, 'viewer-send');
            const again = check(
              await request(
                v.base,
                send,
                'POST',
                { content: 'hello world' },
                { ...h, 'Idempotency-Key': key },
              ),
              200,
            );
            assert.equal(sends, beforeSend + (kind === 'go' ? 1 : 2));
            await budget();
            if (kind === 'go') {
              assert.equal(receipt.event.newestMessageId, '9007199254740993');
              assert.deepEqual(again, receipt);
              check(
                await request(
                  v.base,
                  send,
                  'POST',
                  { content: 'different' },
                  { ...h, 'Idempotency-Key': key },
                ),
                409,
              );
            }
            if (kind === 'go') {
              const quantum = `(async()=>{const {ChatDatabase}=require('./src/db/index.ts');const db=await ChatDatabase.open(process.env.TEST_DSN);try{const {runCommandQuantum}=require('./src/services/collector/commands.ts');const state=await runCommandQuantum({db,log:require('pino')({enabled:false}),fidQueue:{enqueue(){}},gateway:{queryMessages:async()=>{const r=await fetch('https://fixture.sinaimg.cn/collector');return r.json()}},account:{id:'100'},defaultCount:20,owner:process.env.WORKER});console.log(state)}finally{await db.close()}})().catch(e=>{console.error(e.message);process.exitCode=1})`;
              runCollector = async (expectedProcessed = true) => {
                const previous = collectorCalls;
                const workers = ['one', 'two'].map((worker) =>
                  child(process.execPath, ['--import', 'tsx', '-e', quantum], old, {
                    TEST_DSN: db.url,
                    WORKER: worker,
                    SSL_CERT_FILE: cert,
                    HTTPS_PROXY: proxyURL,
                    CRAWL_COMMAND_WAIT_TIMEOUT_MS: '30000',
                    NODE_EXTRA_CA_CERTS: cert,
                    NODE_OPTIONS: '--require ' + preload,
                    WEIBO_CHAT_CONFIG: join(dir, 'go-' + new URL(v.base).port + '.json'),
                  }),
                );
                try {
                  assert.deepEqual(
                    (await Promise.all(workers.map(success))).map((v) => v.trim()).sort(),
                    expectedProcessed ? ['idle', 'processed'] : ['idle', 'idle'],
                  );
                  assert.equal(collectorCalls, previous + Number(expectedProcessed));
                  assert.equal(
                    (
                      await pool.query(
                        "select status from crawl_commands where kind='sync-latest' order by id desc limit 1",
                      )
                    ).rows[0].status,
                    expectedProcessed ? 'succeeded' : 'expired',
                  );
                } finally {
                  workers.forEach((worker) => worker.proc.kill('SIGKILL'));
                }
              };
              await runCollector();
              await pool.query(
                "insert into crawl_commands(account_id,group_id,kind,status,expires_at,created_at,updated_at) values('100','200','sync-latest','pending',extract(epoch from now())::int-1,1,1)",
              );
              await runCollector(false);
            }
            check(
              await request(
                v.base,
                send + '/image',
                'POST',
                { image: Buffer.from('synthetic').toString('base64'), fileName: 'image.png' },
                h,
              ),
              200,
            );
            await budget();
            const form = new FormData();
            form.append('width', '320');
            form.append('height', '200');
            form.append('duration', '1');
            form.append(
              'video',
              new Blob([Buffer.from('synthetic video')], { type: 'video/mp4' }),
              'video.mp4',
            );
            const vr = await fetch(v.base + send + '/video', { method: 'POST', headers: h, body: form });
            assert.equal(vr.status, 200, vr.status === 200 ? '' : await vr.text());
            await vr.text();
            await budget();
            const withoutMetadata = new FormData();
            withoutMetadata.append('video', new Blob([clip], { type: 'video/mp4' }), 'clip.mp4');
            const probed = await fetch(v.base + send + '/video', {
              method: 'POST',
              headers: h,
              body: withoutMetadata,
            });
            assert.equal(probed.status, 200, probed.status === 200 ? '' : await probed.text());
            await probed.text();
            await budget();
            check(await request(v.base, send + '/9007199254740993/recall', 'POST', undefined, h), 200);
            await budget();
            if (kind === 'go') {
              const headers = { ...h, 'Idempotency-Key': 'unknown-result' };
              check(await request(v.base, send, 'POST', { content: 'unknown' }, headers), 500);
              const count = sends;
              check(await request(v.base, send, 'POST', { content: 'unknown' }, headers), 503);
              assert.equal(sends, count);
              const beforeSlow = sends,
                abort = new AbortController();
              const inflight = fetch(v.base + send, {
                method: 'POST',
                headers: { ...h, 'content-type': 'application/json', 'Idempotency-Key': 'disconnect' },
                body: JSON.stringify({ content: 'slow' }),
                signal: abort.signal,
              }).catch(() => undefined);
              await until(() => sends > beforeSlow, 'accepted upstream send');
              abort.abort();
              await inflight;
              await until(
                async () =>
                  (await pool.query("select state from viewer_send_receipts where request_key='disconnect'"))
                    .rows[0]?.state === 'succeeded',
                'receipt after client disconnect',
              );
              check(
                await request(
                  v.base,
                  send,
                  'POST',
                  { content: 'slow' },
                  { ...h, 'Idempotency-Key': 'disconnect' },
                ),
                200,
              );
              assert.equal(sends, beforeSlow + 1);
              const states = (
                await pool.query(
                  'select state,count(*)::int n from viewer_send_receipts group by state order by state',
                )
              ).rows;
              assert.deepEqual(states, [
                { state: 'succeeded', n: 6 },
                { state: 'unknown', n: 1 },
              ]);
            }
            if (kind === 'go') {
              // Exercise the built page through an actual dynamic HTTPS ingress. Browser
              // Origin is produced by Chromium and is never replaced by the fixture.
              let loseSuccess = false;
              let routedBase = v.base,
                target = new URL(v.base);
              const gatewaySockets = new Set<import('node:stream').Duplex>();
              const gateway = httpsServer(
                { key: readFileSync(certificateKey), cert: readFileSync(cert) },
                (req, res) => {
                  const upstream = httpRequest(
                    routedBase + req.url,
                    {
                      method: req.method,
                      headers: {
                        ...req.headers,
                        'x-forwarded-proto': 'https',
                        'x-forwarded-host': req.headers.host!,
                      },
                    },
                    (response) => {
                      if (
                        loseSuccess &&
                        req.method === 'POST' &&
                        req.url === send &&
                        response.statusCode === 200
                      ) {
                        loseSuccess = false;
                        response.resume();
                        response.on('end', () => {
                          res.writeHead(504, { 'content-type': 'application/json' });
                          res.end(JSON.stringify({ error: 'controlled lost success reply' }));
                        });
                        return;
                      }
                      res.writeHead(response.statusCode!, response.headers);
                      response.pipe(res);
                    },
                  );
                  upstream.on('error', () => res.destroy());
                  req.pipe(upstream);
                },
              );
              gateway.on('upgrade', (req, client, head) => {
                const remote = connect(Number(target.port), '127.0.0.1');
                gatewaySockets.add(client);
                gatewaySockets.add(remote);
                remote.on('connect', () => {
                  const headers = {
                    ...req.headers,
                    'x-forwarded-proto': 'https',
                    'x-forwarded-host': req.headers.host!,
                  };
                  remote.write(
                    'GET ' +
                      req.url +
                      ' HTTP/1.1\r\n' +
                      Object.entries(headers)
                        .map(([k, v]) => k + ': ' + v)
                        .join('\r\n') +
                      '\r\n\r\n',
                  );
                  if (head.length) remote.write(head);
                  client.pipe(remote);
                  remote.pipe(client);
                });
                remote.on('error', () => client.destroy());
                client.on('error', () => remote.destroy());
                remote.on('close', () => client.destroy());
                client.on('close', () => remote.destroy());
              });
              gateway.listen(0, '127.0.0.1');
              await once(gateway, 'listening');
              const address = gateway.address();
              assert.ok(address && typeof address === 'object');
              const browserBase = 'https://127.0.0.1:' + address.port;
              const browser = await chromium.launch({
                headless: true,
                args: [
                  '--disable-quic',
                  '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost',
                ],
              });
              try {
                const context = await browser.newContext({ ignoreHTTPSErrors: true });
                await context.addCookies([
                  {
                    name: 'wg_session',
                    value: h.cookie.slice('wg_session='.length),
                    url: browserBase,
                    httpOnly: true,
                    secure: true,
                    sameSite: 'Lax',
                  },
                ]);
                const page = await context.newPage(),
                  frames: any[] = [],
                  browserKeys: string[] = [];
                page.on('websocket', (ws) => {
                  assert.ok(ws.url().startsWith('wss://127.0.0.1:' + address.port + '/ws'));
                  ws.on('framereceived', (frame) => frames.push(JSON.parse(String(frame.payload))));
                });
                page.on('request', (req) => {
                  if (req.method() === 'POST' && new URL(req.url()).pathname === send)
                    browserKeys.push(req.headers()['idempotency-key']);
                });
                const gatePort = await freePort();
                let gate = await start(
                  st,
                  'go',
                  dir,
                  dir,
                  db.url,
                  gatePort,
                  ['-groups', 'legacy', '-legacy-url', legacyForGo!.base, '-trusted-ingress', '127.0.0.1'],
                  { profilesRootDir: dir, redisUrl: false },
                );
                routedBase = gate.base;
                target = new URL(gate.base);
                await page.goto(browserBase + '/?accountId=100&groupId=200');
                const beforeLegacy = sends;
                await page.locator('.composer textarea').fill('legacy to native');
                await page.locator('.composer .send-button').click();
                await page.locator('.delivery-status[data-state="failed"]').waitFor();
                const firstKey = browserKeys[0];
                let rejected = page.waitForResponse(
                  (response) => new URL(response.url()).pathname === send && response.status() === 503,
                );
                await page.locator('.delivery-status button').click();
                await rejected;
                assert.equal(browserKeys[1], firstKey);
                assert.equal(sends, beforeLegacy);
                await gate.stop();
                gate = await start(
                  st,
                  'go',
                  dir,
                  dir,
                  db.url,
                  gatePort,
                  ['-groups', 'identity', '-legacy-url', legacyForGo!.base, '-trusted-ingress', '127.0.0.1'],
                  { profilesRootDir: dir, redisUrl: false },
                );
                rejected = page.waitForResponse(
                  (response) => new URL(response.url()).pathname === send && response.status() === 503,
                );
                await page.locator('.delivery-status button').click();
                await rejected;
                assert.equal(browserKeys[2], firstKey);
                assert.equal(sends, beforeLegacy);
                assert.equal(
                  (
                    await pool.query(
                      'select count(*)::int n from viewer_send_receipts where request_key=$1',
                      [firstKey],
                    )
                  ).rows[0].n,
                  0,
                );
                routedBase = v.base;
                target = new URL(v.base);
                await gate.stop();
                const admitted = page.waitForResponse(
                  (response) => new URL(response.url()).pathname === send && response.status() === 200,
                );
                await page.locator('.delivery-status button').click();
                await admitted;
                assert.equal(browserKeys[3], firstKey);
                assert.equal(sends, beforeLegacy + 1);
                await page.locator('.composer textarea').fill('new after handoff');
                const fresh = page.waitForResponse(
                  (response) => new URL(response.url()).pathname === send && response.status() === 200,
                );
                await page.locator('.composer .send-button').click();
                await fresh;
                assert.notEqual(browserKeys[4], firstKey);
                assert.equal(sends, beforeLegacy + 2);
                await pool.query(
                  "insert into messages(account_id,group_id,message_id,message_time,content,raw_json,inserted_at,updated_at) values('100','200','9007199254740990',98,'legacy to native','{}',1,1),('100','200','9007199254740991',99,'new after handoff','{}',1,1)",
                );
                await page.waitForFunction(() => document.querySelector('.delivery-status') === null);
                browserKeys.length = 0;
                await page.locator('#message-9007199254740991').waitFor({ state: 'attached' });
                await pool.query(
                  "delete from messages where account_id='100' and message_id in ('9007199254740990','9007199254740991')",
                );
                await page.reload();

                await page.locator('.composer textarea').fill('browser-native');
                await page.locator('.composer .send-button').click();
                await page.locator('.delivery-status[data-state="sent"]').waitFor();
                assert.match(browserKeys[0], /^local-/);
                await until(
                  () => frames.some((frame) => frame.type === 'ready' && frame.live === true),
                  'native HTTPS browser WS ready',
                );
                // A synthetic collector echo goes through the actual Go window and WSS
                // serializer; the browser must replace the optimistic row by exact MID.
                await pool.query(
                  "insert into messages(account_id,group_id,message_id,message_time,content,raw_json,inserted_at,updated_at) values('100','200','9007199254740993',extract(epoch from now())::int,'browser-native','{}',1,1)",
                );
                await page.locator('#message-9007199254740993').waitFor();
                await page.waitForFunction(() => document.querySelector('.delivery-status') === null);

                await pool.query(
                  "insert into messages(account_id,group_id,message_id,message_time,content,raw_json,inserted_at,updated_at) values('100','200','9007199254740995',100,'browser image','{}',1,1)",
                );
                await pool.query(
                  "insert into message_assets(account_id,group_id,message_id,asset_type,asset_key,url,raw_json,updated_at) values('100','200','9007199254740995','image','browser-image','https://fixture.sinaimg.cn/image.png','{}',1)",
                );
                const rendered = page.locator('img[src*="/api/ui/assets/proxy"]').first();
                await rendered.waitFor();
                await page.waitForFunction(() =>
                  Array.from(document.querySelectorAll('img')).some(
                    (image) => image.src.includes('/api/ui/assets/proxy') && image.naturalWidth === 1,
                  ),
                );
                if (process.env.WEIBO_3C_EVIDENCE_DIR)
                  await page.screenshot({
                    path: join(process.env.WEIBO_3C_EVIDENCE_DIR, 'native-browser.png'),
                    fullPage: true,
                  });
                await page.locator('.composer textarea').fill('unknown');
                const uncertain = page.waitForResponse(
                  (response) => new URL(response.url()).pathname === send && response.status() === 500,
                );
                await page.locator('.composer .send-button').click();
                await uncertain;
                await page.locator('.delivery-status[data-state="unknown"]').waitFor();
                const acceptedUnknown = sends;
                const retry = page.waitForResponse(
                  (response) => new URL(response.url()).pathname === send && response.status() === 503,
                );
                await page.locator('.delivery-status[data-state="unknown"] button').click();
                await retry;
                assert.equal(browserKeys[1], browserKeys[2]);
                assert.equal(sends, acceptedUnknown);
                // The provider and receipt committed successfully; only the public reply is lost.
                const lostKeys: string[] = [];
                for (const text of ['lost success legacy', 'lost success mixed']) {
                  loseSuccess = true;
                  await page.locator('.composer textarea').fill(text);
                  const lost = page.waitForResponse(
                    (response) => new URL(response.url()).pathname === send && response.status() === 504,
                  );
                  await page.locator('.composer .send-button').click();
                  await lost;
                  await page
                    .locator('.message')
                    .filter({ hasText: text })
                    .locator('.delivery-status[data-state="unknown"]')
                    .waitFor();
                  lostKeys.push(browserKeys.at(-1)!);
                }
                const beforeHandback = sends;
                const uncertainKey = browserKeys[1];
                for (const [index, mode] of ['legacy', 'identity'].entries()) {
                  gate = await start(
                    st,
                    'go',
                    dir,
                    dir,
                    db.url,
                    gatePort,
                    ['-groups', mode, '-legacy-url', legacyForGo!.base, '-trusted-ingress', '127.0.0.1'],
                    { profilesRootDir: dir, redisUrl: false },
                  );
                  routedBase = gate.base;
                  target = new URL(gate.base);
                  const unknownRow = page
                    .locator('.message')
                    .filter({ has: page.locator('.delivery-status[data-state="unknown"]') })
                    .filter({ hasText: 'unknown' });
                  const rejected = page.waitForResponse(
                    (response) => new URL(response.url()).pathname === send && response.status() === 503,
                  );
                  await unknownRow.locator('.delivery-status button').click();
                  const unknownReply = await rejected;
                  assert.equal((await unknownReply.json()).code, 'SEND_RESULT_UNKNOWN');
                  await unknownRow.locator('.delivery-status[data-state="unknown"]').waitFor();
                  assert.equal(browserKeys.at(-1), uncertainKey);
                  const text = index === 0 ? 'lost success legacy' : 'lost success mixed';
                  const lostRow = page.locator('.message').filter({ hasText: text });
                  const recovered = page.waitForResponse(
                    (response) => new URL(response.url()).pathname === send && response.status() === 200,
                  );
                  await lostRow.locator('.delivery-status button').click();
                  await recovered;
                  await lostRow.locator('.delivery-status[data-state="sent"]').waitFor();
                  assert.equal(browserKeys.at(-1), lostKeys[index]);
                  check(
                    await request(
                      gate.base,
                      send,
                      'POST',
                      { content: 'changed' },
                      { ...h, 'Idempotency-Key': lostKeys[index] },
                    ),
                    409,
                  );
                  check(
                    await request(
                      gate.base,
                      send,
                      'POST',
                      { content: text },
                      { ...foreign, 'Idempotency-Key': lostKeys[index] },
                    ),
                    404,
                  );
                  assert.equal(sends, beforeHandback);
                  const saved = (
                    await pool.query('select state from viewer_send_receipts where request_key=$1', [
                      lostKeys[index],
                    ])
                  ).rows[0];
                  assert.equal(saved.state, 'succeeded');
                  await gate.stop();
                }
                // Native restart retains the uncertain receipt and returns the saved successes.
                gate = await start(
                  st,
                  'go',
                  dir,
                  dir,
                  db.url,
                  gatePort,
                  [
                    '-groups',
                    groups[1] + ',chat-write',
                    '-legacy-url',
                    legacyForGo!.base,
                    '-trusted-ingress',
                    '127.0.0.1',
                  ],
                  { profilesRootDir: dir, redisUrl: false },
                );
                routedBase = gate.base;
                target = new URL(gate.base);
                const stillUnknown = page.waitForResponse(
                  (response) => new URL(response.url()).pathname === send && response.status() === 503,
                );
                await page.locator('.delivery-status[data-state="unknown"] button').click();
                await stillUnknown;
                await page.locator('.delivery-status[data-state="unknown"]').waitFor();
                assert.equal(sends, beforeHandback);
                for (const [index, key] of lostKeys.entries())
                  check(
                    await request(
                      gate.base,
                      send,
                      'POST',
                      { content: index === 0 ? 'lost success legacy' : 'lost success mixed' },
                      { ...h, 'Idempotency-Key': key },
                    ),
                    200,
                  );
                assert.equal(
                  (
                    await pool.query('select state from viewer_send_receipts where request_key=$1', [
                      uncertainKey,
                    ])
                  ).rows[0].state,
                  'unknown',
                );
                await gate.stop();
                routedBase = v.base;
                target = new URL(v.base);
                await pool.query(
                  "insert into messages(account_id,group_id,message_id,message_time,content,raw_json,inserted_at,updated_at) values('100','200','9007199254740996',101,'lost success legacy','{}',1,1),('100','200','9007199254740997',102,'lost success mixed','{}',1,1)",
                );
                await page.locator('#message-9007199254740996').waitFor();
                await page.locator('#message-9007199254740997').waitFor();
                await page.waitForFunction(
                  () => document.querySelectorAll('.delivery-status[data-state="sent"]').length === 0,
                );
                assert.equal(
                  (
                    await pool.query(
                      "select count(*)::int n from messages where message_id in ('9007199254740996','9007199254740997')",
                    )
                  ).rows[0].n,
                  2,
                );
                assert.equal(sends, beforeHandback);
                st.diagnostic(
                  'lost replies: two succeeded receipts, two collector echoes, two deliveries; original unknown remains unknown across legacy/mixed/native restart',
                );
                await context.close();
              } finally {
                await browser.close();
                for (const socket of gatewaySockets) socket.destroy();
                await new Promise<void>((r) => gateway.close(() => r()));
              }
            }
            await budget();
            if (kind === 'go') {
              const beforeReplay = providerCalls;
              check(await request(v.base, '/api/admin/accounts/100/archive', 'POST', undefined, h), 200);
              assert.deepEqual(
                check(
                  await request(
                    v.base,
                    send,
                    'POST',
                    { content: 'hello world' },
                    { ...h, 'Idempotency-Key': key },
                  ),
                  200,
                ),
                receipt,
              );
              check(
                await request(v.base, send, 'POST', { content: 'other' }, { ...h, 'Idempotency-Key': key }),
                409,
              );
              check(
                await request(
                  v.base,
                  send,
                  'POST',
                  { content: 'hello world' },
                  { ...foreign, 'Idempotency-Key': key },
                ),
                404,
              );
              check(
                await request(
                  v.base,
                  send,
                  'POST',
                  { content: 'new' },
                  { ...h, 'Idempotency-Key': 'archived-new' },
                ),
                500,
              );
              assert.equal(providerCalls, beforeReplay);
              check(await request(v.base, '/api/admin/accounts/100/restore', 'POST', undefined, h), 200);
            }
            const consume = `(async()=>{const {ChatDatabase}=require('./src/db/index.ts');const {AccountSessionGovernor}=require('./src/services/collector/governor.ts');const db=await ChatDatabase.open(process.env.TEST_DSN);try{const count=await db.heartbeats.consumeExternalRequests('cfg-100');let now=0;const governor=new AccountSessionGovernor({mode:'enforce',burst:2,refillIntervalMs:1000,latestHeadroom:0,jitterRatio:0,clock:{now:()=>now,sleep:async ms=>{now+=ms}}});governor.recordExternalRequests(count);const snapshot=governor.snapshot();const grant=await governor.acquire('command');console.log(JSON.stringify({count,requests:snapshot.requestsLastMin,waited:grant.waitedMs,second:await db.heartbeats.consumeExternalRequests('cfg-100')}))}finally{await db.close()}})().catch(()=>{process.exitCode=1})`;
            const counted = JSON.parse(
              await success(
                child(process.execPath, ['--import', 'tsx', '-e', consume], old, { TEST_DSN: db.url }),
              ),
            );
            assert.equal(counted.count, providerCalls - budgetStart);
            assert.equal(counted.requests, counted.count);
            assert.ok(counted.waited > 0);
            assert.equal(counted.second, 0);
            await v.stop();
            if (legacyForGo) await legacyForGo.stop();
            if (kind === 'go') {
              const draining = await start(
                st,
                'go',
                dir,
                dir,
                db.url,
                await freePort(),
                ['-groups', groups[1] + ',chat-write'],
                { redisUrl: false, profilesRootDir: dir },
                { SSL_CERT_FILE: cert, HTTPS_PROXY: proxyURL, CRAWL_COMMAND_WAIT_TIMEOUT_MS: '30000' },
              );
              const beforeDrain = sends;
              const accepted = request(
                draining.base,
                send,
                'POST',
                { content: 'slow' },
                { ...h, 'Idempotency-Key': 'drain-result' },
              );
              await until(() => sends > beforeDrain, 'accepted before SIGTERM');
              const shutdown = draining.stop();
              check(await accepted, 200);
              await shutdown;
              assert.equal(
                (await pool.query("select state from viewer_send_receipts where request_key='drain-result'"))
                  .rows[0].state,
                'succeeded',
              );
              assert.equal(sends, beforeDrain + 1);
              await runCollector!();
              const crashing = await start(
                st,
                'go',
                dir,
                dir,
                db.url,
                await freePort(),
                ['-groups', groups[1] + ',chat-write'],
                { redisUrl: false, profilesRootDir: dir },
                { SSL_CERT_FILE: cert, HTTPS_PROXY: proxyURL, CRAWL_COMMAND_WAIT_TIMEOUT_MS: '30000' },
              );
              const beforeCrash = sends;
              const interrupted = fetch(crashing.base + send, {
                method: 'POST',
                headers: { ...h, 'content-type': 'application/json', 'Idempotency-Key': 'crash-result' },
                body: JSON.stringify({ content: 'slow' }),
              }).catch(() => undefined);
              await until(() => sends > beforeCrash, 'upstream accepted before crash');
              crashing.proc.kill('SIGKILL');
              await once(crashing.proc, 'close');
              await interrupted;
              assert.equal(
                (await pool.query("select state from viewer_send_receipts where request_key='crash-result'"))
                  .rows[0].state,
                'accepted',
              );
              const prior = sends;
              const receiptStateDir = join(dir, 'send-handoff');
              const restarted = await start(
                st,
                'go',
                dir,
                dir,
                db.url,
                await freePort(),
                ['-groups', groups[1] + ',chat-write', '-handoff-dir', receiptStateDir],
                { redisUrl: false, profilesRootDir: dir },
                { SSL_CERT_FILE: cert, HTTPS_PROXY: proxyURL, CRAWL_COMMAND_WAIT_TIMEOUT_MS: '30000' },
              );
              const state = JSON.parse(
                execFileSync(
                  resolve(process.env.WEIBO_CHAT_TEST_VIEWER_BIN || 'dist/bin/weibogroup-viewer'),
                  ['-handoff-status', '-handoff-dir', receiptStateDir],
                  { encoding: 'utf8' },
                ),
              );
              assert.equal(state.sendUnsettled, 3);
              assert.equal(state.unsettled, 3);
              check(
                await request(
                  restarted.base,
                  send,
                  'POST',
                  { content: 'hello world' },
                  { ...h, 'Idempotency-Key': key },
                ),
                200,
              );
              check(
                await request(
                  restarted.base,
                  send,
                  'POST',
                  { content: 'slow' },
                  { ...h, 'Idempotency-Key': 'crash-result' },
                ),
                503,
              );
              check(
                await request(
                  restarted.base,
                  send,
                  'POST',
                  { content: 'unknown' },
                  { ...h, 'Idempotency-Key': 'unknown-result' },
                ),
                503,
              );
              assert.equal(sends, prior);
              await restarted.stop();
              const legacy = await start(
                st,
                'ts',
                dir,
                old,
                db.url,
                await freePort(),
                [],
                { redisUrl: false, profilesRootDir: dir },
                {
                  SSL_CERT_FILE: cert,
                  HTTPS_PROXY: proxyURL,
                  CRAWL_COMMAND_WAIT_TIMEOUT_MS: '30000',
                  NODE_EXTRA_CA_CERTS: cert,
                  NODE_OPTIONS: '--require ' + preload,
                },
              );
              const guard = await start(
                st,
                'go',
                dir,
                dir,
                db.url,
                await freePort(),
                ['-groups', 'legacy', '-legacy-url', legacy.base],
                { redisUrl: false, profilesRootDir: dir },
              );
              check(
                await request(
                  guard.base,
                  send,
                  'POST',
                  { content: 'unknown' },
                  { ...h, 'Idempotency-Key': 'unknown-result' },
                ),
                503,
              );
              assert.deepEqual(
                check(
                  await request(
                    guard.base,
                    send,
                    'POST',
                    { content: 'hello world' },
                    { ...h, 'Idempotency-Key': key },
                  ),
                  200,
                ),
                receipt,
              );
              assert.equal(sends, prior);
              const tokenRead = await request(
                guard.base,
                send.replace('/api/ui/', '/api/v1/'),
                'POST',
                { content: 'hello world' },
                { authorization: 'Bearer ' + imageToken, 'Idempotency-Key': key },
              );
              check(tokenRead, 403);
              const basePathGuard = await start(
                st,
                'go',
                dir,
                dir,
                db.url,
                await freePort(),
                ['-groups', 'legacy', '-legacy-url', legacy.base + '/api/ui/accounts/100/groups/200'],
                { redisUrl: false, profilesRootDir: dir },
              );
              assert.deepEqual(
                check(
                  await request(
                    basePathGuard.base,
                    '/messages',
                    'POST',
                    { content: 'hello world' },
                    { ...h, 'Idempotency-Key': key },
                  ),
                  200,
                ),
                receipt,
              );
              check(
                await request(
                  basePathGuard.base,
                  '/messages',
                  'POST',
                  { content: 'different' },
                  { ...h, 'Idempotency-Key': key },
                ),
                409,
              );
              assert.equal(sends, prior);
              await basePathGuard.stop();
              await guard.stop();
              await legacy.stop();
            }
          } finally {
            await pool.end();
          }
        });
    } finally {
      for (const s of tunnels) s.destroy();
      await Promise.all([
        new Promise<void>((r) => proxy.close(() => r())),
        new Promise<void>((r) => upstream.close(() => r())),
      ]);
    }
  },
);
