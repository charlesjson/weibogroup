import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { Pool } from 'pg';
import { chromium } from 'playwright';
import { WebSocket } from 'ws';
import { once } from 'node:events';
import { database, sandbox, testUrl } from '../pr2/support';
import { freePort, oldTree, start } from './process';

type Credential = Record<string, string>;
type Data = Record<string, any>;
const mids = ['9007199254740991', '9007199254740992', '9007199254740993', '9007199254740994'];
const group = '?accountId=own&groupId=shared';
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
async function call(
  base: string,
  path: string,
  credential: Credential = {},
  body?: unknown,
  method = body ? 'POST' : 'GET',
) {
  const response = await fetch(base + path, {
    method,
    redirect: 'manual',
    headers: { ...credential, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(8000),
  });
  const raw = Buffer.from(await response.arrayBuffer()),
    type = response.headers.get('content-type');
  return {
    status: response.status,
    headers: Object.fromEntries(
      ['content-type', 'cache-control', 'location', 'content-range'].map((k) => [k, response.headers.get(k)]),
    ),
    body: (type?.includes('application/json') && raw.length
      ? JSON.parse(raw.toString())
      : raw.toString()) as Data,
    bytes: raw.length,
  };
}
async function issue(base: string, name: string) {
  const res = await fetch(base + '/api/auth/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: name, password: 'local-test-password-123' }),
  });
  const body = await res.json();
  assert.equal(res.status, 201, JSON.stringify(body));
  const cookie = res.headers
    .getSetCookie()
    .map((s) => s.split(';')[0])
    .find((s) => s.startsWith('wg_session='));
  assert.ok(cookie);
  const session = { cookie };
  const token = async (scopes: string[]) => {
    const res = await call(base, '/api/admin/api-tokens', session, { name: 'fixture', scopes });
    assert.equal(res.status, 201);
    return { authorization: 'Bearer ' + res.body.token };
  };
  return { id: body.user.id, session, token };
}
test(
  'released and Go HTTP readers serve the same owned archives across route-group cutovers',
  { timeout: 150000 },
  async (t) => {
    const dir = sandbox(t, 'pr3a-query-'),
      release = oldTree(dir),
      seed = await database(t);
    // The signer gets a fresh, supported in-process limiter per fixture. The
    // actual side-by-side readers still use the dedicated Redis instance.
    const setup = await start(t, 'ts', dir, release, seed.url, await freePort(), [], { redisUrl: false });
    const own = await issue(setup.base, 'reader'),
      foreign = await issue(setup.base, 'second-reader');
    const read = await own.token(['api:read']),
      write = await own.token(['api:write']),
      other = await foreign.token(['api:read']),
      revoked = await own.token(['api:read']),
      expired = await own.token(['api:read']);
    const oldSession = async () => {
      const res = await fetch(setup.base + '/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'reader', password: 'local-test-password-123' }),
      });
      assert.equal(res.status, 200);
      await res.arrayBuffer();
      const cookie = res.headers
        .getSetCookie()
        .map((s) => s.split(';')[0])
        .find((s) => s.startsWith('wg_session='));
      assert.ok(cookie);
      return { cookie };
    };
    const former = await oldSession(),
      past = await oldSession();
    await setup.stop();
    const seedPool = new Pool({ connectionString: seed.url });
    try {
      for (const [id, acct] of [
        [own.id, 'own'],
        [foreign.id, 'other'],
      ]) {
        await seedPool.query(
          'insert into accounts(account_id,profile_dir,owner_user_id,updated_at) values($1,$1,$2,10)',
          [acct, id],
        );
        await seedPool.query(
          "insert into groups(account_id,group_id,name,updated_at) values($1,'shared','Archive',10),($1,'empty','Archive',10)",
          [acct],
        );
        await seedPool.query(
          'insert into user_profiles(uid,screen_name,scraped_at,updated_at) values($1,$1,10,10)',
          [acct],
        );
        await seedPool.query("insert into group_members values($1,'shared',$1,1,10)", [acct]);
        await seedPool.query(
          "insert into history_jobs(account_id,group_id,created_at,updated_at,cursor_mid) values($1,'shared',10,10,$2)",
          [acct, mids[1]],
        );
        for (const [i, mid] of mids.entries()) {
          const content = [
            null,
            'Archive ' + acct + ' 跨日 😀alpha',
            'alpha ' + acct,
            '「@Reader:alpha」\n- - - - - - - - - - - - - - -\nalpha reply',
          ][i];
          await seedPool.query(
            `insert into messages(account_id,group_id,message_id,message_time,content,sender_name,sender_uid,is_recalled,media_type,raw_json,inserted_at,updated_at) values($1,'shared',$2,$3,$4,'Reader',$1,$5,$6,'{"text":"raw"}',10,10)`,
            [acct, mid, i ? 1700000000 : null, content, i === 2 ? 1 : 0, i === 2 ? 5 : 0],
          );
        }
        await seedPool.query(
          "insert into messages(account_id,group_id,message_id,is_deleted,raw_json,inserted_at,updated_at) values($1,'shared','deleted',1,'{}',10,10)",
          [acct],
        );
        await seedPool.query(
          `insert into message_assets(account_id,group_id,message_id,asset_type,asset_key,url,title,raw_json,updated_at) values($1,'shared',$2,'file','document','https://example.invalid/document','Report','{"file_size":"42","title":"Report"}',10),($1,'shared',$2,'url','identity',null,null,'{"id":"42","screen_name":"identity"}',10)`,
          [acct, mids[2]],
        );
        await seedPool.query(
          "insert into group_read_positions(owner_user_id,account_id,group_id,message_id,message_time) values($1,$2,'shared',$3,0)",
          [id, acct, mids[0]],
        );
      }
      await seedPool.query(
        "insert into accounts(account_id,profile_dir,owner_user_id,updated_at,display_order) values('first','first',$1,10,0)",
        [own.id],
      );
      await seedPool.query(
        "insert into groups(account_id,group_id,name,updated_at) values('first','pages','Search',10),('first','digits','MIDs',10)",
      );
      await seedPool.query(
        "insert into users(account_id,uid,screen_name,raw_json,updated_at) values('first','u1','needle','{}',10),('first','u2','Other','{}',10)",
      );
      await seedPool.query(`insert into messages(account_id,group_id,message_id,message_time,sender_uid,sender_name,content,raw_json,inserted_at,updated_at)
 select 'first','pages',i::text,i,case when i%2=0 then 'u1' else 'u2' end,case when i=1 then 'alpha' else 'Old name' end,
 case when i<=10 then 'needle alpha beta' when i<=25 then 'alpha' else 'beta' end,'{}',10,10 from generate_series(1,40)i`);
      await seedPool.query(`insert into messages(account_id,group_id,message_id,message_time,raw_json,inserted_at,updated_at) select 'first','digits',id,10,'{}',10,10
 from unnest(array['10','9','4761715839862414123456789013','4761715839862414123456789012']) id`);
      await seedPool.query(
        `insert into message_assets(account_id,group_id,message_id,asset_type,asset_key,raw_json,updated_at) values('own','shared',$1,'location','place','{"poi":{"lat":30,"lng":120,"address":"Place"}}',10),('own','shared',$1,'forward','post','{"forward":{"mid":"123","text":"<b>post</b>","user":{"screen_name":"Author","idstr":"456"},"retweeted_status":{"text":"child"}}}',10)`,
        [mids[3]],
      );
      await seedPool.query('update api_tokens set revoked_at=1 where token_hash=$1', [
        hash(revoked.authorization.slice(7)),
      ]);
      await seedPool.query('update api_tokens set expires_at=1 where token_hash=$1', [
        hash(expired.authorization.slice(7)),
      ]);
      await seedPool.query('update user_sessions set revoked_at=1 where token_hash=$1', [
        hash(former.cookie.slice(11)),
      ]);
      await seedPool.query('update user_sessions set expires_at=1 where token_hash=$1', [
        hash(past.cookie.slice(11)),
      ]);
      await seedPool.query('update user_sessions set last_seen_at=1');
    } finally {
      await seedPool.end();
    }
    const reference = await database(t, seed.name),
      candidate = await database(t, seed.name);
    const ts = await start(t, 'ts', dir, release, reference.url, await freePort());
    const port = await freePort();
    let go = await start(t, 'go', dir, dir, candidate.url, port, ['-shadow']);
    const pool = new Pool({ connectionString: candidate.url, allowExitOnIdle: true });
    pool.on('error', (err) => {
      if ((err as { code?: string }).code !== '57P01') throw err;
    });
    try {
      const accounting = async () =>
        (
          await pool.query(
            `select (select json_agg(row_to_json(s) order by token_hash) from user_sessions s) s,(select json_agg(row_to_json(t) order by id) from api_tokens t) t,(select count(*) from api_token_audit_logs) n`,
          )
        ).rows;
      const before = await accounting();
      let compared = 0;
      const pair = async (
        path: string,
        cred: Credential = {},
        status = 200,
        body?: unknown,
        method?: string,
      ) => {
        const [a, b] = await Promise.all([
          call(ts.base, path, cred, body, method),
          call(go.base, path, cred, body, method),
        ]);
        assert.equal(a.status, status, 'reference ' + path + ' ' + JSON.stringify(a.body).slice(0, 160));
        assert.equal(b.status, status, 'Go ' + path + ' ' + JSON.stringify(b.body).slice(0, 160));
        assert.deepEqual(b.body, a.body, path);
        assert.deepEqual(b.headers, a.headers, path + ' headers');
        if (method !== 'HEAD') assert.equal(b.bytes, a.bytes, path + ' length');
        compared++;
        return a.body;
      };
      await t.test('live, readiness, docs and protected static entry points', async () => {
        for (const p of [
          '/health/live',
          '/health/ready',
          '/api/docs/json',
          '/api/docs/yaml',
          '/api/docs',
          '/api/docs/',
          '/api/docs/static/swagger-initializer.js',
        ])
          await pair(p);
        for (const p of ['/', '/index.html', '/admin', '/admin/', '/admin.html', '/admin/nested']) {
          await pair(p, {}, 302);
          await pair(p, own.session);
        }
        await pair('/login');
        await pair('/login?callback=%2Fadmin', own.session, 302);
        await pair('/login?callback=%2F%2Fforeign.invalid', own.session, 302);
        const asset = '/assets/' + readdirSync('public/assets').find((f) => f.endsWith('.js'));
        await pair(asset, {}, 200, undefined, 'HEAD');
        const headers = async (base: string, p: string, headers: Credential = {}) => {
          const res = await fetch(base + p, { method: 'HEAD', headers });
          return [
            res.status,
            ...[
              'accept-ranges',
              'etag',
              'last-modified',
              'content-length',
              'cache-control',
              'content-range',
            ].map((k) => res.headers.get(k)),
          ];
        };
        for (const p of [
          asset,
          '/api/docs/json',
          '/api/docs',
          '/api/docs/static/swagger-initializer.js',
          '/api/docs/static/swagger-ui.css',
        ]) {
          const expected = await headers(ts.base, p);
          assert.deepEqual(await headers(go.base, p), expected, p + ' metadata');
          if (p === asset) {
            assert.equal((await headers(ts.base, p, { range: 'bytes=1-4' }))[0], 206);
            assert.deepEqual(
              await headers(go.base, p, { range: 'bytes=1-4' }),
              await headers(ts.base, p, { range: 'bytes=1-4' }),
            );
            assert.equal((await headers(go.base, p, { 'if-none-match': String(expected[2]) }))[0], 304);
          }
        }
        await pair('/missing-public-file', {}, 404);
      });
      await t.test(
        'credentials are checked independently on each boundary and owned reads cannot cross accounts',
        async () => {
          for (const [cred, status] of [
            [{}, 401],
            [own.session, 401],
            [write, 403],
            [expired, 401],
            [revoked, 401],
            [read, 200],
            [other, 200],
          ] as const)
            await pair('/api/v1/accounts', cred, status);
          for (const [cred, status] of [
            [{}, 401],
            [read, 401],
            [former, 401],
            [past, 401],
            [{ cookie: 'wg_session="' + own.session.cookie.slice(11) + '"' }, 401],
            [foreign.session, 200],
          ] as const)
            await pair('/api/ui/accounts', cred, status);
          const got = await pair('/api/v1/messages' + group, other);
          assert.deepEqual(got.messages, []);
          await pair('/api/v1/messages/context' + group + '&messageId=' + mids[2], other, 404);
          await pair('/api/v1/accounts/own/groups/shared/unread-messages', other, 404);
          const visible = await pair('/api/v1/messages?accountId=other&groupId=shared', other);
          assert.ok(visible.messages.some((m: Data) => m.content?.includes('other')));
        },
      );
      await t.test('directory keysets, group history, members and profiles', async () => {
        for (const prefix of ['/api/ui', '/api/v1']) {
          const cred = prefix.endsWith('ui') ? own.session : read;
          for (const path of ['/accounts', '/groups']) {
            const first = await pair(prefix + path + '?limit=1', cred);
            assert.ok(first.nextCursor);
            await pair(prefix + path + '?limit=1&cursor=' + first.nextCursor, cred);
          }
          for (const path of [
            '/groups?accountId=own&q=arch',
            '/groups?accountId=other',
            '/users',
            '/users?q=own',
            '/users/own',
            '/accounts/own/groups/shared/members',
          ])
            await pair(prefix + path, cred);
          await pair(prefix + '/users/other', cred, 404);
          await pair(prefix + '/users/batch', cred, 200, { uids: ['other', 'own'] });
        }
        for (const [p, cred, status] of [
          ['/api/ui/history/jobs/active' + group, own.session, 200],
          ['/api/ui/history/jobs/1', own.session, 200],
          ['/api/ui/history/jobs/2', own.session, 404],
          ['/api/v1/history-jobs', read, 200],
          ['/api/v1/history-jobs/active' + group, read, 200],
          ['/api/v1/history-jobs/1', read, 200],
          ['/api/v1/history-jobs?accountId=other', read, 404],
        ] as const)
          await pair(p, cred, status);
      });
      await t.test(
        'old and new message cursors cross readers with exact time and relevance ordering',
        async () => {
          for (const sort of ['order=asc', 'order=desc', 'q=alpha&sort=relevance']) {
            const path = '/api/v1/messages' + group + '&' + sort + '&limit=1';
            let cursor = '',
              ids: string[] = [];
            do {
              const p = await pair(path + (cursor ? '&cursor=' + cursor : ''), read);
              ids.push(...p.messages.map((m: Data) => m.messageId));
              cursor = p.nextCursor;
              if (cursor) assert.ok(ids.length <= mids.length);
            } while (cursor);
            assert.deepEqual(new Set(ids), new Set(sort.includes('relevance') ? mids.slice(1) : mids));
            assert.equal(ids.length, new Set(ids).size);
            if (!sort.includes('relevance'))
              assert.deepEqual(ids, sort.endsWith('asc') ? mids : [...mids].reverse());
          }
          const base = '/api/ui/messages' + group + '&order=asc&from=2023-11-14&limit=1';
          const first = await pair(base, own.session);
          const old = JSON.parse(Buffer.from(first.nextCursor, 'base64url').toString());
          const keys = JSON.parse(old.filterKey);
          keys[4] = 1699891200;
          old.version = 1;
          old.filterKey = JSON.stringify(keys);
          await pair(base + '&cursor=' + Buffer.from(JSON.stringify(old)).toString('base64url'), own.session);
          await pair('/api/ui/messages?accountId=other&cursor=' + first.nextCursor, own.session, 400);
          for (const path of [
            '/messages?accountId=own&groupId=empty',
            '/messages?sort=relevance',
            '/messages?groupId=shared',
            '/messages?limit=1001',
            '/messages?q=%20',
            '/messages?from=2023-02-31',
            '/messages?unknown=x',
            '/messages?q=from%3A',
            '/messages?q=a%20AND',
          ])
            await pair('/api/ui' + path, own.session, path.includes('empty') ? 200 : 400);
          for (const q of [
            'alpha',
            'from:Reader AND alpha',
            'msgtype:file OR "跨日"',
            'alpha NOT reply',
            'msgtype:audio',
            'msgtype:hongbao',
            'from:Reader OR (alpha AND reply)',
            '(from:other || from:Reader) AND alpha',
            'NOT (alpha OR missing)',
            '%_',
          ]) {
            const p = await pair(
              '/api/v1/messages' + group + '&q=' + encodeURIComponent(q) + '&includeSearchMetadata=true',
              read,
            );
            assert.ok(Array.isArray(p.messages));
          }
          await pair('/api/v1/messages' + group + '&q=alpha&sort=relevance&searchMode=hybrid&limit=1', read);
          for (const p of [
            '/messages/timeline' + group + '&q=alpha&period=weekly',
            '/messages/jump' + group + '&from=2023-11-14&to=2023-11-15',
            '/messages/window' + group + '&limit=2',
            '/messages/window' + group + '&beforeMessageId=' + mids[3],
            '/messages/window' + group + '&afterMessageId=' + mids[1],
            '/messages/window' + group + '&afterMessageTime=1700000000&afterMessageId=' + mids[3],
            '/messages/window' + group + '&afterMessageId=deleted',
            '/messages/window' + group + '&afterMessageTime=0&afterMessageId=deleted',
            '/messages/context' + group + '&messageId=' + mids[2] + '&before=1&after=1&raw=1',
          ])
            await pair('/api/v1' + p, read);
        },
      );
      await t.test(
        'profile and content matches traverse overlapping OR branches in both directions',
        async () => {
          for (const order of ['asc', 'desc']) {
            const p =
              '/api/v1/messages?accountId=first&groupId=pages&q=' +
              encodeURIComponent('from:needle OR (alpha AND beta)') +
              '&limit=4&order=' +
              order;
            const seen: string[] = [];
            let cursor = '';
            do {
              const res = await pair(p + (cursor ? '&cursor=' + cursor : ''), read);
              seen.push(...res.messages.map((m: Data) => m.messageId));
              cursor = res.nextCursor;
              assert.ok(seen.length <= 40);
            } while (cursor);
            const expected = Array.from({ length: 40 }, (_, i) => i + 1)
              .filter((i) => i % 2 === 0 || i <= 10)
              .map(String);
            assert.deepEqual(seen, order === 'asc' ? expected : expected.reverse());
          }
          const p = await pair(
            '/api/ui/messages?accountId=first&groupId=pages&q=alpha&sort=relevance&limit=3',
            own.session,
          );
          assert.equal(p.messages[0].messageId, '1');
          assert.ok(p.messages[0].search.score > p.messages[1].search.score);
          const d = await pair('/api/v1/messages?accountId=first&groupId=digits&order=asc', read);
          assert.deepEqual(
            d.messages.map((m: Data) => m.messageId),
            ['9', '10', '4761715839862414123456789012', '4761715839862414123456789013'],
          );
        },
      );
      await t.test('owned quote, recall, asset, raw batch and chunked message read', async () => {
        const keys = [2, 3].map((i) => ({ accountId: 'own', groupId: 'shared', messageId: mids[i] }));
        const missing = { ...keys[0], accountId: 'other' };
        const batch = await pair('/api/ui/messages/batch', own.session, 200, {
          keys: [...keys, missing],
          raw: true,
        });
        assert.equal(batch.messages[0].isRecalled, true);
        assert.equal(batch.messages[0].assets.length, 1);
        assert.equal(batch.messages[1].quote.sender, 'Reader');
        assert.deepEqual(batch.missing, [missing]);
        await pair('/api/v1/assets/batch', read, 200, {
          keys: [
            { ...keys[0], assetType: 'file', assetKey: 'document' },
            { ...missing, assetType: 'file', assetKey: 'document' },
          ],
        });
        const part = '/api/v1/messages/part' + group + '&messageId=' + mids[2];
        for (const field of ['content', 'messageJson']) {
          const p = await pair(part + '&field=' + field + '&partBytes=5', read);
          assert.ok(p.nextCursor);
          await pair(part + '&field=' + field + '&cursor=' + p.nextCursor, read);
        }
        await pair(
          '/api/v1/messages/part' + group + '&messageId=' + mids[3] + '&field=messageJson&raw=true',
          read,
        );
        await pair(
          '/api/v1/messages/part' + group + '&messageId=' + mids[3] + '&expectedContentHash=0000000000000000',
          read,
          409,
        );
        await pair('/api/v1/messages/part' + group + '&messageId=' + mids[1] + '&partBytes=15', read);
        await pair('/api/ui/users/batch', own.session, 200, { uids: 'own' });
        await pair('/api/ui/messages?accountId=own&limit=0x2', own.session);
        await pair('/api/v1/messages?groupId=shared&sort=relevance&q=%20', read, 400);
      });
      await t.test(
        'aggregate reads use the caller’s data and preserve literal versus expression filters',
        async () => {
          for (const prefix of ['/api/ui', '/api/v1']) {
            const credential = prefix.endsWith('ui') ? own.session : read;
            for (const p of [
              '/analytics/stats',
              '/analytics/user-messages?accountId=first&limit=1',
              '/analytics/user-messages' + group + '&from=2023-11-14&to=2023-11-15',
              '/analytics/user-messages?accountId=other',
              '/analytics/keyword-stats' + group + '&keyword=alpha',
              '/analytics/keyword-stats' + group + '&keyword=alpha%20OR%20reply&period=weekly',
            ]) {
              await pair(prefix + p, credential);
            }
            await pair(prefix + '/analytics/keyword-stats?keyword=%20', credential, 400);
          }
        },
      );
      await t.test('unread snapshot cursor remains owner-bound and read-only', async () => {
        const p = '/api/v1/accounts/own/groups/shared/unread-messages?limit=1';
        let a = await call(ts.base, p, read),
          b = await call(go.base, p, read);
        const ids: string[] = [];
        while (true) {
          assert.equal(a.status, 200);
          assert.equal(b.status, 200);
          const ac = a.body.nextCursor,
            bc = b.body.nextCursor;
          assert.equal(Boolean(ac), Boolean(bc));
          assert.deepEqual({ ...b.body, nextCursor: null }, { ...a.body, nextCursor: null });
          ids.push(...b.body.messages.map((v: Data) => v.messageId));
          if (!ac) break;
          assert.equal((await call(ts.base, p + '&cursor=' + bc, read)).status, 409);
          assert.equal((await call(go.base, p + '&cursor=' + ac, read)).status, 409);
          assert.equal((await call(go.base, p + '&cursor=' + bc, other)).status, 409);
          a = await call(ts.base, p + '&cursor=' + ac, read);
          b = await call(go.base, p + '&cursor=' + bc, read);
        }
        assert.deepEqual(ids, mids.slice(1));
      });
      assert.deepEqual(await accounting(), before);
      await t.test(
        'selecting Go, legacy and Go again at one browser origin uses the selected database',
        async () => {
          await pool.query("update accounts set label='candidate marker' where account_id='own'");
          const label = async () =>
            ((await call(go.base, '/api/ui/accounts', own.session)).body.accounts as Data[]).find(
              (v) => v.accountId === 'own',
            )?.label;
          assert.equal(await label(), 'candidate marker');
          await go.stop();
          go = await start(t, 'go', dir, dir, 'postgres://invalid@127.0.0.1:1/offline', port, [
            '-groups',
            'legacy',
            '-legacy-url',
            ts.base,
          ]);
          assert.equal(await label(), null);
          await go.stop();
          go = await start(t, 'go', dir, dir, candidate.url, port, [
            '-groups',
            'messages',
            '-legacy-url',
            ts.base,
          ]);
          assert.equal(await label(), null);
          await pool.query(
            "update messages set content='candidate-only' where account_id='own' and message_id=$1",
            [mids[2]],
          );
          const window = '/api/ui/messages/window' + group;
          assert.ok(
            (await call(go.base, window, own.session)).body.messages.some(
              (m: Data) => m.content === 'candidate-only',
            ),
          );
          assert.ok(
            !(await call(ts.base, window, own.session)).body.messages.some(
              (m: Data) => m.content === 'candidate-only',
            ),
          );
          await go.stop();
          go = await start(t, 'go', dir, dir, candidate.url, port, ['-legacy-url', ts.base], {
            semanticSearch: { enabled: true },
          });
          const semantic = '/api/ui/messages' + group + '&q=candidate-only&sort=relevance';
          assert.equal((await call(go.base, semantic, own.session)).body.messages.length, 1);
          await pair(semantic + '&searchMode=hybrid', own.session);
          assert.equal(await label(), 'candidate marker');
          const browser = await chromium.launch({ headless: true });
          try {
            const page = await browser.newPage();
            await page.route('**/*', (route) =>
              new URL(route.request().url()).origin === go.base ? route.continue() : route.abort(),
            );
            await page
              .context()
              .addCookies([{ name: 'wg_session', value: own.session.cookie.slice(11), url: go.base }]);
            const messages = page.waitForResponse(
              (resp) => resp.url().includes('/api/ui/messages/window') && resp.status() === 200,
            );
            await page.goto(go.base + '/?accountId=own&groupId=shared');
            const list = (await (await messages).json()).messages;
            assert.ok(list.some((m: Data) => m.messageId === mids[3]));
            await page.getByText('alpha reply', { exact: false }).first().waitFor({ timeout: 10000 });
          } finally {
            await browser.close();
          }
          const ws = new WebSocket(go.base.replace('http://', 'ws://') + '/ws', {
            headers: { ...own.session, origin: go.base },
          });
          try {
            const [data] = await once(ws, 'message');
            assert.equal(JSON.parse(data.toString()).type, 'ready');
          } finally {
            ws.close();
            await once(ws, 'close');
          }
          await pair('/api/v1/accounts/own/groups/shared/messages', read, 403, { content: 'not sent' });
          await call(go.base, '/api/v1/accounts', read);
          const audit = await pool.query(
            'select route,operation_id,status_code from api_token_audit_logs order by id desc limit 1',
          );
          assert.deepEqual(audit.rows[0], {
            route: '/api/v1/accounts',
            operation_id: 'listAccounts',
            status_code: 200,
          });
        },
      );
      await t.test(
        'readiness observes loss of the archive connection while liveness stays available',
        async () => {
          const admin = new Pool({ connectionString: testUrl() });
          try {
            for (const [d, base] of [
              [reference, ts.base],
              [candidate, go.base],
            ] as const) {
              await admin.query('alter database ' + d.name + ' allow_connections false');
              try {
                await admin.query('select pg_terminate_backend(pid) from pg_stat_activity where datname=$1', [
                  d.name,
                ]);
                const fail = await call(base, '/health/ready');
                assert.equal(fail.status, 503);
                assert.deepEqual(fail.body, { ok: false, error: 'database unavailable' });
                assert.equal((await call(base, '/health/live')).status, 200);
              } finally {
                await admin.query('alter database ' + d.name + ' allow_connections true');
              }
              assert.equal((await call(base, '/health/ready')).status, 200);
            }
          } finally {
            await admin.end();
          }
        },
      );
      t.diagnostic(compared + ' matched HTTP responses plus unread traversal and browser handback');
    } finally {
      await pool.end();
      await go.stop();
      await ts.stop();
    }
  },
);
