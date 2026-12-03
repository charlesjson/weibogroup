import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Pool } from 'pg';
import { database, sandbox } from '../pr2/support';
import { freePort, oldTree, start } from './process';
import { call, issue } from './http';

test('released and Go readers agree on cursor casing, asset types, search execution and resource-specific input', async (t) => {
  const dir = sandbox(t, 'pr3a-edges-'),
    release = oldTree(dir),
    seed = await database(t);
  const setup = await start(t, 'ts', dir, release, seed.url, await freePort(), [], { redisUrl: false });
  const own = await issue(setup.base, 'reader-edge'),
    other = await issue(setup.base, 'other-edge');
  const token = await own.token(['api:read']);
  await setup.stop();
  const pool = new Pool({ connectionString: seed.url });
  try {
    for (const [account, owner] of [
      ['own', own.id],
      ['first', own.id],
      ['other', other.id],
    ]) {
      await pool.query(
        'insert into accounts(account_id,owner_user_id,profile_dir,updated_at) values($1,$2,$1,10)',
        [account, owner],
      );
      await pool.query(
        "insert into groups(account_id,group_id,name,updated_at) values($1,'shared','ΟΣ shared',10)",
        [account],
      );
      await pool.query(
        'insert into user_profiles(uid,screen_name,scraped_at,updated_at) values($1,$1,10,10)',
        [account],
      );
      await pool.query("insert into group_members values($1,'shared',$1,1,10)", [account]);
    }
    await pool.query(
      "insert into groups(account_id,group_id,name,updated_at) values('own','empty','ΟΣ empty',10)",
    );
    const flagged = { object_type: 'redpacket' };
    const samples = [
      { url_objects: [{ status: flagged }] },
      { url_objects: [{ object: { object: { object: flagged } } }] },
      { red_packet: {} },
      { url_objects: [{ object: { object: { object: { object: flagged } } } }] },
    ];
    for (const [i, raw] of samples.entries())
      await pool.query(
        `insert into messages(account_id,group_id,message_id,message_time,media_type,sender_name,content,raw_json,inserted_at,updated_at)
  values('own','shared',$1,100,13,'Reader','two words',$2,1,1)`,
        [String(i + 1), raw],
      );
    await pool.query(
      "insert into users(account_id,uid,screen_name,raw_json,updated_at) values('own','u','星辰','{}',1),('first','u','Another','{}',1)",
    );
    await pool.query("update messages set sender_uid='u' where account_id='own' and message_id='1'");
    await pool.query(
      "insert into messages(account_id,group_id,message_id,message_time,sender_uid,content,raw_json,inserted_at,updated_at) values('first','shared','5',100,'u','literal%_value','{}',1,1)",
    );
    for (const [key, kind, json] of [
      ['unsafe', 'forward', '{"forward":{"mid":9007199254740993,"text":"note"}}'],
      ['safe', 'forward', '{"forward":{"mid":9007199254740991,"text":"note"}}'],
      ['exact', 'forward', '{"forward":{"mid":"9007199254740993","text":"note"}}'],
      [
        'url',
        'forward',
        '{"forward":{"mid":9007199254740993,"text":"note","url":"https://example.invalid/post"}}',
      ],
      ['place', 'location', '{"location":"Place","poi":{"lat":30,"lng":120,"address":"Place"}}'],
      ['first', 'location', '{"location_info":{"lat":5,"lng":8},"poi":{"lat":30,"lng":120}}'],
      [
        'ordinary',
        'red_envelope',
        '{"url_objects":[{"status":{"mid":"123","object_type":"redpacket","text":"shared"}}]}',
      ],
      ['packet', 'red_envelope', '{"red_packet":{"title":"Packet"}}'],
    ])
      await pool.query(
        `insert into message_assets(account_id,group_id,message_id,asset_type,asset_key,raw_json,updated_at) values('own','shared','1',$1,$2,$3,10)`,
        [kind, key, json],
      );
  } finally {
    await pool.end();
  }
  const ref = await database(t, seed.name),
    candidate = await database(t, seed.name);
  const settings = {
    semanticSearch: {
      enabled: true,
      baseUrl: 'http://127.0.0.1:1',
      model: 'fixture-model',
      pollIntervalMs: 3600000,
    },
  };
  const ts = await start(t, 'ts', dir, release, ref.url, await freePort(), [], settings);
  const go = await start(t, 'go', dir, dir, candidate.url, await freePort(), ['-shadow'], settings);
  const pair = async (path: string, status = 200, body?: unknown) => {
    const [a, b] = await Promise.all([ts, go].map((v) => call(v.base, path, token, body)));
    assert.equal(a.status, status, JSON.stringify(a.body));
    assert.equal(b.status, a.status, path);
    assert.deepEqual(b.body, a.body, path);
    return a.body;
  };
  try {
    await t.test('Greek final sigma filter keys continue on either reader', async () => {
      const path = '/api/v1/groups?accountId=own&q=' + encodeURIComponent('ΟΣ') + '&limit=1';
      const [a, b] = await Promise.all([ts, go].map((v) => call(v.base, path, token)));
      for (const [response, opposite] of [
        [a, go],
        [b, ts],
      ] as const) {
        assert.equal(response.status, 200);
        const cursor = response.body.nextCursor;
        assert.equal(JSON.parse(Buffer.from(cursor, 'base64url').toString()).filterKey, '["own","ος"]');
        const next = await call(opposite.base, path + '&cursor=' + cursor, token);
        assert.equal(next.status, 200);
        assert.deepEqual(
          [response.body.groups[0].groupId, next.body.groups[0].groupId, next.body.nextCursor],
          ['empty', 'shared', null],
        );
      }
    });
    await t.test(
      'two-codepoint sender, profile and escaped wildcard matches stay inside their account scope',
      async () => {
        for (const [scope, q, ids] of [
          ['', '星辰', ['1']],
          ['', '%_', ['5']],
          ['accountId=own&', 'from:星辰', ['1']],
          ['accountId=own&', 'NOT from:星辰', ['2', '3', '4']],
          ['accountId=first&', '星辰', []],
        ] as const) {
          const page = await pair('/api/v1/messages?' + scope + 'order=asc&q=' + encodeURIComponent(q));
          assert.deepEqual(
            page.messages.map((m: any) => m.messageId),
            ids,
          );
        }
      },
    );
    const assets = async (type: string, keys: string[]) =>
      (
        await pair('/api/v1/assets/batch', 200, {
          keys: keys.map((assetKey) => ({
            accountId: 'own',
            groupId: 'shared',
            messageId: '1',
            assetType: type,
            assetKey,
          })),
        })
      ).assets;
    await t.test('forward links require safe numeric IDs or exact string IDs', async () => {
      const rows = await assets('forward', ['unsafe', 'safe', 'exact', 'url']);
      assert.deepEqual(
        rows.map((row: any) => row.metadata.targetUrl),
        [
          undefined,
          'https://weibo.com/detail/9007199254740991',
          'https://weibo.com/detail/9007199254740993',
          'https://example.invalid/post',
        ],
      );
    });
    await t.test('location wrappers select the first object', async () => {
      const rows = await assets('location', ['place', 'first']);
      assert.deepEqual(
        rows.map((row: any) => row.metadata.location),
        [
          { address: 'Place', latitude: 30, longitude: 120 },
          { latitude: 5, longitude: 8 },
        ],
      );
    });
    await t.test(
      'red packet envelope and three nested object levels exclude embedded status and deeper objects',
      async () => {
        const rows = (await pair('/api/v1/messages?accountId=own&groupId=shared&q=msgtype:hongbao&order=asc'))
          .messages;
        assert.deepEqual(
          rows.map((r: any) => r.messageId),
          ['2', '3'],
        );
        assert.deepEqual(
          (await assets('red_envelope', ['ordinary', 'packet'])).map((r: any) => r.metadata.kind),
          ['post', 'red_envelope'],
        );
      },
    );
    await t.test(
      'filter-only and complex semantic queries retain lexical execution, cursor and status',
      async () => {
        for (const [q, reason] of [
          ['from:Reader', 'no_semantic_terms'],
          ['msgtype:hongbao', 'no_semantic_terms'],
          ['NOT missing', 'no_semantic_terms'],
          ['two OR words', 'complex_expression'],
        ]) {
          const path =
            '/api/v1/messages?accountId=own&sort=relevance&searchMode=hybrid&limit=1&q=' +
            encodeURIComponent(q);
          const page = await pair(path);
          assert.equal(page.search.appliedMode, 'lexical');
          assert.equal(page.search.fallbackReason, reason);
          assert.ok(page.nextCursor);
          const next = await pair(path + '&cursor=' + page.nextCursor);
          assert.equal(next.search.fallbackReason, 'cursor_pinned_lexical');
        }
        const all = await pair(
          '/api/v1/messages?accountId=own&groupId=shared&sort=relevance&searchMode=hybrid&q=from:Reader',
        );
        assert.equal(all.messages.length, 4);
        assert.equal(all.nextCursor, null);
        assert.equal(all.search.fallbackReason, 'no_semantic_terms');
        const plain = '/api/v1/messages?accountId=own&sort=relevance&searchMode=hybrid&q=words';
        assert.equal((await call(go.base, plain, token)).status, 503);
      },
    );
    await t.test('batch inputs use the parsed media type', async () => {
      for (const [type, status, input] of [
        ['Application/JSON; charset=utf-8', 200],
        ['APPLICATION/JSON; CHARSET="UTF-8"; profile="example"', 200],
        ['application/json; x=test', 200],
        ['application/json; unrecognized', 200],
        ['application/json', 400, ''],
        ['application/json', 400, '{'],
        ['application/json', 400, 'true'],
        ['application/json-extra', 415],
        ['application/problem+json', 415],
        ['text/plain; charset=utf-8', 400],
      ] as const) {
        const both = await Promise.all(
          [ts, go].map(async (v) => {
            const res = await fetch(v.base + '/api/v1/users/batch', {
              method: 'POST',
              headers: { ...token, 'content-type': type },
              body: input ?? '{"uids":["own"]}',
            });
            return { status: res.status, body: await res.json() };
          }),
        );
        assert.equal(both[0].status, status, type);
        assert.deepEqual(both[1], both[0], type);
      }
    });
    await t.test('UID details and batch reads use the owner, while list filters remain active', async () => {
      for (const filter of ['accountId=first', 'groupId=absent', 'q=missing']) {
        assert.equal((await pair('/api/v1/users/own?' + filter)).user.uid, 'own');
        await pair('/api/v1/users/other?' + filter, 404);
      }
      assert.deepEqual(
        (await pair('/api/v1/users?accountId=first')).users.map((u: any) => u.uid),
        ['first'],
      );
      assert.deepEqual(
        (await pair('/api/v1/users/batch?accountId=first', 200, { uids: ['own', 'other'] })).missingUids,
        ['other'],
      );
    });
  } finally {
    await go.stop();
    await ts.stop();
  }
});
