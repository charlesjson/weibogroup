import { BOOTSTRAP_OWNER_ID } from '../../db/ownership.js';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';
import pino from 'pino';
import type { ChatDatabase } from '../../db/index.js';
import { createTestDatabase } from '../../db/testing.js';
import { WeiboApiError, type WeiboMessage } from '../../weibo/api.js';
import type { WeiboGateway } from '../../weibo/gateway.js';
import type { RuntimeAccount } from './types.js';
import { AccountSessionGovernor, withGovernor } from './governor.js';
import {
  initSessionAndQueueGapFills,
  reconcileOpenGapCatchups,
  runHistoryJobQuantum,
  sweepClockSkewedJobs,
  sweepDurationExpiredJobs,
  type HistoryQuantumContext,
} from './history.js';
import { createPublisherStub, rawWeiboMessage, ScriptedWeiboGateway } from '../../testing/fake-weibo.js';
import type { CrawlSessionRecord, HistoryJobRecord } from '../../db/types.js';
import type { ProfileSyncBatchOutcome } from './profile-sync-job.js';

const log: pino.Logger<never, boolean> = pino({ level: 'silent' });
const account: RuntimeAccount = {
  ownerUserId: BOOTSTRAP_OWNER_ID,
  id: 'acc-history',
  configId: 'cfg-history',
  label: 'History Account',
  profileDir: '/tmp/history-account',
  enabled: true,
};

const fidQueue: { enqueue(): void; drain(): Promise<void> } = {
  enqueue() {},
  async drain() {},
};

