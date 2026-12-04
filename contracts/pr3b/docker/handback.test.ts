// Real opt-in Compose handback. The unique project owns its PG, Redis, volumes,
// certificates and loopback-only ports. Run after building the static Viewer.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { request as httpsRequest } from 'node:https';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { Pool } from 'pg';
import { sandbox } from '../../pr2/support';
import { start, freePort } from '../../pr3a/process';
import { request, check, cookie, password, groups, displayedPurge } from '../http';

test(
  'the handback Compose overlay guards both published paths and keeps the released writer private',
  { timeout: 180000 },
  async (t) => {
    // Compose must tear down before the shared sandbox removes the fixture.
    let teardown: (() => void) | undefined;
    t.after(() => teardown?.());
    const dir = sandbox(t, 'pr3b-compose-'),
      project = 'wg-test-' + randomUUID().slice(0, 8);
    const certs = join(dir, 'certs'),
      profiles = join(dir, 'profiles');
    mkdirSync(certs);
    mkdirSync(profiles);
    const cert = join(certs, 'server.crt');
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-days',
        '1',
        '-subj',
        '/CN=127.0.0.1',
        '-addext',
        'subjectAltName=IP:127.0.0.1',
        '-keyout',
        join(certs, 'server.key'),
        '-out',
        cert,
      ],
      { stdio: 'pipe' },
    );
    const image = process.env.WG_ROLLBACK_VIEWER_IMAGE || 'weibogroup-viewer:go-api-4562a69811a3';
    const binary = resolve(
      process.env.WEIBO_CHAT_TEST_STATIC_VIEWER_BIN || 'dist/bin/weibogroup-viewer-static',
    );
    const env = { ...process.env, WG_HANDBACK_BINARY: binary, WG_ROLLBACK_VIEWER_IMAGE: image };
    const fixture = join(dir, 'test.yaml'),
      config = join(dir, 'config.json');
    const mounts = [config + ':/app/config/config.yaml:ro', profiles + ':' + profiles];
    const user = process.getuid!() + ':' + process.getgid!();
    const settings = { WEIBOGROUP_EDITION: 'standalone', LOG_DIR: '/tmp/logs', REGISTRATION_ENABLED: 'true' };
    // Replace host mounts and published port numbers only. The published Viewer
    // command, private writer command, nginx routes and dependency graph come from the repository.
    writeFileSync(
      fixture,
      `services:
  postgres:
    ports: !override ["127.0.0.1::5432"]
  redis:
    image: redis:7.4-alpine
  viewer:
    image: ${image}
    build: !reset null
    ports: !override ["127.0.0.1::8787"]
    volumes: !override ${JSON.stringify([...mounts, binary + ':/app/bin/handback-viewer:ro'])}
    environment: !override ${JSON.stringify(settings)}
    user: "${user}"
  viewer-rollback:
    volumes: !override ${JSON.stringify(mounts)}
    environment: !override ${JSON.stringify(settings)}
    user: "${user}"
  nginx:
    ports: !override ["127.0.0.1::8443"]
    volumes: !override ${JSON.stringify([resolve('nginx/nginx.conf') + ':/etc/nginx/conf.d/default.conf:ro', certs + ':/etc/nginx/certs:ro'])}
`,
    );
    const compose = (...args: string[]) =>
      execFileSync(
        'docker',
        [
          'compose',
          '-p',
          project,
          '-f',
          'docker-compose.yml',
          '-f',
          'docker/compose.viewer-handback.yaml',
          '-f',
          fixture,
          ...args,
        ],
        { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      ).trim();
    const cfg = {
      webPort: 8787,
      databaseUrl: 'postgres://postgres:postgres@postgres:5432/weibogroup',
      redisUrl: 'redis://redis:6379',
      profilesRootDir: profiles,
      llm: { protocol: 'responses' },
      registrationEnabled: true,
    };
    writeFileSync(config, JSON.stringify(cfg));
    teardown = () => compose('down', '--volumes', '--remove-orphans', '--timeout', '15');
    compose('up', '-d', '--pull', 'never', '--wait', 'postgres', 'redis');
    const dsn = 'postgres://postgres:postgres@' + compose('port', 'postgres', '5432') + '/weibogroup',
      pg = new Pool({ connectionString: dsn });
    const old = await start(t, 'go', dir, dir, dsn, await freePort(), groups, {
      profilesRootDir: profiles,
      redisUrl: false,
      registrationEnabled: true,
    });
    try {
      const user = await request(old.base, '/api/auth/register', 'POST', {
        username: 'fixture',
        password: password(),
      });
      check(user, 201);
      const h = { cookie: cookie(user) },
        id = 'same',
        route = '/api/admin/accounts/' + id,
        path = join(profiles, id);
      const create = async (base: string, label: string) => {
        check(
          await request(base, '/api/admin/accounts', 'POST', { accountId: id, label, profileDir: path }, h),
          200,
        );
        mkdirSync(path);
        writeFileSync(join(path, 'contents'), label);
        await pg.query("insert into groups(account_id,group_id,name,updated_at) values($1,'7',$2,1)", [
          id,
          label,
        ]);
        await pg.query(
          "insert into messages(account_id,group_id,message_id,message_time,content,raw_json,inserted_at,updated_at) values($1,'7','9007199254740993',1,$2,'{}',1,1)",
          [id, label],
        );
        check(await request(base, route + '/archive', 'POST', undefined, h), 200);
      };
      await create(old.base, 'original');
      const confirmed = await displayedPurge(old.base, id, h);
      check(await request(old.base, route, 'DELETE', undefined, confirmed), 200);
      await old.stop();
      compose('up', '-d', '--pull', 'never', '--no-build', '--wait', 'nginx');
      const direct = 'http://' + compose('port', 'viewer', '8787'),
        tls = 'https://' + compose('port', 'nginx', '8443');
      const privateId = compose('ps', '-q', 'viewer-rollback');
      const published = JSON.parse(
        execFileSync('docker', ['inspect', '--format', '{{json .NetworkSettings.Ports}}', privateId], {
          encoding: 'utf8',
        }),
      );
      assert.ok(Object.values(published ?? {}).every((v) => v === null));
      await create(direct, 'replacement');
      for (const auth of [h, confirmed]) {
        assert.equal(
          check(await request(direct, route, 'DELETE', undefined, auth), 503).code,
          'ACCOUNT_PURGE_UNAVAILABLE',
        );
        const reply = await new Promise<{ status: number; code: string }>((ok, fail) => {
          const req = httpsRequest(
            tls + route,
            { ca: readFileSync(cert), method: 'DELETE', headers: auth },
            (res) => {
              let body = '';
              res.on('data', (s) => (body += s));
              res.on('end', () => {
                try {
                  ok({ status: res.statusCode!, code: JSON.parse(body).code });
                } catch (e) {
                  fail(e);
                }
              });
            },
          );
          req.on('error', fail);
          req.end();
        });
        assert.deepEqual(reply, { status: 503, code: 'ACCOUNT_PURGE_UNAVAILABLE' });
      }
      assert.deepEqual(
        (
          await pg.query(
            'select a.label,m.content,g.name,a.archived_at is not null archived from accounts a join groups g using(account_id) join messages m using(account_id,group_id) where account_id=$1',
            [id],
          )
        ).rows,
        [{ label: 'replacement', content: 'replacement', name: 'replacement', archived: true }],
      );
      assert.equal(readFileSync(join(path, 'contents'), 'utf8'), 'replacement');
      assert.deepEqual(
        (
          await pg.query(
            'select settled,result is not null committed from viewer_account_purges where account_id=$1',
            [id],
          )
        ).rows,
        [{ settled: true, committed: true }],
      );
      check(await request(direct, '/api/auth/me', 'GET', undefined, h), 200);
      t.diagnostic(
        'published Viewer and HTTPS nginx: conditional and bare DELETE 503; private writer has zero published ports; archived replacement, message and file intact',
      );
    } finally {
      await old.stop();
      await pg.end();
    }
  },
);
