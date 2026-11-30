import { BOOTSTRAP_OWNER_ID } from '../../db/ownership.js';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';
import pino from 'pino';
import type { ChatDatabase } from '../../db/index.js';
import { createTestDatabase } from '../../db/testing.js';
import {
  createLatestScheduler,
  triggerFallbackPollWithRecovery,
  shouldCaptureAcquisitionOutage,
} from './latest-scheduler.js';
import { WeiboApiError, type WeiboMessage } from '../../weibo/api.js';
import { AccountSessionGovernor, withGovernor } from './governor.js';
import {
  createDeferred,
  createPublisherStub,
  rawWeiboMessage,
  ScriptedWeiboGateway,
} from '../../testing/fake-weibo.js';
import type { CrawlSessionRecord } from '../../db/types.js';

const log: pino.Logger<never, boolean> = pino({ level: 'silent' });
const config = { queryCount: 20 } as const;
const account: { id: string; configId: string; label: string; profileDir: string } = {
  id: 'acc-scheduler',
  configId: 'cfg-scheduler',
  label: 'Scheduler Account',
  profileDir: '/tmp/scheduler-account',
};

const fidQueue: { enqueue(): void; drain(): Promise<void> } = {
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
    const gateway: ScriptedWeiboGateway = new ScriptedWeiboGateway([
      async () => firstPage.promise,
      { messages: [] },
    ]);
    const scheduler: ReturnType<typeof createLatestScheduler> = createLatestScheduler(
      db,
      gateway,
      config as never,
      createPublisherStub(),
      fidQueue,
      account.id,
      log,
    );
    await scheduler.refreshGroups();

    const first: Promise<void> = scheduler.trigger('group-1', 'realtime-1');
    await Promise.resolve();
    const second: Promise<void> = scheduler.trigger('group-1', 'realtime-2');
    const third: Promise<void> = scheduler.trigger('group-1', 'realtime-3');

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
    const gateway: ScriptedWeiboGateway = new ScriptedWeiboGateway([
      { messages: [rawWeiboMessage('300', 3000)] },
      { messages: [rawWeiboMessage('400', 4000)] },
    ]);
    const scheduler: ReturnType<typeof createLatestScheduler> = createLatestScheduler(
      db,
      gateway,
      config as never,
      createPublisherStub(),
      fidQueue,
      account.id,
      log,
    );
    await scheduler.refreshGroups();

    await db.groups.upsertGroup(account.id, 'group-2', 'Group Two');
    await db.groups.setGroupTracked(account.id, 'group-2', true);

    await scheduler.triggerAll('fallback-timer');

    assert.deepEqual(gateway.requests.map((request) => request.groupId).sort(), ['group-1', 'group-2']);
    assert.equal(scheduler.has('group-2'), true);
    assert.deepEqual(
      scheduler
        .groups()
        .map((group) => group.id)
        .sort(),
      ['group-1', 'group-2'],
    );
  });

  test('a busy group yields to the next group after one coalesced rerun', async () => {
    await db.groups.upsertGroup(account.id, 'group-2', 'Group Two');
    await db.groups.setGroupTracked(account.id, 'group-2', true);
    const order: string[] = [];
    let scheduler: ReturnType<typeof createLatestScheduler>;
    const gateway: ScriptedWeiboGateway = new ScriptedWeiboGateway(
      Array.from({ length: 8 }, () => async (request) => {
        order.push(request.groupId);
        if (request.groupId === 'group-1' && order.length < 5) {
          await scheduler.trigger('group-1', 'realtime-during-every-poll', { captureSession: true });
        }
        return { messages: [] };
      }),
    );
    scheduler = createLatestScheduler(
      db,
      gateway,
      config as never,
      createPublisherStub(),
      fidQueue,
      account.id,
      log,
    );
    await scheduler.triggerAll('fallback-timer');
    assert.deepEqual(order.slice(0, 3), ['group-1', 'group-1', 'group-2']);
  });

  test('a failed group does not block later groups or mark a partial sweep successful', async () => {
    await db.groups.upsertGroup(account.id, 'group-2', 'Group Two');
    await db.groups.setGroupTracked(account.id, 'group-2', true);
    const failure: WeiboApiError = new WeiboApiError('group request timed out', 'timeout');
    const gateway: ScriptedWeiboGateway = new ScriptedWeiboGateway([
      failure,
      { messages: [rawWeiboMessage('400', 4000)] },
      { messages: [rawWeiboMessage('300', 3000)] },
      { messages: [] },
    ]);
    const scheduler: ReturnType<typeof createLatestScheduler> = createLatestScheduler(
      db,
      gateway,
      config as never,
      createPublisherStub(),
      fidQueue,
      account.id,
      log,
    );
    await assert.rejects(scheduler.triggerAll('fallback-timer'), (error) => {
      assert.ok(error instanceof AggregateError);
      assert.deepEqual(error.errors, [failure]);
      return true;
    });
    assert.deepEqual(
      gateway.requests.map((request) => request.groupId),
      ['group-1', 'group-2'],
    );
    assert.equal(await db.messages.newestMessageId(account.id, 'group-2'), '400');

    await scheduler.triggerAll('fallback-timer');
    assert.equal(await db.messages.newestMessageId(account.id, 'group-1'), '300');
  });

  for (const code of ['auth', 'risk-control', 'rate-limit', 'malformed'] as const) {
    test(`account-wide ${code} errors stop the sweep immediately`, async () => {
      await db.groups.upsertGroup(account.id, 'group-2', 'Group Two');
      await db.groups.setGroupTracked(account.id, 'group-2', true);
      const failure: WeiboApiError = new WeiboApiError('account acquisition must pause', code);
      const gateway: ScriptedWeiboGateway = new ScriptedWeiboGateway([failure, { messages: [] }]);
      const scheduler: ReturnType<typeof createLatestScheduler> = createLatestScheduler(
        db,
        gateway,
        config as never,
        createPublisherStub(),
        fidQueue,
        account.id,
        log,
      );
      await assert.rejects(scheduler.triggerAll('fallback-timer'), (error) => error === failure);
      assert.deepEqual(
        gateway.requests.map((request) => request.groupId),
        ['group-1'],
      );
    });
  }

  test('a governor pause stops both the sweep and a coalesced rerun', async () => {
    await db.groups.upsertGroup(account.id, 'group-2', 'Group Two');
    await db.groups.setGroupTracked(account.id, 'group-2', true);
    const governor: AccountSessionGovernor = new AccountSessionGovernor({ mode: 'enforce' });
    let scheduler: ReturnType<typeof createLatestScheduler>;
    const failure: WeiboApiError = new WeiboApiError('session expired', 'auth');
    const gateway: ScriptedWeiboGateway = new ScriptedWeiboGateway([
      async () => {
        await scheduler.trigger('group-1', 'realtime-while-running');
        throw failure;
      },
    ]);
    scheduler = createLatestScheduler(
      db,
      withGovernor(gateway, governor, 'latest'),
      config as never,
      createPublisherStub(),
      fidQueue,
      account.id,
      log,
      governor,
    );
    await assert.rejects(scheduler.triggerAll('fallback-timer'), (error) => error === failure);
    assert.deepEqual(
      gateway.requests.map((request) => request.groupId),
      ['group-1'],
    );
    assert.equal(governor.shouldPauseBackgroundWork(), true);
  });

  test('failed recovery captures retain their intent for the next normal sweep', async () => {
    await db.groups.createSession(account.id, 'group-1', '100', '81');
    await db.groups.upsertGroup(account.id, 'group-2', 'Group Two');
    await db.groups.setGroupTracked(account.id, 'group-2', true);
    // An overlapping page normally extends the old session; an explicit failed
    // capture must still create its own new boundary on the next normal sweep.
    const recoveredPage: WeiboMessage[] = Array.from({ length: 20 }, (_, i) =>
      rawWeiboMessage(String(110 - i), 110 - i),
    );
    const gateway: ScriptedWeiboGateway = new ScriptedWeiboGateway([
      new WeiboApiError('recovery request timed out', 'timeout'),
      { messages: [] },
      { messages: recoveredPage },
      { messages: [] },
    ]);
    const scheduler: ReturnType<typeof createLatestScheduler> = createLatestScheduler(
      db,
      gateway,
      config as never,
      createPublisherStub(),
      fidQueue,
      account.id,
      log,
    );
    await assert.rejects(scheduler.triggerAll('resume-recovery', { captureSession: true }));
    assert.deepEqual(
      gateway.requests.map((request) => request.groupId),
      ['group-1', 'group-2'],
    );
    await scheduler.triggerAll('fallback-timer');
    const latest: CrawlSessionRecord = (await db.groups.latestSession(account.id, 'group-1'))!;
    assert.equal(latest.sessionNewest, '110');
    assert.equal((await db.groups.listSessions(account.id, 'group-1')).length, 2);
  });

  test('continuous live pages advance the next recovery target instead of recrawling the whole session', async () => {
    await db.groups.createSession(account.id, 'group-1', '100', '81');
    const page = (newest: number): WeiboMessage[] =>
      Array.from({ length: 20 }, (_, i) => rawWeiboMessage(String(newest - i), newest - i));
    const gateway: ScriptedWeiboGateway = new ScriptedWeiboGateway([
      { messages: page(110) },
      { messages: page(120) },
      { messages: page(180) },
    ]);
    const scheduler: ReturnType<typeof createLatestScheduler> = createLatestScheduler(
      db,
      gateway,
      config as never,
      createPublisherStub(),
      fidQueue,
      account.id,
      log,
    );
    await scheduler.refreshGroups();
    await scheduler.trigger('group-1', 'realtime');
    await scheduler.trigger('group-1', 'fallback-timer');
    assert.equal((await db.groups.latestSession(account.id, 'group-1'))?.sessionNewest, '120');
    await scheduler.trigger('group-1', 'resume-recovery', { captureSession: true });
    const latest: CrawlSessionRecord = (await db.groups.latestSession(account.id, 'group-1'))!;
    const job: Awaited<ReturnType<typeof db.groups.getActiveCatchupJobForSession>> =
      await db.groups.getActiveCatchupJobForSession(latest.id);
    assert.equal(job?.targetMid, '120');
    assert.equal(job?.cursorMid, '161');
  });

  test('a disjoint live page creates a durable gap without losing an older open gap', async () => {
    await db.groups.createSession(account.id, 'group-1', '50', '31');
    await db.groups.createSession(account.id, 'group-1', '100', '81');
    const page = (newest: number): WeiboMessage[] =>
      Array.from({ length: 20 }, (_, i) => rawWeiboMessage(String(newest - i), newest - i));
    const gateway: ScriptedWeiboGateway = new ScriptedWeiboGateway([
      { messages: page(200) },
      { messages: page(210) },
      { messages: page(195) },
    ]);
    const scheduler: ReturnType<typeof createLatestScheduler> = createLatestScheduler(
      db,
      gateway,
      config as never,
      createPublisherStub(),
      fidQueue,
      account.id,
      log,
    );
    await scheduler.refreshGroups();
    await scheduler.trigger('group-1', 'realtime');
    const latest: CrawlSessionRecord = (await db.groups.latestSession(account.id, 'group-1'))!;
    const job: Awaited<ReturnType<typeof db.groups.getActiveCatchupJobForSession>> =
      await db.groups.getActiveCatchupJobForSession(latest.id);
    assert.equal(job?.targetMid, '100');
    assert.equal(job?.cursorMid, '181');
    await scheduler.trigger('group-1', 'realtime');
    await scheduler.trigger('group-1', 'queued-update');
    assert.equal((await db.groups.latestSession(account.id, 'group-1'))?.sessionNewest, '210');
    assert.equal((await db.groups.listSessions(account.id, 'group-1')).length, 3);
    assert.equal((await db.groups.findGaps(account.id, 'group-1')).length, 2);
    assert.equal((await db.groups.getActiveCatchupJobForSession(latest.id))?.targetMid, '100');
  });

  test('resume recovery snapshots a full latest page and queues the unseen gap', async () => {
    await db.groups.createSession(account.id, 'group-1', '100', '81');
    const resumedPage: WeiboMessage[] = Array.from({ length: 20 }, (_, index) =>
      rawWeiboMessage(String(200 - index), (200 - index) * 1000),
    );
    const gateway: ScriptedWeiboGateway = new ScriptedWeiboGateway([{ messages: resumedPage }]);
    const scheduler: ReturnType<typeof createLatestScheduler> = createLatestScheduler(
      db,
      gateway,
      config as never,
      createPublisherStub(),
      fidQueue,
      account.id,
      log,
    );

    await scheduler.triggerAll('resume-recovery', { captureSession: true });

    const sessions: Awaited<ReturnType<typeof db.groups.listSessions>> = await db.groups.listSessions(
      account.id,
      'group-1',
    );
    assert.equal(sessions.length, 2);
    assert.equal(sessions[1].sessionNewest, '200');
    assert.equal(sessions[1].sessionOldest, '181');
    const catchup: Awaited<ReturnType<typeof db.groups.getActiveCatchupJobForSession>> =
      await db.groups.getActiveCatchupJobForSession(sessions[1].id);
    assert.equal(catchup?.cursorMid, '181');
    assert.equal(catchup?.targetMid, '100');
  });

  test('coverage changes and gap jobs roll back together, and IDs retain full precision', async () => {
    await db.groups.createSession(account.id, 'group-1', '90071992547409930', '90071992547409910');
    await assert.rejects(
      db.withTransaction(async (tx) => {
        await tx.groups.recordLatestPageCoverage(
          account.id,
          'group-1',
          '90071992547409980',
          '90071992547409960',
          20,
        );
        throw new Error('simulate failed commit');
      }),
      /simulate failed commit/,
    );
    assert.equal((await db.groups.listSessions(account.id, 'group-1')).length, 1);
    assert.equal((await db.groups.findGaps(account.id, 'group-1')).length, 0);
    await db.withTransaction(async (tx) => {
      await tx.groups.recordLatestPageCoverage(
        account.id,
        'group-1',
        '90071992547409940',
        '90071992547409930',
        20,
      );
    });
    assert.equal((await db.groups.latestSession(account.id, 'group-1'))?.sessionNewest, '90071992547409940');
    const resumed: Awaited<ReturnType<typeof db.groups.createSession>> = await db.groups.createSession(
      account.id,
      'group-1',
      '90071992547409950',
      '90071992547409935',
    );
    assert.ok(resumed.gapFilledAt);
    assert.equal((await db.groups.findGaps(account.id, 'group-1')).length, 0);
  });

  test('a long live fallback outage captures a session and queues its gap', async () => {
    await db.groups.createSession(account.id, 'group-1', '100', '81');
    const recoveredPage: WeiboMessage[] = Array.from({ length: 20 }, (_, index) =>
      rawWeiboMessage(String(300 - index), (300 - index) * 1000),
    );
    const scheduler: ReturnType<typeof createLatestScheduler> = createLatestScheduler(
      db,
      new ScriptedWeiboGateway([{ messages: recoveredPage }]),
      config as never,
      createPublisherStub(),
      fidQueue,
      account.id,
      log,
    );

    const captured: boolean = await triggerFallbackPollWithRecovery(scheduler, 1_000, 601_000, 600_000);

    assert.equal(captured, true);
    const sessions: Awaited<ReturnType<typeof db.groups.listSessions>> = await db.groups.listSessions(
      account.id,
      'group-1',
    );
    assert.equal(sessions.length, 2);
    assert.equal(sessions[1]?.sessionNewest, '300');
    assert.equal(sessions[1]?.sessionOldest, '281');
    const catchup: Awaited<ReturnType<typeof db.groups.getActiveCatchupJobForSession>> =
      await db.groups.getActiveCatchupJobForSession(sessions[1]!.id);
    assert.equal(catchup?.cursorMid, '281');
    assert.equal(catchup?.targetMid, '100');
  });
});

test('long live-poll outages request a recovery session boundary', () => {
  assert.equal(shouldCaptureAcquisitionOutage(1_000, 10_999, 10_000), false);
  assert.equal(shouldCaptureAcquisitionOutage(1_000, 11_000, 10_000), true);
});