describe('runHistoryJobQuantum characterization', () => {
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
  });

  test('startup page rolls back when crawl-session creation fails', async () => {
    const failingDb = {
      groups: db.groups,
      messages: db.messages,
      alerts: db.alerts,
      withTransaction: <T>(fn: Parameters<ChatDatabase['withTransaction']>[0]) =>
        db.withTransaction(async (tx) => {
          tx.groups.createSession = async () => {
            throw new Error('session insert failed');
          };
          return fn(tx) as Promise<T>;
        }),
    } satisfies Pick<ChatDatabase, 'groups' | 'messages' | 'alerts' | 'withTransaction'>;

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
    const dbNow: number = await db.groups.currentEpoch();
    assert.ok(
      actual! >= dbNow + delaySeconds - 5 && actual! <= dbNow + delaySeconds + 5,
      `expected nextRunAt ${actual} to be near DB now ${dbNow} + ${delaySeconds}s`,
    );
  }

  async function forceHistoryJobDue(jobId: number): Promise<void> {
    const pool: { query: (text: string, values?: unknown[]) => Promise<unknown> } = (
      db as unknown as { pool: { query: (text: string, values?: unknown[]) => Promise<unknown> } }
    ).pool;
    await pool.query(
      'UPDATE history_jobs SET next_run_at = 0, lease_owner = NULL, lease_expires_at = NULL WHERE id = $1',
      [jobId],
    );
  }

  test('catch-up pacing gaps do not admit a long profile batch; profiles resume after catch-up', async () => {
    const profile: HistoryJobRecord = await db.groups.enqueueProfileSyncJob(account.id, 'group-1', {
      intervalSeconds: 60,
    });
    const session: Awaited<ReturnType<typeof db.groups.createSession>> = await db.groups.createSession(
      account.id,
      'group-1',
      '300',
      '250',
    );
    const catchup: Awaited<ReturnType<typeof db.groups.enqueueCatchupJob>> =
      await db.groups.enqueueCatchupJob({
        accountId: account.id,
        groupId: 'group-1',
        cursorMid: '300',
        targetMid: '100',
        requestCount: 20,
        sessionId: session.id,
      });
    const gateway: ScriptedWeiboGateway = new ScriptedWeiboGateway([
      { messages: [rawWeiboMessage('200', 2000)] },
      { messages: [rawWeiboMessage('100', 1000)] },
    ]);
    let profileCalls: number = 0;
    const context = {
      ...ctx(gateway),
      catchupIntervalMsRange: [8000, 8000] as const,
      profileSync: async () => {
        profileCalls++;
        return { done: true };
      },
    } satisfies HistoryQuantumContext;
    await runHistoryJobQuantum(context);
    assert.equal((await db.groups.getHistoryJob(catchup.id))?.pagesDone, 1);
    assert.equal(await runHistoryJobQuantum(context), 'idle');
    assert.equal(profileCalls, 0, 'profile work must not fill the catch-up pacing gap');
    await forceHistoryJobDue(catchup.id);
    await runHistoryJobQuantum(context);
    await runHistoryJobQuantum(context);
    assert.equal(profileCalls, 1);
    assert.equal((await db.groups.getHistoryJob(profile.id))?.status, 'succeeded');
  });

  test('deferred profiles can still be canceled and a paused catch-up does not block enrichment', async () => {
    const profile: HistoryJobRecord = await db.groups.enqueueProfileSyncJob(account.id, 'group-1', {
      intervalSeconds: 60,
    });
    const session: Awaited<ReturnType<typeof db.groups.createSession>> = await db.groups.createSession(
      account.id,
      'group-1',
      '300',
      '250',
    );
    const catchup: Awaited<ReturnType<typeof db.groups.enqueueCatchupJob>> =
      await db.groups.enqueueCatchupJob({
        accountId: account.id,
        groupId: 'group-1',
        cursorMid: '300',
        targetMid: '100',
        requestCount: 20,
        sessionId: session.id,
      });
    await db.groups.requestCancelHistoryJob(profile.id);
    await runHistoryJobQuantum(ctx(new ScriptedWeiboGateway([])));
    assert.equal((await db.groups.getHistoryJob(profile.id))?.status, 'canceled');
    await db.groups.pauseHistoryJob(catchup.id);
    const nextProfile: HistoryJobRecord = await db.groups.enqueueProfileSyncJob(account.id, 'group-1', {
      intervalSeconds: 60,
    });
    await runHistoryJobQuantum({
      ...ctx(new ScriptedWeiboGateway([])),
      profileSync: async () => ({ done: true }),
    });
    assert.equal((await db.groups.getHistoryJob(nextProfile.id))?.status, 'succeeded');
  });

  test('a catch-up in long retry backoff leaves room for profile work', async () => {
    const session: Awaited<ReturnType<typeof db.groups.createSession>> = await db.groups.createSession(
      account.id,
      'group-1',
      '300',
      '250',
    );
    await db.groups.enqueueCatchupJob({
      accountId: account.id,
      groupId: 'group-1',
      cursorMid: '250',
      targetMid: '100',
      sessionId: session.id,
      requestCount: 20,
      nextRunDelaySeconds: 600,
    });
    const profile: HistoryJobRecord = await db.groups.enqueueProfileSyncJob(account.id, 'group-1', {
      intervalSeconds: 60,
    });
    await runHistoryJobQuantum({
      ...ctx(new ScriptedWeiboGateway([])),
      profileSync: async () => ({ done: true }),
    });
    assert.equal((await db.groups.getHistoryJob(profile.id))?.status, 'succeeded');
  });

  test('quantum logs correlate phases and preserve failed request timing without leaking payloads', async () => {
    const records: Array<Record<string, unknown>> = [];
    const capture: pino.Logger<never, boolean> = pino(
      { level: 'info' },
      {
        write(line) {
          records.push(JSON.parse(line));
        },
      },
    );
    const job: HistoryJobRecord = await db.groups.enqueueHistoryJob(account.id, 'group-1', 20, 2);
    await runHistoryJobQuantum({
      ...ctx(new ScriptedWeiboGateway([{ messages: [rawWeiboMessage('200', 2000)] }])),
      log: capture,
    });
    const summary: Record<string, unknown> | undefined = records.find(
      (row) => row.msg === 'collector quantum timing',
    );
    assert.equal(summary?.jobId, job.id);
    assert.equal(summary?.accountId, account.id);
    assert.equal(typeof summary?.claimGeneration, 'number');
    for (const field of ['queueWaitMs', 'claimMs', 'requestMs', 'persistMs', 'releaseMs', 'elapsedMs']) {
      assert.equal(typeof summary?.[field], 'number', field);
      assert.ok(Number(summary?.[field]) >= 0, field);
    }
    records.length = 0;
    await forceHistoryJobDue(job.id);
    await runHistoryJobQuantum({
      ...ctx(new ScriptedWeiboGateway([new Error('private upstream payload')])),
      log: capture,
    });
    const failure: Record<string, unknown> | undefined = records.find(
      (row) => row.msg === 'collector quantum timing',
    );
    assert.equal(failure?.failedPhase, 'request');
    assert.equal(failure?.errorType, 'Error');
    assert.equal(typeof failure?.requestMs, 'number');
    assert.ok(!JSON.stringify(failure).includes('private upstream payload'));
  });

  test('claims one page, persists it, and releases the manual job for another quantum', async () => {
    const job: HistoryJobRecord = await db.groups.enqueueHistoryJob(account.id, 'group-1', 20, 2);
    const gateway: ScriptedWeiboGateway = new ScriptedWeiboGateway([
      { messages: [rawWeiboMessage('300', 3000), rawWeiboMessage('200', 2000)] },
    ]);
    const publisher: ReturnType<typeof createPublisherStub> = createPublisherStub();

    const result: Awaited<ReturnType<typeof runHistoryJobQuantum>> = await runHistoryJobQuantum({
      ...ctx(gateway),
      publisher,
    });

    assert.equal(result, 'processed');
    const updated: Awaited<ReturnType<typeof db.groups.getHistoryJob>> = await db.groups.getHistoryJob(
      job.id,
    );
    assert.equal(updated?.status, 'running');
    assert.equal(updated?.pagesDone, 1);
    assert.equal(updated?.fetchedCount, 2);
    assert.equal(updated?.savedCount, 2);
    assert.equal(updated?.cursorMid, '200');
    assert.equal(updated?.leaseOwner, undefined);

    const state: Awaited<ReturnType<typeof db.groups.getState>> = await db.groups.getState(
      account.id,
      'group-1',
    );
    assert.equal(state.oldestMid, '200');
    assert.ok(state.lastHistoryAt);
    assert.equal(publisher.historyUpdates.length, 2);
  });

  test('releases transient failures with exponential retry backoff', async () => {
    const realNow: () => number = Date.now;
    Date.now = () => 1_700_000_000_000;
    try {
      const job: HistoryJobRecord = await db.groups.enqueueHistoryJob(account.id, 'group-1', 20, 1);
      const gateway: ScriptedWeiboGateway = new ScriptedWeiboGateway([
        new Error('temporary history failure'),
      ]);

      const result: Awaited<ReturnType<typeof runHistoryJobQuantum>> = await runHistoryJobQuantum(
        ctx(gateway),
      );

      assert.equal(result, 'processed');
      const updated: Awaited<ReturnType<typeof db.groups.getHistoryJob>> = await db.groups.getHistoryJob(
        job.id,
      );
      assert.equal(updated?.status, 'running');
      assert.equal(updated?.attempts, 1);
      await assertNextRunDelay(updated?.nextRunAt, 10);
      assert.equal(updated?.error, undefined);
    } finally {
      Date.now = realNow;
    }
  });

  test('pauses auth failures without incrementing attempts or failing the job', async () => {
    const realNow: () => number = Date.now;
    Date.now = () => 1_700_000_000_000;
    try {
      const job: HistoryJobRecord = await db.groups.enqueueHistoryJob(account.id, 'group-1', 20, 1);
      const gateway: ScriptedWeiboGateway = new ScriptedWeiboGateway([
        new WeiboApiError('login required', 'auth'),
      ]);

      const result: Awaited<ReturnType<typeof runHistoryJobQuantum>> = await runHistoryJobQuantum(
        ctx(gateway),
      );

      assert.equal(result, 'processed');
      const updated: Awaited<ReturnType<typeof db.groups.getHistoryJob>> = await db.groups.getHistoryJob(
        job.id,
      );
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
    const realNow: () => number = Date.now;
    Date.now = () => 1_700_000_000_000;
    try {
      const governor: AccountSessionGovernor = new AccountSessionGovernor({
        mode: 'enforce',
        cooldownBaseMs: 42_000,
        cooldownMaxMs: 120_000,
      });
      const job: HistoryJobRecord = await db.groups.enqueueHistoryJob(account.id, 'group-1', 20, 1);
      const gateway: WeiboGateway = withGovernor(
        new ScriptedWeiboGateway([new WeiboApiError('login required', 'auth')]),
        governor,
        'job',
      );

      await runHistoryJobQuantum({ ...ctx(gateway), governor });

      const paused: Awaited<ReturnType<typeof db.groups.getHistoryJob>> = await db.groups.getHistoryJob(
        job.id,
      );
      assert.equal(paused?.attempts, 0);
      await assertNextRunDelay(paused?.nextRunAt, 42);
    } finally {
      Date.now = realNow;
    }
  });

  test('needs-login governor state stops job claiming until a successful probe resumes it', async () => {
    const realNow: () => number = Date.now;
    let nowMs: number = 1_700_000_000_000;
    Date.now = () => nowMs;
    try {
      const governor: AccountSessionGovernor = new AccountSessionGovernor({
        mode: 'observe',
        cooldownBaseMs: 1,
        cooldownMaxMs: 300_000,
      });
      const authJob: HistoryJobRecord = await db.groups.enqueueHistoryJob(account.id, 'group-1', 20, 1);
      const authGateway: WeiboGateway = withGovernor(
        new ScriptedWeiboGateway([new WeiboApiError('login required', 'auth')]),
        governor,
        'job',
      );

      await runHistoryJobQuantum({ ...ctx(authGateway), governor });
      assert.equal(governor.sessionStatus, 'degraded');
      assert.equal(governor.recordConfirmedAuthFailure(), 'needs-login');
      await db.accounts.updateSessionStatus(account.id, governor.sessionStatus);
      assert.equal(await db.accounts.getSessionStatus(account.id), 'needs-login');

      const pausedGateway: ScriptedWeiboGateway = new ScriptedWeiboGateway([
        { messages: [rawWeiboMessage('500', 5000)] },
      ]);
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
    const realNow: () => number = Date.now;
    const timeline: number[] = [
      1_700_000_000_000, 1_700_000_011_000, 1_700_000_032_000, 1_700_000_073_000, 1_700_000_154_000,
    ];
    try {
      const job: HistoryJobRecord = await db.groups.enqueueHistoryJob(account.id, 'group-1', 20, 1);
      const gateway: ScriptedWeiboGateway = new ScriptedWeiboGateway([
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

      const updated: Awaited<ReturnType<typeof db.groups.getHistoryJob>> = await db.groups.getHistoryJob(
        job.id,
      );
      assert.equal(updated?.status, 'failed');
      assert.equal(updated?.completionReason, 'error');
      assert.match(updated?.error || '', /boom-5/);
    } finally {
      Date.now = realNow;
    }
  });

  test('honors operator cancel requests before starting another page', async () => {
    const job: HistoryJobRecord = await db.groups.enqueueHistoryJob(account.id, 'group-1', 20, 2);
    const claimed: Awaited<ReturnType<typeof db.groups.claimDueHistoryJob>> =
      await db.groups.claimDueHistoryJob(account.id, 'worker#history-test', 120);
    assert.ok(claimed);
    const canceling: Awaited<ReturnType<typeof db.groups.requestCancelHistoryJob>> =
      await db.groups.requestCancelHistoryJob(job.id);
    assert.equal(canceling?.status, 'canceling');

    const gateway: ScriptedWeiboGateway = new ScriptedWeiboGateway([
      { messages: [rawWeiboMessage('300', 3000)] },
    ]);
    const publisher: ReturnType<typeof createPublisherStub> = createPublisherStub();
    const result: Awaited<ReturnType<typeof runHistoryJobQuantum>> = await runHistoryJobQuantum({
      ...ctx(gateway),
      publisher,
    });

    assert.equal(result, 'processed');
    assert.equal(gateway.requests.length, 0);
    const updated: Awaited<ReturnType<typeof db.groups.getHistoryJob>> = await db.groups.getHistoryJob(
      job.id,
    );
    assert.equal(updated?.status, 'canceled');
    assert.equal(updated?.completionReason, 'operator');
    assert.equal(publisher.historyUpdates.length, 1);
  });

  test('seals canceling jobs while acquisition is paused for needs-login', async () => {
    const job: HistoryJobRecord = await db.groups.enqueueHistoryJob(account.id, 'group-1', 20, 2);
    await db.groups.claimDueHistoryJob(account.id, 'worker#history-test', 120);
    await db.groups.requestCancelHistoryJob(job.id);
    const governor: AccountSessionGovernor = new AccountSessionGovernor({ mode: 'enforce' });
    governor.recordOutcome('job', 'auth');
    governor.recordConfirmedAuthFailure();

    const result: Awaited<ReturnType<typeof runHistoryJobQuantum>> = await runHistoryJobQuantum({
      ...ctx(new ScriptedWeiboGateway([])),
      governor,
    });

    assert.equal(result, 'processed');
    assert.equal((await db.groups.getHistoryJob(job.id))?.status, 'canceled');
  });

  test('cancel-only quantum leaves ordinary due jobs untouched', async () => {
    const job: HistoryJobRecord = await db.groups.enqueueHistoryJob(account.id, 'group-1', 20, 1);

    const result: Awaited<ReturnType<typeof runHistoryJobQuantum>> = await runHistoryJobQuantum({
      ...ctx(new ScriptedWeiboGateway([{ messages: [rawWeiboMessage('300', 3000)] }])),
      onlyCanceling: true,
    });

    assert.equal(result, 'idle');
    assert.equal((await db.groups.getHistoryJob(job.id))?.status, 'queued');
  });

  test('seals catch-up gaps when the fetched page reaches the target cursor', async () => {
    const first: Awaited<ReturnType<typeof db.groups.createSession>> = await db.groups.createSession(
      account.id,
      'group-1',
      '150',
      '100',
    );
    const second: Awaited<ReturnType<typeof db.groups.createSession>> = await db.groups.createSession(
      account.id,
      'group-1',
      '300',
      '250',
    );
    const [gap]: Awaited<ReturnType<typeof db.groups.findGaps>> = await db.groups.findGaps(
      account.id,
      'group-1',
    );
    assert.equal(gap?.sessionId, second.id);
    const job: Awaited<ReturnType<typeof db.groups.enqueueCatchupJob>> = await db.groups.enqueueCatchupJob({
      accountId: account.id,
      groupId: 'group-1',
      cursorMid: gap.cursorMid,
      targetMid: gap.targetMid,
      sessionId: gap.sessionId,
      requestCount: 20,
    });

    const gateway: ScriptedWeiboGateway = new ScriptedWeiboGateway([
      { messages: [rawWeiboMessage('240', 2400), rawWeiboMessage('140', 1400)] },
    ]);
    const publisher: ReturnType<typeof createPublisherStub> = createPublisherStub();
    const result: Awaited<ReturnType<typeof runHistoryJobQuantum>> = await runHistoryJobQuantum({
      ...ctx(gateway),
      publisher,
    });

    assert.equal(result, 'processed');
    const updated: Awaited<ReturnType<typeof db.groups.getHistoryJob>> = await db.groups.getHistoryJob(
      job.id,
    );
    assert.equal(updated?.status, 'succeeded');
    assert.equal(updated?.completionReason, 'target-reached');
    assert.equal(updated?.cursorMid, first.sessionNewest);

    const sessions: Awaited<ReturnType<typeof db.groups.listSessions>> = await db.groups.listSessions(
      account.id,
      'group-1',
    );
    const latest: CrawlSessionRecord | undefined = sessions.find((session) => session.id === second.id);
    assert.equal(latest?.sessionOldest, first.sessionNewest);
    assert.ok(latest?.gapFilledAt);
    assert.equal((await db.groups.findGaps(account.id, 'group-1')).length, 0);
    assert.equal(publisher.groupUpdates.length, 1);
  });

  test('defect 3: an empty catch-up page before target retries instead of falsely succeeding', async () => {
    const realNow: () => number = Date.now;
    Date.now = () => 1_700_000_000_000;
    try {
      await db.groups.createSession(account.id, 'group-1', '150', '100');
      const second: Awaited<ReturnType<typeof db.groups.createSession>> = await db.groups.createSession(
        account.id,
        'group-1',
        '300',
        '250',
      );
      const [gap]: Awaited<ReturnType<typeof db.groups.findGaps>> = await db.groups.findGaps(
        account.id,
        'group-1',
      );
      const job: Awaited<ReturnType<typeof db.groups.enqueueCatchupJob>> = await db.groups.enqueueCatchupJob({
        accountId: account.id,
        groupId: 'group-1',
        cursorMid: gap.cursorMid,
        targetMid: gap.targetMid,
        sessionId: gap.sessionId,
        requestCount: 20,
      });

      // fetchHistoryPage retries an empty page once with count=30, so a stalled
      // quantum consumes two empty responses.
      await runHistoryJobQuantum(ctx(new ScriptedWeiboGateway([{ messages: [] }, { messages: [] }])));

      const updated: Awaited<ReturnType<typeof db.groups.getHistoryJob>> = await db.groups.getHistoryJob(
        job.id,
      );
      assert.equal(updated?.status, 'running', 'must retry, not report success');
      assert.equal(updated?.completionReason, undefined);
      assert.equal(updated?.attempts, 1);
      await assertNextRunDelay(updated?.nextRunAt, 10);
      // The gap stays OPEN — no false-success sealing.
      const gaps: Awaited<ReturnType<typeof db.groups.findGaps>> = await db.groups.findGaps(
        account.id,
        'group-1',
      );
      assert.equal(gaps.length, 1);
      assert.equal(gaps[0]?.sessionId, second.id);
    } finally {
      Date.now = realNow;
    }
  });

  test('defect 3: repeated empty catch-up pages fail as source-exhausted; reconciler requeues the open gap', async () => {
    await db.groups.createSession(account.id, 'group-1', '150', '100');
    const second: Awaited<ReturnType<typeof db.groups.createSession>> = await db.groups.createSession(
      account.id,
      'group-1',
      '300',
      '250',
    );
    const [gap]: Awaited<ReturnType<typeof db.groups.findGaps>> = await db.groups.findGaps(
      account.id,
      'group-1',
    );
    const job: Awaited<ReturnType<typeof db.groups.enqueueCatchupJob>> = await db.groups.enqueueCatchupJob({
      accountId: account.id,
      groupId: 'group-1',
      cursorMid: gap.cursorMid,
      targetMid: gap.targetMid,
      sessionId: gap.sessionId,
      requestCount: 20,
    });

    // Exhaust the retry budget (HISTORY_JOB_MAX_ATTEMPTS = 5).
    for (let attempt: number = 1; attempt <= 5; attempt++) {
      if (attempt > 1) await forceHistoryJobDue(job.id);
      await runHistoryJobQuantum(ctx(new ScriptedWeiboGateway([{ messages: [] }, { messages: [] }])));
      if (attempt < 5) {
        assert.equal(
          (await db.groups.getHistoryJob(job.id))?.status,
          'running',
          `attempt ${attempt} should still retry`,
        );
      }
    }

    const failed: Awaited<ReturnType<typeof db.groups.getHistoryJob>> = await db.groups.getHistoryJob(job.id);
    assert.equal(failed?.status, 'failed');
    assert.equal(failed?.completionReason, 'source-exhausted');
    // Cursor preserved and the gap is STILL open — nothing was falsely sealed.
    assert.equal(failed?.cursorMid, gap.cursorMid);
    assert.equal((await db.groups.findGaps(account.id, 'group-1')).length, 1);

    // The continuous reconciler requeues a fresh catch-up for the still-open gap.
    const publisher: ReturnType<typeof createPublisherStub> = createPublisherStub();
    const requeued: Awaited<ReturnType<typeof reconcileOpenGapCatchups>> = await reconcileOpenGapCatchups(
      db,
      publisher,
      account.id,
      20,
      log,
    );
    assert.equal(requeued.length, 1);
    assert.notEqual(requeued[0]!.id, job.id);
    const active: Awaited<ReturnType<typeof db.groups.getActiveCatchupJobForSession>> =
      await db.groups.getActiveCatchupJobForSession(second.id);
    assert.equal(active?.id, requeued[0]!.id);
    assert.equal(active?.status, 'queued');
    await assertNextRunDelay(active?.nextRunAt, 30);

    // A second reconcile pass is idempotent — the queued job counts as active.
    const again: Awaited<ReturnType<typeof reconcileOpenGapCatchups>> = await reconcileOpenGapCatchups(
      db,
      publisher,
      account.id,
      20,
      log,
    );
    assert.equal(again.length, 0);
  });

  test('defect 3: partial history preserves its cursor when the source later exhausts', async () => {
    await db.groups.createSession(account.id, 'group-1', '100', '81');
    const second: Awaited<ReturnType<typeof db.groups.createSession>> = await db.groups.createSession(
      account.id,
      'group-1',
      '300',
      '281',
    );
    const [gap]: Awaited<ReturnType<typeof db.groups.findGaps>> = await db.groups.findGaps(
      account.id,
      'group-1',
    );
    const job: Awaited<ReturnType<typeof db.groups.enqueueCatchupJob>> = await db.groups.enqueueCatchupJob({
      accountId: account.id,
      groupId: 'group-1',
      cursorMid: gap.cursorMid,
      targetMid: gap.targetMid,
      sessionId: gap.sessionId,
      requestCount: 20,
    });

    await runHistoryJobQuantum(
      ctx(
        new ScriptedWeiboGateway([
          {
            messages: [rawWeiboMessage('260', 2600), rawWeiboMessage('240', 2400)],
          },
        ]),
      ),
    );
    for (let attempt: number = 0; attempt < 5; attempt++) {
      await forceHistoryJobDue(job.id);
      await runHistoryJobQuantum(ctx(new ScriptedWeiboGateway([{ messages: [] }, { messages: [] }])));
    }

    const failed: Awaited<ReturnType<typeof db.groups.getHistoryJob>> = await db.groups.getHistoryJob(job.id);
    assert.equal(failed?.status, 'failed');
    assert.equal(failed?.completionReason, 'source-exhausted');
    assert.equal(failed?.cursorMid, '240');
    assert.equal(failed?.fetchedCount, 2);
    assert.equal(failed?.savedCount, 2);
    assert.equal((await db.groups.latestSession(account.id, 'group-1'))?.sessionOldest, '240');

    const requeued: Awaited<ReturnType<typeof reconcileOpenGapCatchups>> = await reconcileOpenGapCatchups(
      db,
      createPublisherStub(),
      account.id,
      20,
      log,
    );
    assert.equal(requeued[0]?.cursorMid, '240');
    assert.equal(requeued[0]?.sessionId, second.id);
  });

  test('defect 2: target completion and gap sealing commit atomically', async () => {
    await db.groups.createSession(account.id, 'group-1', '100', '81');
    const second: Awaited<ReturnType<typeof db.groups.createSession>> = await db.groups.createSession(
      account.id,
      'group-1',
      '300',
      '281',
    );
    const [gap]: Awaited<ReturnType<typeof db.groups.findGaps>> = await db.groups.findGaps(
      account.id,
      'group-1',
    );
    const job: Awaited<ReturnType<typeof db.groups.enqueueCatchupJob>> = await db.groups.enqueueCatchupJob({
      accountId: account.id,
      groupId: 'group-1',
      cursorMid: gap.cursorMid,
      targetMid: gap.targetMid,
      sessionId: gap.sessionId,
      requestCount: 20,
    });
    const sealFailingDb = {
      groups: db.groups,
      messages: db.messages,
      alerts: db.alerts,
      withTransaction: <T>(fn: Parameters<ChatDatabase['withTransaction']>[0]) =>
        db.withTransaction(async (tx) => {
          tx.groups.sealGap = async () => {
            throw new Error('gap seal failed');
          };
          return fn(tx) as Promise<T>;
        }),
    } satisfies Pick<ChatDatabase, 'groups' | 'messages' | 'alerts' | 'withTransaction'>;

    await runHistoryJobQuantum({
      ...ctx(
        new ScriptedWeiboGateway([
          {
            messages: [rawWeiboMessage('200', 2000), rawWeiboMessage('100', 1000)],
          },
        ]),
      ),
      db: sealFailingDb as never,
    });

    const current: Awaited<ReturnType<typeof db.groups.getHistoryJob>> = await db.groups.getHistoryJob(
      job.id,
    );
    assert.equal(current?.status, 'running', 'terminal write must roll back with the failed seal');
    assert.equal(current?.attempts, 1);
    assert.equal((await db.groups.findGaps(account.id, 'group-1'))[0]?.sessionId, second.id);
  });

  test('defect 3: a repeated target boundary completes as target-reached, never exhausted', async () => {
    await db.groups.createSession(account.id, 'group-1', '100', '81');
    const second: Awaited<ReturnType<typeof db.groups.createSession>> = await db.groups.createSession(
      account.id,
      'group-1',
      '300',
      '281',
    );
    await db.groups.updateSessionOldest(second.id, '100');
    const job: Awaited<ReturnType<typeof db.groups.enqueueCatchupJob>> = await db.groups.enqueueCatchupJob({
      accountId: account.id,
      groupId: 'group-1',
      cursorMid: '100',
      targetMid: '100',
      sessionId: second.id,
      requestCount: 20,
    });

    db.groups.getState = async () => {
      throw new Error('saved catchup cursor must avoid the state lookup');
    };
    db.messages.oldestMessageId = async () => {
      throw new Error('saved catchup cursor must avoid the archive lookup');
    };

    await runHistoryJobQuantum(
      ctx(
        new ScriptedWeiboGateway([
          {
            messages: [rawWeiboMessage('100', 1000)],
          },
        ]),
      ),
    );

    const completed: Awaited<ReturnType<typeof db.groups.getHistoryJob>> = await db.groups.getHistoryJob(
      job.id,
    );
    assert.equal(completed?.status, 'succeeded');
    assert.equal(completed?.completionReason, 'target-reached');
    assert.equal((await db.groups.findGaps(account.id, 'group-1')).length, 0);
  });

  test('defect 5: multi-page outage recovery fills every API-visible MID', async () => {
    await db.groups.createSession(account.id, 'group-1', '100', '81');
    const second: Awaited<ReturnType<typeof db.groups.createSession>> = await db.groups.createSession(
      account.id,
      'group-1',
      '200',
      '181',
    );
    const [gap]: Awaited<ReturnType<typeof db.groups.findGaps>> = await db.groups.findGaps(
      account.id,
      'group-1',
    );
    const job: Awaited<ReturnType<typeof db.groups.enqueueCatchupJob>> = await db.groups.enqueueCatchupJob({
      accountId: account.id,
      groupId: 'group-1',
      cursorMid: gap.cursorMid,
      targetMid: gap.targetMid,
      sessionId: gap.sessionId,
      requestCount: 20,
    });
    const pages: { messages: WeiboMessage[] }[] = [180, 160, 140, 120, 100].map((newest) => ({
      messages: Array.from({ length: 20 }, (_, index) =>
        rawWeiboMessage(String(newest - index), (newest - index) * 1000),
      ),
    }));
    const gateway: ScriptedWeiboGateway = new ScriptedWeiboGateway([...pages]);

    for (let page: number = 0; page < pages.length; page++) {
      if (page > 0) await forceHistoryJobDue(job.id);
      await runHistoryJobQuantum(ctx(gateway));
      assert.equal(gateway.requests.length, page + 1, `page quantum ${page + 1} must query the API`);
    }

    const completed: Awaited<ReturnType<typeof db.groups.getHistoryJob>> = await db.groups.getHistoryJob(
      job.id,
    );
    assert.equal(completed?.status, 'succeeded');
    assert.equal(completed?.completionReason, 'target-reached');
    assert.equal((await db.groups.findGaps(account.id, 'group-1')).length, 0);
    const stored: Record<string, unknown>[] = await db.messages.listMessages({
      accountId: account.id,
      groupId: 'group-1',
      limit: 200,
    });
    const storedIds: Set<unknown> = new Set(stored.map((message) => message.messageId));
    for (let mid: number = 81; mid <= 180; mid++) {
      assert.equal(storedIds.has(String(mid)), true, `API-visible MID ${mid} must be stored`);
    }
    assert.equal(second.id, job.sessionId);
  });

  test('defect 4: profile-sync resumes batched scrape progress across quanta', async () => {
    const job: HistoryJobRecord = await db.groups.enqueueProfileSyncJob(account.id, 'group-1', {
      intervalSeconds: 60,
    });
    const seen: Array<{ phase: string; index: number; uids: number }> = [];
    const handler = async (
      _group: RuntimeAccount | { id: string; name: string },
      batch: { phase: 'members' | 'scrape'; uids: string[]; index: number },
    ): Promise<ProfileSyncBatchOutcome> => {
      seen.push({ phase: batch.phase, index: batch.index, uids: batch.uids.length });
      if (batch.phase === 'members') {
        return { done: false, next: { phase: 'scrape' as const, uids: ['a', 'b', 'c', 'd'], index: 0 } };
      }
      const nextIndex: number = batch.index + 2;
      if (nextIndex >= batch.uids.length) return { done: true };
      return { done: false, next: { phase: 'scrape' as const, uids: batch.uids, index: nextIndex } };
    };

    // Quantum 1: members phase persists scrape progress; the job stays running.
    await runHistoryJobQuantum({
      ...ctx(new ScriptedWeiboGateway([])),
      profileSyncIntervalSeconds: 60,
      profileSync: handler,
    });
    let cur: Awaited<ReturnType<typeof db.groups.getHistoryJob>> = await db.groups.getHistoryJob(job.id);
    assert.equal(cur?.status, 'running');
    assert.equal((cur?.payloadJson as { phase?: string }).phase, 'scrape');
    assert.equal((cur?.payloadJson as { index?: number }).index, 0);

    // Quantum 2: scrapes indices 0..2, persists resumed progress.
    await forceHistoryJobDue(job.id);
    await runHistoryJobQuantum({
      ...ctx(new ScriptedWeiboGateway([])),
      profileSyncIntervalSeconds: 60,
      profileSync: handler,
    });
    cur = await db.groups.getHistoryJob(job.id);
    assert.equal(cur?.status, 'running');
    assert.equal((cur?.payloadJson as { index?: number }).index, 2);

    // Quantum 3: scrapes 2..4 → done → completes + queues the periodic successor.
    await forceHistoryJobDue(job.id);
    await runHistoryJobQuantum({
      ...ctx(new ScriptedWeiboGateway([])),
      profileSyncIntervalSeconds: 60,
      profileSync: handler,
    });
    cur = await db.groups.getHistoryJob(job.id);
    assert.equal(cur?.status, 'succeeded');
    assert.equal(cur?.completionReason, 'page-limit');

    // The handler observed the RESUMED progress each quantum (index advanced 0 → 2),
    // proving payload-persisted batching rather than restarting the roster.
    assert.deepEqual(seen, [
      { phase: 'members', index: 0, uids: 0 },
      { phase: 'scrape', index: 0, uids: 4 },
      { phase: 'scrape', index: 2, uids: 4 },
    ]);
    const next: Awaited<ReturnType<typeof db.groups.getActiveHistoryJobForKind>> =
      await db.groups.getActiveHistoryJobForKind(account.id, 'group-1', 'profile-sync');
    assert.equal(next?.status, 'queued');
  });

  test('defect 4: profile-sync seals an operator cancellation observed inside a batch', async () => {
    const job: HistoryJobRecord = await db.groups.enqueueProfileSyncJob(account.id, 'group-1', {
      intervalSeconds: 60,
    });

    await runHistoryJobQuantum({
      ...ctx(new ScriptedWeiboGateway([])),
      profileSync: async (_group, progress) => {
        await db.groups.requestCancelHistoryJob(job.id);
        return { done: false, next: progress, canceled: true };
      },
    });

    const canceled: Awaited<ReturnType<typeof db.groups.getHistoryJob>> = await db.groups.getHistoryJob(
      job.id,
    );
    assert.equal(canceled?.status, 'canceled');
    assert.equal(canceled?.completionReason, 'operator');
  });

  test('releases unfinished catch-up jobs with the configured pacing floor', async () => {
    const realNow: () => number = Date.now;
    Date.now = () => 1_700_000_000_000;
    try {
      await db.groups.createSession(account.id, 'group-1', '150', '100');
      await db.groups.createSession(account.id, 'group-1', '300', '250');
      const [gap]: Awaited<ReturnType<typeof db.groups.findGaps>> = await db.groups.findGaps(
        account.id,
        'group-1',
      );
      assert.ok(gap);
      const job: Awaited<ReturnType<typeof db.groups.enqueueCatchupJob>> = await db.groups.enqueueCatchupJob({
        accountId: account.id,
        groupId: 'group-1',
        cursorMid: gap.cursorMid,
        targetMid: gap.targetMid,
        sessionId: gap.sessionId,
        requestCount: 20,
      });
      const gateway: ScriptedWeiboGateway = new ScriptedWeiboGateway([
        { messages: [rawWeiboMessage('240', 2400), rawWeiboMessage('200', 2000)] },
      ]);

      await runHistoryJobQuantum({ ...ctx(gateway), catchupIntervalMsRange: [3000, 3000] });

      const updated: Awaited<ReturnType<typeof db.groups.getHistoryJob>> = await db.groups.getHistoryJob(
        job.id,
      );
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
    const realNow: () => number = Date.now;
    Date.now = () => 1_700_000_000_000;
    try {
      await db.groups.createSession(account.id, 'group-1', '150', '100');
      await db.groups.createSession(account.id, 'group-1', '300', '250');
      const [gap]: Awaited<ReturnType<typeof db.groups.findGaps>> = await db.groups.findGaps(
        account.id,
        'group-1',
      );
      const job: Awaited<ReturnType<typeof db.groups.enqueueCatchupJob>> = await db.groups.enqueueCatchupJob({
        accountId: account.id,
        groupId: 'group-1',
        cursorMid: gap.cursorMid,
        targetMid: gap.targetMid,
        sessionId: gap.sessionId,
        requestCount: 20,
      });
      const governor: AccountSessionGovernor = new AccountSessionGovernor({
        mode: 'enforce',
        cooldownBaseMs: 30_000,
      });
      governor.recordOutcome('job', 'auth');
      governor.recordProbeSuccess();

      await runHistoryJobQuantum({
        ...ctx(
          new ScriptedWeiboGateway([
            { messages: [rawWeiboMessage('240', 2400), rawWeiboMessage('200', 2000)] },
          ]),
        ),
        governor,
        catchupIntervalMsRange: [3000, 3000],
      });

      await assertNextRunDelay((await db.groups.getHistoryJob(job.id))?.nextRunAt, 6);
    } finally {
      Date.now = realNow;
    }
  });

  test('history scheduling uses database time when process wall clock jumps forward', async () => {
    const realNow: () => number = Date.now;
    Date.now = () => 10_000_000_000_000;
    try {
      await db.groups.createSession(account.id, 'group-1', '150', '100');
      await db.groups.createSession(account.id, 'group-1', '300', '250');
      const [gap]: Awaited<ReturnType<typeof db.groups.findGaps>> = await db.groups.findGaps(
        account.id,
        'group-1',
      );
      assert.ok(gap);
      const job: Awaited<ReturnType<typeof db.groups.enqueueCatchupJob>> = await db.groups.enqueueCatchupJob({
        accountId: account.id,
        groupId: 'group-1',
        cursorMid: gap.cursorMid,
        targetMid: gap.targetMid,
        sessionId: gap.sessionId,
        requestCount: 20,
      });
      const gateway: ScriptedWeiboGateway = new ScriptedWeiboGateway([
        { messages: [rawWeiboMessage('240', 2400), rawWeiboMessage('200', 2000)] },
      ]);

      await runHistoryJobQuantum({ ...ctx(gateway), catchupIntervalMsRange: [3000, 3000] });

      const updated: Awaited<ReturnType<typeof db.groups.getHistoryJob>> = await db.groups.getHistoryJob(
        job.id,
      );
      await assertNextRunDelay(updated?.nextRunAt, 3);
      assert.ok(updated?.nextRunAt && updated.nextRunAt < 10_000_000_000 - 3600);
    } finally {
      Date.now = realNow;
    }
  });

  test('initial-backfill jobs honor their page budget', async () => {
    const job: Awaited<ReturnType<typeof db.groups.enqueueInitialBackfillJob>> =
      await db.groups.enqueueInitialBackfillJob(account.id, 'group-1', {
        requestCount: 20,
        requestedPages: 1,
      });
    const gateway: ScriptedWeiboGateway = new ScriptedWeiboGateway([
      { messages: [rawWeiboMessage('300', 3000), rawWeiboMessage('200', 2000)] },
    ]);

    await runHistoryJobQuantum(ctx(gateway));

    const updated: Awaited<ReturnType<typeof db.groups.getHistoryJob>> = await db.groups.getHistoryJob(
      job.id,
    );
    assert.equal(updated?.status, 'succeeded');
    assert.equal(updated?.jobKind, 'initial-backfill');
    assert.equal(updated?.completionReason, 'page-limit');
    assert.equal(updated?.pagesDone, 1);
    assert.equal(updated?.cursorMid, '200');
  });

  test('profile-sync jobs run through the quantum and re-enqueue for the future', async () => {
    const realNow: () => number = Date.now;
    Date.now = () => 1_700_000_000_000;
    try {
      const job: HistoryJobRecord = await db.groups.enqueueProfileSyncJob(account.id, 'group-1', {
        intervalSeconds: 60,
      });
      const gateway: ScriptedWeiboGateway = new ScriptedWeiboGateway([]);
      const synced: string[] = [];

      await runHistoryJobQuantum({
        ...ctx(gateway),
        profileSyncIntervalSeconds: 60,
        profileSync: async (group) => {
          synced.push(group.id);
          return { done: true };
        },
      });

      assert.deepEqual(synced, ['group-1']);
      assert.equal(gateway.requests.length, 0);
      const completed: Awaited<ReturnType<typeof db.groups.getHistoryJob>> = await db.groups.getHistoryJob(
        job.id,
      );
      assert.equal(completed?.status, 'succeeded');
      assert.equal(completed?.completionReason, 'page-limit');
      const next: Awaited<ReturnType<typeof db.groups.getActiveHistoryJobForKind>> =
        await db.groups.getActiveHistoryJobForKind(account.id, 'group-1', 'profile-sync');
      assert.equal(next?.status, 'queued');
      await assertNextRunDelay(next?.nextRunAt, 60);
    } finally {
      Date.now = realNow;
    }
  });

  test('profile-sync auth failures pause without burning attempts or completing the job', async () => {
    const realNow: () => number = Date.now;
    Date.now = () => 1_700_000_000_000;
    try {
      const job: HistoryJobRecord = await db.groups.enqueueProfileSyncJob(account.id, 'group-1', {
        intervalSeconds: 60,
      });

      await runHistoryJobQuantum({
        ...ctx(new ScriptedWeiboGateway([])),
        profileSync: async () => {
          throw new WeiboApiError('login required', 'auth');
        },
      });

      const paused: Awaited<ReturnType<typeof db.groups.getHistoryJob>> = await db.groups.getHistoryJob(
        job.id,
      );
      assert.equal(paused?.status, 'running');
      assert.equal(paused?.attempts, 0);
      assert.equal(paused?.completionReason, undefined);
      await assertNextRunDelay(paused?.nextRunAt, 300);
    } finally {
      Date.now = realNow;
    }
  });

  test('profile-sync permanent failure still queues the next periodic sync', async () => {
    const realNow: () => number = Date.now;
    const timeline: number[] = [
      1_700_000_000_000, 1_700_000_011_000, 1_700_000_032_000, 1_700_000_073_000, 1_700_000_154_000,
    ];
    try {
      Date.now = () => timeline[0]!;
      const job: HistoryJobRecord = await db.groups.enqueueProfileSyncJob(account.id, 'group-1', {
        intervalSeconds: 60,
      });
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

      const failed: Awaited<ReturnType<typeof db.groups.getHistoryJob>> = await db.groups.getHistoryJob(
        job.id,
      );
      assert.equal(failed?.status, 'failed');
      assert.equal(failed?.completionReason, 'error');
      const next: Awaited<ReturnType<typeof db.groups.getActiveHistoryJobForKind>> =
        await db.groups.getActiveHistoryJobForKind(account.id, 'group-1', 'profile-sync');
      assert.equal(next?.status, 'queued');
      await assertNextRunDelay(next?.nextRunAt, 60);
    } finally {
      Date.now = realNow;
    }
  });

  test('retries one empty page with count=30 before declaring history exhausted', async () => {
    const gateway: ScriptedWeiboGateway = new ScriptedWeiboGateway([
      { messages: [] },
      { messages: [rawWeiboMessage('300', 3000), rawWeiboMessage('200', 2000)] },
    ]);
    const job: HistoryJobRecord = await db.groups.enqueueHistoryJob(account.id, 'group-1', 20, 1);

    await runHistoryJobQuantum(ctx(gateway));

    assert.deepEqual(
      gateway.requests.map((request) => request.count),
      [20, 30],
    );
    const updated: Awaited<ReturnType<typeof db.groups.getHistoryJob>> = await db.groups.getHistoryJob(
      job.id,
    );
    assert.equal(updated?.status, 'succeeded');
    assert.equal(updated?.completionReason, 'page-limit');
    assert.equal(updated?.savedCount, 2);
  });

  test('a legacy backfill without a saved cursor still looks up the archive cursor', async () => {
    const job: HistoryJobRecord = await db.groups.enqueueBackfillJob(account.id, 'group-1', {
      requestCount: 20,
    });
    const pool: { query: (text: string, values: unknown[]) => Promise<unknown> } = (
      db as unknown as { pool: { query: (text: string, values: unknown[]) => Promise<unknown> } }
    ).pool;
    await pool.query('UPDATE history_jobs SET cursor_mid = NULL WHERE id = $1', [job.id]);
    const originalOldest: (accountId: string, groupId: string) => Promise<string | undefined> =
      db.messages.oldestMessageId.bind(db.messages);
    let archiveReads: number = 0;
    db.messages.oldestMessageId = async (...args) => {
      archiveReads++;
      return originalOldest(...args);
    };
    const gateway: ScriptedWeiboGateway = new ScriptedWeiboGateway([{ messages: [] }]);
    await runHistoryJobQuantum(ctx(gateway));
    assert.equal(archiveReads, 1);
    assert.equal(gateway.requests[0]?.maxMid, '0');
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
    const job: HistoryJobRecord = await db.groups.enqueueBackfillJob(account.id, 'group-1', {
      requestCount: 20,
    });
    const gateway: ScriptedWeiboGateway = new ScriptedWeiboGateway([{ messages: [] }]);

    const originalOldest: (accountId: string, groupId: string) => Promise<string | undefined> =
      db.messages.oldestMessageId.bind(db.messages);
    let archiveReads: number = 0;
    db.messages.oldestMessageId = async (...args) => {
      archiveReads++;
      return originalOldest(...args);
    };
    await runHistoryJobQuantum(ctx(gateway));
    assert.equal(archiveReads, 0, 'durable backfill progress avoids an archive minimum lookup');

    assert.equal(gateway.requests[0]?.maxMid, '100');
    const updated: Awaited<ReturnType<typeof db.groups.getHistoryJob>> = await db.groups.getHistoryJob(
      job.id,
    );
    assert.equal(updated?.status, 'succeeded');
    assert.equal(updated?.completionReason, 'exhausted');
  });
});

describe('sweepDurationExpiredJobs', () => {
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
  });

  afterEach(async () => {
    await db.close();
  });

  // A running, unleased job whose duration budget elapsed while paused is the
  // exact shape that used to linger in 'running' forever behind an open breaker.
  async function makeRunningReleasedJob(durationSeconds: number): Promise<number> {
    const job: HistoryJobRecord = await db.groups.enqueueBackfillJob(account.id, 'group-1', {
      requestCount: 20,
      durationSeconds,
    });
    const claimed: Awaited<ReturnType<typeof db.groups.claimDueHistoryJob>> =
      await db.groups.claimDueHistoryJob(account.id, 'worker#sweep-test', 120);
    assert.ok(claimed);
    // Release keeps status='running' but clears the lease — the between-quanta state.
    await db.groups.releaseHistoryJob(
      job.id,
      { owner: 'worker#sweep-test', claimGeneration: claimed.claimGeneration },
      { nextRunAt: 0, nextRunDelaySeconds: 6 },
    );
    return job.id;
  }

  test('finalizes an overdue, unleased running job as succeeded/duration and publishes it', async () => {
    const jobId: number = await makeRunningReleasedJob(1);
    const started: number = (await db.groups.getHistoryJob(jobId))!.startedAt!;
    const publisher: ReturnType<typeof createPublisherStub> = createPublisherStub();
    const now: number = started + 5; // past the 1s budget

    const swept: Awaited<ReturnType<typeof sweepDurationExpiredJobs>> = await sweepDurationExpiredJobs(
      db,
      publisher,
      account.id,
      now,
    );

    assert.equal(swept.length, 1);
    assert.equal(swept[0]?.id, jobId);
    const updated: Awaited<ReturnType<typeof db.groups.getHistoryJob>> = await db.groups.getHistoryJob(jobId);
    assert.equal(updated?.status, 'succeeded');
    assert.equal(updated?.completionReason, 'duration');
    assert.ok((updated?.finishedAt ?? 0) >= started);
    assert.equal(publisher.historyUpdates.length, 1);
    assert.equal(publisher.historyUpdates[0]?.id, jobId);
  });

  test('leaves a running job that is still within its duration budget untouched', async () => {
    const jobId: number = await makeRunningReleasedJob(3600);

    const swept: Awaited<ReturnType<typeof sweepDurationExpiredJobs>> = await sweepDurationExpiredJobs(
      db,
      createPublisherStub(),
      account.id,
    );

    assert.equal(swept.length, 0);
    assert.equal((await db.groups.getHistoryJob(jobId))?.status, 'running');
  });

  test('leaves an actively-leased overdue job to the quantum (no race)', async () => {
    const job: HistoryJobRecord = await db.groups.enqueueBackfillJob(account.id, 'group-1', {
      requestCount: 20,
      durationSeconds: 1,
    });
    // Claim and hold the lease (do not release) — a worker is actively on it.
    await db.groups.claimDueHistoryJob(account.id, 'worker#sweep-test', 120);
    const now: number = Math.floor(Date.now() / 1000) + 5; // past the 1s budget, but lease is fresh

    const swept: Awaited<ReturnType<typeof db.groups.expireOverdueDurationJobs>> =
      await db.groups.expireOverdueDurationJobs(account.id, now);

    assert.equal(swept.length, 0);
    assert.equal((await db.groups.getHistoryJob(job.id))?.status, 'running');
  });

  test('ignores jobs with no duration budget', async () => {
    const job: HistoryJobRecord = await db.groups.enqueueBackfillJob(account.id, 'group-1', {
      requestCount: 20,
    }); // durationSeconds defaults to 0
    const claimed: Awaited<ReturnType<typeof db.groups.claimDueHistoryJob>> =
      await db.groups.claimDueHistoryJob(account.id, 'worker#sweep-test', 120);
    assert.ok(claimed);
    await db.groups.releaseHistoryJob(
      job.id,
      { owner: 'worker#sweep-test', claimGeneration: claimed.claimGeneration },
      { nextRunAt: 0, nextRunDelaySeconds: 6 },
    );

    const swept: Awaited<ReturnType<typeof sweepDurationExpiredJobs>> = await sweepDurationExpiredJobs(
      db,
      createPublisherStub(),
      account.id,
    );

    assert.equal(swept.length, 0);
    assert.equal((await db.groups.getHistoryJob(job.id))?.status, 'running');
  });
});

describe('catch-up requeue scheduling', () => {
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
  });

  afterEach(async () => {
    await db.close();
  });

  test('clock-skew repair preserves the reconciler maximum catch-up backoff', async () => {
    await db.groups.createSession(account.id, 'group-1', '150', '100');
    const openSession: Awaited<ReturnType<typeof db.groups.createSession>> = await db.groups.createSession(
      account.id,
      'group-1',
      '300',
      '250',
    );
    const pool: { query: (text: string, values?: unknown[]) => Promise<unknown> } = (
      db as unknown as { pool: { query: (text: string, values?: unknown[]) => Promise<unknown> } }
    ).pool;
    const now: number = await db.groups.currentEpoch();

    for (let index: number = 0; index < 8; index += 1) {
      await pool.query(
        `INSERT INTO history_jobs (
          account_id, group_id, status, job_kind, request_count, requested_pages,
          fetched_count, saved_count, exhausted, cursor_mid, target_mid, session_id,
          next_run_at, attempts, pages_done, completion_reason, created_at, finished_at, updated_at
        ) VALUES ($1, $2, 'failed', 'catchup', 20, 0, 0, 0, 0, $3, $4, $5,
          0, 5, 0, 'error', $6, $6, $6)`,
        [account.id, 'group-1', '250', '150', openSession.id, now - 100 + index],
      );
    }

    const queued: Awaited<ReturnType<typeof reconcileOpenGapCatchups>> = await reconcileOpenGapCatchups(
      db,
      createPublisherStub(),
      account.id,
      20,
      log,
    );
    assert.equal(queued.length, 1);
    assert.ok((queued[0]?.nextRunAt ?? 0) >= now + 3_800);

    const repaired: Awaited<ReturnType<typeof sweepClockSkewedJobs>> = await sweepClockSkewedJobs(
      db,
      createPublisherStub(),
      account.id,
      now,
    );

    assert.equal(
      repaired.some((job) => job.id === queued[0]?.id),
      false,
    );
    assert.ok(((await db.groups.getHistoryJob(queued[0]!.id))?.nextRunAt ?? 0) >= now + 3_800);
  });
});
