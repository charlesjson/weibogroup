import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';
import pino from 'pino';
import type { ChatDatabase } from '../../db/index.js';
import { createTestDatabase } from '../../db/testing.js';
import { WeiboApiError } from '../../weibo/api.js';
import type { WeiboGateway } from '../../weibo/gateway.js';
import type { RuntimeAccount } from './types.js';
import { AccountSessionGovernor, withGovernor } from './governor.js';
import { initSessionAndQueueGapFills, runHistoryJobQuantum, sweepDurationExpiredJobs } from './history.js';
import { createPublisherStub, rawWeiboMessage, ScriptedWeiboGateway } from '../../testing/fake-weibo.js';

const log = pino({ level: 'silent' });
const account: RuntimeAccount = {
  id: 'acc-history',
  configId: 'cfg-history',
  label: 'History Account',
  profileDir: '/tmp/history-account',
  enabled: true,
};

const fidQueue = {
  enqueue() {},
  async drain() {},
};

describe('runHistoryJobQuantum characterization', () => {
  let db: ChatDatabase;

  beforeEach(async () => {
    db = await createTestDatabase();
    await db.accounts.upsertAccount({
      accountId: account.id,
      configId: account.configId,
      profileDir: account.profileDir,
      label: account.label,
    });
    await db.groups.upsertGroup(account.id, 'group-1', 'Group One');
  });

  test('startup page rolls back when crawl-session creation fails', async () => {
    const failingDb = {
      groups: db.groups,
      messages: db.messages,
      alerts: db.alerts,
      withTransaction: <T>(fn: Parameters<ChatDatabase['withTransaction']>[0]) => db.withTransaction(async (tx) => {
        tx.groups.createSession = async () => {
          throw new Error('session insert failed');
        };
        return fn(tx) as Promise<T>;
      }),
    };

    await assert.rejects(
      initSessionAndQueueGapFills(
        failingDb as never,
        new ScriptedWeiboGateway([{ messages: [rawWeiboMessage('300', 3000)] }]),
        { queryCount: 20 } as never,
        createPublisherStub(),
        { accountId: account.id, id: 'group-1', name: 'Group 1' },
        fidQueue,
        log,
      ),
      /session insert failed/,
    );
    assert.equal(await db.messages.newestMessageId(account.id, 'group-1'), undefined);
  });

  afterEach(async () => {
    await db.close();
  });

  function ctx(gateway: WeiboGateway) {
    return {
      db,
      gateway,
      publisher: createPublisherStub(),
      account,
      fidQueue,
      owner: 'worker#history-test',
      log,
    };
  }

  async function assertNextRunDelay(actual: number | undefined, delaySeconds: number): Promise<void> {
    assert.notEqual(actual, undefined);
    const dbNow = await db.groups.currentEpoch();
    assert.ok(
      actual! >= dbNow + delaySeconds - 5 && actual! <= dbNow + delaySeconds + 5,
      `expected nextRunAt ${actual} to be near DB now ${dbNow} + ${delaySeconds}s`,
    );
  }

  async function forceHistoryJobDue(jobId: number): Promise<void> {
    const pool = (db as unknown as { pool: { query: (text: string, values?: unknown[]) => Promise<unknown> } }).pool;
    await pool.query(
      'UPDATE history_jobs SET next_run_at = 0, lease_owner = NULL, lease_expires_at = NULL WHERE id = $1',
      [jobId],
    );
  }

  test('claims one page, persists it, and releases the manual job for another quantum', async () => {
    const job = await db.groups.enqueueHistoryJob(account.id, 'group-1', 20, 2);
    const gateway = new ScriptedWeiboGateway([
      { messages: [rawWeiboMessage('300', 3000), rawWeiboMessage('200', 2000)] },
    ]);
    const publisher = createPublisherStub();

    const result = await runHistoryJobQuantum({
      ...ctx(gateway),
      publisher,
    });

    assert.equal(result, 'processed');
    const updated = await db.groups.getHistoryJob(job.id);
    assert.equal(updated?.status, 'running');
    assert.equal(updated?.pagesDone, 1);
    assert.equal(updated?.fetchedCount, 2);
    assert.equal(updated?.savedCount, 2);
    assert.equal(updated?.cursorMid, '200');
    assert.equal(updated?.leaseOwner, undefined);

    const state = await db.groups.getState(account.id, 'group-1');
    assert.equal(state.oldestMid, '200');
    assert.ok(state.lastHistoryAt);
    assert.equal(publisher.historyUpdates.length, 2);
  });

  test('releases transient failures with exponential retry backoff', async () => {
    const realNow = Date.now;
    Date.now = () => 1_700_000_000_000;
    try {
      const job = await db.groups.enqueueHistoryJob(account.id, 'group-1', 20, 1);
      const gateway = new ScriptedWeiboGateway([new Error('temporary history failure')]);

      const result = await runHistoryJobQuantum(ctx(gateway));

      assert.equal(result, 'processed');
      const updated = await db.groups.getHistoryJob(job.id);
      assert.equal(updated?.status, 'running');
      assert.equal(updated?.attempts, 1);
      await assertNextRunDelay(updated?.nextRunAt, 10);
      assert.equal(updated?.error, undefined);
    } finally {
      Date.now = realNow;
    }
  });

  test('pauses auth failures without incrementing attempts or failing the job', async () => {
    const realNow = Date.now;
    Date.now = () => 1_700_000_000_000;
    try {
      const job = await db.groups.enqueueHistoryJob(account.id, 'group-1', 20, 1);
      const gateway = new ScriptedWeiboGateway([new WeiboApiError('login required', 'auth')]);

      const result = await runHistoryJobQuantum(ctx(gateway));

      assert.equal(result, 'processed');
      const updated = await db.groups.getHistoryJob(job.id);
      assert.equal(updated?.status, 'running');
      assert.equal(updated?.attempts, 0);
      assert.equal(updated?.completionReason, undefined);
      assert.equal(updated?.error, undefined);
      await assertNextRunDelay(updated?.nextRunAt, 300);
      assert.equal(updated?.leaseOwner, undefined);
    } finally {
      Date.now = realNow;
    }
  });

  test('uses the governor cooldown when pausing auth-failed jobs', async () => {
    const realNow = Date.now;
    Date.now = () => 1_700_000_000_000;
    try {
      const governor = new AccountSessionGovernor({
        mode: 'enforce',
        cooldownBaseMs: 42_000,
        cooldownMaxMs: 120_000,
      });
      const job = await db.groups.enqueueHistoryJob(account.id, 'group-1', 20, 1);
      const gateway = withGovernor(
        new ScriptedWeiboGateway([new WeiboApiError('login required', 'auth')]),
        governor,
        'job',
      );

      await runHistoryJobQuantum({ ...ctx(gateway), governor });

      const paused = await db.groups.getHistoryJob(job.id);
      assert.equal(paused?.attempts, 0);
      await assertNextRunDelay(paused?.nextRunAt, 42);
    } finally {
      Date.now = realNow;
    }
  });

  test('needs-login governor state stops job claiming until a successful probe resumes it', async () => {
    const realNow = Date.now;
    let nowMs = 1_700_000_000_000;
    Date.now = () => nowMs;
    try {
      const governor = new AccountSessionGovernor({ mode: 'observe', cooldownBaseMs: 1, cooldownMaxMs: 300_000 });
      const authJob = await db.groups.enqueueHistoryJob(account.id, 'group-1', 20, 1);
      const authGateway = withGovernor(
        new ScriptedWeiboGateway([new WeiboApiError('login required', 'auth')]),
        governor,
        'job',
      );

      await runHistoryJobQuantum({ ...ctx(authGateway), governor });
      assert.equal(governor.sessionStatus, 'degraded');
      assert.equal(governor.recordConfirmedAuthFailure(), 'needs-login');
      await db.accounts.updateSessionStatus(account.id, governor.sessionStatus);
      assert.equal(await db.accounts.getSessionStatus(account.id), 'needs-login');

      const pausedGateway = new ScriptedWeiboGateway([{ messages: [rawWeiboMessage('500', 5000)] }]);
      assert.equal(await runHistoryJobQuantum({ ...ctx(pausedGateway), governor }), 'idle');
      assert.equal(pausedGateway.requests.length, 0);
      assert.equal((await db.groups.getHistoryJob(authJob.id))?.status, 'running');

      assert.equal(governor.recordProbeSuccess(), 'degraded');
      await forceHistoryJobDue(authJob.id);
      nowMs += 301_000;
      assert.equal(await runHistoryJobQuantum({ ...ctx(pausedGateway), governor }), 'processed');
      assert.equal(pausedGateway.requests.length, 1);
    } finally {
      Date.now = realNow;
    }
  });

  test('fails permanently after the fifth consecutive page error', async () => {
    const realNow = Date.now;
    const timeline = [
      1_700_000_000_000,
      1_700_000_011_000,
      1_700_000_032_000,
      1_700_000_073_000,
      1_700_000_154_000,
    ];
    try {
      const job = await db.groups.enqueueHistoryJob(account.id, 'group-1', 20, 1);
      const gateway = new ScriptedWeiboGateway([
        new Error('boom-1'),
        new Error('boom-2'),
        new Error('boom-3'),
        new Error('boom-4'),
        new Error('boom-5'),
      ]);

      for (const [index, now] of timeline.entries()) {
        if (index > 0) await forceHistoryJobDue(job.id);
        Date.now = () => now;
        await runHistoryJobQuantum(ctx(gateway));
      }

      const updated = await db.groups.getHistoryJob(job.id);
      assert.equal(updated?.status, 'failed');
      assert.equal(updated?.completionReason, 'error');
      assert.match(updated?.error || '', /boom-5/);
    } finally {
      Date.now = realNow;
    }
  });

  test('honors operator cancel requests before starting another page', async () => {
    const job = await db.groups.enqueueHistoryJob(account.id, 'group-1', 20, 2);
    const claimed = await db.groups.claimDueHistoryJob(account.id, 'worker#history-test', 120);
    assert.ok(claimed);
    const canceling = await db.groups.requestCancelHistoryJob(job.id);
    assert.equal(canceling?.status, 'canceling');

    const gateway = new ScriptedWeiboGateway([
      { messages: [rawWeiboMessage('300', 3000)] },
    ]);
    const publisher = createPublisherStub();
    const result = await runHistoryJobQuantum({
      ...ctx(gateway),
      publisher,
    });

    assert.equal(result, 'processed');
    assert.equal(gateway.requests.length, 0);
    const updated = await db.groups.getHistoryJob(job.id);
    assert.equal(updated?.status, 'canceled');
    assert.equal(updated?.completionReason, 'operator');
    assert.equal(publisher.historyUpdates.length, 1);
  });

  test('seals canceling jobs while acquisition is paused for needs-login', async () => {
    const job = await db.groups.enqueueHistoryJob(account.id, 'group-1', 20, 2);
    await db.groups.claimDueHistoryJob(account.id, 'worker#history-test', 120);
    await db.groups.requestCancelHistoryJob(job.id);
    const governor = new AccountSessionGovernor({ mode: 'enforce' });
    governor.recordOutcome('job', 'auth');
    governor.recordConfirmedAuthFailure();

    const result = await runHistoryJobQuantum({
      ...ctx(new ScriptedWeiboGateway([])),
      governor,
    });

    assert.equal(result, 'processed');
    assert.equal((await db.groups.getHistoryJob(job.id))?.status, 'canceled');
  });

  test('cancel-only quantum leaves ordinary due jobs untouched', async () => {
    const job = await db.groups.enqueueHistoryJob(account.id, 'group-1', 20, 1);

    const result = await runHistoryJobQuantum({
      ...ctx(new ScriptedWeiboGateway([{ messages: [rawWeiboMessage('300', 3000)] }])),
      onlyCanceling: true,
    });

    assert.equal(result, 'idle');
    assert.equal((await db.groups.getHistoryJob(job.id))?.status, 'queued');
  });

  test('seals catch-up gaps when the fetched page reaches the target cursor', async () => {
    const first = await db.groups.createSession(account.id, 'group-1', '150', '100');
    const second = await db.groups.createSession(account.id, 'group-1', '300', '250');
    const [gap] = await db.groups.findGaps(account.id, 'group-1');
    assert.equal(gap?.sessionId, second.id);
    const job = await db.groups.enqueueCatchupJob({
      accountId: account.id,
      groupId: 'group-1',
      cursorMid: gap.cursorMid,
      targetMid: gap.targetMid,
      sessionId: gap.sessionId,
      requestCount: 20,
    });

    const gateway = new ScriptedWeiboGateway([
      { messages: [rawWeiboMessage('240', 2400), rawWeiboMessage('140', 1400)] },
    ]);
    const publisher = createPublisherStub();
    const result = await runHistoryJobQuantum({
      ...ctx(gateway),
      publisher,
    });

    assert.equal(result, 'processed');
    const updated = await db.groups.getHistoryJob(job.id);
    assert.equal(updated?.status, 'succeeded');
    assert.equal(updated?.completionReason, 'target-reached');
    assert.equal(updated?.cursorMid, first.sessionNewest);

    const sessions = await db.groups.listSessions(account.id, 'group-1');
    const latest = sessions.find((session) => session.id === second.id);
    assert.equal(latest?.sessionOldest, first.sessionNewest);
    assert.ok(latest?.gapFilledAt);
    assert.equal((await db.groups.findGaps(account.id, 'group-1')).length, 0);
    assert.equal(publisher.groupUpdates.length, 1);
  });

  test('releases unfinished catch-up jobs with the configured pacing floor', async () => {
    const realNow = Date.now;
    Date.now = () => 1_700_000_000_000;
    try {
      await db.groups.createSession(account.id, 'group-1', '150', '100');
      await db.groups.createSession(account.id, 'group-1', '300', '250');
      const [gap] = await db.groups.findGaps(account.id, 'group-1');
      assert.ok(gap);
      const job = await db.groups.enqueueCatchupJob({
        accountId: account.id,
        groupId: 'group-1',
        cursorMid: gap.cursorMid,
        targetMid: gap.targetMid,
        sessionId: gap.sessionId,
        requestCount: 20,
      });
      const gateway = new ScriptedWeiboGateway([
        { messages: [rawWeiboMessage('240', 2400), rawWeiboMessage('200', 2000)] },
      ]);

      await runHistoryJobQuantum({ ...ctx(gateway), catchupIntervalMsRange: [3000, 3000] });

      const updated = await db.groups.getHistoryJob(job.id);
      assert.equal(updated?.status, 'running');
      assert.equal(updated?.attempts, 0);
      assert.equal(updated?.cursorMid, '200');
      await assertNextRunDelay(updated?.nextRunAt, 3);
      assert.equal(updated?.leaseOwner, undefined);
    } finally {
      Date.now = realNow;
    }
  });

  test('doubles catch-up queue pacing while the session is degraded', async () => {
    const realNow = Date.now;
    Date.now = () => 1_700_000_000_000;
    try {
      await db.groups.createSession(account.id, 'group-1', '150', '100');
      await db.groups.createSession(account.id, 'group-1', '300', '250');
      const [gap] = await db.groups.findGaps(account.id, 'group-1');
      const job = await db.groups.enqueueCatchupJob({
        accountId: account.id,
        groupId: 'group-1',
        cursorMid: gap.cursorMid,
        targetMid: gap.targetMid,
        sessionId: gap.sessionId,
        requestCount: 20,
      });
      const governor = new AccountSessionGovernor({ mode: 'enforce', cooldownBaseMs: 30_000 });
      governor.recordOutcome('job', 'auth');
      governor.recordProbeSuccess();

      await runHistoryJobQuantum({
        ...ctx(new ScriptedWeiboGateway([
          { messages: [rawWeiboMessage('240', 2400), rawWeiboMessage('200', 2000)] },
        ])),
        governor,
        catchupIntervalMsRange: [3000, 3000],
      });

      await assertNextRunDelay((await db.groups.getHistoryJob(job.id))?.nextRunAt, 6);
    } finally {
      Date.now = realNow;
    }
  });

  test('history scheduling uses database time when process wall clock jumps forward', async () => {
    const realNow = Date.now;
    Date.now = () => 10_000_000_000_000;
    try {
      await db.groups.createSession(account.id, 'group-1', '150', '100');
      await db.groups.createSession(account.id, 'group-1', '300', '250');
      const [gap] = await db.groups.findGaps(account.id, 'group-1');
      assert.ok(gap);
      const job = await db.groups.enqueueCatchupJob({
        accountId: account.id,
        groupId: 'group-1',
        cursorMid: gap.cursorMid,
        targetMid: gap.targetMid,
        sessionId: gap.sessionId,
        requestCount: 20,
      });
      const gateway = new ScriptedWeiboGateway([
        { messages: [rawWeiboMessage('240', 2400), rawWeiboMessage('200', 2000)] },
      ]);

      await runHistoryJobQuantum({ ...ctx(gateway), catchupIntervalMsRange: [3000, 3000] });

      const updated = await db.groups.getHistoryJob(job.id);
      await assertNextRunDelay(updated?.nextRunAt, 3);
      assert.ok(updated?.nextRunAt && updated.nextRunAt < 10_000_000_000 - 3600);
    } finally {
      Date.now = realNow;
    }
  });

  test('initial-backfill jobs honor their page budget', async () => {
    const job = await db.groups.enqueueInitialBackfillJob(account.id, 'group-1', {
      requestCount: 20,
      requestedPages: 1,
    });
    const gateway = new ScriptedWeiboGateway([
      { messages: [rawWeiboMessage('300', 3000), rawWeiboMessage('200', 2000)] },
    ]);

    await runHistoryJobQuantum(ctx(gateway));

    const updated = await db.groups.getHistoryJob(job.id);
    assert.equal(updated?.status, 'succeeded');
    assert.equal(updated?.jobKind, 'initial-backfill');
    assert.equal(updated?.completionReason, 'page-limit');
    assert.equal(updated?.pagesDone, 1);
    assert.equal(updated?.cursorMid, '200');
  });

  test('profile-sync jobs run through the quantum and re-enqueue for the future', async () => {
    const realNow = Date.now;
    Date.now = () => 1_700_000_000_000;
    try {
      const job = await db.groups.enqueueProfileSyncJob(account.id, 'group-1', { intervalSeconds: 60 });
      const gateway = new ScriptedWeiboGateway([]);
      const synced: string[] = [];

      await runHistoryJobQuantum({
        ...ctx(gateway),
        profileSyncIntervalSeconds: 60,
        profileSync: async (group) => {
          synced.push(group.id);
        },
      });

      assert.deepEqual(synced, ['group-1']);
      assert.equal(gateway.requests.length, 0);
      const completed = await db.groups.getHistoryJob(job.id);
      assert.equal(completed?.status, 'succeeded');
      assert.equal(completed?.completionReason, 'page-limit');
      const next = await db.groups.getActiveHistoryJobForKind(account.id, 'group-1', 'profile-sync');
      assert.equal(next?.status, 'queued');
      await assertNextRunDelay(next?.nextRunAt, 60);
    } finally {
      Date.now = realNow;
    }
  });

  test('profile-sync auth failures pause without burning attempts or completing the job', async () => {
    const realNow = Date.now;
    Date.now = () => 1_700_000_000_000;
    try {
      const job = await db.groups.enqueueProfileSyncJob(account.id, 'group-1', { intervalSeconds: 60 });

      await runHistoryJobQuantum({
        ...ctx(new ScriptedWeiboGateway([])),
        profileSync: async () => {
          throw new WeiboApiError('login required', 'auth');
        },
      });

      const paused = await db.groups.getHistoryJob(job.id);
      assert.equal(paused?.status, 'running');
      assert.equal(paused?.attempts, 0);
      assert.equal(paused?.completionReason, undefined);
      await assertNextRunDelay(paused?.nextRunAt, 300);
    } finally {
      Date.now = realNow;
    }
  });

  test('profile-sync permanent failure still queues the next periodic sync', async () => {
    const realNow = Date.now;
    const timeline = [
      1_700_000_000_000,
      1_700_000_011_000,
      1_700_000_032_000,
      1_700_000_073_000,
      1_700_000_154_000,
    ];
    try {
      Date.now = () => timeline[0]!;
      const job = await db.groups.enqueueProfileSyncJob(account.id, 'group-1', { intervalSeconds: 60 });
      for (const [index, now] of timeline.entries()) {
        if (index > 0) await forceHistoryJobDue(job.id);
        Date.now = () => now;
        await runHistoryJobQuantum({
          ...ctx(new ScriptedWeiboGateway([])),
          profileSyncIntervalSeconds: 60,
          profileSync: async () => {
            throw new Error('profile temporarily unavailable');
          },
        });
      }

      const failed = await db.groups.getHistoryJob(job.id);
      assert.equal(failed?.status, 'failed');
      assert.equal(failed?.completionReason, 'error');
      const next = await db.groups.getActiveHistoryJobForKind(account.id, 'group-1', 'profile-sync');
      assert.equal(next?.status, 'queued');
      await assertNextRunDelay(next?.nextRunAt, 60);
    } finally {
      Date.now = realNow;
    }
  });

  test('retries one empty page with count=30 before declaring history exhausted', async () => {
    const gateway = new ScriptedWeiboGateway([
      { messages: [] },
      { messages: [rawWeiboMessage('300', 3000), rawWeiboMessage('200', 2000)] },
    ]);
    const job = await db.groups.enqueueHistoryJob(account.id, 'group-1', 20, 1);

    await runHistoryJobQuantum(ctx(gateway));

    assert.deepEqual(
      gateway.requests.map((request) => request.count),
      [20, 30],
    );
    const updated = await db.groups.getHistoryJob(job.id);
    assert.equal(updated?.status, 'succeeded');
    assert.equal(updated?.completionReason, 'page-limit');
    assert.equal(updated?.savedCount, 2);
  });

  test('clamps stale backfill cursors to the older crawl-state cursor', async () => {
    await db.messages.upsertMessage({
      accountId: account.id,
      groupId: 'group-1',
      messageId: '200',
      messageTime: 2000,
      senderUid: 'sender-1',
      senderName: 'Sender 1',
      content: 'stored message',
      rawJson: {},
    });
    await db.groups.createSession(account.id, 'group-1', '300', '100');
    const job = await db.groups.enqueueBackfillJob(account.id, 'group-1', { requestCount: 20 });
    const gateway = new ScriptedWeiboGateway([{ messages: [] }]);

    await runHistoryJobQuantum(ctx(gateway));

    assert.equal(gateway.requests[0]?.maxMid, '100');
    const updated = await db.groups.getHistoryJob(job.id);
    assert.equal(updated?.status, 'succeeded');
    assert.equal(updated?.completionReason, 'exhausted');
  });
});

