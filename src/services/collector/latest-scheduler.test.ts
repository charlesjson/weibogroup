import { BOOTSTRAP_OWNER_ID } from '../../db/ownership.js';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';
import pino from 'pino';
import type { ChatDatabase } from '../../db/index.js';
import { createTestDatabase } from '../../db/testing.js';
import { createLatestScheduler, triggerFallbackPollWithRecovery } from './latest-scheduler.js';
import type { RuntimeAccount } from './types.js';
import { createDeferred, createPublisherStub, rawWeiboMessage, ScriptedWeiboGateway } from '../../testing/fake-weibo.js';

const log = pino({ level: 'silent' });
const config = { queryCount: 20 } as const;
const account: RuntimeAccount = {
      ownerUserId: BOOTSTRAP_OWNER_ID,
  id: 'acc-scheduler',
  configId: 'cfg-scheduler',
  label: 'Scheduler Account',
  profileDir: '/tmp/scheduler-account',
  enabled: true,
};

const fidQueue = {
  enqueue() {},
  async drain() {},
};

describe('LatestScheduler characterization', () => {
  let db: ChatDatabase;

  beforeEach(async () => {
    db = await createTestDatabase();
    await db.accounts.upsertAccount({
      ownerUserId: BOOTSTRAP_OWNER_ID,
      accountId: account.id,
      configId: account.configId,
      profileDir: account.profileDir,
      label: account.label,
    });
    await db.groups.upsertGroup(account.id, 'group-1', 'Group One');
    await db.groups.setGroupTracked(account.id, 'group-1', true);
  });

  afterEach(async () => {
    await db.close();
  });

  test('dedups triggers while running and keeps only one queued rerun', async () => {
    const firstPage = createDeferred<{ messages: ReturnType<typeof rawWeiboMessage>[] }>();
    const gateway = new ScriptedWeiboGateway([
      async () => firstPage.promise,
      { messages: [] },
    ]);
    const scheduler = createLatestScheduler(
      db,
      {} as never,
      gateway,
      config as never,
      createPublisherStub(),
      fidQueue,
      account,
      log,
    );
    await scheduler.refreshGroups();

    const first = scheduler.trigger('group-1', 'realtime-1');
    await Promise.resolve();
    const second = scheduler.trigger('group-1', 'realtime-2');
    const third = scheduler.trigger('group-1', 'realtime-3');

    assert.equal(gateway.requests.length, 1);
    firstPage.resolve({ messages: [rawWeiboMessage('300', 3000), rawWeiboMessage('200', 2000)] });
    await Promise.all([first, second, third]);

    assert.equal(gateway.requests.length, 2);
    assert.deepEqual(
      gateway.requests.map((request) => request.maxMid),
      ['0', '0'],
    );
  });

  test('triggerAll refreshes tracked groups before polling them', async () => {
    const gateway = new ScriptedWeiboGateway([
      { messages: [rawWeiboMessage('300', 3000)] },
      { messages: [rawWeiboMessage('400', 4000)] },
    ]);
    const scheduler = createLatestScheduler(
      db,
      {} as never,
      gateway,
      config as never,
      createPublisherStub(),
      fidQueue,
      account,
      log,
    );
    await scheduler.refreshGroups();

    await db.groups.upsertGroup(account.id, 'group-2', 'Group Two');
    await db.groups.setGroupTracked(account.id, 'group-2', true);

    await scheduler.triggerAll('fallback-timer');

    assert.deepEqual(
      gateway.requests.map((request) => request.groupId).sort(),
      ['group-1', 'group-2'],
    );
    assert.equal(scheduler.has('group-2'), true);
    assert.deepEqual(
      scheduler.groups().map((group) => group.id).sort(),
      ['group-1', 'group-2'],
    );
  });

  test('resume recovery snapshots a full latest page and queues the unseen gap', async () => {
    await db.groups.createSession(account.id, 'group-1', '100', '81');
    const resumedPage = Array.from(
      { length: 20 },
      (_, index) => rawWeiboMessage(String(200 - index), (200 - index) * 1000),
    );
    const gateway = new ScriptedWeiboGateway([{ messages: resumedPage }]);
    const scheduler = createLatestScheduler(
      db,
      {} as never,
      gateway,
      config as never,
      createPublisherStub(),
      fidQueue,
      account,
      log,
    );

    await scheduler.triggerAll('resume-recovery', { captureSession: true });

    const sessions = await db.groups.listSessions(account.id, 'group-1');
    assert.equal(sessions.length, 2);
    assert.equal(sessions[1].sessionNewest, '200');
    assert.equal(sessions[1].sessionOldest, '181');
    const catchup = await db.groups.getActiveCatchupJobForSession(sessions[1].id);
    assert.equal(catchup?.cursorMid, '181');
    assert.equal(catchup?.targetMid, '100');
  });

  test('a long live fallback outage captures a session and queues its gap', async () => {
    await db.groups.createSession(account.id, 'group-1', '100', '81');
    const recoveredPage = Array.from(
      { length: 20 },
      (_, index) => rawWeiboMessage(String(300 - index), (300 - index) * 1000),
    );
    const scheduler = createLatestScheduler(
      db,
      {} as never,
      new ScriptedWeiboGateway([{ messages: recoveredPage }]),
      config as never,
      createPublisherStub(),
      fidQueue,
      account,
      log,
    );

    const captured = await triggerFallbackPollWithRecovery(
      scheduler,
      1_000,
      601_000,
      600_000,
    );

    assert.equal(captured, true);
    const sessions = await db.groups.listSessions(account.id, 'group-1');
    assert.equal(sessions.length, 2);
    assert.equal(sessions[1]?.sessionNewest, '300');
    assert.equal(sessions[1]?.sessionOldest, '281');
    const catchup = await db.groups.getActiveCatchupJobForSession(sessions[1]!.id);
    assert.equal(catchup?.cursorMid, '281');
    assert.equal(catchup?.targetMid, '100');
  });
});
