import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createClient } from 'redis';
import { loadConfig } from '../src/config';
import { createEventPublisher, createEventSubscriber } from '../src/event-bus';

test('config file discovery, JSON/YAML values and per-key environment precedence', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'config-contract-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'config'));
  writeFileSync(join(dir, 'config.yaml'), 'webPort: 9001\n');
  writeFileSync(
    join(dir, 'config/config.yaml'),
    'webPort: 9002\ntimezone: UTC\nredisChannel: archive\nredisConnectTimeoutMs: 1200\n',
  );
  writeFileSync(
    join(dir, 'fixture.json'),
    JSON.stringify({
      webPort: 9003,
      profilesRootDir: 'file-profiles',
      captureDir: 'relative-captures',
      databaseUrl: 'postgres://file/fixture',
      registrationEnabled: true,
      redisUrl: 'redis://file:6379',
    }),
  );
  const script = `const c = require(${JSON.stringify(resolve('src/config.ts'))}).loadConfig(process.argv[1]);
    console.log(JSON.stringify([c.webPort, c.timezone, c.profilesRootDir, c.captureDir, c.redisChannel,
      c.redisConnectTimeoutMs, c.realtimeConnectTimeoutMs, c.registrationEnabled, c.databaseUrl,c.redisUrl,c.publicBaseUrl]));`;
  const read = (args: string[], env = {}) =>
    JSON.parse(
      execFileSync(process.execPath, ['--import', require.resolve('tsx'), '-e', script, ...args], {
        cwd: dir,
        env: { PATH: process.env.PATH, LLM_PROTOCOL: 'responses', ...env },
        stdio: ['ignore', 'pipe', 'pipe'],
        encoding: 'utf8',
      }),
    );
  assert.deepEqual(read([]), [
    9002,
    'UTC',
    'profiles',
    'captures',
    'archive',
    1200,
    30000,
    true,
    'postgres://postgres:postgres@localhost:5432/weibogroup',
    null,
    'http://localhost:9002/',
  ]);
  assert.deepEqual(
    read(['fixture.json'], {
      WEIBO_CHAT_CONFIG: 'config.yaml',
      REGISTRATION_ENABLED: '0',
      WEIBO_CHAT_DB_URL: 'postgres://env/fixture',
      WEIBO_PROFILES_DIR: 'env-profiles',
      REDIS_URL: 'redis://ignored:6380',
      WEIBOGROUP_PUBLIC_BASE_URL: 'https://archive.invalid/path',
    }),
    [
      9003,
      'Asia/Shanghai',
      'env-profiles',
      'relative-captures',
      'weibogroup:group-updates',
      2000,
      30000,
      false,
      'postgres://env/fixture',
      'redis://file:6379',
      'https://archive.invalid/path/',
    ],
  );
  assert.equal(read([], { WEIBO_CHAT_CONFIG: 'config.yaml' })[0], 9001);
  assert.throws(
    () => read([], { REGISTRATION_ENABLED: 'maybe' }),
    /REGISTRATION_ENABLED|registrationEnabled/,
  );
});

const group =
  '{"type":"group-updated","accountId":"own","groupId":"shared","newestMessageId":"9007199254740993","lastMessageTime":1700000000,"source":"poll"}';
const history =
  '{"type":"history-job-updated","id":7,"accountId":"own","groupId":"shared","status":"running","savedCount":0,"cursorMid":"9007199254740992"}';
const account = '{"type":"account-status","accountId":"own","online":false,"sessionStatus":"needs-login"}';

test('real Redis publisher and subscriber obey the default and configured wire channels', async (t) => {
  const url = process.env.WEIBO_CHAT_TEST_REDIS_URL;
  assert.ok(url, 'Set a dedicated Redis test URL');
  const dir = mkdtempSync(join(tmpdir(), 'redis-contract-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const custom of [false, true]) {
    const path = join(dir, 'config.json');
    writeFileSync(
      path,
      JSON.stringify({
        llm: { protocol: 'responses' },
        redisUrl: url,
        ...(custom ? { redisChannel: 'archive:fixture' } : {}),
      }),
    );
    const config = loadConfig(path);
    const channel = custom ? 'archive:fixture' : 'weibogroup:group-updates';
    const observer = createClient({ url }),
      sender = createClient({ url });
    await Promise.all([observer.connect(), sender.connect()]);
    const raw: string[] = [],
      decoded: unknown[] = [];
    const subscriber = await createEventSubscriber(config, (event) => decoded.push(event));
    const publisher = await createEventPublisher(config);
    try {
      assert.equal(subscriber.available, true);
      await observer.subscribe(channel, (msg) => {
        raw.push(msg);
      });
      await publisher.publishGroupUpdated({
        type: 'group-updated',
        accountId: 'own',
        groupId: 'shared',
        newestMessageId: '9007199254740993',
        lastMessageTime: 1700000000,
        source: 'poll',
      });
      await publisher.publishHistoryJobUpdated({
        type: 'history-job-updated',
        id: 7,
        accountId: 'own',
        groupId: 'shared',
        status: 'running',
        savedCount: 0,
        cursorMid: '9007199254740992',
      });
      await publisher.publishAccountStatus({
        type: 'account-status',
        accountId: 'own',
        online: false,
        sessionStatus: 'needs-login',
      });
      await sender.publish(channel, '{');
      await sender.publish(
        channel,
        '{"type":"history-job-updated","id":"7","accountId":"own","groupId":"shared"}',
      );
      await sender.publish(channel, group);
      const end = Date.now() + 3000;
      while ((raw.length < 6 || decoded.length < 4) && Date.now() < end) await delay(10);
      assert.deepEqual(
        raw.slice(0, 3).map((s) => JSON.parse(s)),
        [group, history, account].map((s) => JSON.parse(s)),
      );
      assert.deepEqual(
        decoded,
        [group, history, account, group].map((s) => JSON.parse(s)),
      );
    } finally {
      await Promise.all([publisher.close(), subscriber.close(), observer.quit(), sender.quit()]);
    }
  }
});