describe('sweepDurationExpiredJobs', () => {
  let db: ChatDatabase;

  beforeEach(async () => {
    db = await createTestDatabase();
    await db.accounts.upsertAccount({
      accountId: account.id,
      configId: account.configId,
      profileDir: account.profileDir,
      label: account.label,
    });
    await db.groups.upsertGroup(account.id, 'group-1', 'Group One');
  });

  afterEach(async () => {
    await db.close();
  });

  // A running, unleased job whose duration budget elapsed while paused is the
  // exact shape that used to linger in 'running' forever behind an open breaker.
  async function makeRunningReleasedJob(durationSeconds: number): Promise<number> {
    const job = await db.groups.enqueueBackfillJob(account.id, 'group-1', { requestCount: 20, durationSeconds });
    await db.groups.claimDueHistoryJob(account.id, 'worker#sweep-test', 120);
    // Release keeps status='running' but clears the lease — the between-quanta state.
    await db.groups.releaseHistoryJob(job.id, 'worker#sweep-test', { nextRunAt: 0, nextRunDelaySeconds: 6 });
    return job.id;
  }

  test('finalizes an overdue, unleased running job as succeeded/duration and publishes it', async () => {
    const jobId = await makeRunningReleasedJob(1);
    const started = (await db.groups.getHistoryJob(jobId))!.startedAt!;
    const publisher = createPublisherStub();
    const now = started + 5; // past the 1s budget

    const swept = await sweepDurationExpiredJobs(db, publisher, account.id, now);

    assert.equal(swept.length, 1);
    assert.equal(swept[0]?.id, jobId);
    const updated = await db.groups.getHistoryJob(jobId);
    assert.equal(updated?.status, 'succeeded');
    assert.equal(updated?.completionReason, 'duration');
    assert.ok((updated?.finishedAt ?? 0) >= started);
    assert.equal(publisher.historyUpdates.length, 1);
    assert.equal(publisher.historyUpdates[0]?.id, jobId);
  });

  test('leaves a running job that is still within its duration budget untouched', async () => {
    const jobId = await makeRunningReleasedJob(3600);

    const swept = await sweepDurationExpiredJobs(db, createPublisherStub(), account.id);

    assert.equal(swept.length, 0);
    assert.equal((await db.groups.getHistoryJob(jobId))?.status, 'running');
  });

  test('leaves an actively-leased overdue job to the quantum (no race)', async () => {
    const job = await db.groups.enqueueBackfillJob(account.id, 'group-1', { requestCount: 20, durationSeconds: 1 });
    // Claim and hold the lease (do not release) — a worker is actively on it.
    await db.groups.claimDueHistoryJob(account.id, 'worker#sweep-test', 120);
    const now = Math.floor(Date.now() / 1000) + 5; // past the 1s budget, but lease is fresh

    const swept = await db.groups.expireOverdueDurationJobs(account.id, now);

    assert.equal(swept.length, 0);
    assert.equal((await db.groups.getHistoryJob(job.id))?.status, 'running');
  });

  test('ignores jobs with no duration budget', async () => {
    const job = await db.groups.enqueueBackfillJob(account.id, 'group-1', { requestCount: 20 }); // durationSeconds defaults to 0
    await db.groups.claimDueHistoryJob(account.id, 'worker#sweep-test', 120);
    await db.groups.releaseHistoryJob(job.id, 'worker#sweep-test', { nextRunAt: 0, nextRunDelaySeconds: 6 });

    const swept = await sweepDurationExpiredJobs(db, createPublisherStub(), account.id);

    assert.equal(swept.length, 0);
    assert.equal((await db.groups.getHistoryJob(job.id))?.status, 'running');
  });
});
